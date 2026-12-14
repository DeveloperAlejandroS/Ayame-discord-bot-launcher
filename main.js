'use strict';

const { app, BrowserWindow, ipcMain } = require('electron');
const { spawn, spawnSync } = require('child_process');
const path = require('path');
const os   = require('os');
const fs   = require('fs');
const readline = require('readline');
const { createMonitor } = require('./resources');

let win;
let botProcess  = null;
let botDir      = '';
let startTime   = null;
let stopping    = false; // Stop pulsado, esperando a que el bot cierre
let quitting    = false; // se sale del launcher en cuanto el bot cierre
let stats       = { songs: 0, skips: 0 };

const STOP_GRACE_MS = 5000;
const IS_WIN        = process.platform === 'win32';
const SYSTEM32      = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');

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
app.on('window-all-closed', () => app.quit());
// Antes de salir se espera a que el bot cierre, para que deje el canal de voz.
app.on('before-quit', event => {
  if (!botProcess) { monitor.stop(); return; }
  event.preventDefault();
  quitting = true;
  if (win && !win.isDestroyed()) win.hide();
  killBot();
});

ipcMain.on('win-minimize', () => win?.minimize());
ipcMain.on('win-maximize', () => win?.isMaximized() ? win.unmaximize() : win?.maximize());
ipcMain.on('win-close',    () => app.quit());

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

  clearPlayRequests(); // que no suene una petición de la sesión anterior

  const env = { ...process.env, FORCE_COLOR: '1' };
  if (IS_WIN) env.AYAME_LAUNCHER = '1'; // el bot atiende "shutdown" por su entrada estándar
  // Windows: npm es un .cmd y solo se puede lanzar a través de cmd.exe. La orden
  // es fija (la carpeta va en cwd), así que no hay texto del usuario en la shell.
  // Linux/macOS: sin shell; detached crea un grupo de procesos propio para poder
  // parar npm y el node del bot juntos.
  const proc = IS_WIN
    ? spawn(path.join(SYSTEM32, 'cmd.exe'), ['/d', '/s', '/c', 'npm start'], { cwd: dir, env, windowsHide: true })
    : spawn('npm', ['start'], { cwd: dir, env, detached: true });
  botProcess = proc;

  // Se lee por líneas completas: un bloque de salida puede cortar por la mitad
  // una línea [AYAME:*] larga o un carácter.
  readline.createInterface({ input: proc.stdout }).on('line', line => {
    log(`${line}\n`, 'stdout');
    // Estadísticas a partir de las líneas estructuradas del bot
    if (line.startsWith('[AYAME:TRACK]')) stats.songs++;
    if (line.startsWith('[AYAME:SKIP]'))  stats.skips++;
  });
  readline.createInterface({ input: proc.stderr }).on('line', line => log(`${line}\n`, 'stderr'));
  proc.stdin.on('error', () => {}); // el bot ya había cerrado

  proc.on('error', err => {
    log(`[Launcher] ❌ No se pudo arrancar el bot: ${err.message}\n`, 'stderr');
  });

  proc.on('close', code => {
    botProcess = null;
    startTime  = null;
    stopping   = false;
    clearTimeout(stopTimer);
    send('bot-stopped', code);
    if (quitting) app.quit();
  });

  send('bot-started');
});

function signalGroup(proc, signal) {
  try { process.kill(-proc.pid, signal); return; } catch {}
  try { proc.kill(signal); } catch {}
}

let stopTimer;

/**
 * Para el bot sin cortar en seco, para que salga del canal de voz: en
 * Linux/macOS con SIGTERM al grupo; en Windows, que no tiene SIGTERM entre
 * procesos, escribiendo "shutdown" en su entrada estándar. Si no cierra a
 * tiempo, se fuerza. Hasta que llega 'close' no se puede arrancar otro, así
 * nunca hay dos bots con el mismo token.
 */
function killBot() {
  const proc = botProcess;
  if (!proc || stopping) return;
  stopping = true;
  if (IS_WIN) proc.stdin.write('shutdown\n');
  else signalGroup(proc, 'SIGTERM');
  stopTimer = setTimeout(() => forceKill(proc), STOP_GRACE_MS);
}

function forceKill(proc) {
  if (IS_WIN) {
    // /T: también npm, yt-dlp y ffmpeg
    const r = spawnSync(path.join(SYSTEM32, 'taskkill.exe'), ['/PID', String(proc.pid), '/T', '/F'],
      { windowsHide: true, timeout: 5000 });
    if (r.error || r.status !== 0) proc.kill();
  } else {
    signalGroup(proc, 'SIGKILL');
  }
  // Si ni así llega 'close', no dejar el launcher abierto sin ventana.
  if (quitting) setTimeout(() => app.exit(1), 2000);
}

// 'bot-stopped' lo envía el evento 'close' del proceso: no se duplica aquí.
ipcMain.on('bot-stop', () => killBot());

// ── Resource polling ──────────────────────────────────────────────────────────

const monitor = createMonitor(() => app.getAppMetrics());

setInterval(() => {
  if (!win || win.isDestroyed()) return;
  const uptime   = startTime ? Math.floor((Date.now() - startTime) / 1000) : 0;

  send('resource-update', {
    ...monitor.read(botProcess?.pid), // bot y launcher: { ram (MB), cpu (%) }
    uptime,
    songs:  stats.songs,
    skips:  stats.skips,
  });
}, 2000);

// ── Bot play trigger (from Song List tab) ─────────────────────────────────────
ipcMain.on('bot-play', (_, query) => {
  if (!botProcess || typeof query !== 'string') return;
  const clean = query.replace(/[\r\n]+/g, ' ').trim().slice(0, 500);
  if (!clean) return;
  log(`[Launcher] Requesting: !play ${clean}\n`);
  playRequests.push(clean);
});

// El bot vigila este archivo en su carpeta (ver src/index.js del bot) y lo borra
// al leerlo. Solo cabe una petición: la siguiente espera a que desaparezca.
const playRequests = [];
const triggerFile  = () => path.join(botDir, '.play-trigger');

function clearPlayRequests() {
  playRequests.length = 0;
  try { fs.rmSync(triggerFile(), { force: true }); } catch {}
}

setInterval(() => {
  if (!botProcess || stopping || !playRequests.length || fs.existsSync(triggerFile())) return;
  const query = playRequests.shift();
  try {
    fs.writeFileSync(triggerFile(), query);
  } catch (err) {
    log(`[Launcher] ❌ No se pudo enviar la canción: ${err.message}\n`, 'stderr');
  }
}, 250);

// ── Settings ──────────────────────────────────────────────────────────────────
// Carpeta por defecto: el bot junto al launcher si está ahí; si no, en la carpeta personal.
ipcMain.handle('get-default-dir', () => {
  const home = path.join(os.homedir(), 'Ayame_discord_bot');
  return ['bot', 'Ayame_discord_bot'].map(d => path.join(__dirname, '..', d)).find(isBotDir) ?? home;
});
ipcMain.handle('load-settings',   () => loadSettings());
ipcMain.on('save-settings', (_, d) => saveSettings(d));
