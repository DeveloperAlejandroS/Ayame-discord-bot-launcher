'use strict';

const { app, BrowserWindow, ipcMain } = require('electron');
const { spawn } = require('child_process');
const path = require('path');
const os   = require('os');
const fs   = require('fs');

let win;
let botProcess  = null;
let botDir      = '';
let startTime   = null;
let stats       = { songs: 0, skips: 0 };

const STOP_GRACE_MS = 3000;

const settingsPath = path.join(os.homedir(), '.ayame-launcher.json');
function loadSettings() {
  try { return JSON.parse(fs.readFileSync(settingsPath, 'utf8')); } catch { return {}; }
}
function saveSettings(data) {
  try { fs.writeFileSync(settingsPath, JSON.stringify(data, null, 2)); } catch {}
}

/** Envía a la ventana solo si sigue viva (evita "Object has been destroyed"). */
function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}
function log(text, stream = 'stdout') { send('bot-log', { text, stream }); }

function createWindow() {
  win = new BrowserWindow({
    width: 1160, height: 720,
    minWidth: 900, minHeight: 600,
    frame: false,
    backgroundColor: '#0d0d12',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: path.join(__dirname, 'preload.js'),
    },
  });

  // La ventana solo muestra index.html: nada de navegar ni abrir ventanas nuevas.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', e => e.preventDefault());

  win.loadFile('index.html');
}

app.whenReady().then(createWindow);
app.on('window-all-closed', () => { killBot(); app.quit(); });
app.on('before-quit', () => killBot());

ipcMain.on('win-minimize', () => win?.minimize());
ipcMain.on('win-maximize', () => win?.isMaximized() ? win.unmaximize() : win?.maximize());
ipcMain.on('win-close',    () => { killBot(); app.quit(); });

// ── Bot process ───────────────────────────────────────────────────────────────

function isBotDir(dir) {
  try {
    return typeof dir === 'string' && path.isAbsolute(dir) &&
      fs.statSync(dir).isDirectory() && fs.existsSync(path.join(dir, 'package.json'));
  } catch { return false; }
}

ipcMain.on('bot-start', (_event, dir) => {
  if (botProcess) return;
  if (!isBotDir(dir)) {
    log(`[Launcher] ❌ "${dir}" no es una carpeta del bot (falta package.json).\n`, 'stderr');
    send('bot-stopped', 1);
    return;
  }

  botDir    = dir;
  startTime = Date.now();
  stats     = { songs: 0, skips: 0 };

  // Sin shell: npm se ejecuta directamente. detached crea un grupo de procesos
  // propio para poder parar npm y el node del bot juntos.
  const proc = spawn('npm', ['start'], {
    cwd: dir,
    detached: true,
    env: { ...process.env, FORCE_COLOR: '1' },
  });
  botProcess = proc;

  proc.stdout.on('data', d => {
    const text = d.toString();
    log(text, 'stdout');
    // Estadísticas a partir de las líneas estructuradas del bot
    stats.songs += (text.match(/\[AYAME:TRACK\]/g) || []).length;
    stats.skips += (text.match(/\[AYAME:SKIP\]/g) || []).length;
  });

  proc.stderr.on('data', d => log(d.toString(), 'stderr'));

  proc.on('error', err => {
    log(`[Launcher] ❌ No se pudo arrancar el bot: ${err.message}\n`, 'stderr');
  });

  proc.on('close', code => {
    // Solo limpiar si este sigue siendo el proceso actual: si se paró y se
    // volvió a arrancar rápido, el 'close' del viejo no debe olvidar el nuevo.
    if (botProcess === proc) {
      botProcess = null;
      startTime  = null;
    }
    send('bot-stopped', code);
  });

  send('bot-started');
});

function signalGroup(proc, signal) {
  try { process.kill(-proc.pid, signal); return; } catch {}
  try { proc.kill(signal); } catch {}
}

/** SIGTERM al grupo (el bot sale de voz limpiamente) y SIGKILL si no cierra a tiempo. */
function killBot() {
  const proc = botProcess;
  if (!proc) return;
  botProcess = null;
  startTime  = null;
  signalGroup(proc, 'SIGTERM');
  const timer = setTimeout(() => {
    if (proc.exitCode === null && proc.signalCode === null) signalGroup(proc, 'SIGKILL');
  }, STOP_GRACE_MS);
  timer.unref();
}

// 'bot-stopped' lo envía el evento 'close' del proceso: no se duplica aquí.
ipcMain.on('bot-stop', () => killBot());

// ── Resource polling ──────────────────────────────────────────────────────────

/** Suma la RAM (RSS) de todos los procesos del grupo del bot (Linux, /proc). */
function botRamMB() {
  const pgid = botProcess?.pid;
  if (!pgid || process.platform !== 'linux') return 0;
  let pages = 0;
  try {
    for (const pid of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(pid)) continue;
      try {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        if (Number(fields[2]) !== pgid) continue; // fields[2] = pgrp
        pages += Number(fs.readFileSync(`/proc/${pid}/statm`, 'utf8').split(' ')[1]);
      } catch { /* el proceso terminó mientras se leía */ }
    }
  } catch { return 0; }
  return Math.round(pages * 4096 / 1024 / 1024);
}

setInterval(() => {
  if (!win || win.isDestroyed()) return;
  const uptime   = startTime ? Math.floor((Date.now() - startTime) / 1000) : 0;
  const totalmem = os.totalmem();
  const usedmem  = Math.round((totalmem - os.freemem()) / 1024 / 1024);

  send('resource-update', {
    ram:    botRamMB(),
    uptime,
    songs:  stats.songs,
    skips:  stats.skips,
    sysRam: usedmem,
    sysTot: Math.round(totalmem / 1024 / 1024),
  });
}, 2000);

// ── Bot play trigger (from Song List tab) ─────────────────────────────────────
ipcMain.on('bot-play', (_, query) => {
  if (!botProcess || typeof query !== 'string') return;
  const clean = query.replace(/[\r\n]+/g, ' ').trim().slice(0, 500);
  if (!clean) return;
  log(`[Launcher] Requesting: !play ${clean}\n`);
  // El bot vigila este archivo en su carpeta (ver src/index.js del bot)
  try {
    fs.writeFileSync(path.join(botDir, '.play-trigger'), clean);
  } catch (err) {
    log(`[Launcher] ❌ No se pudo enviar la canción: ${err.message}\n`, 'stderr');
  }
});

// ── Settings ──────────────────────────────────────────────────────────────────
ipcMain.handle('get-default-dir', () => path.join(os.homedir(), 'Ayame_discord_bot'));
ipcMain.handle('load-settings',   () => loadSettings());
ipcMain.on('save-settings', (_, d) => saveSettings(d));
