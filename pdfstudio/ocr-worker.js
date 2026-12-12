// Processus séparé : moteur PaddleOCR (PP-OCRv6), hors ligne avec les modèles de models/
// (modèle de lecture limité aux écritures alphabétiques : deux fois moins lourd, même résultat)
const os = require('os');
const path = require('path');
const fs = require('fs/promises');

const toArrayBuffer = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
const model = async (name) => toArrayBuffer(await fs.readFile(path.join(__dirname, 'models', name)));

// 'cpu' ou 'gpu' (WebGPU)
const gpu = process.argv[2] === 'gpu';

async function load() {
  const detection = await model('PP-OCRv6_small_det.onnx');
  if (gpu) {
    // La bibliothèque se rabat sans prévenir sur le processeur : on vérifie d'abord que WebGPU marche
    const { InferenceSession } = require('onnxruntime-node');
    const test = await InferenceSession.create(detection.slice(0), { executionProviders: ['webgpu'], logSeverityLevel: 3 });
    await test.release();
  }
  const { PaddleOcrService } = await import('ppu-paddle-ocr');
  const service = new PaddleOcrService({
    model: {
      detection,
      recognition: await model('PP-OCRv6_small_rec_latin.onnx'),
      charactersDictionary: await model('ppocrv6_dict_latin.txt'),
    },
    // Marge réduite : sinon le bord d'un bloc sombre est lu comme un caractère en fin de ligne
    detection: { paddingHorizontal: 0.2 },
    session: {
      executionProviders: [gpu ? 'webgpu' : 'cpu'],
      logSeverityLevel: 3,
      intraOpNumThreads: Math.min(8, Math.ceil((os.availableParallelism() * 2) / 3)),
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

async function recognize({ id, image }) {
  try {
    servicePromise = servicePromise || load();
    const service = await servicePromise;
    const start = performance.now();
    const { lines } = await service.recognize(toArrayBuffer(Buffer.from(image)), { noCache: true });
    process.parentPort.postMessage({
      id,
      ms: performance.now() - start,
      lines: lines.map(line => line
        .filter(s => s.text.trim())
        .map(({ text, box }) => ({ text: fixConfusions(text.trim()), x: box.x, y: box.y, w: box.width, h: box.height }))),
    });
  } catch (e) {
    process.parentPort.postMessage({ id, error: String(e?.message || e) });
  }
}

// Une page à la fois
let queue = Promise.resolve();
process.parentPort.on('message', ({ data }) => { queue = queue.then(() => recognize(data)); });
