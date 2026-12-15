'use strict';

const $ = id => document.getElementById(id);

// Ilustraciones (carpeta art/, solo en local): si faltan, no se muestra nada.
document.querySelectorAll('img.art').forEach(img => {
  img.addEventListener('error', () => { img.style.display = 'none'; });
});

// ── State ──────────────────────────────────────────────────────────────────
const state = {
  running:    false,
  busy:       false,   // arrancando o parando
  restarting: false,
  autoScroll: true,
  lines:      0,
  counts:     { error: 0, warn: 0 },
  songs:      0,
  uptime:     0,
  botRam:     null,
  current:    null,    // canción sonando (de [AYAME:TRACK] o de la API)
  queueTotal: 0,
  live:       null,    // última foto de la API: { paused, autoplay, positionSec, ... }
};

// ── Ajustes ────────────────────────────────────────────────────────────────
// Del launcher (~/.ayame-launcher.json): carpeta, iniciar al abrir, bandeja.
// Del bot (.env): token, prefijo, tiempos, comandos con / y yt-dlp. El token
// no llega nunca a esta ventana: solo se sabe si hay uno guardado.
const settings = { botDir: '', autoStart: false, tray: false };
let env = null;       // última lectura del .env: { hasToken, values } o null
let setDirty = false;

const OPTS = { 'opt-slash': 'SLASH_COMMANDS', 'opt-ytdlp': 'YTDLP_AUTO_UPDATE', 'opt-autostart': 'autoStart', 'opt-tray': 'tray' };
const botDir = () => $('bot-dir-input').value.trim();

function setOpt(id, on) {
  const b = $(id);
  b.setAttribute('aria-pressed', String(!!on));
  b.querySelector('.pill').textContent = on ? 'SÍ' : 'NO';
}
const optOn = id => $(id).getAttribute('aria-pressed') === 'true';

function setStatus(text, kind = '') {
  $('set-status').textContent = text;
  $('set-status').className = kind;
}

function markDirty() {
  setDirty = true;
  setStatus('Cambios sin guardar.');
}

async function loadEnv() {
  const res = await window.ayame.readEnv(botDir());
  env = res.ok ? res : null;
  const v = env?.values ?? {};
  $('set-prefix').value = v.PREFIX ?? '';
  $('set-idle').value   = v.IDLE_TIMEOUT_MIN ?? '';
  $('set-alerts').value = v.ALERTS_EVERY_HOURS ?? '';
  $('set-logs').value   = v.LOG_KEEP_DAYS ?? '';
  setOpt('opt-slash', v.SLASH_COMMANDS ?? true);
  setOpt('opt-ytdlp', v.YTDLP_AUTO_UPDATE ?? true);
  $('set-token').value = '';
  ['set-prefix', 'set-idle', 'set-alerts', 'set-logs', 'set-token'].forEach(id => { $(id).disabled = !env; });
  $('token-note').textContent = !env ? '' : env.hasToken ? '· hay uno guardado' : '· falta: pégalo aquí';
  $('set-token').placeholder = env && !env.hasToken ? 'Pega aquí el token del bot' : 'Déjalo vacío para no cambiarlo';
  $('wizard').classList.toggle('show', !!env && !env.hasToken);
  if (!res.ok) setStatus(res.error, 'err');
}

async function initSettings() {
  const s = await window.ayame.loadSettings();
  settings.botDir    = s.botDir || await window.ayame.getDefaultDir();
  settings.autoStart = !!s.autoStart;
  settings.tray      = !!s.tray;
  $('bot-dir-input').value = settings.botDir;
  setOpt('opt-autostart', settings.autoStart);
  setOpt('opt-tray', settings.tray);
  await loadEnv();
  setDirty = false;
  setStatus('');
}

function saveLauncherSettings() {
  settings.botDir    = botDir();
  settings.autoStart = optOn('opt-autostart');
  settings.tray      = optOn('opt-tray');
  window.ayame.saveSettings({ ...settings });
}

async function saveAll() {
  document.querySelectorAll('#tab-settings .inp').forEach(i => i.classList.remove('bad'));
  saveLauncherSettings();
  if (!env) { await loadEnv(); if (!env) return; }

  const patch = {
    PREFIX:             $('set-prefix').value,
    IDLE_TIMEOUT_MIN:   Number($('set-idle').value),
    ALERTS_EVERY_HOURS: Number($('set-alerts').value),
    LOG_KEEP_DAYS:      Number($('set-logs').value),
    SLASH_COMMANDS:     optOn('opt-slash'),
    YTDLP_AUTO_UPDATE:  optOn('opt-ytdlp'),
    DISCORD_TOKEN:      $('set-token').value,
  };
  const before = env.values;
  const tokenChanged = !!patch.DISCORD_TOKEN.trim();
  const envChanged = tokenChanged || Object.keys(before).some(k => String(before[k]) !== String(patch[k]));
  if (!envChanged) { setDirty = false; setStatus('Guardado.', 'ok'); return; }

  const res = await window.ayame.writeEnv(botDir(), patch);
  if (!res.ok) {
    setStatus(res.error, 'err');
    const field = { PREFIX: 'set-prefix', IDLE_TIMEOUT_MIN: 'set-idle', ALERTS_EVERY_HOURS: 'set-alerts', LOG_KEEP_DAYS: 'set-logs', DISCORD_TOKEN: 'set-token' }[res.field];
    if (field) { $(field).classList.add('bad'); $(field).focus(); }
    return;
  }
  env = res;
  $('set-token').value = '';
  $('token-note').textContent = env.hasToken ? '· hay uno guardado' : '· falta: pégalo aquí';
  $('wizard').classList.toggle('show', !env.hasToken);
  setDirty = false;
  if (state.running) {
    setStatus('Guardado. Reiniciando el bot para aplicarlo…', 'ok');
    state.restarting = true;
    stopBot();
  } else {
    setStatus('Guardado. Se aplica la próxima vez que enciendas el bot.', 'ok');
  }
}

function paintSaveBtn() {
  $('set-save').textContent = state.running ? 'GUARDAR Y REINICIAR' : 'GUARDAR';
}

Object.keys(OPTS).forEach(id => $(id).addEventListener('click', () => { setOpt(id, !optOn(id)); markDirty(); }));
['set-prefix', 'set-idle', 'set-alerts', 'set-logs', 'set-token'].forEach(id => $(id).addEventListener('input', markDirty));
$('bot-dir-input').addEventListener('change', async () => { markDirty(); await loadEnv(); });
$('set-save').addEventListener('click', saveAll);
$('set-discard').addEventListener('click', async () => { await initSettings(); setStatus('Cambios descartados.'); });

// ── Pestañas ───────────────────────────────────────────────────────────────
function showTab(name) {
  document.querySelectorAll('.tab, .tab-gear').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
  document.querySelectorAll('.panel').forEach(p => p.classList.toggle('active', p.id === 'tab-' + name));
  if (name === 'runtime' && state.autoScroll) $('runtime-console').scrollTop = $('runtime-console').scrollHeight;
}
document.querySelectorAll('.tab, .tab-gear').forEach(b => b.addEventListener('click', () => showTab(b.dataset.tab)));
document.querySelectorAll('[data-go]').forEach(b => b.addEventListener('click', () => showTab(b.dataset.go)));

// ── Ventana ────────────────────────────────────────────────────────────────
// Sin botones de ventana: se cierra con "Cerrar launcher" (Inicio) o Alt+F4,
// se minimiza desde la barra de tareas y doble clic en la barra de arriba maximiza.
$('quit-btn').addEventListener('click',  () => window.ayame.close());

// ── Barras de stats ────────────────────────────────────────────────────────
// Cada barra: [clave, etiqueta]. El valor y el porcentaje se pintan en paintStat.
function buildStats(containerId, defs) {
  const box = $(containerId);
  defs.forEach(([key, label]) => {
    const stat = el('div', 'stat');
    stat.dataset.k = key;
    const lbl = el('span', 'lbl', label);
    lbl.append(el('span', 'val', '—'));
    stat.append(el('div', 'fill'), lbl);
    box.append(stat);
  });
}
function paintStat(containerId, key, value, ratio) {
  const stat = $(containerId).querySelector(`[data-k="${key}"]`);
  stat.querySelector('.val').textContent = value;
  const r = Math.max(0, Math.min(1, ratio || 0));
  stat.querySelector('.fill').style.width = `calc(120px + (100% - 120px) * ${r})`;
}
buildStats('home-stats', [['up', 'ACTIVA'], ['songs', 'CANCIONES'], ['queue', 'COLA'], ['ram', 'RAM BOT']]);
buildStats('con-stats',  [['lines', 'LÍNEAS'], ['warn', 'AVISOS'], ['error', 'ERRORES']]);

function paintHomeStats() {
  paintStat('home-stats', 'up',    state.running ? formatUptime(state.uptime) : '—', state.uptime / (6 * 3600));
  paintStat('home-stats', 'songs', String(state.songs), state.songs / 50);
  paintStat('home-stats', 'queue', String(state.queueTotal), state.queueTotal / 20);
  paintStat('home-stats', 'ram',   state.botRam ? `${state.botRam} MB` : '—', (state.botRam || 0) / 512);
  $('cnt-songs').textContent = state.songs;
}
function paintConsoleStats() {
  paintStat('con-stats', 'lines', state.lines.toLocaleString('es'), state.lines / 2000);
  paintStat('con-stats', 'warn',  String(state.counts.warn),  state.counts.warn / 20);
  paintStat('con-stats', 'error', String(state.counts.error), state.counts.error / 20);
}

// ── Estado del bot ─────────────────────────────────────────────────────────
const QUOTES = {
  on:       ['“余だよ！ Konnakiri, Ningen-sama.”',
             'Oni de 1,500 años y presidenta del consejo del inframundo. Hoy pone música en tus canales de voz y avisa de juegos gratis. No le tires frijoles.'],
  off:      ['“待鬼… Ayame está dormida.”',
             'Pulsa ESTADO para despertarla: cargará los comandos, se conectará a Discord y recuperará la cola guardada.'],
  starting: ['“ふぁ… ya voy, ya voy.”', 'Arrancando el bot y conectando con Discord…'],
  stopping: ['“おつなきりー！”', 'Saliendo del canal de voz y cerrando el bot…'],
};

function paintPower() {
  const mode = state.busy ? (state.running ? 'stopping' : 'starting') : (state.running ? 'on' : 'off');
  const [quote, desc] = QUOTES[mode];
  $('home-quote').textContent = quote;
  $('home-desc').textContent  = desc;

  const bars = $('power').querySelectorAll('.pbar');
  const lit  = mode === 'off' ? 1 : mode === 'on' ? 3 : 2;
  bars.forEach((b, i) => b.classList.toggle('lit', i >= 3 - lit));
  $('power').classList.toggle('busy', state.busy);
  $('power-text').textContent = { on: 'EN LÍNEA', off: 'DORMIDA', starting: 'DESPERTANDO', stopping: 'APAGANDO' }[mode];
  $('power').setAttribute('aria-label', state.running ? 'Detener el bot' : 'Iniciar el bot');
  $('power').disabled = state.busy;
  $('restart-btn').disabled = !state.running || state.busy;

  $('search-btn').disabled = !state.running;
  $('search-status').textContent = state.running ? 'Escribe una canción o pega un enlace.' : 'Inicia el bot para pedir canciones.';
  paintSongsSub();
  paintControls();
  paintSaveBtn();
}

async function startBot() {
  const dir = botDir();
  if (!dir || state.running || state.busy) return;
  // Sin token el bot no puede entrar a Discord: a Ajustes, con la guía de primera vez.
  const res = await window.ayame.readEnv(dir);
  if (!res.ok || !res.hasToken) {
    await loadEnv();
    showTab('settings');
    if (res.ok) setStatus('Falta el token de Discord: pégalo y pulsa Guardar.', 'err');
    return;
  }
  state.busy = true;
  paintPower();
  window.ayame.start(dir);
}
function stopBot() {
  if (!state.running || state.busy) return;
  state.busy = true;
  paintPower();
  window.ayame.stop();
}

$('power').addEventListener('click', () => state.running ? stopBot() : startBot());
$('restart-btn').addEventListener('click', () => {
  if (!state.running) return;
  state.restarting = true;
  stopBot();
});

window.ayame.onStarted(() => {
  state.running = true;
  state.busy    = false;
  state.songs   = 0;
  $('con-sub').textContent = `NPM START · ${botDir()}`;
  appendRuntime('🌸 Ayame se está despertando…', 'ok');
  paintPower();
  paintHomeStats();
});

window.ayame.onStopped(code => {
  const restart = state.restarting;
  state.running = false;
  state.busy    = false;
  state.restarting = false;
  state.uptime  = 0;
  state.botRam  = null;
  state.live    = null;
  appendRuntime(`[Launcher] El bot se detuvo (código ${code})`, 'warn');
  $('cnt-guilds').textContent = '—';
  $('party').replaceChildren();
  updateNowPlaying(null);
  renderQueue([], 0);
  paintPower();
  paintHomeStats();
  if (restart) startBot();
});

// ── Consola ────────────────────────────────────────────────────────────────
const ERROR_PATTERNS = [
  /error/i, /exception/i, /uncaught/i, /unhandled/i,
  /ENOENT/i, /ECONNREFUSED/i, /ETIMEDOUT/i, /fatal/i,
  /\[Player Error\]/i, /\[Stream Error\]/i, /\[Command:/i,
  /AbortError/i, /failed/i, /✗/i,
];
const WARN_PATTERNS = [
  /warn/i, /deprecated/i, /missing/i, /timeout/i,
  /\[Voice WS Close\]/i, /reconnect/i,
];
const OK_PATTERNS    = [/online as/i, /🌸/, /✅/, /ready/i];
const MUSIC_PATTERNS = [/\[(Resolver|Stream|Player|Queue|Lyrics|Autoplay|Filter)/i, /\b(play|skip|now playing)\b/i];
const SYS_PATTERNS   = [/^\[Launcher\]/, /^\[API\]/, /^>/];

// Clase de la línea: error | warn | music | ok | sys | info
function classifyLine(text) {
  if (ERROR_PATTERNS.some(r => r.test(text))) return 'error';
  if (WARN_PATTERNS.some(r => r.test(text)))  return 'warn';
  if (OK_PATTERNS.some(r => r.test(text)))    return 'ok';
  if (MUSIC_PATTERNS.some(r => r.test(text))) return 'music';
  if (SYS_PATTERNS.some(r => r.test(text)))   return 'sys';
  return 'info';
}
const TAGS = { error: ['ERR', 'k-err', 'c-err'], warn: ['WARN', 'k-warn', 'c-warn'], ok: ['OK', 'k-ok', 'c-ok'],
               music: ['MUSIC', 'k-music', 'c-music'], sys: ['SYS', 'k-sys', 'c-sys'], info: ['INFO', 'k-info', 'c-info'] };

const MAX_LINES = 500;
const clock = () => new Date().toLocaleTimeString('es', { hour12: false });
// Quita los códigos de color ANSI (el bot corre con FORCE_COLOR)
const stripAnsi = s => s.replace(/\x1b\[[0-9;]*m/g, '');

function appendRuntime(text, forceClass) {
  const con = $('runtime-console');
  const cls = forceClass || classifyLine(text);
  const [tag, kCls, cCls] = TAGS[cls];
  const line = el('div', `log-line ${cCls}`);
  line.append(el('span', 't', clock()), el('span', `k ${kCls}`, tag), el('span', 'm', text));
  con.append(line);
  while (con.children.length > MAX_LINES) con.firstChild.remove();
  state.lines++;
  $('runtime-count').textContent = `${con.children.length} LÍNEAS`;
  paintConsoleStats();
  if (state.autoScroll) con.scrollTop = con.scrollHeight;
}

document.querySelectorAll('#con-filters .seg').forEach(b => b.addEventListener('click', () => {
  document.querySelectorAll('#con-filters .seg').forEach(x => x.classList.toggle('active', x === b));
  $('runtime-console').dataset.filter = b.dataset.filter;
  $('runtime-console').scrollTop = $('runtime-console').scrollHeight;
}));
$('runtime-clear').addEventListener('click', () => {
  $('runtime-console').replaceChildren();
  $('runtime-count').textContent = '0 LÍNEAS';
});
$('runtime-scroll').addEventListener('click', () => {
  state.autoScroll = !state.autoScroll;
  $('runtime-scroll').textContent = `AUTO-SCROLL: ${state.autoScroll ? 'ON' : 'OFF'}`;
  $('runtime-scroll').setAttribute('aria-pressed', String(state.autoScroll));
});
$('copy-btn').addEventListener('click', async () => {
  const text = [...$('runtime-console').children].map(l => l.textContent).join('\n');
  try {
    await navigator.clipboard.writeText(text);
    $('copy-text').textContent = '¡Copiado!';
  } catch {
    $('copy-text').textContent = 'No se pudo copiar';
  }
  setTimeout(() => { $('copy-text').textContent = 'Copiar todo'; }, 1500);
});

// ── Logs ───────────────────────────────────────────────────────────────────
function appendLog(text, level) {
  const list = $('logs-list');
  const entry = el('article', `entry ${level}`);
  const txt = el('div', 'txt');
  txt.append(el('span', 'msg', text.trim()), el('span', 'time', clock()));
  entry.append(el('span', 'chip', level === 'error' ? 'ERROR' : 'AVISO'), txt);
  $('logs-empty').style.display = 'none';
  list.append(entry);
  while (list.querySelectorAll('.entry').length > MAX_LINES) list.querySelector('.entry').remove();
  state.counts[level]++;
  paintLogCounts();
  list.scrollTop = list.scrollHeight;
}
function paintLogCounts() {
  const { error, warn } = state.counts;
  $('lf-all').textContent   = error + warn;
  $('lf-error').textContent = error;
  $('lf-warn').textContent  = warn;
  const n = error + warn;
  $('logs-sub').textContent = `${n} ENTRADA${n === 1 ? '' : 'S'} EN ESTA SESIÓN`;
  paintConsoleStats();
}
document.querySelectorAll('#logs-filters .seg').forEach(b => b.addEventListener('click', () => {
  document.querySelectorAll('#logs-filters .seg').forEach(x => x.classList.toggle('active', x === b));
  $('logs-list').dataset.filter = b.dataset.filter;
}));
$('logs-clear').addEventListener('click', () => {
  $('logs-list').querySelectorAll('.entry').forEach(e => e.remove());
  $('logs-empty').style.display = '';
  state.counts = { error: 0, warn: 0 };
  paintLogCounts();
});

// ── Salida del bot ─────────────────────────────────────────────────────────
window.ayame.onLog(({ text, stream }) => {
  text.split('\n').forEach(raw => {
    const line = stripAnsi(raw);
    if (!line.trim()) return;
    if (line.startsWith('[AYAME:')) { parseDJState(line); return; }
    const cls = stream === 'stderr' && classifyLine(line) !== 'warn' ? 'error' : classifyLine(line);
    appendRuntime(line, cls);
    if (cls === 'error' || cls === 'warn') appendLog(line, cls);
  });
});

// ── Recursos (cada 2 s desde main) ─────────────────────────────────────────
window.ayame.onResources(({ bot, launcher, uptime, songs }) => {
  state.uptime = uptime;
  state.songs  = songs;
  state.botRam = bot?.ram ?? null;
  const ram = launcher.ram + (bot?.ram ?? 0);
  const cpu = launcher.cpu + (bot?.cpu ?? 0);
  $('home-res').textContent = `RAM ${ram} MB · CPU ${cpu.toFixed(1)} %`;
  paintHomeStats();
});

function formatUptime(sec) {
  if (!sec) return '—';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}H ${m}M`;
  if (m > 0) return `${m}M ${s}S`;
  return `${s}S`;
}
function formatSec(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '—';
  const m = Math.floor(sec / 60);
  return `${m}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;
}

// ── Estado de la API local del bot (cada 2 s desde main) ──────────────────
// Da el número de servidores, la posición de la canción, pausa y autoplay.
const PARTY_COLORS = ['#DE3E28', '#3F3F48', '#5865F2', '#AD2128'];

window.ayame.onStatus(({ health, status }) => {
  if (!state.running) return;
  $('cnt-guilds').textContent = health?.guilds ?? '—';

  const queues = Array.isArray(status?.queues) ? status.queues : [];
  const party  = $('party');
  party.replaceChildren();
  queues.slice(0, 4).forEach((q, i) => {
    const name = typeof q.guildName === 'string' ? q.guildName : 'Servidor';
    const chip = el('span', 'party-chip', initials(name));
    chip.title = name;
    chip.style.background = PARTY_COLORS[i % PARTY_COLORS.length];
    party.append(chip);
  });

  const live = queues.find(q => q.current) ?? queues[0] ?? null;
  state.live = live;
  if (live?.current) {
    updateNowPlaying(live.current);
    renderQueue(live.tracks ?? [], live.total ?? 0);
  } else if (live) {
    updateNowPlaying(null);
    renderQueue(live.tracks ?? [], live.total ?? 0);
  }
  paintSongsSub();
  paintControls();
});

function initials(name) {
  const words = name.replace(/[^\p{L}\p{N} ]/gu, ' ').trim().split(/\s+/).filter(Boolean);
  return (words.length > 1 ? words[0][0] + words[1][0] : (words[0] || '?').slice(0, 2)).toUpperCase();
}

function paintSongsSub() {
  const sub = $('songs-sub');
  if (!state.running) sub.textContent = 'EL BOT ESTÁ DORMIDO';
  else if (state.live?.guildName) sub.textContent = `SERVIDOR «${state.live.guildName}»`;
  else sub.textContent = 'EN LÍNEA · SIN MÚSICA TODAVÍA';
}

// ── Sonando ahora y cola ───────────────────────────────────────────────────
function parseDJState(line) {
  try {
    const track = line.match(/^\[AYAME:TRACK\] ({.+})/);
    const queue = line.match(/^\[AYAME:QUEUE\] ({.+})/);
    if (track) updateNowPlaying(JSON.parse(track[1]));
    if (queue) {
      const { tracks = [], total = tracks.length } = JSON.parse(queue[1]);
      renderQueue(tracks, total);
    }
    if (line.startsWith('[AYAME:IDLE]')) { updateNowPlaying(null); renderQueue([], 0); }
  } catch {}
}

// Barra de progreso por segmentos, como una barra de vida
const SEGS = 24;
for (let i = 0; i < SEGS; i++) $('np-segs').append(el('span'));

function updateNowPlaying(track) {
  state.current = track;
  $('np-card').classList.toggle('idle', !track);
  if (!track) {
    $('home-np-title').textContent = 'Nada sonando';
    $('home-np-time').textContent  = '';
    $('np-req').textContent = '';
    paintProgress();
    return;
  }
  const title = track.title || '—';
  $('home-np-title').textContent = title;
  $('np-title').textContent = title;
  $('np-req').textContent   = track.requester ? `pedida por ${track.requester}` : '';
  $('np-meta').textContent  = [track.duration, sourceOf(track.url)].filter(Boolean).join(' · ');
  const img = $('np-thumb');
  const src = safeImgUrl(track.thumbnail);
  img.style.display = src ? '' : 'none';
  img.onerror = () => { img.style.display = 'none'; };
  if (src) { if (img.src !== src) img.src = src; } else img.removeAttribute('src');
  paintProgress();
}

function sourceOf(url) {
  if (typeof url !== 'string') return '';
  if (/youtu\.?be/.test(url)) return 'YouTube';
  if (/soundcloud/.test(url)) return 'SoundCloud';
  return '';
}

function paintProgress() {
  const t   = state.current;
  const pos = state.live?.current && t && state.live.current.title === t.title ? state.live.positionSec : null;
  const dur = state.live?.current?.durationSec;
  const ratio = pos != null && dur ? pos / dur : 0;
  $('np-segs').querySelectorAll('span').forEach((s, i) => s.classList.toggle('on', i < Math.round(ratio * SEGS)));
  const time = pos != null && dur ? `${formatSec(pos)} / ${formatSec(dur)}` : (t?.duration || '');
  $('np-time').textContent = time;
  $('home-np-time').textContent = t ? time : '';
}

function paintControls() {
  const ready = state.running && !!state.live;
  const playing = ready && !!state.live.current;
  $('pause-btn').disabled = !playing;
  $('skip-btn').disabled  = !playing;
  $('stop-music-btn').disabled = !playing;
  $('autoplay-btn').disabled = !ready;
  const paused = !!state.live?.paused;
  $('pause-btn').textContent = paused ? '▶' : 'II';
  $('pause-btn').setAttribute('aria-label', paused ? 'Reanudar' : 'Pausar');
  const auto = !!state.live?.autoplay;
  $('autoplay-btn').textContent = `AUTOPLAY ${auto ? 'ON' : 'OFF'}`;
  $('autoplay-btn').classList.toggle('on', auto);
  $('autoplay-btn').setAttribute('aria-pressed', String(auto));
  $('queue-meta').textContent = state.live
    ? `FILTRO: ${(state.live.filter || 'ninguno').toUpperCase()} · AUTOPLAY ${auto ? 'ON' : 'OFF'}`
    : '';
  paintProgress();
}

async function control(action, opts = {}) {
  const res = await window.ayame.control(action, { guildId: state.live?.guildId, ...opts });
  if (!res?.ok) appendRuntime(`[Launcher] No se pudo hacer "${action}"`, 'warn');
}
$('pause-btn').addEventListener('click', () => control(state.live?.paused ? 'resume' : 'pause'));
$('skip-btn').addEventListener('click', () => control('skip'));
$('stop-music-btn').addEventListener('click', () => control('stop'));
$('autoplay-btn').addEventListener('click', () => control('autoplay', { enabled: !state.live?.autoplay }));

const queueEmpty = $('queue-empty');

// El bot envía solo las primeras canciones; `total` es la cola completa.
function renderQueue(tracks, total = tracks.length) {
  state.queueTotal = total;
  const list = $('queue-list');
  list.replaceChildren();
  $('queue-count').textContent = total ? `${total} canci${total === 1 ? 'ón' : 'ones'}` : '';
  paintHomeStats();
  if (!tracks.length) { list.append(queueEmpty); return; }
  // Nodos DOM con textContent: los títulos vienen de YouTube y nunca son HTML.
  tracks.forEach((t, i) => {
    const row = el('div', 'q-row');
    row.append(
      el('span', 'q-num', `—${String(i + 1).padStart(2, '0')}`),
      el('span', 'q-title', t.title || 'Sin título'),
      el('span', 'q-by', t.requester || ''),
      el('span', 'q-dur', t.duration || '—'),
    );
    list.append(row);
  });
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function safeImgUrl(url) {
  return typeof url === 'string' && /^https:\/\//.test(url) ? url : '';
}

// ── Pedir canciones ────────────────────────────────────────────────────────
$('search-input').addEventListener('keydown', e => {
  if (e.key === 'Enter' && !$('search-btn').disabled) triggerPlay();
});
$('search-btn').addEventListener('click', triggerPlay);

function triggerPlay() {
  const query = $('search-input').value.trim();
  if (!query || !state.running) return;
  window.ayame.play(query);
  $('search-status').textContent = `Pedido: ${query}`;
  $('search-input').value = '';
  setTimeout(() => {
    if ($('search-status').textContent.startsWith('Pedido:'))
      $('search-status').textContent = 'Enviado. Esperando a que Ayame la ponga…';
  }, 2000);
}

// ── Init ───────────────────────────────────────────────────────────────────
paintPower();
paintHomeStats();
paintConsoleStats();
paintLogCounts();
updateNowPlaying(null);
initSettings().then(() => { if (settings.autoStart) startBot(); });
