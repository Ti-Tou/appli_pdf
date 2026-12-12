// PDF Studio — processus principal Electron
const { app, BrowserWindow, ipcMain, dialog, Menu, shell } = require('electron');
const path = require('path');
const fs = require('fs/promises');
const ocr = require('./ocr');

let win = null;
let dirty = false;
let pendingPath = null; // fichier passé au lancement (double-clic / "Ouvrir avec")

function pdfFromArgv(argv) {
  return argv.slice(1).find(a => a.toLowerCase().endsWith('.pdf') && !a.startsWith('-')) || null;
}

async function sendFile(filePath) {
  if (!win || !filePath) return;
  try {
    const data = await fs.readFile(filePath);
    win.webContents.send('open-file', { name: path.basename(filePath), path: filePath, data });
  } catch (e) {
    dialog.showErrorBox('Erreur', `Impossible d'ouvrir ${filePath}\n${e.message}`);
  }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#1b1d22',
    title: 'PDF Studio',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.loadFile(path.join(__dirname, 'src', 'index.html'));

  win.webContents.on('did-finish-load', () => {
    if (pendingPath) { sendFile(pendingPath); pendingPath = null; }
  });

  // Liens externes -> navigateur par défaut
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  win.on('close', (e) => {
    if (!dirty) return;
    const choice = dialog.showMessageBoxSync(win, {
      type: 'warning',
      buttons: ['Quitter sans enregistrer', 'Annuler'],
      defaultId: 1,
      cancelId: 1,
      message: 'Des modifications ne sont pas enregistrées.',
      detail: 'Quitter quand même ?',
    });
    if (choice === 1) e.preventDefault();
  });

  buildMenu();
}

function send(action) { if (win) win.webContents.send('menu', action); }

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    {
      label: 'Fichier',
      submenu: [
        { label: 'Ouvrir…', accelerator: 'CmdOrCtrl+O', click: () => send('open') },
        { label: 'Enregistrer', accelerator: 'CmdOrCtrl+S', click: () => send('save') },
        { label: 'Enregistrer sous…', accelerator: 'CmdOrCtrl+Shift+S', click: () => send('saveAs') },
        { type: 'separator' },
        { label: 'Insérer un PDF…', click: () => send('insertPdf') },
        { label: 'Extraire les pages sélectionnées…', click: () => send('extract') },
        { label: 'Diviser en pages individuelles…', click: () => send('split') },
        {
          label: 'Convertir en',
          submenu: [
            { label: 'Word (.docx)…', click: () => send('toDocx') },
            { label: 'Images PNG…', click: () => send('toPng') },
            { label: 'Images JPEG…', click: () => send('toJpeg') },
            { label: 'Page web (.html)…', click: () => send('toHtml') },
            { label: 'Texte (.txt)…', click: () => send('toText') },
          ],
        },
        { label: 'Compresser…', click: () => send('compress') },
        { type: 'separator' },
        isMac ? { role: 'close', label: 'Fermer' } : { role: 'quit', label: 'Quitter' },
      ],
    },
    {
      label: 'Édition',
      submenu: [
        { label: 'Annuler', accelerator: 'CmdOrCtrl+Z', click: () => send('undo') },
        { label: 'Rétablir', accelerator: 'CmdOrCtrl+Shift+Z', click: () => send('redo') },
        { type: 'separator' },
        { role: 'cut', label: 'Couper' },
        { role: 'copy', label: 'Copier' },
        { role: 'paste', label: 'Coller' },
        { role: 'selectAll', label: 'Tout sélectionner' },
        { type: 'separator' },
        { label: 'Rechercher', accelerator: 'CmdOrCtrl+F', click: () => send('find') },
        { label: 'Reconnaître le texte (OCR)…', accelerator: 'CmdOrCtrl+Shift+T', click: () => send('ocr') },
      ],
    },
    {
      label: 'Affichage',
      submenu: [
        { label: 'Zoom avant', accelerator: 'CmdOrCtrl+=', click: () => send('zoomIn') },
        { label: 'Zoom arrière', accelerator: 'CmdOrCtrl+-', click: () => send('zoomOut') },
        { label: 'Ajuster à la largeur', accelerator: 'CmdOrCtrl+0', click: () => send('fitWidth') },
        { label: 'Page entière', accelerator: 'CmdOrCtrl+9', click: () => send('fitPage') },
        { type: 'separator' },
        { label: 'Afficher/masquer les miniatures', accelerator: 'F4', click: () => send('toggleSidebar') },
        { role: 'togglefullscreen', label: 'Plein écran' },
        { role: 'toggleDevTools', label: 'Outils de développement' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---------- IPC ----------
const PDF_FILTER = [{ name: 'Documents PDF', extensions: ['pdf'] }];

ipcMain.handle('open-file', async (_e, { multi } = {}) => {
  const res = await dialog.showOpenDialog(win, {
    properties: multi ? ['openFile', 'multiSelections'] : ['openFile'],
    filters: PDF_FILTER,
  });
  if (res.canceled) return [];
  return Promise.all(res.filePaths.map(async p => ({
    name: path.basename(p), path: p, data: await fs.readFile(p),
  })));
});

ipcMain.handle('save-file', async (_e, { data, path: target, suggestedName, saveAs }) => {
  let out = target;
  if (!out || saveAs) {
    const res = await dialog.showSaveDialog(win, {
      defaultPath: target || suggestedName || 'document.pdf',
      filters: PDF_FILTER,
    });
    if (res.canceled) return null;
    out = res.filePath.toLowerCase().endsWith('.pdf') ? res.filePath : res.filePath + '.pdf';
  }
  await fs.writeFile(out, Buffer.from(data));
  return { path: out, name: path.basename(out) };
});

ipcMain.handle('save-many', async (_e, files) => {
  const res = await dialog.showOpenDialog(win, {
    title: 'Choisir le dossier de destination',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (res.canceled) return null;
  const dir = res.filePaths[0];
  for (const f of files) await fs.writeFile(path.join(dir, f.name), Buffer.from(f.data));
  shell.openPath(dir);
  return dir;
});

ipcMain.handle('save-export', async (_e, { data, suggestedName, filter, ext }) => {
  const res = await dialog.showSaveDialog(win, {
    defaultPath: suggestedName,
    filters: [{ name: filter, extensions: [ext] }],
  });
  if (res.canceled) return null;
  await fs.writeFile(res.filePath, Buffer.from(data));
  return path.basename(res.filePath);
});

ipcMain.handle('ocr-page', (_e, { image, pages }) => ocr.recognize(image, pages));
ipcMain.handle('ocr-warm-up', (_e, { image }) => { ocr.warmUp(image); });
ipcMain.handle('ocr-cancel', () => ocr.cancel());

ipcMain.on('set-dirty', (_e, value) => { dirty = !!value; if (win) win.setDocumentEdited?.(dirty); });
ipcMain.on('set-title', (_e, title) => { if (win) win.setTitle(title); });

// ---------- Cycle de vie ----------
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    const p = pdfFromArgv(argv);
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
    if (p) sendFile(p);
  });

  app.on('open-file', (e, p) => { // macOS
    e.preventDefault();
    if (win && !win.webContents.isLoading()) sendFile(p); else pendingPath = p;
  });

  app.whenReady().then(() => {
    pendingPath = pendingPath || pdfFromArgv(process.argv);
    createWindow();
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  });

  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
}
