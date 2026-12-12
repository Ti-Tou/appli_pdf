// PDF Studio — interface (rendu pdf.js + édition pdf-lib)
import * as pdfjsLib from '../node_modules/pdfjs-dist/build/pdf.mjs';
import { canvasToBmp } from './canvas.js';
import { compressPdf, LEVELS } from './compress.js';
import { pageText, pageToImage, toDocx, toHtml } from './convert.js';

pdfjsLib.GlobalWorkerOptions.workerSrc =
  new URL('../node_modules/pdfjs-dist/build/pdf.worker.mjs', import.meta.url).href;

const {
  PDFDocument, PDFName, PDFRef, PDFHexString, PDFBool, PDFArray,
  PDFTextField, PDFCheckBox, PDFRadioGroup, PDFDropdown, PDFOptionList,
  StandardFonts, BlendMode, LineCapStyle, rgb, degrees,
} = window.PDFLib;

const api = window.api || null; // présent uniquement dans Electron

// ============================================================
// État
// ============================================================
const S = {
  lib: null,            // PDFDocument (pdf-lib) : source de vérité pour les pages
  pdf: null,            // document pdf.js : rendu
  origBytes: null,
  readOnly: false,
  password: undefined,
  fileName: null,
  filePath: null,
  pages: [],            // [{ id, annots: [] }] — parallèle aux pages du PDF
  proxies: [],          // pages pdf.js
  views: [],            // éléments DOM par page
  scale: 1.25,
  zoomMode: 'fitWidth',
  tool: 'select',
  toolColors: { highlight: '#ffd400', ink: '#e53935', rect: '#e53935', text: '#111111', note: '#ffd400' },
  toolWidths: { ink: 2, rect: 2 },
  fontSize: 14,
  selected: null,       // { page, id }
  fields: [],
  formValues: {},
  undo: [],
  redo: [],
  dirty: false,
  signature: null,
  thumbSel: new Set(),
  thumbAnchor: 0,
  current: 0,
  textCache: new Map(),
  search: { query: '', hits: [], idx: -1 },
  gen: 0,               // génération de rendu (invalide les rendus en cours)
  editing: null,        // id d'annotation en cours d'édition
  busy: false,          // opération longue en cours (OCR, compression, conversion)
};

const $ = (id) => document.getElementById(id);
const viewer = $('viewer');
const uid = () => Math.random().toString(36).slice(2, 10);
const clone = (o) => structuredClone(o);
const EDIT_TOOLS = ['highlight', 'ink', 'rect', 'text', 'note', 'signature'];
const SVGNS = 'http://www.w3.org/2000/svg';

try { S.signature = localStorage.getItem('pdfstudio.signature'); } catch { /* stockage indisponible */ }

// ============================================================
// Utilitaires d'interface
// ============================================================
let statusTimer;
function status(msg, ms = 3500) {
  const el = $('status-msg');
  el.textContent = msg;
  el.style.opacity = 1;
  clearTimeout(statusTimer);
  if (ms) statusTimer = setTimeout(() => (el.style.opacity = 0), ms);
}

function dialogBox({ title, body = '', input = null, password = false, buttons }) {
  return new Promise((resolve) => {
    const back = $('dlg');
    $('dlg-title').textContent = title;
    $('dlg-body').textContent = body;
    const inp = $('dlg-input');
    inp.hidden = input === null;
    inp.type = password ? 'password' : 'text';
    inp.value = input ?? '';
    buttons = buttons || [{ label: 'OK', value: true, primary: true }];
    const wrap = $('dlg-buttons');
    wrap.innerHTML = '';
    const done = (v) => { back.hidden = true; document.removeEventListener('keydown', onKey, true); resolve(v); };
    const valueOf = (b) => (input !== null && b.primary ? inp.value : b.value);
    for (const b of buttons) {
      const el = document.createElement('button');
      el.textContent = b.label;
      if (b.primary) el.className = 'primary';
      if (b.danger) el.className = 'danger';
      el.onclick = () => done(valueOf(b));
      wrap.appendChild(el);
    }
    const cancel = buttons.find(b => b.cancel);
    const primary = buttons.find(b => b.primary);
    const onKey = (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); done(cancel ? cancel.value : null); }
      if (e.key === 'Enter' && primary) { e.preventDefault(); e.stopPropagation(); done(valueOf(primary)); }
    };
    document.addEventListener('keydown', onKey, true);
    back.hidden = false;
    (input !== null ? inp : wrap.querySelector('.primary'))?.focus();
  });
}

const info = (title, body) => dialogBox({ title, body });

// Opération longue avec fenêtre d'avancement : work({ progress, isCancelled })
async function withProgress(title, work, onCancel) {
  S.busy = true; // le document ne doit pas changer pendant ce temps
  let cancelled = false, finished = false, error = null, value;
  const dlg = dialogBox({
    title,
    body: 'Préparation…',
    buttons: [{ label: 'Annuler', value: 'cancel', cancel: true }],
  }).then(() => { if (!finished) { cancelled = true; onCancel?.(); } });
  try {
    value = await work({ progress: (msg) => { $('dlg-body').textContent = msg; }, isCancelled: () => cancelled });
  } catch (e) {
    if (!cancelled) console.error(e);
    error = e;
  }
  finished = true;
  if (!cancelled) $('dlg-buttons').querySelector('button').click();
  await dlg;
  S.busy = false;
  return { cancelled, error, value };
}

function setDirty(v) {
  S.dirty = v;
  const name = S.fileName || 'PDF Studio';
  const title = S.pdf ? `${v ? '• ' : ''}${name} — PDF Studio` : 'PDF Studio';
  document.title = title;
  api?.setDirty(v);
  api?.setTitle(title);
  $('status-file').textContent = S.pdf
    ? `${S.fileName}${S.readOnly ? ' (lecture seule)' : ''}${v ? ' — modifié' : ''}`
    : 'Aucun document';
}

async function confirmDiscard() {
  if (!S.dirty) return true;
  const r = await dialogBox({
    title: 'Modifications non enregistrées',
    body: 'Le document actuel a été modifié. Continuer sans enregistrer ?',
    buttons: [
      { label: 'Annuler', value: false, cancel: true },
      { label: 'Continuer sans enregistrer', value: true, danger: true },
    ],
  });
  return r === true;
}

function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}

function downloadBlob(bytes, name) {
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
  const a = document.createElement('a');
  a.href = url; a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

const baseName = () => (S.fileName || 'document.pdf').replace(/\.pdf$/i, '');

// ============================================================
// Ouverture
// ============================================================
async function pickFiles(multi = false) {
  if (api) return api.openFile({ multi });
  return new Promise((resolve) => {
    const inp = $('file-input');
    inp.multiple = multi;
    inp.value = '';
    inp.onchange = async () => {
      const files = [...inp.files];
      resolve(await Promise.all(files.map(async f => ({ name: f.name, path: null, data: new Uint8Array(await f.arrayBuffer()) }))));
    };
    inp.click();
  });
}

async function openDialog() {
  if (!(await confirmDiscard())) return;
  const files = await pickFiles(false);
  if (files?.length) await openDocument(files[0].data, files[0].name, files[0].path, true);
}

async function openDocument(data, name, path, confirmed = false) {
  if (S.busy) { status('Une opération est en cours…'); return; }
  if (!confirmed && !(await confirmDiscard())) return;
  const bytes = new Uint8Array(data);
  status('Ouverture…', 0);
  S.lib = null;
  S.readOnly = false;
  S.password = undefined;
  try {
    S.lib = await PDFDocument.load(bytes.slice(), { ignoreEncryption: true, updateMetadata: false });
    if (S.lib.isEncrypted) { S.readOnly = true; S.lib = null; }
  } catch (e) {
    console.warn('pdf-lib ne peut pas modifier ce fichier :', e);
    S.readOnly = true;
  }
  S.origBytes = bytes;
  S.fileName = name || 'document.pdf';
  S.filePath = path || null;
  S.formValues = {};
  S.undo = []; S.redo = [];
  S.selected = null;
  S.thumbSel = new Set();
  S.search = { query: '', hits: [], idx: -1 };
  $('search-input').value = '';
  $('search-count').textContent = '';
  if (S.lib) {
    S.pages = S.lib.getPages().map(() => ({ id: uid(), annots: [] }));
    importNotes(S.pages.map((_, i) => i));
  }
  try {
    await refresh({ resetScroll: true });
  } catch (e) {
    console.error(e);
    status('');
    S.pdf = null; S.lib = null;
    updateUI();
    setDirty(false);
    if (e?.name !== 'PasswordCancelled') await info('Impossible d’ouvrir ce fichier', String(e?.message || e));
    return;
  }
  if (S.readOnly) S.pages = Array.from({ length: S.pdf.numPages }, () => ({ id: uid(), annots: [] }));
  setDirty(false);
  status(S.readOnly ? 'Document protégé ou non modifiable : ouvert en lecture seule.' : `${S.pdf.numPages} page(s)`, 5000);
}

// Récupère les notes (annotations /Text) existantes pour les rendre éditables
function importNotes(pageIndices) {
  const pages = S.lib.getPages();
  for (const i of pageIndices) {
    const page = pages[i];
    const annots = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
    if (!annots) continue;
    const textRefs = new Set();
    for (let k = annots.size() - 1; k >= 0; k--) {
      const dict = annots.lookup(k);
      if (!dict?.get) continue;
      const sub = dict.get(PDFName.of('Subtype'));
      if (sub !== PDFName.of('Text')) continue;
      try {
        const rect = dict.lookup(PDFName.of('Rect')).asArray().map(n => n.asNumber());
        const contents = dict.lookup(PDFName.of('Contents'));
        const c = dict.lookup(PDFName.of('C'));
        let color = '#ffd400';
        if (c && c.size() === 3) {
          const [r, g, b] = c.asArray().map(n => Math.round(n.asNumber() * 255));
          color = '#' + [r, g, b].map(x => x.toString(16).padStart(2, '0')).join('');
        }
        S.pages[i].annots.unshift({
          id: uid(), type: 'note',
          x: Math.min(rect[0], rect[2]), y: Math.max(rect[1], rect[3]),
          text: contents ? contents.decodeText() : '', color,
        });
        const ref = annots.get(k);
        if (ref instanceof PDFRef) textRefs.add(ref.toString());
        annots.remove(k);
      } catch (e) { console.warn('Note ignorée', e); }
    }
    // Supprime les popups associées
    for (let k = annots.size() - 1; k >= 0; k--) {
      const dict = annots.lookup(k);
      if (dict?.get?.(PDFName.of('Subtype')) !== PDFName.of('Popup')) continue;
      const parent = dict.get(PDFName.of('Parent'));
      if (parent instanceof PDFRef && textRefs.has(parent.toString())) annots.remove(k);
    }
  }
}

// Recharge le rendu pdf.js à partir de l'état pdf-lib
async function refresh({ resetScroll = false } = {}) {
  const gen = ++S.gen;
  const scrollRatio = viewer.scrollHeight ? viewer.scrollTop / viewer.scrollHeight : 0;
  const bytes = S.readOnly ? S.origBytes.slice() : await S.lib.save();
  const task = pdfjsLib.getDocument({ data: bytes, isEvalSupported: false, password: S.password });
  task.onPassword = async (cb, reason) => {
    const pw = await dialogBox({
      title: 'Document protégé',
      body: reason === pdfjsLib.PasswordResponses.INCORRECT_PASSWORD ? 'Mot de passe incorrect, réessayez :' : 'Ce PDF est protégé par un mot de passe :',
      input: '', password: true,
      buttons: [{ label: 'Annuler', value: null, cancel: true }, { label: 'Ouvrir', primary: true }],
    });
    if (pw === null) { task.destroy(); return; }
    S.password = pw;
    cb(pw);
  };
  let pdf;
  try { pdf = await task.promise; } catch (e) {
    if (task.destroyed) { const err = new Error('annulé'); err.name = 'PasswordCancelled'; throw err; }
    throw e;
  }
  const old = S.pdf;
  S.pdf = pdf;
  if (old) old.destroy();
  S.proxies = [];
  for (let i = 1; i <= pdf.numPages; i++) S.proxies.push(await pdf.getPage(i));
  if (gen !== S.gen) return;
  S.textCache = new Map();
  extractFields();
  if (S.zoomMode) S.scale = computeFitScale(S.zoomMode);
  buildPages();
  viewer.scrollTop = resetScroll ? 0 : scrollRatio * viewer.scrollHeight;
  updateVisible();
  buildThumbs();
  if (S.search.query) await runSearch(S.search.query, false);
  updateUI();
}

// ============================================================
// Rendu des pages
// ============================================================
function buildPages() {
  viewer.innerHTML = '';
  S.views = S.proxies.map((page, i) => {
    const div = document.createElement('div');
    div.className = 'page';
    div.dataset.index = i;
    const canvas = document.createElement('canvas');
    canvas.className = 'render';
    const textDiv = document.createElement('div');
    textDiv.className = 'textLayer';
    const svg = document.createElementNS(SVGNS, 'svg');
    svg.classList.add('annot-layer');
    const formDiv = document.createElement('div');
    formDiv.className = 'form-layer';
    const label = document.createElement('div');
    label.className = 'page-label';
    label.textContent = i + 1;
    div.append(canvas, textDiv, svg, formDiv, label);
    viewer.appendChild(div);
    const v = { div, canvas, textDiv, svg, formDiv, viewport: null, rendered: false, task: null, textLayer: null };
    attachPageEvents(v, i);
    return v;
  });
  S.views.forEach((_, i) => layoutPage(i));
  applyToolClass();
}

function layoutPage(i) {
  const v = S.views[i];
  v.viewport = S.proxies[i].getViewport({ scale: S.scale });
  v.div.style.width = Math.floor(v.viewport.width) + 'px';
  v.div.style.height = Math.floor(v.viewport.height) + 'px';
  v.div.style.setProperty('--scale-factor', S.scale);
  v.svg.setAttribute('viewBox', `0 0 ${v.viewport.width} ${v.viewport.height}`);
  unrenderPage(i);
  drawAnnots(i);
  drawForms(i);
}

async function renderPage(i) {
  const v = S.views[i];
  if (!v || v.rendered) return;
  v.rendered = true;
  const gen = S.gen;
  const vp = v.viewport;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const canvas = document.createElement('canvas');
  canvas.className = 'render';
  canvas.width = Math.floor(vp.width * dpr);
  canvas.height = Math.floor(vp.height * dpr);
  v.task = S.proxies[i].render({
    canvasContext: canvas.getContext('2d'),
    viewport: vp,
    transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null,
    annotationMode: pdfjsLib.AnnotationMode.ENABLE_FORMS,
  });
  try { await v.task.promise; } catch (e) {
    if (e?.name !== 'RenderingCancelledException') console.error(e);
    return;
  }
  if (gen !== S.gen || !v.rendered || v.viewport !== vp) return;
  v.canvas.replaceWith(canvas);
  v.canvas = canvas;
  try {
    const tc = await getText(i);
    if (gen !== S.gen || !v.rendered || v.viewport !== vp) return;
    v.textDiv.innerHTML = '';
    v.textLayer = new pdfjsLib.TextLayer({ textContentSource: tc, container: v.textDiv, viewport: vp });
    await v.textLayer.render();
    applySearchHighlights(i);
  } catch (e) { console.warn('Couche texte', e); }
}

function unrenderPage(i) {
  const v = S.views[i];
  if (!v) return;
  if (v.task) { v.task.cancel(); v.task = null; }
  if (!v.rendered) return;
  v.rendered = false;
  const blank = document.createElement('canvas');
  blank.className = 'render';
  v.canvas.replaceWith(blank);
  v.canvas = blank;
  v.textDiv.innerHTML = '';
  v.textLayer = null;
}

async function getText(i) {
  if (!S.textCache.has(i)) S.textCache.set(i, S.proxies[i].getTextContent());
  return S.textCache.get(i);
}

// Rend les pages visibles, libère celles qui sont loin
let visRaf = 0;
function updateVisible() {
  cancelAnimationFrame(visRaf);
  visRaf = requestAnimationFrame(() => {
    const top = viewer.scrollTop, h = viewer.clientHeight;
    const margin = h;
    let current = S.current, best = -Infinity;
    S.views.forEach((v, i) => {
      const t = v.div.offsetTop, b = t + v.div.offsetHeight;
      if (b > top - margin && t < top + h + margin) renderPage(i);
      else if (b < top - margin * 4 || t > top + h + margin * 4) unrenderPage(i);
      const visible = Math.min(b, top + h) - Math.max(t, top);
      if (visible > best) { best = visible; current = i; }
    });
    if (current !== S.current) { S.current = current; updatePageIndicator(); }
  });
}
viewer.addEventListener('scroll', updateVisible, { passive: true });

function updatePageIndicator() {
  $('page-input').value = S.pdf ? S.current + 1 : 0;
  $('page-count').textContent = `/ ${S.pdf ? S.pdf.numPages : 0}`;
  document.querySelectorAll('.thumb').forEach((t, i) => {
    t.classList.toggle('current', i === S.current);
    if (i === S.current && !t.matches(':hover')) t.scrollIntoView({ block: 'nearest' });
  });
}

function goToPage(i, smooth = false) {
  if (!S.views[i]) return;
  viewer.scrollTo({ top: S.views[i].div.offsetTop - 12, behavior: smooth ? 'smooth' : 'auto' });
  S.current = i;
  updatePageIndicator();
}

// ============================================================
// Zoom
// ============================================================
function computeFitScale(mode) {
  const p = S.proxies[S.current] || S.proxies[0];
  if (!p) return S.scale;
  const vp = p.getViewport({ scale: 1 });
  const w = (viewer.clientWidth - 48) / vp.width;
  if (mode === 'fitWidth') return Math.max(0.25, Math.min(w, 4));
  const h = (viewer.clientHeight - 40) / vp.height;
  return Math.max(0.25, Math.min(w, h, 4));
}

function setScale(scale, mode = null) {
  if (!S.pdf) return;
  S.zoomMode = mode;
  scale = Math.max(0.25, Math.min(5, scale));
  const anchorPage = S.current;
  const v = S.views[anchorPage];
  const offsetInPage = v ? (viewer.scrollTop - v.div.offsetTop) / v.div.offsetHeight : 0;
  S.scale = scale;
  closeEditors();
  S.views.forEach((_, i) => layoutPage(i));
  if (v) viewer.scrollTop = v.div.offsetTop + offsetInPage * v.div.offsetHeight;
  updateVisible();
  updateZoomSelect();
}

function updateZoomSelect() {
  const sel = $('zoom-select');
  const custom = sel.querySelector('option[value=custom]');
  if (S.zoomMode) { sel.value = S.zoomMode; return; }
  const match = [...sel.options].find(o => parseFloat(o.value) === Math.round(S.scale * 100) / 100);
  if (match) sel.value = match.value;
  else { custom.textContent = Math.round(S.scale * 100) + ' %'; custom.hidden = false; sel.value = 'custom'; }
}

const zoomBy = (f) => setScale(S.scale * f);

$('zoom-select').addEventListener('change', (e) => {
  const v = e.target.value;
  if (v === 'fitWidth' || v === 'fitPage') setScale(computeFitScale(v), v);
  else if (v !== 'custom') setScale(parseFloat(v));
});

viewer.addEventListener('wheel', (e) => {
  if (!(e.ctrlKey || e.metaKey) || !S.pdf) return;
  e.preventDefault();
  zoomBy(e.deltaY < 0 ? 1.1 : 1 / 1.1);
}, { passive: false });

let resizeTimer;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (S.pdf && S.zoomMode) setScale(computeFitScale(S.zoomMode), S.zoomMode);
    else updateVisible();
  }, 120);
});

// ============================================================
// Coordonnées
// ============================================================
const toView = (i, x, y) => S.views[i].viewport.convertToViewportPoint(x, y);
const toPdf = (i, x, y) => S.views[i].viewport.convertToPdfPoint(x, y);
function localPoint(i, e) {
  const r = S.views[i].div.getBoundingClientRect();
  return [e.clientX - r.left, e.clientY - r.top];
}
function viewRect(i, rect) {
  const [x1, y1] = toView(i, rect[0], rect[1]);
  const [x2, y2] = toView(i, rect[2], rect[3]);
  return { x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1) };
}
function pdfRectFromView(i, ax, ay, bx, by) {
  const [x1, y1] = toPdf(i, ax, ay);
  const [x2, y2] = toPdf(i, bx, by);
  return [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)];
}

// ============================================================
// Annotations : dessin SVG
// ============================================================
function svgEl(tag, attrs = {}, parent) {
  const el = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  if (parent) parent.appendChild(el);
  return el;
}

const NOTE_SIZE = 22;
const textLines = (a) => (a.text || '').split('\n');

function annotBBox(i, a) {
  const s = S.scale;
  switch (a.type) {
    case 'highlight': case 'rect': case 'image': return viewRect(i, a.rect);
    case 'ink': {
      const pts = a.points.map(p => toView(i, p[0], p[1]));
      const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
      const pad = (a.width * s) / 2;
      return { x: Math.min(...xs) - pad, y: Math.min(...ys) - pad, w: Math.max(...xs) - Math.min(...xs) + 2 * pad, h: Math.max(...ys) - Math.min(...ys) + 2 * pad };
    }
    case 'text': {
      const [x, y] = toView(i, a.x, a.y);
      const lines = textLines(a);
      const longest = Math.max(1, ...lines.map(l => l.length));
      return { x, y, w: Math.max(20, longest * a.size * 0.52 * s), h: (lines.length * 1.2 + 0.1) * a.size * s };
    }
    case 'note': {
      const [x, y] = toView(i, a.x, a.y);
      return { x, y, w: NOTE_SIZE, h: NOTE_SIZE };
    }
  }
  return { x: 0, y: 0, w: 0, h: 0 };
}

function drawAnnots(i) {
  const v = S.views[i];
  if (!v) return;
  const svg = v.svg;
  svg.innerHTML = '';
  const s = S.scale;
  for (const a of S.pages[i]?.annots || []) {
    if (a.id === S.editing) continue;
    const g = svgEl('g', { class: 'annot', 'data-id': a.id }, svg);
    if (a.type === 'highlight') {
      const r = viewRect(i, a.rect);
      svgEl('rect', { x: r.x, y: r.y, width: r.w, height: r.h, fill: a.color, 'fill-opacity': 0.38, style: 'mix-blend-mode:multiply' }, g);
    } else if (a.type === 'rect') {
      const r = viewRect(i, a.rect);
      svgEl('rect', { x: r.x, y: r.y, width: r.w, height: r.h, fill: 'none', stroke: a.color, 'stroke-width': a.width * s }, g);
      svgEl('rect', { x: r.x, y: r.y, width: r.w, height: r.h, class: 'annot-hit', 'stroke-width': Math.max(10, a.width * s) }, g);
    } else if (a.type === 'ink') {
      const d = a.points.map((p, k) => { const [x, y] = toView(i, p[0], p[1]); return `${k ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`; }).join(' ');
      svgEl('path', { d, fill: 'none', stroke: a.color, 'stroke-width': a.width * s, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, g);
      svgEl('path', { d, class: 'annot-hit', 'stroke-width': Math.max(12, a.width * s) }, g);
    } else if (a.type === 'text') {
      const b = annotBBox(i, a);
      svgEl('rect', { x: b.x, y: b.y, width: b.w, height: b.h, fill: 'transparent' }, g);
      const t = svgEl('text', { 'font-family': 'Helvetica, Arial, sans-serif', 'font-size': a.size * s, fill: a.color }, g);
      textLines(a).forEach((line, k) => {
        const ts = svgEl('tspan', { x: b.x, y: b.y + (0.9 + 1.2 * k) * a.size * s }, t);
        ts.textContent = line || ' ';
      });
    } else if (a.type === 'note') {
      const [x, y] = toView(i, a.x, a.y);
      svgEl('rect', { x, y, width: NOTE_SIZE, height: NOTE_SIZE, rx: 4, fill: a.color, stroke: 'rgba(0,0,0,.45)' }, g);
      svgEl('path', { d: `M${x + 5} ${y + 7}h12M${x + 5} ${y + 11}h12M${x + 5} ${y + 15}h7`, stroke: 'rgba(0,0,0,.6)', 'stroke-width': 1.6, 'stroke-linecap': 'round' }, g);
      const title = svgEl('title', {}, g);
      title.textContent = a.text || '(note vide)';
    } else if (a.type === 'image') {
      const r = viewRect(i, a.rect);
      svgEl('image', { href: a.src, x: r.x, y: r.y, width: r.w, height: r.h, preserveAspectRatio: 'none' }, g);
      svgEl('rect', { x: r.x, y: r.y, width: r.w, height: r.h, fill: 'transparent' }, g);
    }
    if (S.selected && S.selected.page === i && S.selected.id === a.id) {
      g.classList.add('selected-annot');
      const b = annotBBox(i, a);
      svgEl('rect', { x: b.x - 3, y: b.y - 3, width: b.w + 6, height: b.h + 6, class: 'sel-box' }, svg);
      if (['highlight', 'rect', 'image'].includes(a.type)) {
        svgEl('rect', { x: b.x + b.w - 5, y: b.y + b.h - 5, width: 10, height: 10, class: 'handle', 'data-handle': a.id }, svg);
      }
    }
  }
}

function redrawAllAnnots() { S.views.forEach((_, i) => drawAnnots(i)); }

function findAnnot(i, id) { return S.pages[i]?.annots.find(a => a.id === id); }

function translateAnnot(a, dx, dy) {
  if (a.rect) { a.rect[0] += dx; a.rect[2] += dx; a.rect[1] += dy; a.rect[3] += dy; }
  if (a.points) a.points.forEach(p => { p[0] += dx; p[1] += dy; });
  if ('x' in a) { a.x += dx; a.y += dy; }
}

function selectAnnot(page, id) {
  const prev = S.selected;
  S.selected = id ? { page, id } : null;
  if (prev && prev.page !== page) drawAnnots(prev.page);
  if (page != null) drawAnnots(page);
  const a = id ? findAnnot(page, id) : null;
  if (a && a.color) $('opt-color').value = a.color;
  if (a?.type === 'text') $('opt-size').value = a.size;
  if (a && a.width) $('opt-width').value = a.width;
}

function deleteAnnot(page, id) {
  pushUndo();
  S.pages[page].annots = S.pages[page].annots.filter(a => a.id !== id);
  if (S.selected?.id === id) S.selected = null;
  drawAnnots(page);
  setDirty(true);
}

function addAnnot(i, a) {
  pushUndo();
  a.id = uid();
  S.pages[i].annots.push(a);
  drawAnnots(i);
  setDirty(true);
  return a;
}

// ============================================================
// Interactions sur la page
// ============================================================
function attachPageEvents(v, i) {
  v.svg.addEventListener('pointerdown', (e) => onPagePointerDown(e, i));
  v.svg.addEventListener('dblclick', (e) => {
    const g = e.target.closest('.annot');
    if (!g || S.tool !== 'select') return;
    const a = findAnnot(i, g.dataset.id);
    if (a?.type === 'text') openTextEditor(i, a);
  });
}

function onPagePointerDown(e, i) {
  if (e.button !== 0 || S.tool === 'hand') return;
  const v = S.views[i];
  const [px, py] = localPoint(i, e);
  const handle = e.target.closest('[data-handle]');
  const g = e.target.closest('.annot');

  // Redimensionnement
  if (handle && S.tool === 'select') {
    e.preventDefault(); e.stopPropagation();
    const a = findAnnot(i, handle.dataset.handle);
    const before = snapshot();
    const b = annotBBox(i, a);
    const aspect = b.h / Math.max(1, b.w);
    v.svg.setPointerCapture(e.pointerId);
    const move = (ev) => {
      const [mx, my] = localPoint(i, ev);
      const w = Math.max(8, mx - b.x);
      const h = a.type === 'image' ? w * aspect : Math.max(4, my - b.y);
      a.rect = pdfRectFromView(i, b.x, b.y, b.x + w, b.y + h);
      drawAnnots(i);
    };
    const up = () => {
      v.svg.removeEventListener('pointermove', move);
      v.svg.removeEventListener('pointerup', up);
      pushUndoSnapshot(before);
      setDirty(true);
    };
    v.svg.addEventListener('pointermove', move);
    v.svg.addEventListener('pointerup', up);
    return;
  }

  // Gomme
  if (S.tool === 'eraser') {
    if (g) { e.preventDefault(); deleteAnnot(i, g.dataset.id); }
    return;
  }

  // Sélection / déplacement
  if (S.tool === 'select') {
    if (!g) return;
    e.preventDefault();
    const a = findAnnot(i, g.dataset.id);
    selectAnnot(i, a.id);
    const before = snapshot();
    const [sx, sy] = toPdf(i, px, py);
    let last = [sx, sy], moved = false;
    v.svg.setPointerCapture(e.pointerId);
    const move = (ev) => {
      const [mx, my] = localPoint(i, ev);
      if (!moved && Math.hypot(mx - px, my - py) < 3) return;
      moved = true;
      const p = toPdf(i, mx, my);
      translateAnnot(a, p[0] - last[0], p[1] - last[1]);
      last = p;
      drawAnnots(i);
    };
    const up = () => {
      v.svg.removeEventListener('pointermove', move);
      v.svg.removeEventListener('pointerup', up);
      if (moved) { pushUndoSnapshot(before); setDirty(true); }
      else if (a.type === 'note') openNotePopup(i, a, false);
    };
    v.svg.addEventListener('pointermove', move);
    v.svg.addEventListener('pointerup', up);
    return;
  }

  if (S.readOnly) return;
  e.preventDefault();
  closeEditors();
  if (S.selected) selectAnnot(null, null);
  const color = S.toolColors[S.tool];

  if (S.tool === 'highlight' || S.tool === 'rect') {
    const prev = svgEl('rect', { class: 'drag-preview', x: px, y: py, width: 0, height: 0 }, v.svg);
    if (S.tool === 'highlight') { prev.setAttribute('fill', color); prev.setAttribute('fill-opacity', 0.35); }
    v.svg.setPointerCapture(e.pointerId);
    let end = [px, py];
    const move = (ev) => {
      end = localPoint(i, ev);
      prev.setAttribute('x', Math.min(px, end[0])); prev.setAttribute('y', Math.min(py, end[1]));
      prev.setAttribute('width', Math.abs(end[0] - px)); prev.setAttribute('height', Math.abs(end[1] - py));
    };
    const up = () => {
      v.svg.removeEventListener('pointermove', move);
      v.svg.removeEventListener('pointerup', up);
      prev.remove();
      if (Math.abs(end[0] - px) < 4 || Math.abs(end[1] - py) < 3) return;
      const rect = pdfRectFromView(i, px, py, end[0], end[1]);
      addAnnot(i, S.tool === 'highlight'
        ? { type: 'highlight', rect, color }
        : { type: 'rect', rect, color, width: S.toolWidths.rect });
    };
    v.svg.addEventListener('pointermove', move);
    v.svg.addEventListener('pointerup', up);
  } else if (S.tool === 'ink') {
    const width = S.toolWidths.ink;
    const pts = [toPdf(i, px, py)];
    let d = `M${px} ${py}`;
    const path = svgEl('path', { d, fill: 'none', stroke: color, 'stroke-width': width * S.scale, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, v.svg);
    v.svg.setPointerCapture(e.pointerId);
    const move = (ev) => {
      const evs = ev.getCoalescedEvents ? ev.getCoalescedEvents() : [ev];
      for (const ce of evs) {
        const [mx, my] = localPoint(i, ce);
        pts.push(toPdf(i, mx, my));
        d += ` L${mx.toFixed(1)} ${my.toFixed(1)}`;
      }
      path.setAttribute('d', d);
    };
    const up = () => {
      v.svg.removeEventListener('pointermove', move);
      v.svg.removeEventListener('pointerup', up);
      path.remove();
      if (pts.length < 2) pts.push([pts[0][0] + 0.1, pts[0][1]]);
      addAnnot(i, { type: 'ink', points: simplify(pts, 0.25), color, width });
    };
    v.svg.addEventListener('pointermove', move);
    v.svg.addEventListener('pointerup', up);
  } else if (S.tool === 'text') {
    const [x, y] = toPdf(i, px, py - S.fontSize * S.scale * 0.6);
    openTextEditor(i, { id: null, type: 'text', x, y, text: '', color, size: S.fontSize });
  } else if (S.tool === 'note') {
    const [x, y] = toPdf(i, px - NOTE_SIZE / 2, py - NOTE_SIZE / 2);
    const a = addAnnot(i, { type: 'note', x, y, text: '', color });
    selectAnnot(i, a.id);
    openNotePopup(i, a, true);
  } else if (S.tool === 'signature') {
    if (!S.signature) { openSignatureModal(); return; }
    placeSignature(i, px, py);
  }
}

// Simplification de tracé (Ramer–Douglas–Peucker)
function simplify(pts, eps) {
  if (pts.length < 3) return pts;
  const dist = (p, a, b) => {
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const l = dx * dx + dy * dy;
    if (!l) return Math.hypot(p[0] - a[0], p[1] - a[1]);
    const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l));
    return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
  };
  let max = 0, idx = 0;
  for (let k = 1; k < pts.length - 1; k++) {
    const d = dist(pts[k], pts[0], pts[pts.length - 1]);
    if (d > max) { max = d; idx = k; }
  }
  if (max <= eps) return [pts[0], pts[pts.length - 1]];
  return [...simplify(pts.slice(0, idx + 1), eps).slice(0, -1), ...simplify(pts.slice(idx), eps)];
}

// ---------- Éditeur de texte ----------
let activeEditor = null;

function closeEditors() {
  if (activeEditor) activeEditor.commit();
}

function openTextEditor(i, annot) {
  closeEditors();
  const v = S.views[i];
  const isNew = !annot.id;
  const [x, y] = toView(i, annot.x, annot.y);
  const ta = document.createElement('textarea');
  ta.className = 'text-editor';
  ta.value = annot.text;
  ta.style.left = (x - 4) + 'px';
  ta.style.top = (y - 3) + 'px';
  ta.style.fontSize = annot.size * S.scale + 'px';
  ta.style.color = annot.color;
  ta.spellcheck = true;
  v.div.appendChild(ta);
  if (!isNew) { S.editing = annot.id; drawAnnots(i); }
  const autosize = () => {
    ta.style.height = 'auto'; ta.style.width = 'auto';
    ta.style.height = ta.scrollHeight + 4 + 'px';
    ta.style.width = Math.max(140, ta.scrollWidth + 12) + 'px';
  };
  ta.addEventListener('input', autosize);
  let done = false;
  const commit = () => {
    if (done) return;
    done = true;
    activeEditor = null;
    const text = ta.value.replace(/\s+$/, '');
    ta.remove();
    S.editing = null;
    if (isNew) {
      if (text) addAnnot(i, { ...annot, text });
    } else if (!text) {
      deleteAnnot(i, annot.id);
    } else if (text !== annot.text) {
      pushUndo();
      annot.text = text;
      setDirty(true);
    }
    drawAnnots(i);
  };
  ta.addEventListener('blur', commit);
  ta.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || e.metaKey))) { e.preventDefault(); ta.blur(); }
  });
  ta.addEventListener('pointerdown', (e) => e.stopPropagation());
  activeEditor = { commit };
  autosize();
  setTimeout(() => ta.focus(), 0);
}

// ---------- Popup de note ----------
function openNotePopup(i, a, isNew) {
  closeEditors();
  const v = S.views[i];
  const [x, y] = toView(i, a.x, a.y);
  const pop = document.createElement('div');
  pop.className = 'note-pop';
  pop.style.left = Math.min(x + NOTE_SIZE + 6, v.div.offsetWidth - 240) + 'px';
  pop.style.top = y + 'px';
  pop.innerHTML = `<textarea placeholder="Votre commentaire…"></textarea>
    <div class="row"><button class="del">Supprimer</button><button class="ok">OK</button></div>`;
  const ta = pop.querySelector('textarea');
  ta.value = a.text;
  v.div.appendChild(pop);
  let done = false;
  const commit = (remove = false) => {
    if (done) return;
    done = true;
    activeEditor = null;
    document.removeEventListener('pointerdown', outside, true);
    pop.remove();
    const text = ta.value.trim();
    if (remove || (isNew && !text)) {
      if (isNew) { S.undo.pop(); S.pages[i].annots = S.pages[i].annots.filter(n => n.id !== a.id); S.selected = null; drawAnnots(i); }
      else deleteAnnot(i, a.id);
      return;
    }
    if (text !== a.text) {
      if (!isNew) pushUndo();
      a.text = text;
      setDirty(true);
      drawAnnots(i);
    }
  };
  const outside = (e) => { if (!pop.contains(e.target)) commit(); };
  setTimeout(() => document.addEventListener('pointerdown', outside, true), 0);
  pop.querySelector('.ok').onclick = () => commit();
  pop.querySelector('.del').onclick = () => commit(true);
  ta.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || e.metaKey))) commit();
  });
  activeEditor = { commit: () => commit() };
  setTimeout(() => ta.focus(), 0);
}

// ============================================================
// Signature
// ============================================================
const pad = $('sig-pad');
const padCtx = pad.getContext('2d');
let padHasInk = false;

function setupPad() {
  const dpr = window.devicePixelRatio || 1;
  pad.width = 600 * dpr; pad.height = 220 * dpr;
  padCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  padCtx.clearRect(0, 0, 600, 220);
  padCtx.lineCap = 'round'; padCtx.lineJoin = 'round';
  padHasInk = false;
}

function openSignatureModal() {
  setupPad();
  $('sig-modal').hidden = false;
}

pad.addEventListener('pointerdown', (e) => {
  pad.setPointerCapture(e.pointerId);
  const r = pad.getBoundingClientRect();
  let last = [e.clientX - r.left, e.clientY - r.top];
  let lastW = 2.6;
  padCtx.strokeStyle = $('sig-color').value;
  const move = (ev) => {
    for (const ce of (ev.getCoalescedEvents?.() || [ev])) {
      const p = [ce.clientX - r.left, ce.clientY - r.top];
      const speed = Math.hypot(p[0] - last[0], p[1] - last[1]);
      const w = Math.max(1.2, Math.min(3.4, 3.6 - speed * 0.12));
      lastW = lastW * 0.6 + w * 0.4;
      padCtx.lineWidth = lastW;
      padCtx.beginPath(); padCtx.moveTo(...last); padCtx.lineTo(...p); padCtx.stroke();
      last = p;
    }
    padHasInk = true;
  };
  const up = () => { pad.removeEventListener('pointermove', move); pad.removeEventListener('pointerup', up); };
  pad.addEventListener('pointermove', move);
  pad.addEventListener('pointerup', up);
});

$('sig-clear').onclick = setupPad;
$('sig-cancel').onclick = () => { $('sig-modal').hidden = true; };
$('sig-file').onchange = async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  const img = new Image();
  img.src = URL.createObjectURL(f);
  await img.decode();
  setupPad();
  const k = Math.min(580 / img.width, 200 / img.height);
  padCtx.drawImage(img, (600 - img.width * k) / 2, (220 - img.height * k) / 2, img.width * k, img.height * k);
  padHasInk = true;
  e.target.value = '';
};

$('sig-ok').onclick = () => {
  if (!padHasInk) { status('Dessinez ou importez une signature.'); return; }
  S.signature = trimCanvas(pad);
  try { localStorage.setItem('pdfstudio.signature', S.signature); } catch { /* ignoré */ }
  $('sig-modal').hidden = true;
  setTool('signature');
  status('Cliquez sur la page pour placer la signature.', 6000);
};

function trimCanvas(c) {
  const ctx = c.getContext('2d');
  const { width, height } = c;
  const data = ctx.getImageData(0, 0, width, height).data;
  let x0 = width, y0 = height, x1 = 0, y1 = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (data[(y * width + x) * 4 + 3] > 8) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  if (x1 < x0) return c.toDataURL('image/png');
  const pad = 6;
  x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad);
  x1 = Math.min(width - 1, x1 + pad); y1 = Math.min(height - 1, y1 + pad);
  const out = document.createElement('canvas');
  out.width = x1 - x0 + 1; out.height = y1 - y0 + 1;
  out.getContext('2d').drawImage(c, x0, y0, out.width, out.height, 0, 0, out.width, out.height);
  return out.toDataURL('image/png');
}

async function placeSignature(i, px, py) {
  const img = new Image();
  img.src = S.signature;
  await img.decode();
  const w = 170 * S.scale / 1.25;
  const h = w * img.height / img.width;
  const rect = pdfRectFromView(i, px - w / 2, py - h / 2, px + w / 2, py + h / 2);
  const a = addAnnot(i, { type: 'image', rect, src: S.signature });
  setTool('select');
  selectAnnot(i, a.id);
  status('Signature placée — déplacez-la ou redimensionnez-la avec la poignée.', 5000);
}

// ============================================================
// Formulaires
// ============================================================
function fieldType(f) {
  if (f instanceof PDFTextField) return 'text';
  if (f instanceof PDFCheckBox) return 'checkbox';
  if (f instanceof PDFRadioGroup) return 'radio';
  if (f instanceof PDFDropdown) return 'dropdown';
  if (f instanceof PDFOptionList) return 'list';
  return null;
}

function extractFields() {
  S.fields = [];
  if (!S.lib) return;
  let form;
  try { form = S.lib.getForm(); } catch { return; }
  const pages = S.lib.getPages();
  const refToPage = new Map();
  pages.forEach((p, i) => {
    const annots = p.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
    if (!annots) return;
    for (let k = 0; k < annots.size(); k++) {
      const r = annots.get(k);
      if (r instanceof PDFRef) refToPage.set(r.toString(), i);
    }
  });
  const pageRefs = pages.map(p => p.ref.toString());
  for (const f of form.getFields()) {
    const type = fieldType(f);
    if (!type) continue;
    try {
      const name = f.getName();
      const options = ['radio', 'dropdown', 'list'].includes(type) ? f.getOptions() : [];
      f.acroField.getWidgets().forEach((w, wi) => {
        const ref = S.lib.context.getObjectRef(w.dict);
        let page = ref ? refToPage.get(ref.toString()) : undefined;
        if (page === undefined) {
          const P = w.P();
          if (P) { const k = pageRefs.indexOf(P.toString()); if (k >= 0) page = k; }
        }
        if (page === undefined) return;
        const r = w.getRectangle();
        S.fields.push({
          name, type, page, options,
          rect: [r.x, r.y, r.x + r.width, r.y + r.height],
          onValue: type === 'radio' ? options[wi] : null,
          multiline: type === 'text' ? f.isMultiline() : false,
          maxLen: type === 'text' ? f.getMaxLength() : undefined,
          readOnly: f.isReadOnly(),
        });
      });
      if (!(name in S.formValues)) {
        S.formValues[name] =
          type === 'text' ? (f.getText() || '') :
          type === 'checkbox' ? f.isChecked() :
          type === 'radio' ? (f.getSelected() || '') :
          (f.getSelected()[0] || '');
      }
    } catch (e) { console.warn('Champ ignoré', e); }
  }
}

function drawForms(i) {
  const v = S.views[i];
  if (!v) return;
  v.formDiv.innerHTML = '';
  for (const fd of S.fields) {
    if (fd.page !== i) continue;
    const r = viewRect(i, fd.rect);
    let el;
    const val = S.formValues[fd.name];
    if (fd.type === 'text') {
      el = document.createElement(fd.multiline ? 'textarea' : 'input');
      if (!fd.multiline) el.type = 'text';
      el.value = val ?? '';
      if (fd.maxLen) el.maxLength = fd.maxLen;
      el.style.fontSize = (fd.multiline ? 11 * S.scale : Math.min(r.h * 0.68, 13 * S.scale)) + 'px';
    } else if (fd.type === 'checkbox' || fd.type === 'radio') {
      el = document.createElement('input');
      el.type = fd.type;
      if (fd.type === 'radio') el.name = 'radio_' + fd.name;
      el.checked = fd.type === 'checkbox' ? !!val : val === fd.onValue;
      const side = Math.min(r.w, r.h);
      r.x += (r.w - side) / 2; r.y += (r.h - side) / 2; r.w = r.h = side;
    } else {
      el = document.createElement('select');
      if (fd.type === 'list') el.size = Math.max(2, Math.floor(r.h / (12 * S.scale)));
      el.appendChild(new Option('', ''));
      for (const o of fd.options) el.appendChild(new Option(o, o));
      el.value = val ?? '';
      el.style.fontSize = Math.min(r.h * 0.6, 13 * S.scale) + 'px';
    }
    el.classList.add('form-field');
    el.title = fd.name;
    Object.assign(el.style, { left: r.x + 'px', top: r.y + 'px', width: r.w + 'px', height: r.h + 'px' });
    if (fd.readOnly || S.readOnly) el.disabled = true;
    let before = null;
    el.addEventListener('focus', () => { before = snapshot(); });
    const commit = () => {
      let nv;
      if (fd.type === 'checkbox') nv = el.checked;
      else if (fd.type === 'radio') { if (!el.checked) return; nv = fd.onValue; }
      else nv = el.value;
      if (nv === S.formValues[fd.name]) return;
      pushUndoSnapshot(before || snapshot());
      before = snapshot();
      S.formValues[fd.name] = nv;
      setDirty(true);
      // synchronise les autres widgets du même champ
      new Set(S.fields.filter(f => f.name === fd.name).map(f => f.page)).forEach(p => { if (p !== i) drawForms(p); });
      if (fd.type === 'radio' || fd.type === 'checkbox') drawForms(i);
    };
    el.addEventListener('change', commit);
    el.addEventListener('keydown', (e) => e.stopPropagation());
    v.formDiv.appendChild(el);
  }
}

function applyForms(doc) {
  if (!S.fields.length) return;
  let form;
  try { form = doc.getForm(); } catch { return; }
  let needAppearances = false;
  for (const [name, val] of Object.entries(S.formValues)) {
    let f;
    try { f = form.getField(name); } catch { continue; }
    try {
      if (f instanceof PDFTextField) f.setText(val || undefined);
      else if (f instanceof PDFCheckBox) val ? f.check() : f.uncheck();
      else if (f instanceof PDFRadioGroup) { if (val) f.select(val); else f.clear(); }
      else if (f instanceof PDFDropdown || f instanceof PDFOptionList) { if (val) f.select(val); else f.clear(); }
    } catch (e) {
      // Caractères hors WinAnsi : valeur brute + régénération par le lecteur
      if (f instanceof PDFTextField) {
        f.acroField.setValue(PDFHexString.fromText(val || ''));
        needAppearances = true;
      } else console.warn('Champ', name, e);
    }
  }
  if (needAppearances) form.acroForm.dict.set(PDFName.of('NeedAppearances'), PDFBool.True);
}

// ============================================================
// Export : aplatit les annotations dans une copie du document
// ============================================================
function safeText(font, s) {
  let out = '';
  for (const ch of s) {
    try { font.encodeText(ch); out += ch; } catch { out += '?'; }
  }
  return out;
}

async function buildOutput({ flattenForms = false, pageIndices = null } = {}) {
  const out = await PDFDocument.load(await S.lib.save(), { updateMetadata: false });
  applyForms(out);
  if (flattenForms) { try { out.getForm().flatten(); } catch (e) { console.warn(e); } }
  let font = null;
  const images = new Map();
  const pages = out.getPages();
  for (let i = 0; i < pages.length; i++) {
    const page = pages[i];
    const annots = S.pages[i]?.annots || [];
    if (!annots.length) continue;
    const vp1 = S.proxies[i].getViewport({ scale: 1 });
    const rot = page.getRotation().angle % 360;
    for (const a of annots) {
      const color = a.color ? hexToRgb(a.color) : undefined;
      if (a.type === 'highlight') {
        const [x1, y1, x2, y2] = a.rect;
        page.drawRectangle({ x: x1, y: y1, width: x2 - x1, height: y2 - y1, color, opacity: 0.38, blendMode: BlendMode.Multiply });
      } else if (a.type === 'rect') {
        const [x1, y1, x2, y2] = a.rect;
        page.drawRectangle({ x: x1, y: y1, width: x2 - x1, height: y2 - y1, borderColor: color, borderWidth: a.width });
      } else if (a.type === 'ink') {
        for (let k = 1; k < a.points.length; k++) {
          const [p, q] = [a.points[k - 1], a.points[k]];
          page.drawLine({ start: { x: p[0], y: p[1] }, end: { x: q[0], y: q[1] }, thickness: a.width, color, lineCap: LineCapStyle.Round });
        }
      } else if (a.type === 'text') {
        font = font || await out.embedFont(StandardFonts.Helvetica);
        const [tx, ty] = vp1.convertToViewportPoint(a.x, a.y);
        textLines(a).forEach((line, k) => {
          if (!line) return;
          const [bx, by] = vp1.convertToPdfPoint(tx, ty + (0.9 + 1.2 * k) * a.size);
          page.drawText(safeText(font, line), { x: bx, y: by, size: a.size, font, color, rotate: degrees(rot) });
        });
      } else if (a.type === 'image') {
        let img = images.get(a.src);
        if (!img) {
          const bytes = Uint8Array.from(atob(a.src.split(',')[1]), c => c.charCodeAt(0));
          img = a.src.startsWith('data:image/png') ? await out.embedPng(bytes) : await out.embedJpg(bytes);
          images.set(a.src, img);
        }
        const [x1, y1, x2, y2] = a.rect;
        const W = x2 - x1, H = y2 - y1;
        const opts = {
          0: { x: x1, y: y1, width: W, height: H },
          90: { x: x2, y: y1, width: H, height: W },
          180: { x: x2, y: y2, width: W, height: H },
          270: { x: x1, y: y2, width: H, height: W },
        }[rot] || { x: x1, y: y1, width: W, height: H };
        page.drawImage(img, { ...opts, rotate: degrees(rot) });
      } else if (a.type === 'note') {
        const c = hexToRgb(a.color || '#ffd400');
        const dict = out.context.obj({
          Type: 'Annot', Subtype: 'Text',
          Rect: [a.x, a.y - 20, a.x + 20, a.y],
          Contents: PDFHexString.fromText(a.text || ''),
          T: PDFHexString.fromText('PDF Studio'),
          Name: 'Comment', F: 4, Open: false,
          C: [c.red, c.green, c.blue],
          M: PDFHexString.fromText(new Date().toISOString()),
        });
        page.node.addAnnot(out.context.register(dict));
      }
    }
  }
  if (pageIndices) {
    const ext = await PDFDocument.create();
    const copied = await ext.copyPages(out, pageIndices);
    copied.forEach(p => ext.addPage(p));
    return ext.save();
  }
  return out.save();
}

async function save(saveAs = false) {
  if (!S.pdf) return;
  closeEditors();
  try {
    status('Enregistrement…', 0);
    const bytes = S.readOnly ? S.origBytes : await buildOutput();
    if (api) {
      const res = await api.saveFile({ data: bytes, path: S.readOnly ? null : S.filePath, suggestedName: S.fileName, saveAs: saveAs || S.readOnly });
      if (!res) { status('Enregistrement annulé.'); return; }
      if (!S.readOnly) { S.filePath = res.path; S.fileName = res.name; }
    } else {
      downloadBlob(bytes, S.fileName);
    }
    setDirty(false);
    status('Enregistré ✓');
  } catch (e) {
    console.error(e);
    status('');
    info('Erreur à l’enregistrement', String(e?.message || e));
  }
}

// ============================================================
// Annuler / Rétablir
// ============================================================
function snapshot(bytes = null) {
  return { pages: clone(S.pages), formValues: clone(S.formValues), bytes };
}
function pushUndoSnapshot(snap) {
  S.undo.push(snap);
  if (S.undo.length > 60) S.undo.shift();
  S.redo = [];
  updateUndoButtons();
}
function pushUndo() { pushUndoSnapshot(snapshot()); }
async function pushUndoWithBytes() { pushUndoSnapshot(snapshot(await S.lib.save())); }

async function restore(snap, stackTo) {
  stackTo.push(snapshot(snap.bytes ? await S.lib.save() : null));
  S.pages = snap.pages;
  S.formValues = snap.formValues;
  S.selected = null;
  if (snap.bytes) {
    S.lib = await PDFDocument.load(snap.bytes, { updateMetadata: false });
    await refresh();
  } else {
    S.views.forEach((_, i) => { drawAnnots(i); drawForms(i); });
  }
  setDirty(true);
  updateUndoButtons();
}
async function undo() { closeEditors(); const s = S.undo.pop(); if (s) await restore(s, S.redo); }
async function redo() { closeEditors(); const s = S.redo.pop(); if (s) await restore(s, S.undo); }

function updateUndoButtons() {
  $('btn-undo').disabled = !S.undo.length;
  $('btn-redo').disabled = !S.redo.length;
}

// ============================================================
// Gestion des pages
// ============================================================
function targetPages() {
  const sel = [...S.thumbSel].filter(i => i < S.pages.length).sort((a, b) => a - b);
  return sel.length ? sel : [S.current];
}

async function pageOp(fn, msg) {
  if (!S.lib || S.readOnly) { status('Document en lecture seule.'); return; }
  closeEditors();
  await pushUndoWithBytes();
  try {
    await fn();
    S.selected = null;
    await refresh();
    setDirty(true);
    if (msg) status(msg);
  } catch (e) {
    console.error(e);
    S.undo.pop();
    info('Opération impossible', String(e?.message || e));
  }
}

const rotatePages = (delta) => pageOp(() => {
  for (const i of targetPages()) {
    const p = S.lib.getPage(i);
    p.setRotation(degrees((((p.getRotation().angle + delta) % 360) + 360) % 360));
  }
}, 'Pages pivotées');

async function deletePages() {
  const idx = targetPages();
  if (idx.length >= S.pages.length) { info('Suppression impossible', 'Un document doit garder au moins une page.'); return; }
  await pageOp(() => {
    for (const i of [...idx].sort((a, b) => b - a)) { S.lib.removePage(i); S.pages.splice(i, 1); }
    S.thumbSel = new Set();
    S.current = Math.min(S.current, S.pages.length - 1);
  }, `${idx.length} page(s) supprimée(s)`);
}

async function reorderPages(order) {
  if (order.every((o, k) => o === k)) return;
  await pageOp(() => {
    const pages = S.lib.getPages();
    for (let k = pages.length - 1; k >= 0; k--) S.lib.removePage(k);
    order.forEach((old, k) => S.lib.insertPage(k, pages[old]));
    const meta = S.pages;
    S.pages = order.map(o => meta[o]);
    const moved = new Set([...S.thumbSel].map(o => order.indexOf(o)));
    S.thumbSel = moved;
  }, 'Pages réordonnées');
}

const insertBlank = () => pageOp(() => {
  const at = S.current + 1;
  const ref = S.lib.getPage(S.current);
  const { width, height } = ref.getSize();
  const p = S.lib.insertPage(at, [width, height]);
  p.setRotation(ref.getRotation());
  S.pages.splice(at, 0, { id: uid(), annots: [] });
}, 'Page blanche insérée');

async function insertPdf() {
  if (!S.lib || S.readOnly) { status('Document en lecture seule.'); return; }
  const files = await pickFiles(true);
  if (!files?.length) return;
  const where = await dialogBox({
    title: 'Insérer ' + (files.length > 1 ? `${files.length} PDF` : files[0].name),
    body: 'Où insérer les pages ?',
    buttons: [
      { label: 'Annuler', value: null, cancel: true },
      { label: 'Au début', value: 'start' },
      { label: `Après la page ${S.current + 1}`, value: 'after' },
      { label: 'À la fin', value: 'end', primary: true },
    ],
  });
  if (!where) return;
  await pageOp(async () => {
    let at = where === 'start' ? 0 : where === 'after' ? S.current + 1 : S.lib.getPageCount();
    const inserted = [];
    for (const f of files) {
      const src = await PDFDocument.load(new Uint8Array(f.data), { ignoreEncryption: true });
      if (src.isEncrypted) throw new Error(`${f.name} est protégé et ne peut pas être fusionné.`);
      const copied = await S.lib.copyPages(src, src.getPageIndices());
      for (const p of copied) {
        S.lib.insertPage(at, p);
        S.pages.splice(at, 0, { id: uid(), annots: [] });
        inserted.push(at);
        at++;
      }
    }
    importNotes(inserted);
  }, `${files.length} fichier(s) inséré(s)`);
}

async function extractPages() {
  if (!S.pdf) return;
  if (S.readOnly) { status('Document en lecture seule.'); return; }
  closeEditors();
  const idx = targetPages();
  const bytes = await buildOutput({ flattenForms: true, pageIndices: idx });
  const name = `${baseName()}_p${idx.length === 1 ? idx[0] + 1 : `${idx[0] + 1}-${idx[idx.length - 1] + 1}`}.pdf`;
  if (api) {
    const res = await api.saveFile({ data: bytes, suggestedName: name, saveAs: true });
    if (res) status(`Extrait : ${res.name}`);
  } else downloadBlob(bytes, name);
}

async function splitPages() {
  if (!S.pdf) return;
  if (S.readOnly) { status('Document en lecture seule.'); return; }
  closeEditors();
  status('Division en cours…', 0);
  const full = await PDFDocument.load(await buildOutput({ flattenForms: true }));
  const files = [];
  const digits = String(full.getPageCount()).length;
  for (let i = 0; i < full.getPageCount(); i++) {
    const d = await PDFDocument.create();
    const [p] = await d.copyPages(full, [i]);
    d.addPage(p);
    files.push({ name: `${baseName()}_page${String(i + 1).padStart(digits, '0')}.pdf`, data: await d.save() });
  }
  if (api) {
    const dir = await api.saveMany(files);
    status(dir ? `${files.length} fichiers créés` : 'Annulé');
  } else {
    files.forEach((f, k) => setTimeout(() => downloadBlob(f.data, f.name), k * 250));
    status(`${files.length} fichiers téléchargés`);
  }
}

// ============================================================
// Reconnaissance de texte (OCR)
// ============================================================
const OCR_DPI = 200;
const OCR_MAX_SIDE = 4000; // px

async function pageHasImage(i) {
  const { OPS } = pdfjsLib;
  const imageOps = new Set([OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintImageMaskXObject, OPS.paintImageXObjectRepeat]);
  const ops = await S.proxies[i].getOperatorList();
  return ops.fnArray.some(fn => imageOps.has(fn));
}

// Zones (repère de vp) déjà couvertes par du vrai texte
function textBoxes(tc, vp) {
  return tc.items.filter(it => it.str?.trim()).map(({ transform: [a, b, c, d, e, f], width }) => {
    const la = Math.hypot(a, b) || 1;
    const ux = (a / la) * width, uy = (b / la) * width;
    const pts = [[e, f], [e + ux, f + uy], [e + c, f + d], [e + ux + c, f + uy + d]].map(p => vp.convertToViewportPoint(p[0], p[1]));
    const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
    return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
  });
}

// Image d'une page pour l'OCR ; null si elle n'a rien à reconnaître
async function ocrImage(i) {
  const page = S.proxies[i];
  const tc = await getText(i);
  const hasText = tc.items.some(it => it.str?.trim());
  if (hasText && !(await pageHasImage(i))) return null;

  const base = page.getViewport({ scale: 1 });
  const scale = Math.min(OCR_DPI / 72, OCR_MAX_SIDE / Math.max(base.width, base.height));
  const vp = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(vp.width);
  canvas.height = Math.floor(vp.height);
  await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
  const image = canvasToBmp(canvas);
  canvas.width = canvas.height = 0;
  return { image, known: textBoxes(tc, vp), vp };
}

// Reconnaît une page ; renvoie { lines, vp }, sans le texte que le PDF contient déjà
async function ocrPage({ image, known, vp }, pages) {
  const isKnown = ({ x, y, w, h }) => known.some((k) => {
    const ox = Math.min(x + w, k.x1) - Math.max(x, k.x0);
    const cy = y + h / 2;
    return cy >= k.y0 && cy <= k.y1 && ox > 0.5 * Math.min(w, k.x1 - k.x0);
  });
  const lines = (await api.ocrPage({ image, pages }))
    .map(line => line.filter(seg => !isKnown(seg)))
    .filter(line => line.length);
  return { lines, vp };
}

// Équivalents des symboles absents de la police standard
const OCR_SYMBOLS = { '●': '•', '∙': '•', '−': '-', '→': '->', '←': '<-', '≤': '<=', '≥': '>=', '≠': '!=' };

// Écrit les lignes reconnues en texte invisible, calé sur l'image
function writeTextLayer(page, font, { lines, vp }) {
  const L = window.PDFLib;
  const key = page.node.newFontDictionary('OCR', font.ref);
  const ops = [L.pushGraphicsState(), L.beginText(), L.setTextRenderingMode(L.TextRenderingMode.Invisible)];
  for (const line of lines) {
    // Même taille et même ligne de base pour toute la ligne : la sélection reste continue
    const h = line.reduce((m, s) => m + s.h, 0) / line.length;
    const mid = line.reduce((m, s) => m + s.y + s.h / 2, 0) / line.length;
    const size = (h * 0.8) / vp.scale;
    const base = mid + h * 0.27;
    ops.push(L.setFontAndSize(key, size));
    for (const [k, s] of line.entries()) {
      const raw = s.text.replace(/[●∙−→←≤≥≠]/g, c => OCR_SYMBOLS[c]);
      const text = safeText(font, raw);
      const natural = font.widthOfTextAtSize(text, size);
      if (!(natural > 0 && s.w > 0)) continue;
      const [x, y] = vp.convertToPdfPoint(s.x, base);
      const [ex, ey] = vp.convertToPdfPoint(s.x + s.w, base);
      const len = Math.hypot(ex - x, ey - y);
      const cos = (ex - x) / len, sin = (ey - y) / len; // suit la rotation de la page
      ops.push(L.setCharacterSqueeze((len / natural) * 100), L.setTextMatrix(cos, sin, -sin, cos, x, y), L.showText(font.encodeText(k < line.length - 1 ? text + ' ' : text)));
    }
  }
  ops.push(L.endText(), L.popGraphicsState());
  page.pushOperators(...ops);
}

async function choosePages(title, body) {
  const all = S.pages.map((_, i) => i);
  if (all.length === 1) return all;
  const sel = targetPages();
  const r = await dialogBox({
    title,
    body,
    buttons: [
      { label: 'Annuler', value: null, cancel: true },
      { label: sel.length > 1 ? `${sel.length} pages sélectionnées` : `Page ${sel[0] + 1}`, value: 'sel' },
      { label: `Tout le document (${all.length} pages)`, value: 'all', primary: true },
    ],
  });
  return r === 'all' ? all : r === 'sel' ? sel : null;
}

// Lance le moteur pendant que l'utilisateur lit la fenêtre de choix
async function warmUpOcr(i) {
  try {
    const page = await ocrImage(i);
    if (page) await api.ocrWarmUp({ image: page.image });
  } catch (e) { console.warn(e); }
}

// Ajoute le texte reconnu au document ; renvoie le nombre de mots, 0 en cas d'échec ou d'annulation
async function recognizePages(targets) {
  const results = new Map();
  const { cancelled, error } = await withProgress('Reconnaissance du texte…', async ({ progress, isCancelled }) => {
    let next = ocrImage(targets[0]);
    for (const [k, i] of targets.entries()) {
      progress(`Page ${i + 1} (${k + 1} sur ${targets.length})`);
      const page = await next;
      if (isCancelled()) break;
      // Prépare la page suivante pendant la lecture de celle-ci
      if (k + 1 < targets.length) {
        next = ocrImage(targets[k + 1]);
        next.catch(() => {}); // l'erreur est traitée au tour suivant
      }
      const r = page && await ocrPage(page, targets.length);
      if (r?.lines.length) results.set(i, r);
    }
  }, () => api.ocrCancel());

  if (cancelled) { status('Reconnaissance annulée.'); return 0; }
  if (error) { info('La reconnaissance a échoué', String(error?.message || error)); return 0; }
  if (!results.size) { info('Aucun texte ajouté', 'Aucun nouveau texte n’a été trouvé dans les images de ces pages.'); return 0; }

  let done = false;
  await pageOp(async () => {
    const font = await S.lib.embedFont(StandardFonts.Helvetica);
    for (const [i, r] of results) writeTextLayer(S.lib.getPage(i), font, r);
    done = true;
  });
  if (!done) return 0;
  return [...results.values()].reduce((n, r) => n + r.lines.flat().reduce((m, seg) => m + seg.text.split(/\s+/).length, 0), 0);
}

async function runOcr() {
  if (!$('dlg').hidden) return;
  if (!api) { info('OCR indisponible', 'La reconnaissance de texte fonctionne uniquement dans l’application de bureau.'); return; }
  if (S.readOnly || !S.lib) { status('Document en lecture seule.'); return; }
  closeEditors();
  if (S.pages.length > 2) warmUpOcr(S.current);
  const targets = await choosePages('Reconnaître le texte (OCR)', 'Le texte contenu dans les images deviendra sélectionnable, copiable et cherchable. L’apparence des pages ne change pas.\n\nSi une page est affichée de travers, pivotez-la d’abord.');
  if (!targets) return;
  const words = await recognizePages(targets);
  if (!words) return;

  const next = await dialogBox({
    title: 'Texte reconnu',
    body: `${words} mots reconnus. Vous pouvez maintenant les sélectionner, les copier et les rechercher.\n\nRelisez les passages importants : l’OCR peut confondre certains caractères (0 et O, 1 et l). Enregistrez le PDF pour conserver le texte.`,
    buttons: [
      { label: 'Convertir…', value: 'convert' },
      { label: 'Fermer', value: null, cancel: true, primary: true },
    ],
  });
  if (next === 'convert') await convert();
}

// ============================================================
// Conversion vers d'autres formats
// ============================================================
const FORMATS = {
  docx: { label: 'Word', ext: 'docx', filter: 'Document Word' },
  png: { label: 'PNG', ext: 'png', filter: 'Image PNG' },
  jpeg: { label: 'JPEG', ext: 'jpg', filter: 'Image JPEG' },
  html: { label: 'Page web', ext: 'html', filter: 'Page web' },
  txt: { label: 'Texte', ext: 'txt', filter: 'Texte' },
};

// Document tel qu'il serait enregistré, annotations et champs remplis compris
async function openOutput() {
  const data = S.readOnly ? S.origBytes.slice() : await buildOutput({ flattenForms: true });
  return pdfjsLib.getDocument({ data, isEvalSupported: false, password: S.password }).promise;
}

// Pages sans texte : propose l'OCR. Renvoie false si l'utilisateur annule.
async function offerOcr() {
  if (S.readOnly || !api) return true;
  const empty = [];
  for (let i = 0; i < S.proxies.length; i++) {
    if ((await getText(i)).items.some(it => it.str?.trim())) continue;
    if ((await S.proxies[i].getOperatorList()).fnArray.length) empty.push(i); // ignore les pages blanches
  }
  if (!empty.length) return true;
  if (empty.length > 2) warmUpOcr(empty[0]);
  const r = await dialogBox({
    title: 'Ce PDF contient des pages sans texte',
    body: `${empty.length} page(s) sur ${S.pages.length} ne contiennent que des images ou des dessins de lettres. Pour obtenir du texte modifiable, il faut d’abord le reconnaître (environ 2 secondes par page).\n\nSinon, ces pages seront converties en images, ou laissées vides en format texte.`,
    buttons: [
      { label: 'Annuler', value: null, cancel: true },
      { label: 'Continuer sans', value: 'skip' },
      { label: 'Reconnaître le texte', value: 'ocr', primary: true },
    ],
  });
  if (r === 'ocr') return (await recognizePages(empty)) > 0;
  return r === 'skip';
}

async function convertTo(format, targets, { progress, isCancelled }) {
  const { ext } = FORMATS[format];
  const hooks = { onProgress: progress, isCancelled };
  const pdf = await openOutput();
  try {
    if (targets) {
      const files = [];
      const digits = String(pdf.numPages).length;
      for (const [k, i] of targets.entries()) {
        if (isCancelled()) return null;
        progress(`Page ${i + 1} (${k + 1} sur ${targets.length})`);
        const page = await pdf.getPage(i + 1);
        files.push({ name: `${baseName()}_page${String(i + 1).padStart(digits, '0')}.${ext}`, data: await pageToImage(page, format) });
        page.cleanup();
      }
      return files;
    }
    let data;
    if (format === 'docx') data = await toDocx(pdf, hooks);
    else if (format === 'html') data = await toHtml(pdf, baseName(), hooks);
    else {
      const texts = [];
      for (let i = 1; i <= pdf.numPages && !isCancelled(); i++) texts.push(await pageText(await pdf.getPage(i)));
      if (!texts.some(t => t.trim())) throw new Error('Ce document ne contient pas de texte.');
      data = texts.join('\n\n').replace(/\n/g, '\r\n') + '\r\n';
    }
    if (typeof data === 'string') data = new TextEncoder().encode(data);
    return [{ name: `${baseName()}.${ext}`, data }];
  } finally { pdf.destroy(); }
}

async function convert(format = null) {
  if (!$('dlg').hidden) return;
  closeEditors();
  format = format || await dialogBox({
    title: 'Convertir le PDF',
    body: 'Word : texte modifiable, avec titres, listes et images. La mise en page est reconstituée et peut différer un peu.\nPNG ou JPEG : une image par page.\nPage web ou texte : le contenu, sans la mise en page exacte.',
    buttons: [
      { label: 'Annuler', value: null, cancel: true },
      ...Object.entries(FORMATS).map(([value, f]) => ({ label: f.label, value, primary: value === 'docx' })),
    ],
  });
  if (!format) return;
  let targets = null;
  if (format === 'png' || format === 'jpeg') {
    targets = await choosePages('Convertir en images', 'Quelles pages convertir ?');
    if (!targets) return;
  } else if (!(await offerOcr())) return;

  const { cancelled, error, value: files } = await withProgress('Conversion…', (ctx) => convertTo(format, targets, ctx));
  if (cancelled) { status('Conversion annulée.'); return; }
  if (error) { info('La conversion a échoué', String(error?.message || error)); return; }

  try {
    if (!api) {
      files.forEach((f, k) => setTimeout(() => downloadBlob(f.data, f.name), k * 250));
    } else if (files.length > 1) {
      const dir = await api.saveMany(files);
      status(dir ? `${files.length} images créées` : 'Conversion non enregistrée.');
    } else {
      const { ext, filter } = FORMATS[format];
      const saved = await api.saveExport({ data: files[0].data, suggestedName: files[0].name, filter, ext });
      status(saved ? `Converti : ${saved}` : 'Conversion non enregistrée.');
    }
  } catch (e) { info('Erreur à l’enregistrement', String(e?.message || e)); }
}

// ============================================================
// Compression
// ============================================================
function formatSize(n) {
  const [v, unit] = n < 1e6 ? [n / 1e3, 'Ko'] : [n / 1e6, 'Mo'];
  return `${v.toLocaleString('fr-FR', { maximumFractionDigits: v < 10 ? 1 : 0 })} ${unit}`;
}

// Crée une copie allégée ; le document ouvert n'est pas modifié
async function compress() {
  if (!$('dlg').hidden) return;
  if (S.readOnly || !S.lib) { status('Document en lecture seule.'); return; }
  closeEditors();
  const level = await dialogBox({
    title: 'Compresser le PDF',
    body: 'Crée une copie plus légère en allégeant les images et les tracés. Le texte reste net et sélectionnable, et le document ouvert n’est pas modifié.\n\nLégère : différence à peine visible, bien pour imprimer.\nMoyenne : bien pour l’écran et les e-mails.\nForte : fichier le plus petit, images moins nettes.',
    buttons: [
      { label: 'Annuler', value: null, cancel: true },
      { label: 'Légère', value: 'light' },
      { label: 'Moyenne', value: 'medium', primary: true },
      { label: 'Forte', value: 'strong' },
    ],
  });
  if (!level) return;

  const { cancelled, error, value } = await withProgress('Compression…', async ({ progress, isCancelled }) => {
    const current = await buildOutput();
    // Fichier intact : on compare à sa taille sur le disque
    const before = S.dirty || S.undo.length ? current.length : S.origBytes.length;
    return { before, bytes: await compressPdf(current, LEVELS[level], { onProgress: progress, isCancelled }) };
  });
  if (cancelled) { status('Compression annulée.'); return; }
  if (error) { info('La compression a échoué', String(error?.message || error)); return; }
  const { before, bytes } = value;
  const gain = Math.round((1 - bytes.length / before) * 100);
  if (gain < 1) {
    info('Rien à gagner', `Ce PDF (${formatSize(before)}) est déjà compact à ce niveau de compression.`);
    return;
  }
  const next = await dialogBox({
    title: `${gain} % plus léger`,
    body: `${formatSize(before)} → ${formatSize(bytes.length)}`,
    buttons: [
      { label: 'Annuler', value: null, cancel: true },
      { label: 'Changer de niveau', value: 'again' },
      { label: 'Enregistrer la copie…', value: 'save', primary: true },
    ],
  });
  if (next === 'again') { await compress(); return; }
  if (next !== 'save') return;
  const name = `${baseName()}_compresse.pdf`;
  if (!api) { downloadBlob(bytes, name); return; }
  try {
    const res = await api.saveFile({ data: bytes, suggestedName: name, saveAs: true });
    if (res) status(`Copie compressée enregistrée : ${res.name}`);
  } catch (e) { info('Erreur à l’enregistrement', String(e?.message || e)); }
}

// ============================================================
// Miniatures
// ============================================================
async function buildThumbs() {
  const wrap = $('thumbs');
  wrap.innerHTML = '';
  const gen = S.gen;
  const items = S.proxies.map((page, i) => {
    const t = document.createElement('div');
    t.className = 'thumb';
    t.draggable = !S.readOnly;
    t.dataset.index = i;
    const vp = page.getViewport({ scale: 1 });
    const k = 140 / Math.max(vp.width, vp.height * 0.75);
    const c = document.createElement('canvas');
    c.style.width = Math.round(vp.width * k) + 'px';
    c.style.height = Math.round(vp.height * k) + 'px';
    const n = document.createElement('div');
    n.className = 'num';
    n.textContent = i + 1;
    t.append(c, n);
    wrap.appendChild(t);
    attachThumbEvents(t, i);
    return { t, c, k };
  });
  updateThumbSel();
  updatePageIndicator();
  for (let i = 0; i < items.length; i++) {
    if (gen !== S.gen) return;
    const { c, k } = items[i];
    const vp = S.proxies[i].getViewport({ scale: k * 1.5 });
    c.width = vp.width; c.height = vp.height;
    try {
      await S.proxies[i].render({ canvasContext: c.getContext('2d'), viewport: vp, annotationMode: pdfjsLib.AnnotationMode.ENABLE_FORMS }).promise;
    } catch { /* annulé */ }
  }
}

function updateThumbSel() {
  document.querySelectorAll('.thumb').forEach((t, i) => t.classList.toggle('selected', S.thumbSel.has(i)));
}

let dragPages = null;
function attachThumbEvents(t, i) {
  t.addEventListener('click', (e) => {
    if (e.shiftKey) {
      const [a, b] = [Math.min(S.thumbAnchor, i), Math.max(S.thumbAnchor, i)];
      S.thumbSel = new Set(Array.from({ length: b - a + 1 }, (_, k) => a + k));
    } else if (e.ctrlKey || e.metaKey) {
      S.thumbSel.has(i) ? S.thumbSel.delete(i) : S.thumbSel.add(i);
      S.thumbAnchor = i;
    } else {
      S.thumbSel = new Set([i]);
      S.thumbAnchor = i;
      goToPage(i);
    }
    updateThumbSel();
  });
  t.addEventListener('dragstart', (e) => {
    if (!S.thumbSel.has(i)) { S.thumbSel = new Set([i]); updateThumbSel(); }
    dragPages = [...S.thumbSel].sort((a, b) => a - b);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', 'pages');
  });
  t.addEventListener('dragover', (e) => {
    if (!dragPages) return;
    e.preventDefault();
    const r = t.getBoundingClientRect();
    const before = e.clientY < r.top + r.height / 2;
    t.classList.toggle('drop-before', before);
    t.classList.toggle('drop-after', !before);
  });
  t.addEventListener('dragleave', () => t.classList.remove('drop-before', 'drop-after'));
  t.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const before = t.classList.contains('drop-before');
    t.classList.remove('drop-before', 'drop-after');
    if (!dragPages) return;
    const moving = dragPages;
    dragPages = null;
    const n = S.pages.length;
    const rest = Array.from({ length: n }, (_, k) => k).filter(k => !moving.includes(k));
    let target = before ? i : i + 1;
    let pos = rest.filter(k => k < target).length;
    const order = [...rest.slice(0, pos), ...moving, ...rest.slice(pos)];
    reorderPages(order);
  });
  t.addEventListener('dragend', () => { dragPages = null; });
}

// ============================================================
// Recherche
// ============================================================
const norm = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

async function runSearch(q, jump = true) {
  S.search = { query: q, hits: [], idx: -1 };
  if (!q || !S.pdf) { S.views.forEach((_, i) => applySearchHighlights(i)); $('search-count').textContent = ''; return; }
  const nq = norm(q);
  status('Recherche…', 0);
  for (let i = 0; i < S.proxies.length; i++) {
    const tc = await getText(i);
    tc.items.forEach((it, k) => { if (it.str && norm(it.str).includes(nq)) S.search.hits.push({ page: i, item: k }); });
  }
  status(S.search.hits.length ? '' : 'Aucun résultat', 2500);
  S.views.forEach((_, i) => applySearchHighlights(i));
  if (S.search.hits.length && jump) {
    const first = S.search.hits.findIndex(h => h.page >= S.current);
    await gotoHit(first >= 0 ? first : 0);
  } else updateSearchCount();
}

function updateSearchCount() {
  const { hits, idx } = S.search;
  $('search-count').textContent = S.search.query ? `${hits.length ? idx + 1 : 0}/${hits.length}` : '';
}

function applySearchHighlights(i) {
  const v = S.views[i];
  if (!v?.textLayer) return;
  const divs = v.textLayer.textDivs;
  divs.forEach(d => d.classList.remove('hit', 'current'));
  const cur = S.search.hits[S.search.idx];
  for (const h of S.search.hits) {
    if (h.page !== i || !divs[h.item]) continue;
    divs[h.item].classList.add('hit');
    if (h === cur) divs[h.item].classList.add('current');
  }
}

async function gotoHit(k) {
  const hits = S.search.hits;
  if (!hits.length) return;
  const prev = hits[S.search.idx];
  S.search.idx = (k + hits.length) % hits.length;
  const h = hits[S.search.idx];
  if (prev && prev.page !== h.page) applySearchHighlights(prev.page);
  goToPage(h.page);
  await renderPage(h.page);
  applySearchHighlights(h.page);
  S.views[h.page].textLayer?.textDivs[h.item]?.scrollIntoView({ block: 'center' });
  updateSearchCount();
}

$('search-input').addEventListener('keydown', async (e) => {
  e.stopPropagation();
  if (e.key === 'Enter') {
    const q = e.target.value.trim();
    if (q !== S.search.query) await runSearch(q);
    else await gotoHit(S.search.idx + (e.shiftKey ? -1 : 1));
  } else if (e.key === 'Escape') {
    e.target.value = '';
    runSearch('');
    e.target.blur();
  }
});
$('search-input').addEventListener('search', (e) => { if (!e.target.value) runSearch(''); });

// ============================================================
// Outils
// ============================================================
function setTool(tool) {
  if (S.readOnly && EDIT_TOOLS.concat('eraser').includes(tool)) return;
  closeEditors();
  if (tool === 'signature' && !S.signature) { openSignatureModal(); return; }
  S.tool = tool;
  document.querySelectorAll('[data-tool]').forEach(b => b.classList.toggle('active', b.dataset.tool === tool));
  if (tool !== 'select' && S.selected) selectAnnot(null, null);
  applyToolClass();
  updateToolOpts();
  if (tool === 'signature') status('Cliquez pour placer la signature · recliquez sur l’outil pour la refaire.', 6000);
}

function applyToolClass() {
  viewer.className = 'tool-' + S.tool;
  const drawing = EDIT_TOOLS.includes(S.tool);
  S.views.forEach(v => v.svg.classList.toggle('drawing', drawing));
}

function updateToolOpts() {
  const t = S.tool;
  const sel = S.selected ? findAnnot(S.selected.page, S.selected.id) : null;
  $('opt-color').value = sel?.color || S.toolColors[t] || '#ffd400';
  $('opt-width-wrap').style.display = ['ink', 'rect'].includes(t) || sel?.width ? '' : 'none';
  $('opt-size-wrap').style.display = t === 'text' || sel?.type === 'text' ? '' : 'none';
  if (S.toolWidths[t]) $('opt-width').value = S.toolWidths[t];
  $('opt-size').value = sel?.type === 'text' ? sel.size : S.fontSize;
}

function editSelected(fn) {
  if (!S.selected) return false;
  const a = findAnnot(S.selected.page, S.selected.id);
  if (!a) return false;
  pushUndo();
  fn(a);
  drawAnnots(S.selected.page);
  setDirty(true);
  return true;
}

$('opt-color').addEventListener('change', (e) => {
  const c = e.target.value;
  if (!editSelected(a => { if (a.color) a.color = c; })) S.toolColors[S.tool] = c;
});
$('opt-width').addEventListener('change', (e) => {
  const w = +e.target.value;
  if (!editSelected(a => { if (a.width) a.width = w; })) if (S.toolWidths[S.tool]) S.toolWidths[S.tool] = w;
});
$('opt-size').addEventListener('change', (e) => {
  const s = Math.max(6, Math.min(96, +e.target.value || 14));
  if (!editSelected(a => { if (a.type === 'text') a.size = s; })) S.fontSize = s;
});

document.querySelectorAll('[data-tool]').forEach(b => b.addEventListener('click', () => {
  if (b.dataset.tool === 'signature' && S.tool === 'signature') { openSignatureModal(); return; }
  setTool(b.dataset.tool);
}));

// Outil main : défilement par glisser
let pan = null;
viewer.addEventListener('pointerdown', (e) => {
  if (!(S.tool === 'hand' || spaceDown) || e.button !== 0) return;
  pan = { x: e.clientX, y: e.clientY, l: viewer.scrollLeft, t: viewer.scrollTop };
  viewer.classList.add('panning');
  viewer.setPointerCapture(e.pointerId);
  e.preventDefault();
});
viewer.addEventListener('pointerdown', (e) => {
  if (S.tool === 'select' && S.selected && !e.target.closest('.annot, [data-handle]')) selectAnnot(null, null);
}, true);
viewer.addEventListener('pointermove', (e) => {
  if (!pan) return;
  viewer.scrollLeft = pan.l - (e.clientX - pan.x);
  viewer.scrollTop = pan.t - (e.clientY - pan.y);
});
viewer.addEventListener('pointerup', () => { pan = null; viewer.classList.remove('panning'); });

// ============================================================
// Actions & raccourcis
// ============================================================
const actions = {
  open: openDialog,
  save: () => save(false),
  saveAs: () => save(true),
  undo, redo,
  zoomIn: () => zoomBy(1.2),
  zoomOut: () => zoomBy(1 / 1.2),
  fitWidth: () => setScale(computeFitScale('fitWidth'), 'fitWidth'),
  fitPage: () => setScale(computeFitScale('fitPage'), 'fitPage'),
  toggleSidebar: () => { $('sidebar').classList.toggle('hidden'); window.dispatchEvent(new Event('resize')); },
  find: () => { $('search-input').focus(); $('search-input').select(); },
  findNext: () => gotoHit(S.search.idx + 1),
  findPrev: () => gotoHit(S.search.idx - 1),
  rotateLeft: () => rotatePages(-90),
  rotateRight: () => rotatePages(90),
  deletePages, insertBlank, insertPdf,
  extract: extractPages,
  split: splitPages,
  ocr: runOcr,
  compress,
  convert: () => convert(),
  toDocx: () => convert('docx'),
  toPng: () => convert('png'),
  toJpeg: () => convert('jpeg'),
  toHtml: () => convert('html'),
  toText: () => convert('txt'),
};

function doAction(name) {
  if (S.busy) return;
  const needsDoc = name !== 'open';
  if (needsDoc && !S.pdf) return;
  actions[name]?.();
}

document.querySelectorAll('[data-action]').forEach(b => b.addEventListener('click', () => doAction(b.dataset.action)));

$('page-input').addEventListener('keydown', (e) => {
  e.stopPropagation();
  if (e.key !== 'Enter') return;
  const n = parseInt(e.target.value, 10);
  if (n >= 1 && n <= S.pages.length) goToPage(n - 1);
  else e.target.value = S.current + 1;
  e.target.blur();
});

const isTyping = () => {
  const el = document.activeElement;
  return el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
};

let spaceDown = false;
const MENU_KEYS = new Set(['o', 's', 'z', 'y', 'f', '=', '+', '-', '0', '9']);

document.addEventListener('keydown', (e) => {
  if (!$('dlg').hidden || !$('sig-modal').hidden) {
    if (e.key === 'Escape' && !$('sig-modal').hidden) $('sig-modal').hidden = true;
    return;
  }
  if (isTyping()) return;
  const mod = e.ctrlKey || e.metaKey;
  const k = e.key.toLowerCase();
  if (mod) {
    if (api && MENU_KEYS.has(k)) return; // géré par le menu Electron
    const map = { o: 'open', s: e.shiftKey ? 'saveAs' : 'save', z: e.shiftKey ? 'redo' : 'undo', y: 'redo', f: 'find', '=': 'zoomIn', '+': 'zoomIn', '-': 'zoomOut', '0': 'fitWidth', '9': 'fitPage' };
    if (map[k]) { e.preventDefault(); doAction(map[k]); }
    return;
  }
  if (e.key === 'F4' && !api) { doAction('toggleSidebar'); return; }
  if (!S.pdf) return;
  if (e.key === ' ' && !spaceDown) { spaceDown = true; viewer.classList.add('tool-hand'); e.preventDefault(); return; }
  if ((e.key === 'Delete' || e.key === 'Backspace') && S.selected) { e.preventDefault(); deleteAnnot(S.selected.page, S.selected.id); return; }
  if (e.key === 'Escape') { if (S.selected) selectAnnot(null, null); setTool('select'); return; }
  const tools = { v: 'select', h: 'highlight', d: 'ink', r: 'rect', t: 'text', n: 'note', s: 'signature', e: 'eraser' };
  if (tools[k]) { setTool(tools[k]); return; }
  if (e.key === 'PageDown' || (e.key === 'ArrowRight' && !S.selected)) { e.preventDefault(); goToPage(Math.min(S.current + 1, S.pages.length - 1)); }
  if (e.key === 'PageUp' || (e.key === 'ArrowLeft' && !S.selected)) { e.preventDefault(); goToPage(Math.max(S.current - 1, 0)); }
  if (e.key === 'Home') goToPage(0);
  if (e.key === 'End') goToPage(S.pages.length - 1);
});
document.addEventListener('keyup', (e) => {
  if (e.key === ' ') { spaceDown = false; pan = null; applyToolClass(); }
});

// Dépôt de fichiers
let dragDepth = 0;
const isFileDrag = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
document.addEventListener('dragenter', (e) => { if (isFileDrag(e)) { dragDepth++; $('drop-overlay').classList.add('show'); } });
document.addEventListener('dragleave', (e) => { if (isFileDrag(e) && --dragDepth <= 0) { dragDepth = 0; $('drop-overlay').classList.remove('show'); } });
document.addEventListener('dragover', (e) => { if (isFileDrag(e)) e.preventDefault(); });
document.addEventListener('drop', async (e) => {
  if (!isFileDrag(e)) return;
  e.preventDefault();
  dragDepth = 0;
  $('drop-overlay').classList.remove('show');
  const f = [...e.dataTransfer.files].find(f => /\.pdf$/i.test(f.name) || f.type === 'application/pdf');
  if (f) await openDocument(new Uint8Array(await f.arrayBuffer()), f.name, null);
});

// Electron
if (api) {
  api.onMenu((action) => {
    if ((action === 'undo' || action === 'redo') && isTyping()) { document.execCommand(action); return; }
    doAction(action);
  });
  api.onOpenFile((f) => openDocument(f.data, f.name, f.path));
} else {
  window.addEventListener('beforeunload', (e) => { if (S.dirty) { e.preventDefault(); e.returnValue = ''; } });
}

// ============================================================
// État de l'interface
// ============================================================
function updateUI() {
  const has = !!S.pdf;
  $('empty').classList.toggle('hidden', has);
  document.querySelectorAll('.needs-doc button, button.needs-doc').forEach(b => (b.disabled = !has));
  document.querySelectorAll('.needs-edit').forEach(b => (b.disabled = !has || S.readOnly));
  document.querySelectorAll('.side-tools button:not(.needs-edit)').forEach(b => (b.disabled = !has || S.readOnly));
  $('page-input').disabled = !has;
  $('zoom-select').disabled = !has;
  $('search-input').disabled = !has;
  if (!has) viewer.innerHTML = '';
  updatePageIndicator();
  updateZoomSelect();
  updateUndoButtons();
  updateToolOpts();
}

updateUI();
setDirty(false);

// Accès pour le débogage / les tests
window.__pdfStudio = { S, openDocument, buildOutput, actions, setTool };
