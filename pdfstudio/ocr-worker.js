// Processus séparé : moteur PaddleOCR (PP-OCRv6), hors ligne avec les modèles de models/
const os = require('os');
const path = require('path');
const fs = require('fs/promises');

const toArrayBuffer = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
const model = async (name) => toArrayBuffer(await fs.readFile(path.join(__dirname, 'models', name)));

async function load() {
  const { PaddleOcrService } = await import('ppu-paddle-ocr');
  const service = new PaddleOcrService({
    model: {
      detection: await model('PP-OCRv6_small_det.ort'),
      recognition: await model('PP-OCRv6_small_rec.ort'),
      charactersDictionary: await model('ppocrv6_dict.txt'),
    },
    // Marge réduite : sinon le bord d'un bloc sombre est lu comme un caractère en fin de ligne
    detection: { paddingHorizontal: 0.2 },
    // Plus de threads ralentit sur les processeurs à cœurs mixtes
    session: {
      intraOpNumThreads: Math.min(4, os.availableParallelism()),
      extra: { session: { intra_op: { allow_spinning: '0' } } },
    },
  });
  await service.initialize();
  return service;
}

// Confusions fréquentes dans les polices de code. On ne corrige que les cas sans
// ambiguïté (registre « ×5 », instruction RISC-V « 1bu »), jamais un nombre.
function fixConfusions(text) {
  return text
    .replace(/(^|[(,]\s*|[a-z]\s+)×(?=\d)/g, '$1x')
    .replace(/\b0×/g, '0x')
    .replace(/(^|[^\w.])1(bu|hu|wu|ui)(?!\w)/g, '$1l$2')
    .replace(/(^|[^\w.])1([abdhiw])(?=\s+(?:x\d{1,2}|[ast]\d{1,2}|sp|ra|gp|tp)\b)/g, '$1l$2');
}

let servicePromise = null;

process.parentPort.on('message', async ({ data: { id, png } }) => {
  try {
    servicePromise = servicePromise || load();
    const service = await servicePromise;
    const { lines } = await service.recognize(toArrayBuffer(Buffer.from(png)));
    process.parentPort.postMessage({
      id,
      lines: lines.map(line => line
        .filter(s => s.text.trim())
        .map(({ text, box }) => ({ text: fixConfusions(text.trim()), x: box.x, y: box.y, w: box.width, h: box.height }))),
    });
  } catch (e) {
    process.parentPort.postMessage({ id, error: String(e?.message || e) });
  }
});
