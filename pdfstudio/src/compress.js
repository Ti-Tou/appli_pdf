// PDF Studio — compression : recompresse les images, compacte les tracés vectoriels,
// supprime les objets inutilisés. Le texte, les liens et les formulaires ne sont pas touchés.
import * as pdfjsLib from '../node_modules/pdfjs-dist/build/pdf.mjs';
import { encodeCanvas } from './canvas.js';

const {
  PDFDocument, PDFName, PDFRef, PDFDict, PDFArray, PDFNumber, PDFString, PDFHexString, PDFRawStream, PDFStream,
  decodePDFRawStream,
} = window.PDFLib;

export const LEVELS = {
  light: { dpi: 220, quality: 0.85, decimals: 3 },
  medium: { dpi: 150, quality: 0.75, decimals: 2 },
  strong: { dpi: 100, quality: 0.55, decimals: 2 },
};

const N = (s) => PDFName.of(s);
const MIN_IMAGE_BYTES = 2048; // en dessous, rien à gagner
const KEEP_RATIO = 0.9;       // une image dégradée pour moins de 10 % de gain n'en vaut pas la peine

// ---------- Taille d'affichage des images ----------
const mul = (m, n) => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
];

// Appelle onImage(largeur, hauteur, matrice) pour chaque image affichée ; largeur et hauteur en pixels
export async function forEachImage(page, onImage, unit = page.userUnit || 1) {
  const { OPS } = pdfjsLib;
  const { fnArray, argsArray } = await page.getOperatorList();
  const base = [unit, 0, 0, unit, 0, 0];
  let ctm = base;
  const stack = [];
  for (const [k, fn] of fnArray.entries()) {
    const args = argsArray[k];
    if (fn === OPS.save) stack.push(ctm);
    else if (fn === OPS.restore) ctm = stack.pop() || ctm;
    else if (fn === OPS.transform) ctm = mul(ctm, args);
    else if (fn === OPS.paintFormXObjectBegin) { stack.push(ctm); if (args[0]) ctm = mul(ctm, args[0]); }
    else if (fn === OPS.paintFormXObjectEnd) ctm = stack.pop() || ctm;
    else if (fn === OPS.beginAnnotation) { stack.push(ctm); ctm = mul(mul(base, args[2]), args[3]); }
    else if (fn === OPS.endAnnotation) ctm = stack.pop() || ctm;
    else if (fn === OPS.paintImageXObject) onImage(args[1], args[2], ctm);
    else if (fn === OPS.paintInlineImageXObject || fn === OPS.paintImageMaskXObject) onImage(args[0].width, args[0].height, ctm);
    else if (fn === OPS.paintImageXObjectRepeat) {
      const [id, sx, sy, at] = args;
      const store = id.startsWith('g_') ? page.commonObjs : page.objs;
      const img = await new Promise(r => store.get(id, r));
      if (img) for (let i = 0; i < at.length; i += 2) onImage(img.width, img.height, mul(ctm, [sx, 0, 0, sy, at[i], at[i + 1]]));
    }
  }
}

// Plus grande taille (en points) à laquelle chaque image est affichée, par dimensions en pixels.
// Deux images de mêmes dimensions partagent la plus grande : on ne réduit jamais trop.
const measurePage = (page, drawn) => forEachImage(page, (w, h, m) => {
  const key = `${w}x${h}`;
  const d = drawn.get(key) || { w: 0, h: 0 };
  drawn.set(key, { w: Math.max(d.w, Math.hypot(m[0], m[1])), h: Math.max(d.h, Math.hypot(m[2], m[3])) });
});

// ---------- Décodage ----------
const num = (dict, key, def) => { const v = dict.lookup(N(key)); return v instanceof PDFNumber ? v.asNumber() : def; };

function filters(dict) {
  const f = dict.lookup(N('Filter'));
  if (!f) return [];
  return (f instanceof PDFArray ? f.asArray().map(x => dict.context.lookup(x)) : [f]).map(x => x.asString().slice(1));
}

// Annule les prédicteurs PNG / TIFF, que pdf-lib ne gère pas. Renvoie null si non pris en charge.
function unpredict(data, dict, colors, bpc, columns) {
  let p = dict.lookup(N('DecodeParms'));
  if (p instanceof PDFArray) p = p.size() === 1 ? p.lookup(0) : p.asArray().some(x => dict.context.lookup(x) instanceof PDFDict) ? undefined : null;
  if (p === undefined && dict.has(N('DecodeParms'))) return null;
  if (!(p instanceof PDFDict)) return data;
  const predictor = num(p, 'Predictor', 1);
  if (predictor === 1) return data;
  if (num(p, 'Colors', 1) !== colors || num(p, 'BitsPerComponent', 8) !== bpc || num(p, 'Columns', 1) !== columns) return null;
  const bpp = Math.max(1, (colors * bpc) >> 3);
  const row = (columns * colors * bpc + 7) >> 3;
  if (predictor === 2) {
    if (bpc !== 8) return null;
    const out = data.slice();
    for (let o = 0; o < out.length; o += row) for (let x = bpp; x < row; x++) out[o + x] += out[o + x - bpp];
    return out;
  }
  const rows = Math.floor(data.length / (row + 1));
  const out = new Uint8Array(rows * row);
  for (let y = 0; y < rows; y++) {
    const type = data[y * (row + 1)];
    const src = y * (row + 1) + 1, o = y * row;
    for (let x = 0; x < row; x++) {
      const a = x >= bpp ? out[o + x - bpp] : 0;
      const b = y ? out[o + x - row] : 0;
      let pred = 0;
      if (type === 1) pred = a;
      else if (type === 2) pred = b;
      else if (type === 3) pred = (a + b) >> 1;
      else if (type === 4) {
        const c = x >= bpp && y ? out[o + x - row - bpp] : 0;
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[o + x] = data[src + x] + pred;
    }
  }
  return out;
}

// { n, palette, rgb } ; rgb = espace colorimétrique à garder pour une sortie en 3 composantes
function colorSpace(context, cs) {
  cs = context.lookup(cs);
  if (cs instanceof PDFName) {
    const n = { '/DeviceRGB': 3, '/DeviceGray': 1 }[cs.asString()];
    return n ? { n, rgb: N('DeviceRGB') } : null;
  }
  if (!(cs instanceof PDFArray)) return null;
  const type = cs.lookup(0).asString();
  if (type === '/CalRGB') return { n: 3, rgb: cs };
  if (type === '/CalGray') return { n: 1, rgb: N('DeviceRGB') };
  if (type === '/ICCBased') {
    const n = num(cs.lookup(1).dict, 'N', 0);
    return n === 3 ? { n, rgb: cs } : n === 1 ? { n, rgb: N('DeviceRGB') } : null;
  }
  if (type === '/Indexed') {
    const base = colorSpace(context, cs.get(1));
    if (!base || base.palette) return null;
    const t = cs.lookup(3);
    const table = t instanceof PDFString || t instanceof PDFHexString ? t.asBytes()
      : t instanceof PDFRawStream ? decodePDFRawStream(t).decode() : null;
    return table && { n: 1, palette: table, paletteN: base.n, rgb: base.rgb };
  }
  return null;
}

// Nombre de composantes d'un JPEG (4 = CMJN, que le navigateur convertirait mal)
function jpegComponents(b) {
  for (let i = 2; i + 9 < b.length;) {
    if (b[i] !== 0xff) { i++; continue; }
    const m = b[i + 1];
    if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return b[i + 9];
    if (m === 0xff || m === 0x01 || (m >= 0xd0 && m <= 0xd8)) { i += m === 0xff ? 1 : 2; continue; }
    i += 2 + (b[i + 2] << 8 | b[i + 3]);
  }
  return 0;
}

function hasDefaultDecode(dict, palette, bpc) {
  const d = dict.lookup(N('Decode'));
  if (!d) return true;
  const top = palette ? (1 << bpc) - 1 : 1;
  return d.asArray().every((v, k) => dict.context.lookup(v).asNumber() === (k % 2 ? top : 0));
}

// Décode une image sans perte en échantillons 8 bits (palette : indices bruts)
function decodeSamples(stream, n, bpc, w, h, raw) {
  const data = unpredict(decodePDFRawStream(stream).decode(), stream.dict, n, bpc, w);
  const row = (w * n * bpc + 7) >> 3;
  if (!data || data.length < row * h) return null;
  if (bpc === 8) return data;
  const out = new Uint8Array(w * h * n);
  const max = (1 << bpc) - 1;
  for (let y = 0, o = 0; y < h; y++) {
    for (let x = 0; x < w * n; x++, o++) {
      const bit = x * bpc;
      const v = (data[y * row + (bit >> 3)] >> (8 - bpc - (bit & 7))) & max;
      out[o] = raw ? v : (v * 255) / max;
    }
  }
  return out;
}

const LOSSLESS = new Set(['FlateDecode', 'LZWDecode', 'ASCII85Decode', 'ASCIIHexDecode', 'RunLengthDecode']);

// Renvoie { bitmap, rgb }, ou null si ce format doit rester tel quel
async function decodeImage(stream) {
  const { dict } = stream;
  const w = num(dict, 'Width', 0), h = num(dict, 'Height', 0), bpc = num(dict, 'BitsPerComponent', 8);
  const cs = colorSpace(dict.context, dict.get(N('ColorSpace')));
  const f = filters(dict);
  if (!cs || !w || !h || !hasDefaultDecode(dict, cs.palette, bpc)) return null;
  if (f.length === 1 && f[0] === 'DCTDecode') {
    const parts = jpegComponents(stream.contents);
    if (cs.palette || parts !== cs.n || dict.has(N('DecodeParms'))) return null;
    const bitmap = await createImageBitmap(new Blob([stream.contents], { type: 'image/jpeg' }), { colorSpaceConversion: 'none', imageOrientation: 'none' });
    return { bitmap, rgb: cs.rgb };
  }
  if (!f.every(x => LOSSLESS.has(x)) || ![1, 2, 4, 8].includes(bpc)) return null;
  if (bpc === 1 && !cs.palette) return null; // noir et blanc : le JPEG serait plus lourd et moins net
  const px = decodeSamples(stream, cs.n, bpc, w, h, !!cs.palette);
  if (!px) return null;
  const img = new ImageData(w, h);
  const src = cs.palette || px, n = cs.palette ? cs.paletteN : cs.n;
  for (let i = 0, o = 0; i < w * h; i++, o += 4) {
    const s = (cs.palette ? px[i] : i) * n;
    img.data[o] = src[s];
    img.data[o + 1] = src[n === 3 ? s + 1 : s];
    img.data[o + 2] = src[n === 3 ? s + 2 : s];
    img.data[o + 3] = 255;
  }
  return { bitmap: await createImageBitmap(img), rgb: cs.rgb };
}

// ---------- Réencodage ----------
async function deflate(bytes) {
  const s = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

function targetSize(w, h, drawn, dpi) {
  const d = drawn.get(`${w}x${h}`);
  if (!d?.w || !d?.h) return [w, h];
  const r = Math.max((d.w / 72) * dpi / w, (d.h / 72) * dpi / h);
  return r < 0.85 ? [Math.max(1, Math.round(w * r)), Math.max(1, Math.round(h * r))] : [w, h];
}

function drawScaled(bitmap, w, h) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, w, h);
  bitmap.close();
  return canvas;
}

function replaceStream(context, ref, stream, contents, entries) {
  const dict = stream.dict.clone(context);
  for (const k of ['DecodeParms', 'Decode', 'Length']) dict.delete(N(k));
  for (const [k, v] of Object.entries(entries)) dict.set(N(k), typeof v === 'number' ? PDFNumber.of(v) : v);
  context.assign(ref, PDFRawStream.of(dict, contents));
}

async function shrinkImage(context, ref, stream, drawn, { dpi, quality }) {
  const { dict } = stream;
  if (dict.lookup(N('ImageMask'))?.asBoolean?.() || dict.lookup(N('Mask')) instanceof PDFArray) return;
  const img = await decodeImage(stream);
  if (!img) return;
  const [w, h] = targetSize(num(dict, 'Width', 0), num(dict, 'Height', 0), drawn, dpi);
  const jpeg = encodeCanvas(drawScaled(img.bitmap, w, h), 'image/jpeg', quality);
  if (jpeg.length > stream.contents.length * KEEP_RATIO) return;
  replaceStream(context, ref, stream, jpeg, {
    Width: w, Height: h, BitsPerComponent: 8, ColorSpace: img.rgb, Filter: N('DCTDecode'),
  });
}

// Masque de transparence : réduit sans perte de qualité JPEG ; supprimé (true) s'il est entièrement opaque
async function shrinkMask(context, ref, stream, base, drawn, { dpi }) {
  const { dict } = stream;
  const w = num(dict, 'Width', 0), h = num(dict, 'Height', 0), bpc = num(dict, 'BitsPerComponent', 8);
  if (!filters(dict).every(x => LOSSLESS.has(x)) || ![1, 2, 4, 8].includes(bpc) || !hasDefaultDecode(dict, null, bpc)) return false;
  const px = decodeSamples(stream, 1, bpc, w, h, false);
  if (!px) return false;
  if (px.subarray(0, w * h).every(v => v === 255)) return true;
  // Le masque couvre la même surface que son image, quelles que soient ses propres dimensions
  const size = drawn.get(`${num(base, 'Width', 0)}x${num(base, 'Height', 0)}`);
  const [tw, th] = targetSize(w, h, new Map([[`${w}x${h}`, size]]), dpi);
  if (tw === w && th === h) return false;
  const img = new ImageData(w, h);
  for (let i = 0, o = 0; i < w * h; i++, o += 4) { img.data[o] = img.data[o + 1] = img.data[o + 2] = px[i]; img.data[o + 3] = 255; }
  const { data } = drawScaled(await createImageBitmap(img), tw, th).getContext('2d').getImageData(0, 0, tw, th);
  const out = new Uint8Array(tw * th);
  for (let i = 0; i < out.length; i++) out[i] = data[i * 4];
  const packed = await deflate(out);
  if (packed.length < stream.contents.length) {
    replaceStream(context, ref, stream, packed, { Width: tw, Height: th, BitsPerComponent: 8, Filter: N('FlateDecode') });
  }
  return false;
}

// ---------- Tracés vectoriels ----------
const TOKEN = /[\s\0]+|%[^\r\n]*|<<|>>|<[^>]*>|\/[^\s\0()<>[\]{}/%]*|[[\]{}]|\(|[^\s\0()<>[\]{}/%]+/y;
const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)$/;
const PATH_ARGS = { m: 2, l: 2, c: 6, v: 4, y: 4, re: 4, h: 0 };

const toBinary = (bytes) => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return s;
};

const formatNumber = (v, d) => {
  const s = v.toFixed(d);
  return (d ? s.replace(/\.?0+$/, '') : s).replace(/^(-?)0\./, '$1.').replace(/^-0?$/, '0') || '0';
};

// Réécrit les tracés d'une page avec `decimals` décimales (en points, à l'échelle réelle).
// relative : chaque forme remplie part de son propre point d'origine, ce qui rend identiques
// les formes répétées (lettres converties en dessins) et les fait bien mieux se compresser.
// Renvoie null si le contenu ne peut pas être relu avec certitude.
function rewritePaths(src, decimals, relative, unit) {
  const out = [];
  let ctm = [unit, 0, 0, unit, 0, 0];
  const stack = [];
  let path = [], clip = '';
  let start = -1; // début des opérandes de l'opérateur courant
  let args = [];  // opérandes, si ce sont tous des nombres

  const digits = () => {
    const scale = Math.max(Math.hypot(ctm[0], ctm[1]), Math.hypot(ctm[2], ctm[3]));
    return scale ? Math.max(0, Math.min(8, Math.ceil(decimals + Math.log10(scale)))) : 8;
  };
  const flush = (paint = '') => {
    const d = digits();
    const move = relative && !clip && /^(f|F|f\*)$/.test(paint) && path.length > 2 && path[0].op === 'm';
    const [ox, oy] = move ? path[0].args : [0, 0];
    if (move) out.push(`q 1 0 0 1 ${formatNumber(ox, d)} ${formatNumber(oy, d)} cm`);
    for (const { op, args: a } of path) {
      // Largeur et hauteur d'un rectangle ne sont pas des positions
      out.push([...a.map((v, k) => formatNumber(op === 're' && k > 1 ? v : v - (k % 2 ? oy : ox), d)), op].join(' '));
    }
    if (clip) out.push(clip);
    if (paint) out.push(paint);
    if (move) out.push('Q');
    path = []; clip = '';
  };

  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < src.length) {
    const at = TOKEN.lastIndex;
    const t = TOKEN.exec(src)?.[0];
    if (!t) return null;
    if (/^[\s\0%]/.test(t)) continue;
    if (start < 0) start = at;
    if (t === '(') { // chaîne, avec parenthèses imbriquées
      let depth = 1, i = at + 1;
      for (; depth && i < src.length; i++) {
        if (src[i] === '\\') i++;
        else if (src[i] === '(') depth++;
        else if (src[i] === ')') depth--;
      }
      if (depth) return null;
      TOKEN.lastIndex = i;
      args = null;
      continue;
    }
    if (NUMBER.test(t)) { args?.push(parseFloat(t)); continue; }
    if (/^[<>/[\]{}]/.test(t)) { args = null; continue; }

    // t est un opérateur
    if (t === 'BI') return null; // image dans le flux : données binaires
    if (Object.hasOwn(PATH_ARGS, t)) {
      if (args?.length !== PATH_ARGS[t]) return null;
      path.push({ op: t, args });
    } else if (t === 'W' || t === 'W*') clip = t;
    else if (/^(f\*?|F|S|s|B\*?|b\*?|n)$/.test(t)) flush(t);
    else {
      if (path.length) flush();
      if (t === 'q') stack.push(ctm);
      else if (t === 'Q') ctm = stack.pop() || ctm;
      else if (t === 'cm') {
        if (args?.length !== 6) return null;
        ctm = mul(ctm, args);
      }
      out.push(src.slice(start, TOKEN.lastIndex));
    }
    start = -1;
    args = [];
  }
  if (path.length) flush();
  return Uint8Array.from(out.join('\n'), c => c.charCodeAt(0));
}

async function shrinkPaths(context, page, { decimals }) {
  const contents = page.node.Contents();
  if (!contents) return;
  const streams = contents instanceof PDFArray ? contents.asArray().map(r => context.lookup(r)) : [contents];
  if (!streams.every(s => s instanceof PDFRawStream && filters(s.dict).every(f => LOSSLESS.has(f)) && !s.dict.has(N('DecodeParms')))) return;
  const src = streams.map(s => toBinary(decodePDFRawStream(s).decode())).join('\n');
  const unit = num(page.node, 'UserUnit', 1);
  let best = null;
  for (const relative of [false, true]) {
    const bytes = rewritePaths(src, decimals, relative, unit);
    if (!bytes) return;
    const packed = await deflate(bytes);
    if (!best || packed.length < best.length) best = packed;
  }
  if (best.length > streams.reduce((n, s) => n + s.contents.length, 0) * KEEP_RATIO) return;
  // Nouvel objet : l'ancien flux peut servir à d'autres pages
  page.node.set(N('Contents'), context.register(PDFRawStream.of(context.obj({ Filter: 'FlateDecode' }), best)));
}

// ---------- Ménage ----------
// Supprime les objets que plus rien ne référence (pages supprimées, anciennes versions…)
function removeUnused(context) {
  const seen = new Set();
  const todo = Object.values(context.trailerInfo).filter(Boolean);
  while (todo.length) {
    const o = todo.pop();
    if (o instanceof PDFRef) {
      if (seen.has(o)) continue;
      seen.add(o);
      todo.push(context.lookup(o));
    } else if (o instanceof PDFDict) todo.push(...o.values());
    else if (o instanceof PDFArray) for (const v of o.asArray()) todo.push(v);
    else if (o instanceof PDFStream) todo.push(...o.dict.values());
  }
  for (const [ref] of context.enumerateIndirectObjects()) if (!seen.has(ref)) context.delete(ref);
}

// ---------- Entrée ----------
// onProgress(texte) est appelé à chaque étape ; isCancelled() interrompt (renvoie null)
export async function compressPdf(bytes, level, { onProgress, isCancelled }) {
  const drawn = new Map();
  const pdf = await pdfjsLib.getDocument({ data: bytes.slice(), isEvalSupported: false }).promise;
  try {
    for (let i = 1; i <= pdf.numPages; i++) {
      if (isCancelled()) return null;
      onProgress(`Analyse de la page ${i} sur ${pdf.numPages}`);
      const page = await pdf.getPage(i);
      await measurePage(page, drawn);
      page.cleanup();
    }
  } finally { pdf.destroy(); }

  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const { context } = doc;
  removeUnused(context);
  const images = context.enumerateIndirectObjects()
    .filter(([, o]) => o instanceof PDFRawStream && o.dict.lookup(N('Subtype')) === N('Image'));
  const masks = new Map(); // masque -> dictionnaires des images qui l'utilisent
  for (const [, { dict }] of images) {
    const m = dict.get(N('SMask'));
    if (m instanceof PDFRef) masks.set(m, [...(masks.get(m) || []), dict]);
  }
  // Masque « Matte » : image et masque doivent garder les mêmes dimensions
  const hasMatte = (ref) => !!context.lookup(ref)?.dict?.has(N('Matte'));

  for (const [k, [ref, stream]] of images.entries()) {
    if (isCancelled()) return null;
    onProgress(`Image ${k + 1} sur ${images.length}`);
    if (stream.contents.length < MIN_IMAGE_BYTES && !masks.has(ref)) continue;
    try {
      if (masks.has(ref)) {
        const users = masks.get(ref);
        if (hasMatte(ref) || users.length > 1) continue;
        if (await shrinkMask(context, ref, stream, users[0], drawn, level)) {
          // L'image a pu être remplacée entre-temps : on modifie sa version actuelle
          for (const [, o] of context.enumerateIndirectObjects()) {
            if (o instanceof PDFStream && o.dict.get(N('SMask')) === ref) o.dict.delete(N('SMask'));
          }
        }
      } else if (!hasMatte(stream.dict.get(N('SMask')))) await shrinkImage(context, ref, stream, drawn, level);
    } catch (e) { console.warn('Image laissée telle quelle', ref.toString(), e); }
  }

  const pages = doc.getPages();
  for (const [i, page] of pages.entries()) {
    if (isCancelled()) return null;
    onProgress(`Tracés de la page ${i + 1} sur ${pages.length}`);
    try { await shrinkPaths(context, page, level); } catch (e) { console.warn('Page laissée telle quelle', i + 1, e); }
  }

  for (const [ref, o] of context.enumerateIndirectObjects()) {
    if (!(o instanceof PDFRawStream) || o.dict.has(N('Filter')) || o.dict.lookup(N('Type')) === N('Metadata')) continue;
    const packed = await deflate(o.contents);
    if (packed.length + 20 < o.contents.length) {
      o.dict.set(N('Filter'), N('FlateDecode'));
      context.assign(ref, PDFRawStream.of(o.dict, packed));
    }
  }
  removeUnused(context);
  if (isCancelled()) return null;
  onProgress('Écriture du fichier…');
  return doc.save();
}
