// Reconnaissance de texte (OCR) : pilote le processus ocr-worker.js, lancé à la demande
const path = require('path');
const { utilityProcess } = require('electron');

let proc = null;
let nextId = 0;
const pending = new Map();

function start() {
  const p = utilityProcess.fork(path.join(__dirname, 'ocr-worker.js'), [], { serviceName: 'PDF Studio OCR' });
  p.on('message', ({ id, lines, error }) => {
    const job = pending.get(id);
    if (!job) return;
    pending.delete(id);
    if (error) job.reject(new Error(error)); else job.resolve(lines);
  });
  p.on('exit', () => {
    if (proc === p) proc = null;
    for (const [id, job] of pending) {
      if (job.proc !== p) continue;
      pending.delete(id);
      job.reject(new Error('Le moteur de reconnaissance s’est arrêté.'));
    }
  });
  return p;
}

// png : image d'une page. Renvoie [[{ text, x, y, w, h }]] : les segments de chaque ligne, en pixels.
function recognize(png) {
  proc = proc || start();
  const p = proc;
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject, proc: p });
    p.postMessage({ id, png });
  });
}

// Arrête le moteur et libère sa mémoire
function stop() {
  const p = proc;
  proc = null;
  p?.kill();
}

module.exports = { recognize, stop };
