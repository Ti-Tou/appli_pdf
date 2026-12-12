// PDF Studio — conversion vers Word, page web, texte et images.
// Un PDF ne connaît que des bouts de texte posés à des coordonnées : on reconstitue
// les lignes, puis les paragraphes, les titres et les listes.
import * as pdfjsLib from '../node_modules/pdfjs-dist/build/pdf.mjs';
import { encodeCanvas } from './canvas.js';
import { forEachImage } from './compress.js';

const IMAGE_DPI = 200;
const JPEG_QUALITY = 0.92;
const PICTURE_SCALE = 2.5; // résolution des images placées dans Word / HTML (× 72 ppp)

// Caractères interdits en XML, que certains PDF contiennent
const clean = (s) => s.toWellFormed().replace(/[\0-\x08\x0b\x0c\x0e-\x1f￾￿]/g, '');

// ---------- Rendu ----------
async function renderPage(page, scale) {
  const base = page.getViewport({ scale: 1 });
  const vp = page.getViewport({ scale: Math.min(scale, 8000 / Math.max(base.width, base.height)) });
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(vp.width));
  canvas.height = Math.max(1, Math.round(vp.height));
  await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
  return canvas;
}

const canvasBytes = (canvas, type) => encodeCanvas(canvas, `image/${type}`, JPEG_QUALITY);

export async function pageToImage(page, type) {
  return canvasBytes(await renderPage(page, IMAGE_DPI / 72), type);
}

// ---------- Lignes ----------
const FONTS = [
  [/courier|mono|consol|menlo|code|typewriter|cmtt/i, 'Courier New'],
  [/calibri/i, 'Calibri'], [/cambria/i, 'Cambria'], [/georgia/i, 'Georgia'], [/verdana/i, 'Verdana'],
  [/tahoma/i, 'Tahoma'], [/trebuchet/i, 'Trebuchet MS'], [/garamond/i, 'Garamond'], [/segoe/i, 'Segoe UI'],
  [/arial|helvetica|sans/i, 'Arial'],
  [/times|serif|roman|^cm(r|b|ti|sl)|palatino|bookman/i, 'Times New Roman'],
];

function fontInfo(page, fontName, styles) {
  const obj = page.commonObjs.has(fontName) ? page.commonObjs.get(fontName) : null;
  const name = (obj?.name || '').replace(/^[A-Z]{6}\+/, '');
  const generic = styles[fontName]?.fontFamily || '';
  return {
    family: FONTS.find(([re]) => re.test(name))?.[1]
      || (generic === 'monospace' ? 'Courier New' : generic === 'serif' ? 'Times New Roman' : 'Arial'),
    bold: !!(obj?.bold || obj?.black) || /bold|black|heavy|demi|^cmb/i.test(name),
    italic: !!obj?.italic || /italic|oblique|^cmti/i.test(name),
  };
}

// Polices du texte invisible, c'est-à-dire posé par un OCR sur une image
function ocrFonts({ fnArray, argsArray }) {
  const { OPS } = pdfjsLib;
  const found = new Set();
  let mode = 0, font = null;
  for (const [k, fn] of fnArray.entries()) {
    if (fn === OPS.setTextRenderingMode) mode = argsArray[k][0];
    else if (fn === OPS.setFont) [font] = argsArray[k];
    else if (fn === OPS.restore) mode = 0;
    else if (fn === OPS.showText && mode === 3) found.add(font);
  }
  return found;
}

const measure = document.createElement('canvas').getContext('2d');
measure.font = '100px Arial, Helvetica, sans-serif';

// Lignes de texte d'une page, de haut en bas ; chacune est faite de morceaux de style uniforme
async function readLines(page) {
  const vp = page.getViewport({ scale: 1 });
  const invisible = ocrFonts(await page.getOperatorList()); // charge aussi les polices (gras, italique)
  const { items, styles } = await page.getTextContent();
  const fonts = new Map();
  const lines = [];
  let line = null;
  for (const it of items) {
    const str = clean(it.str || '');
    if (!str.trim()) {
      if (str && line && !line.text.endsWith(' ')) { line.text += ' '; line.parts.at(-1).text += ' '; }
      continue;
    }
    const [x, y] = vp.convertToViewportPoint(it.transform[4], it.transform[5]);
    const h = Math.hypot(it.transform[2], it.transform[3]) || 1;
    if (!fonts.has(it.fontName)) fonts.set(it.fontName, fontInfo(page, it.fontName, styles));
    const same = line && Math.abs(y - line.y) < Math.min(h, line.h) * 0.5 && x > line.end - h;
    if (!same) lines.push(line = { x, y, h, end: x, chars: 0, width: 0, text: '', parts: [], ocr: invisible.has(it.fontName) });
    const gap = x - line.end;
    const cw = it.width / str.length;
    if (line.text && gap > cw * 0.3) {
      // Grand vide : colonne de tableau ou alignement, rendu par une tabulation dans Word
      if (!line.text.endsWith(' ') || gap > h * 1.5) line.text += ' '.repeat(Math.max(1, Math.min(40, Math.round(gap / cw))));
      if (!line.parts.at(-1).text.endsWith(' ')) line.parts.at(-1).text += ' ';
    }
    line.parts.push({ text: str, size: h, tab: line.parts.length && gap > h * 1.5 ? x : null, ...fonts.get(it.fontName) });
    line.text += str;
    line.end = x + it.width;
    line.h = Math.max(line.h, h);
    line.chars += str.length;
    line.width += it.width;
  }
  // La hauteur vue par l'OCR varie d'une ligne à l'autre : la largeur du texte corrige les excès
  for (const l of lines.filter(l => l.ocr)) {
    const natural = l.parts.reduce((n, q) => n + measure.measureText(q.text.trim()).width / 100, 0);
    l.h = Math.min(l.h, l.width / natural);
    for (const q of l.parts) q.size = l.h;
  }
  // Remet les lignes dans l'ordre vertical (texte OCR ajouté à la fin, par ex.),
  // sauf si des lignes sont côte à côte : colonnes ou tableau, l'ordre du PDF est alors meilleur
  const sorted = [...lines].sort((a, b) => a.y - b.y);
  const sideBySide = sorted.some((l, k) => k && l.y - sorted[k - 1].y < Math.min(l.h, sorted[k - 1].h) * 0.5);
  return sideBySide ? lines : sorted;
}

// Texte brut d'une page, en gardant les retraits et les paragraphes
export async function pageText(page) {
  const lines = await readLines(page);
  const left = Math.min(...lines.map(l => l.x));
  return lines.map((l, k) => {
    const prev = lines[k - 1];
    const blank = prev && l.y - prev.y > Math.max(l.h, prev.h) * 1.9 ? '\n' : '';
    const indent = Math.max(0, Math.min(40, Math.round((l.x - left) / (l.width / l.chars))));
    return blank + ' '.repeat(indent) + l.text.trimEnd();
  }).join('\n');
}

// ---------- Images ----------
const touches = (a, b) => a.x0 <= b.x1 + 1 && b.x0 <= a.x1 + 1 && a.y0 <= b.y1 + 1 && b.y0 <= a.y1 + 1;

async function pictureBoxes(page) {
  const vp = page.getViewport({ scale: 1 });
  const boxes = [];
  await forEachImage(page, (_w, _h, m) => {
    const pts = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([u, v]) => vp.convertToViewportPoint(m[0] * u + m[2] * v + m[4], m[1] * u + m[3] * v + m[5]));
    const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
    let box = { x0: Math.max(0, Math.min(...xs)), y0: Math.max(0, Math.min(...ys)), x1: Math.min(vp.width, Math.max(...xs)), y1: Math.min(vp.height, Math.max(...ys)) };
    if (box.x1 <= box.x0 || box.y1 <= box.y0) return;
    // Une image est souvent découpée en bandes : on recolle les morceaux qui se touchent
    for (let k = boxes.findIndex(b => touches(b, box)); k >= 0; k = boxes.findIndex(b => touches(b, box))) {
      const [b] = boxes.splice(k, 1);
      box = { x0: Math.min(b.x0, box.x0), y0: Math.min(b.y0, box.y0), x1: Math.max(b.x1, box.x1), y1: Math.max(b.y1, box.y1) };
    }
    boxes.push(box);
  }, 1);
  return boxes.filter(b => b.x1 - b.x0 > 8 && b.y1 - b.y0 > 8);
}

async function cropPicture(canvas, scale, b) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round((b.x1 - b.x0) * scale));
  c.height = Math.max(1, Math.round((b.y1 - b.y0) * scale));
  c.getContext('2d').drawImage(canvas, b.x0 * scale, b.y0 * scale, c.width, c.height, 0, 0, c.width, c.height);
  const png = canvasBytes(c, 'png');
  const jpeg = png.length > 2e5 ? canvasBytes(c, 'jpeg') : null;
  const small = jpeg && jpeg.length < png.length / 2;
  return { kind: 'image', type: small ? 'jpeg' : 'png', data: small ? jpeg : png, x: b.x0, y: b.y0, width: b.x1 - b.x0, height: b.y1 - b.y0 };
}

// ---------- Paragraphes ----------
const BULLET = /^([•●○◦▪■‣–—*-]|\(?(?:\d{1,3}|[a-zA-Z])[.)])\s+(?=\S)/;

function toParagraphs(lines, width, bodySize) {
  const right = Math.max(...lines.map(l => l.end));
  const left = Math.min(...lines.map(l => l.x));
  const out = [];
  let p = null;
  for (const l of lines) {
    const prev = p?.lines.at(-1);
    const list = BULLET.test(l.text);
    const gap = prev ? l.y - prev.y : 0;
    // Si le premier mot aurait tenu sur la ligne précédente, le retour à la ligne est voulu
    const word = (l.text.split(/\s/)[0].length + 1) * (l.width / l.chars);
    const noTabs = (line, isListStart) => line.parts.every((q, k) => !q.tab || (isListStart && k === 1));
    const joined = prev && !list && noTabs(l, false) && noTabs(prev, p.list && p.lines.length === 1)
      && Math.abs(l.h - prev.h) < (l.ocr ? 0.25 : 0.15) * prev.h && gap > 0 && gap < prev.h * 1.75
      && prev.end + word > right
      && (p.lines.length > 1 ? Math.abs(l.x - prev.x) < l.h * 0.6 : l.x - prev.x < l.h * (p.list ? 4 : 0.6));
    if (joined) { p.lines.push(l); continue; }
    out.push(p = { kind: 'text', lines: [l], x: l.x, y: l.y - l.h, size: l.h, list });
  }
  for (const b of out) {
    const chars = b.lines.reduce((n, l) => n + l.chars, 0);
    b.heading = b.size > bodySize * 1.2 && chars < 150 && b.lines.every(l => l.parts.every((q, k) => !q.tab || (b.list && k === 1)))
      // Taille peu sûre avec l'OCR : un titre doit aussi ressembler à un titre
      && (!b.lines[0].ocr || /^[\p{Lu}\d].*\p{L}{3}/u.test(b.lines[0].text));
    b.center = !b.list && b.lines.every(l => Math.abs((l.x + l.end) / 2 - width / 2) < width * 0.015 && l.x > left + 12);
    b.hang = b.list ? Math.max(0, (b.lines[1]?.x ?? b.x + b.size * 1.5) - b.x) : 0;
    b.pitch = b.lines.length > 1 ? (b.lines.at(-1).y - b.lines[0].y) / (b.lines.length - 1) : 0;
    b.runs = toRuns(b, bodySize);
  }
  return out;
}

function toRuns(p, bodySize) {
  const runs = [];
  // Petits écarts de taille (OCR surtout) : on les ramène à la taille du texte courant
  const base = Math.abs(p.size - bodySize) <= bodySize * (p.lines[0].ocr && !p.heading ? 0.4 : 0.12) ? bodySize : p.size;
  for (const [k, l] of p.lines.entries()) {
    if (k) {
      const last = runs.at(-1);
      last.text = last.text.trimEnd();
      if (/\p{Ll}[-‐­]$/u.test(last.text) && /^\p{Ll}/u.test(l.text)) last.text = last.text.slice(0, -1); // mot coupé
      else last.text += ' ';
    }
    for (const { text, family, bold, italic, tab, size: h } of l.parts) {
      const size = Math.round((h < p.size * 0.8 ? h : base) * 2) / 2;
      const last = runs.at(-1);
      if (last && !tab && last.family === family && last.bold === bold && last.italic === italic && last.size === size) last.text += text;
      else runs.push({ text, family, bold, italic, size, tab });
    }
  }
  runs.at(-1).text = runs.at(-1).text.trimEnd();
  if (p.list) splitMarker(runs);
  return runs;
}

// Sépare la puce ou le numéro du texte par une tabulation vers le retrait de la liste
function splitMarker(runs) {
  const m = BULLET.exec(runs.map(r => r.text).join(''));
  if (!m) return;
  const marker = { ...runs[0], text: m[1], tab: null };
  let n = m[0].length;
  while (runs.length > 1 && n >= runs[0].text.length) n -= runs.shift().text.length;
  runs[0].text = runs[0].text.slice(n);
  runs[0].tab = -1;
  runs.unshift(marker);
}

// Contenu d'un document : pages faites de blocs de texte et d'images
async function readDocument(pdf, { onProgress, isCancelled }) {
  const pages = [];
  const sizes = []; // [taille, nombre de caractères]
  for (let i = 1; i <= pdf.numPages; i++) {
    if (isCancelled()) return null;
    onProgress(`Page ${i} sur ${pdf.numPages}`);
    const page = await pdf.getPage(i);
    const { width, height } = page.getViewport({ scale: 1 });
    let lines = await readLines(page);
    let boxes = await pictureBoxes(page);
    if (!lines.length) {
      // Page sans texte : gardée entière en image, sauf si elle est vide
      boxes = (await page.getOperatorList()).fnArray.length ? [{ x0: 0, y0: 0, x1: width, y1: height }] : [];
    } else {
      // Capture ou scan dont on a le texte : le texte remplace l'image.
      // Image avec seulement quelques mots (schéma, photo légendée) : on garde l'image.
      boxes = boxes.filter((b) => {
        if ((b.x1 - b.x0) * (b.y1 - b.y0) > width * height * 0.85) return false; // fond de page
        const inside = lines.filter(l => l.x >= b.x0 - 2 && l.end <= b.x1 + 2 && l.y >= b.y0 && l.y - l.h / 2 <= b.y1);
        if (inside.reduce((n, l) => n + l.h, 0) > (b.y1 - b.y0) * 0.25) return false;
        lines = lines.filter(l => !inside.includes(l));
        return true;
      });
    }
    const pictures = [];
    if (boxes.length) {
      const canvas = await renderPage(page, PICTURE_SCALE);
      for (const b of boxes) pictures.push(await cropPicture(canvas, canvas.width / width, b));
      canvas.width = canvas.height = 0;
    }
    for (const l of lines) sizes.push([l.h, l.chars]);
    pages.push({ width, height, lines, pictures });
    page.cleanup();
  }
  // Taille du texte courant : médiane sur l'ensemble des caractères
  let half = sizes.reduce((n, s) => n + s[1], 0) / 2;
  const bodySize = Math.round((sizes.sort((a, b) => a[0] - b[0]).find(s => (half -= s[1]) <= 0)?.[0] || 11) * 2) / 2;
  for (const p of pages) {
    p.blocks = p.lines.length ? toParagraphs(p.lines, p.width, bodySize) : [];
    for (const pic of p.pictures) {
      const at = p.blocks.findIndex(b => b.y > pic.y);
      p.blocks.splice(at < 0 ? p.blocks.length : at, 0, pic);
    }
  }
  // Niveaux de titre : du plus grand au plus petit, trois au maximum
  const heads = [];
  for (const b of pages.flatMap(p => p.blocks).filter(b => b.heading).sort((a, b) => b.size - a.size)) {
    if (!heads.length || b.size < heads.at(-1) * 0.9) heads.push(b.size);
    b.level = Math.min(3, heads.length);
  }
  return { pages, bodySize };
}

// ---------- Word ----------
export async function toDocx(pdf, hooks) {
  const D = await import('../node_modules/docx/dist/index.mjs');
  const doc = await readDocument(pdf, hooks);
  if (!doc) return null;
  const tw = (pt) => Math.round(pt * 20); // Word compte en vingtièmes de point
  const HEADINGS = [null, D.HeadingLevel.HEADING_1, D.HeadingLevel.HEADING_2, D.HeadingLevel.HEADING_3];
  const margin = (v) => Math.max(18, Math.min(72, v));

  const sections = doc.pages.map(({ width, height, blocks }) => {
    const texts = blocks.filter(b => b.kind === 'text');
    const full = blocks.length === 1 && !texts.length && blocks[0].width > width * 0.95; // page entière en image
    const left = full ? 0 : margin(Math.min(...blocks.map(b => b.x)));
    const right = full ? 0 : margin(width - Math.max(...texts.flatMap(b => b.lines.map(l => l.end)), ...blocks.filter(b => b.kind === 'image').map(b => b.x + b.width)));
    const top = full ? 0 : margin(blocks[0]?.y ?? 72);
    const room = width - left - right;
    let bottom = top; // bas du bloc précédent
    const children = blocks.map((b) => {
      const before = tw(Math.max(0, Math.min(40, b.y - bottom)));
      if (b.kind === 'image') {
        bottom = b.y + b.height;
        const fit = Math.min(1, room / b.width, (height - top - 24) / b.height) * (full ? 0.97 : 1);
        return new D.Paragraph({
          indent: { left: tw(Math.max(0, Math.min(b.x - left, room - b.width * fit))) },
          spacing: { before, after: 0 },
          children: [new D.ImageRun({
            type: b.type === 'jpeg' ? 'jpg' : 'png',
            data: b.data,
            transformation: { width: (b.width * fit * 96) / 72, height: (b.height * fit * 96) / 72 },
          })],
        });
      }
      bottom = b.lines.at(-1).y + b.size * 0.25;
      return new D.Paragraph({
        heading: b.heading ? HEADINGS[b.level] : undefined,
        alignment: b.center ? D.AlignmentType.CENTER : undefined,
        indent: b.center ? undefined : { left: tw(Math.max(0, b.x - left) + b.hang), hanging: tw(b.hang) },
        spacing: { before, after: 0, ...(b.pitch ? { line: tw(b.pitch), lineRule: D.LineRuleType.AT_LEAST } : {}) },
        tabStops: b.runs.filter(r => r.tab > left).map(r => ({ type: D.TabStopType.LEFT, position: tw(r.tab - left) })),
        children: b.runs.map(r => new D.TextRun({
          children: r.tab ? [new D.Tab(), r.text] : [r.text],
          font: r.family, size: Math.round(r.size * 2), bold: r.bold, italics: r.italic, color: '000000',
        })),
      });
    });
    return {
      properties: {
        page: {
          // docx échange lui-même largeur et hauteur en paysage
          size: { width: tw(Math.min(width, height)), height: tw(Math.max(width, height)), orientation: width > height ? D.PageOrientation.LANDSCAPE : D.PageOrientation.PORTRAIT },
          margin: { top: tw(top), left: tw(left), right: tw(right), bottom: full ? 0 : tw(24), header: 0, footer: 0 },
        },
      },
      children: children.length ? children : [new D.Paragraph({})],
    };
  });
  hooks.onProgress('Écriture du fichier…');
  const file = new D.Document({ creator: 'PDF Studio', sections });
  return new Uint8Array(await (await D.Packer.toBlob(file)).arrayBuffer());
}

// ---------- Page web ----------
const escapeHtml = (s) => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function toBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(s);
}

export async function toHtml(pdf, title, hooks) {
  const doc = await readDocument(pdf, hooks);
  if (!doc) return null;
  const em = (pt) => `${+(pt / doc.bodySize).toFixed(2)}em`;
  const body = doc.pages.map(({ width, blocks }) => {
    const left = Math.min(...blocks.map(b => b.x));
    const html = blocks.map((b) => {
      if (b.kind === 'image') return `<p><img src="data:image/${b.type};base64,${toBase64(b.data)}" alt="" style="width:${Math.round((b.width / width) * 100)}%"></p>`;
      const tag = b.heading ? `h${b.level}` : 'p';
      const style = [];
      const indent = b.x - left + b.hang;
      if (b.center) style.push('text-align:center');
      else if (!b.heading && indent > 2) style.push(`margin-left:${em(indent)}`);
      if (b.hang && !b.heading) style.push(`text-indent:-${em(b.hang)}`);
      const inner = b.runs.map((r) => {
        let t = escapeHtml(r.text);
        if (r.family === 'Courier New') t = `<code>${t}</code>`;
        if (r.bold && !b.heading) t = `<b>${t}</b>`;
        if (r.italic) t = `<i>${t}</i>`;
        return (r.tab ? (r.tab === -1 ? ' ' : '&emsp;') : '') + t;
      }).join('');
      return `<${tag}${style.length ? ` style="${style.join(';')}"` : ''}>${inner}</${tag}>`;
    });
    return `<section>\n${html.join('\n')}\n</section>`;
  });
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
body { font: 16px/1.5 system-ui, Arial, sans-serif; max-width: 50em; margin: 2em auto; padding: 0 1em; color: #111; background: #fff; }
section + section { border-top: 1px solid #ccc; margin-top: 2em; padding-top: 1em; }
p { margin: .5em 0; }
h1, h2, h3 { line-height: 1.25; margin: 1em 0 .4em; }
img { max-width: 100%; }
code { font-family: Consolas, Menlo, monospace; white-space: pre-wrap; }
</style>
</head>
<body>
${body.join('\n')}
</body>
</html>
`;
}
