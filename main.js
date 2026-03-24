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

const settingsPath = path.join(os.homedir(), '.ayame-launcher.json');
function loadSettings() {
  try { return JSON.parse(fs.readFileSync(settingsPath, 'utf8')); } catch { return {}; }
}
function saveSettings(data) {
  try { fs.writeFileSync(settingsPath, JSON.stringify(data, null, 2)); } catch {}
}

function createWindow() {
  win = new BrowserWindow({
    width: 1160, height: 720,
    minWidth: 900, minHeight: 600,
    frame: false,
    backgroundColor: '#0d0d12',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js'),
    },
  });
  win.loadFile('index.html');
}

app.whenReady().then(createWindow);
app.on('window-all-closed', () => { killBot(); app.quit(); });

ipcMain.on('win-minimize', () => win.minimize());
ipcMain.on('win-maximize', () => win.isMaximized() ? win.unmaximize() : win.maximize());
ipcMain.on('win-close',    () => { killBot(); app.quit(); });

// ── Bot process ───────────────────────────────────────────────────────────────
ipcMain.on('bot-start', (event, dir) => {
  if (botProcess) return;
  botDir    = dir;
  startTime = Date.now();
  stats     = { songs: 0, skips: 0 };

  botProcess = spawn('npm', ['start'], {
    cwd: dir, shell: true,
    detached: true,
    env: { ...process.env, FORCE_COLOR: '1' },
  });

  botProcess.stdout.on('data', d => {
    const text = d.toString();
    win.webContents.send('bot-log', { text, stream: 'stdout' });

    // Track stats from structured logs
    if (text.includes('[AYAME:TRACK]')) stats.songs++;
    if (text.includes('[Stream]'))      stats.songs++;
    if (text.includes('⏭️') || text.includes('[skip]')) stats.skips++;
  });

  botProcess.stderr.on('data', d => {
    win.webContents.send('bot-log', { text: d.toString(), stream: 'stderr' });
  });

  botProcess.on('close', code => {
    win.webContents.send('bot-stopped', code);
    botProcess = null;
    startTime  = null;
  });

  win.webContents.send('bot-started');
});

function killBot() {
  if (!botProcess) return;
  try { process.kill(-botProcess.pid, 'SIGKILL'); } catch {
    try { botProcess.kill('SIGKILL'); } catch {}
  }
  botProcess = null;
  startTime  = null;
}

ipcMain.on('bot-stop', () => { killBot(); win.webContents.send('bot-stopped', 0); });

// ── Resource polling ──────────────────────────────────────────────────────────
setInterval(() => {
  if (!win) return;
  const mem     = process.memoryUsage();
  const uptime  = startTime ? Math.floor((Date.now() - startTime) / 1000) : 0;
  const totalmem = os.totalmem();
  const freemem  = os.freemem();
  const usedmem  = Math.round((totalmem - freemem) / 1024 / 1024);

  win.webContents.send('resource-update', {
    ram:    Math.round(mem.rss / 1024 / 1024),
    uptime,
    songs:  stats.songs,
    skips:  stats.skips,
    sysRam: usedmem,
    sysTot: Math.round(totalmem / 1024 / 1024),
  });
}, 2000);

// ── Bot play trigger (from Song List tab) ─────────────────────────────────────
ipcMain.on('bot-play', (_, query) => {
  if (!botProcess) return;
  // Write !play command to bot's stdin if supported, otherwise log it
  win.webContents.send('bot-log', { text: `[Launcher] Requesting: !play ${query}\n`, stream: 'stdout' });
  // Inject via IPC back to bot through a temp file trigger
  const triggerPath = path.join(botDir, '.play-trigger');
  fs.writeFileSync(triggerPath, query);
});

// ── Settings ──────────────────────────────────────────────────────────────────
ipcMain.handle('get-default-dir', () => path.join(os.homedir(), 'Ayame_discord_bot'));
ipcMain.handle('load-settings',   () => loadSettings());
ipcMain.on('save-settings', (_, d) => saveSettings(d));