// Reconnaissance de texte (OCR) : pilote les processus ocr-worker.js, lancés à la demande.
// Deux moteurs : la puce graphique, la plus rapide mais avec 3 à 5 s de démarrage, et le
// processeur pour une page ou deux, ou si la puce graphique ne convient pas. Jamais les deux
// à la fois : sur un portable, ils se partagent la même puissance et se ralentissent.
const path = require('path');
const { utilityProcess } = require('electron');

const IDLE_MS = 2 * 60 * 1000;   // moteurs arrêtés après ce temps sans activité
const GPU_TIMEOUT_MS = 30 * 1000; // au-delà, la puce graphique est considérée comme bloquée

const GPU_MIN_PAGES = 3;          // en dessous, le démarrage coûte plus qu'il ne rapporte
const SLOW_PAGE_MS = 3000;        // page lente : on vérifie que le processeur ne fait pas mieux

let nextId = 0;
let idleTimer = null;
let gpuUsable = true; // devient faux si la puce graphique échoue ou n'apporte rien

class Engine {
  constructor(device) {
    this.device = device;
    this.jobs = new Map();
    this.pages = 0;    // pages lues
    this.ms = 0;       // durée de la dernière page
    this.speed = null; // cette durée rapportée à la quantité de texte
    this.proc = utilityProcess.fork(path.join(__dirname, 'ocr-worker.js'), [device], { serviceName: `PDF Studio OCR (${device})` });
    this.proc.on('message', ({ id, lines, ms, error }) => {
      const job = this.jobs.get(id);
      if (!job) return;
      this.jobs.delete(id);
      if (error) { job.reject(new Error(error)); return; }
      this.pages++;
      this.ms = ms;
      this.speed = ms / (lines.flat().length + 10);
      job.resolve(lines);
    });
    this.proc.on('exit', () => this.close());
  }

  run(image) {
    return new Promise((resolve, reject) => {
      const id = ++nextId;
      this.jobs.set(id, { resolve, reject });
      this.proc.postMessage({ id, image });
    });
  }

  cancel() {
    for (const job of this.jobs.values()) job.reject(new Error('Le moteur de reconnaissance s’est arrêté.'));
    this.jobs.clear();
  }

  close() {
    if (engines[this.device] === this) engines[this.device] = null;
    this.proc.kill();
    this.cancel();
  }
}

const engines = { cpu: null, gpu: null };
let run = 0; // change à chaque annulation ou arrêt

function engine(device) {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(stop, IDLE_MS);
  return (engines[device] ||= new Engine(device));
}

function dropGpu(reason) {
  console.warn('OCR : puce graphique non utilisée —', reason);
  gpuUsable = false;
  engines.gpu?.close();
}

async function runGpu(image) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('pas de réponse')), GPU_TIMEOUT_MS); });
  try { return await Promise.race([engine('gpu').run(image), timeout]); } finally { clearTimeout(timer); }
}

// Démarre la puce graphique en lui faisant lire une page, dont le résultat est ignoré
async function warmUp(image) {
  if (!gpuUsable || engines.gpu) return;
  const id = run;
  try { await runGpu(image); } catch (e) { if (id === run) dropGpu(e.message); }
}

// image : image d'une page ; pages : nombre de pages à lire en tout.
// Renvoie [[{ text, x, y, w, h }]] : les segments de chaque ligne, en pixels.
async function recognize(image, pages) {
  const id = run;
  if (gpuUsable && (engines.gpu || pages >= GPU_MIN_PAGES)) {
    const { gpu, cpu } = engines;
    // La première page comprend le démarrage : elle ne compte pas
    const slow = gpu?.pages > 1 && gpu.ms > SLOW_PAGE_MS;
    if (slow && cpu?.speed && cpu.speed < gpu.speed) dropGpu('plus lente que le processeur');
    else if (!slow || cpu?.speed) {
      try { return await runGpu(image); } catch (e) {
        if (id !== run) throw e;
        if (gpuUsable) dropGpu(e.message);
      }
    }
  }
  return engine('cpu').run(image);
}

// Abandonne les pages en attente ; les moteurs restent chargés
function cancel() {
  run++;
  engines.cpu?.cancel();
  engines.gpu?.cancel();
}

// Arrête les moteurs et libère leur mémoire
function stop() {
  clearTimeout(idleTimer);
  run++;
  for (const device of ['cpu', 'gpu']) {
    const e = engines[device];
    engines[device] = null;
    e?.close();
  }
}

module.exports = { recognize, warmUp, cancel };
