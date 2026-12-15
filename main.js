'use strict';

const { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage } = require('electron');
const { spawn, spawnSync } = require('child_process');
const path = require('path');
const os   = require('os');
const fs   = require('fs');
const readline = require('readline');
const http = require('http');
const { createMonitor } = require('./resources');
const envfile = require('./envfile');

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
  const clean = {
    botDir:    typeof data?.botDir === 'string' ? data.botDir : '',
    autoStart: !!data?.autoStart,
    tray:      !!data?.tray,
  };
  try { fs.writeFileSync(settingsPath, JSON.stringify(clean, null, 2)); } catch {}
  applyTray(clean.tray);
}

// ── Bandeja del sistema ───────────────────────────────────────────────────────
// Con "Minimizar a la bandeja", cerrar la ventana (Alt+F4) la esconde y el bot
// sigue sonando; se sale de verdad con "Cerrar launcher" o desde la bandeja.
let tray = null;
let appQuitting = false; // salida de verdad (no esconder en la bandeja)
function showWindow() {
  if (!win || win.isDestroyed()) return;
  win.show();
  win.focus();
}
function applyTray(enabled) {
  if (!enabled) { tray?.destroy(); tray = null; return; }
  if (tray || !app.isReady()) return;
  const icon = nativeImage.createFromPath(path.join(__dirname, 'icon.png')).resize({ width: 16, height: 16 });
  tray = new Tray(icon);
  tray.setToolTip('Ayame');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Abrir Ayame', click: showWindow },
    { type: 'separator' },
    { label: 'Salir (apaga el bot)', click: () => app.quit() },
  ]));
  tray.on('click', showWindow);
}

/** Envía a la ventana solo si sigue viva (evita "Object has been destroyed"). */
function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}
function log(text, stream = 'stdout') { send('bot-log', { text, stream }); }

function createWindow() {
  win = new BrowserWindow({
    width: 1280, height: 780,
    minWidth: 1040, minHeight: 680,
    frame: false,
    backgroundColor: '#E4E4E6',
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

  win.on('close', e => {
    if (tray && !quitting && !appQuitting) { e.preventDefault(); win.hide(); }
  });

  win.loadFile('index.html');
}

// Solo una ventana del launcher: si ya hay una abierta, la segunda le pasa el
// foco y se cierra (dos launchers arrancarían dos bots con el mismo token).
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    showWindow();
  });
  app.whenReady().then(start);
}

function start() {
  createWindow();
  applyTray(!!loadSettings().tray);
}
app.on('window-all-closed', () => app.quit());
// Antes de salir se espera a que el bot cierre, para que deje el canal de voz.
app.on('before-quit', event => {
  appQuitting = true;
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
  api       = null;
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
    api        = null;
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

// ── API local del bot ─────────────────────────────────────────────────────────
// El bot escucha en 127.0.0.1 y deja el puerto y un token en .ayame-api.json
// (ver src/api.js del bot). De ahí salen los servidores, la posición de la
// canción, la pausa y el autoplay, y por ahí van los botones de Canciones.

let api     = null; // { port, token } de la sesión actual
let polling = false;

function readApiInfo() {
  try {
    const info = JSON.parse(fs.readFileSync(path.join(botDir, '.ayame-api.json'), 'utf8'));
    // Un archivo de una sesión anterior (el bot se cerró de golpe) no vale.
    if (!(Date.parse(info.startedAt) >= startTime - 2000)) return null;
    if (!Number.isInteger(info.port) || typeof info.token !== 'string') return null;
    return { port: info.port, token: info.token };
  } catch { return null; }
}

function apiRequest(method, route, body) {
  return new Promise((resolve, reject) => {
    if (!api) return reject(new Error('API no disponible'));
    const data = body ? JSON.stringify(body) : null;
    const headers = { Authorization: `Bearer ${api.token}` };
    if (data) Object.assign(headers, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) });
    const req = http.request({ host: '127.0.0.1', port: api.port, path: route, method, headers, timeout: 1500 }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { if (text.length < 1_000_000) text += chunk; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(text) }); }
        catch { reject(new Error('respuesta no válida')); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

setInterval(async () => {
  if (!botProcess || stopping || polling) return;
  polling = true;
  try {
    if (!api) api = readApiInfo();
    if (!api) return;
    const [health, status] = await Promise.all([apiRequest('GET', '/health'), apiRequest('GET', '/status')]);
    if (health.status === 200 && status.status === 200) send('bot-status', { health: health.body, status: status.body });
  } catch {
    api = null; // se vuelve a leer el archivo en la próxima vuelta
  } finally {
    polling = false;
  }
}, 2000);

const CONTROL_ACTIONS = new Set(['pause', 'resume', 'skip', 'stop', 'autoplay']);

ipcMain.handle('bot-control', async (_, action, opts) => {
  if (!botProcess || !api || !CONTROL_ACTIONS.has(action)) return { ok: false };
  const body = { action };
  if (action === 'autoplay') body.enabled = opts?.enabled === true;
  if (typeof opts?.guildId === 'string' && /^\d{5,25}$/.test(opts.guildId)) body.guildId = opts.guildId;
  try {
    const res = await apiRequest('POST', '/control', body);
    return { ok: res.status === 200 };
  } catch {
    return { ok: false };
  }
});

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

// .env del bot (pantalla de Ajustes). El token nunca se envía a la ventana.
ipcMain.handle('env-read', (_, dir) => {
  if (!isBotDir(dir)) return { ok: false, error: 'Esa carpeta no es la del bot (falta package.json).' };
  return { ok: true, ...envfile.readEnv(dir) };
});
ipcMain.handle('env-write', (_, dir, patch) => {
  if (!isBotDir(dir)) return { ok: false, error: 'Esa carpeta no es la del bot (falta package.json).' };
  try { return { ok: true, ...envfile.writeEnv(dir, patch) }; }
  catch (err) { return { ok: false, error: err.message, field: err.field ?? null }; }
});
ipcMain.on('save-settings', (_, d) => saveSettings(d));
