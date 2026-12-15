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
  health:     null,    // último /health del bot: { version, uptimeSec, user, node, ytdlp, ffmpeg, ... }
  filters:    null,    // filtros que ofrece el bot (null: el bot no los anuncia)
  launcherRes: null,   // { ram, cpu } del launcher
  hasToken:   null,    // si el .env tiene token (nunca el valor)
  tab:        'home',
  listView:   'queue', // Canciones: 'queue' | 'history'
  alerts:     null,    // último /alerts
};

// ── Ajustes ────────────────────────────────────────────────────────────────
// Del launcher (~/.ayame-launcher.json): carpeta, iniciar al abrir, bandeja, abrir con Windows.
// Del bot (.env): token, prefijo, tiempos, comandos con / y yt-dlp. El token
// no llega nunca a esta ventana: solo se sabe si hay uno guardado.
const settings = { botDir: '', autoStart: false, tray: false, openAtLogin: false };
let env = null;       // última lectura del .env: { hasToken, values } o null
let setDirty = false;

const OPTS = { 'opt-slash': 'SLASH_COMMANDS', 'opt-ytdlp': 'YTDLP_AUTO_UPDATE', 'opt-autostart': 'autoStart', 'opt-tray': 'tray', 'opt-login': 'openAtLogin' };
const botDir = () => $('bot-dir-input').value.trim();

function setOpt(id, on) {
  const b = $(id);
  b.setAttribute('aria-pressed', String(!!on));
  b.querySelector('.pill').textContent = on ? 'ON' : 'OFF';
}
const optOn = id => $(id).getAttribute('aria-pressed') === 'true';

function setStatus(text, kind = '') {
  $('set-status').textContent = text;
  $('set-status').className = kind;
  if (kind === 'ok') toast(text.toUpperCase());
}

function markDirty() {
  setDirty = true;
  setStatus('Unsaved changes.');
}

async function loadEnv() {
  const res = await window.ayame.readEnv(botDir());
  env = res.ok ? res : null;
  state.hasToken = env ? env.hasToken : null;
  const v = env?.values ?? {};
  $('set-prefix').value = v.PREFIX ?? '';
  $('set-idle').value   = v.IDLE_TIMEOUT_MIN ?? '';
  $('set-alerts').value = v.ALERTS_EVERY_HOURS ?? '';
  $('set-logs').value   = v.LOG_KEEP_DAYS ?? '';
  setOpt('opt-slash', v.SLASH_COMMANDS ?? true);
  setOpt('opt-ytdlp', v.YTDLP_AUTO_UPDATE ?? true);
  $('set-token').value = '';
  ['set-prefix', 'set-idle', 'set-alerts', 'set-logs', 'set-token'].forEach(id => { $(id).disabled = !env; });
  $('token-note').textContent = !env ? '' : env.hasToken ? '· one is saved' : '· missing: paste it here';
  $('set-token').placeholder = env && !env.hasToken ? 'Paste the bot token here' : 'Leave empty to keep it';
  $('wizard').classList.toggle('show', !!env && !env.hasToken);
  if (!res.ok) setStatus(res.error, 'err');
}

async function initSettings() {
  const s = await window.ayame.loadSettings();
  settings.botDir    = s.botDir || await window.ayame.getDefaultDir();
  settings.autoStart = !!s.autoStart;
  settings.tray      = !!s.tray;
  settings.openAtLogin = !!s.openAtLogin;
  $('bot-dir-input').value = settings.botDir;
  setOpt('opt-autostart', settings.autoStart);
  setOpt('opt-tray', settings.tray);
  setOpt('opt-login', settings.openAtLogin);
  await loadEnv();
  setDirty = false;
  setStatus('');
}

function saveLauncherSettings() {
  settings.botDir    = botDir();
  settings.autoStart = optOn('opt-autostart');
  settings.tray      = optOn('opt-tray');
  settings.openAtLogin = optOn('opt-login');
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
  if (!envChanged) { setDirty = false; setStatus('Saved.', 'ok'); return; }

  const res = await window.ayame.writeEnv(botDir(), patch);
  if (!res.ok) {
    setStatus(res.error, 'err');
    const field = { PREFIX: 'set-prefix', IDLE_TIMEOUT_MIN: 'set-idle', ALERTS_EVERY_HOURS: 'set-alerts', LOG_KEEP_DAYS: 'set-logs', DISCORD_TOKEN: 'set-token' }[res.field];
    if (field) { $(field).classList.add('bad'); $(field).focus(); }
    return;
  }
  env = res;
  state.hasToken = env.hasToken;
  $('set-token').value = '';
  $('token-note').textContent = env.hasToken ? '· one is saved' : '· missing: paste it here';
  $('wizard').classList.toggle('show', !env.hasToken);
  setDirty = false;
  if (state.running) {
    setStatus('Saved. Restarting the bot to apply it…', 'ok');
    state.restarting = true;
    stopBot();
  } else {
    setStatus('Saved. It applies the next time you start the bot.', 'ok');
  }
}

function paintSaveBtn() {
  $('set-save').textContent = state.running ? 'Save & restart' : 'Save';
}

Object.keys(OPTS).forEach(id => $(id).addEventListener('click', () => { setOpt(id, !optOn(id)); markDirty(); }));
['set-prefix', 'set-idle', 'set-alerts', 'set-logs', 'set-token'].forEach(id => $(id).addEventListener('input', markDirty));
$('bot-dir-input').addEventListener('change', async () => { markDirty(); await loadEnv(); });
$('set-save').addEventListener('click', saveAll);
$('set-discard').addEventListener('click', async () => { await initSettings(); setStatus('Changes discarded.'); });

// ── Pestañas ───────────────────────────────────────────────────────────────
function showTab(name) {
  document.querySelectorAll('.tab, .tab-gear').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
  document.querySelectorAll('.panel').forEach(p => p.classList.toggle('active', p.id === 'tab-' + name));
  state.tab = name;
  if (name === 'runtime' && state.autoScroll) $('runtime-console').scrollTop = $('runtime-console').scrollHeight;
  if (name === 'songs' && state.listView === 'history') refreshHistory();
  if (name === 'alerts') refreshAlerts();
  if (name === 'health') { refreshToken(); paintHealth(); }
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
buildStats('home-stats', [['up', 'UPTIME'], ['songs', 'SONGS'], ['queue', 'QUEUE'], ['ram', 'BOT RAM']]);
buildStats('con-stats',  [['lines', 'LINES'], ['warn', 'WARNINGS'], ['error', 'ERRORS']]);

function paintHomeStats() {
  paintStat('home-stats', 'up',    state.running ? formatUptime(state.uptime) : '—', state.uptime / (6 * 3600));
  paintStat('home-stats', 'songs', String(state.songs), state.songs / 50);
  paintStat('home-stats', 'queue', String(state.queueTotal), state.queueTotal / 20);
  paintStat('home-stats', 'ram',   state.botRam ? `${state.botRam} MB` : '—', (state.botRam || 0) / 512);
  $('cnt-songs').textContent = state.songs;
}
function paintConsoleStats() {
  paintStat('con-stats', 'lines', state.lines.toLocaleString('en'), state.lines / 2000);
  paintStat('con-stats', 'warn',  String(state.counts.warn),  state.counts.warn / 20);
  paintStat('con-stats', 'error', String(state.counts.error), state.counts.error / 20);
}

// ── Estado del bot ─────────────────────────────────────────────────────────
const QUOTES = {
  on:       ['“余だよ！ Konnakiri, Ningen-sama.”',
             '1,500-year-old oni and president of the underworld student council. Today she plays music in your voice channels and tells you about free games. Please, no beans.'],
  off:      ['“待鬼… Ayame is asleep.”',
             'Press Start to wake her up: she loads the commands, connects to Discord and restores the saved queue.'],
  starting: ['“ふぁ… coming, coming.”', 'Starting the bot and connecting to Discord…'],
  stopping: ['“おつなきりー！”', 'Leaving the voice channel and shutting down…'],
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
  $('power').classList.toggle('on', mode === 'on');
  $('power-text').textContent = { on: 'Online', off: 'Asleep', starting: 'Waking up', stopping: 'Shutting down' }[mode];
  $('sp-text').textContent = $('power-text').textContent;
  $('statuspill').classList.toggle('on', mode === 'on');
  $('statuspill').classList.toggle('busy', state.busy);
  $('power').setAttribute('aria-label', state.running ? 'Stop the bot' : 'Start the bot');
  $('power').disabled = state.busy;
  $('restart-btn').disabled = !state.running || state.busy;

  $('search-btn').disabled = !state.running;
  $('search-status').textContent = state.running ? 'Type a song or paste a link.' : 'Start the bot to request songs.';
  paintSongsSub();
  paintControls();
  paintSaveBtn();
  paintHealth();
  if (!state.running) { paintAlerts(null); paintHistoryMsg('Start the bot to see the history.'); }
}

async function startBot() {
  const dir = botDir();
  if (!dir || state.running || state.busy) return;
  // Sin token el bot no puede entrar a Discord: a Ajustes, con la guía de primera vez.
  const res = await window.ayame.readEnv(dir);
  if (!res.ok || !res.hasToken) {
    await loadEnv();
    showTab('settings');
    if (res.ok) setStatus('The Discord token is missing: paste it and press Save.', 'err');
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
  appendRuntime('🌸 Ayame is waking up…', 'ok');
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
  state.health  = null;
  state.filters = null;
  state.alerts  = null;
  appendRuntime(`[Launcher] The bot stopped (code ${code})`, 'warn');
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
const clock = () => new Date().toLocaleTimeString('en-GB', { hour12: false });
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
  $('runtime-count').textContent = `${con.children.length} LINES`;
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
  $('runtime-count').textContent = '0 LINES';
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
    $('copy-text').textContent = 'Copied!';
  } catch {
    $('copy-text').textContent = 'Could not copy';
  }
  setTimeout(() => { $('copy-text').textContent = 'Copy all'; }, 1500);
});

// ── Logs ───────────────────────────────────────────────────────────────────
function appendLog(text, level) {
  const list = $('logs-list');
  const entry = el('article', `entry ${level}`);
  const txt = el('div', 'txt');
  txt.append(el('span', 'msg', text.trim()), el('span', 'time', clock()));
  entry.append(el('span', 'chip', level === 'error' ? 'ERROR' : 'WARN'), txt);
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
  $('logs-sub').textContent = `${n} ENTR${n === 1 ? 'Y' : 'IES'} THIS SESSION`;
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
  state.launcherRes = launcher;
  const ram = launcher.ram + (bot?.ram ?? 0);
  const cpu = launcher.cpu + (bot?.cpu ?? 0);
  $('home-res').textContent = `RAM ${ram} MB · CPU ${cpu.toFixed(1)} %`;
  paintHomeStats();
  if (state.tab === 'health') paintHealth();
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
  state.health  = health && typeof health === 'object' ? health : null;
  const ytFailing = state.health?.youtube?.status === 'failing';
  if (ytFailing && !state.ytWarned) toast('YOUTUBE IS FAILING · SEE HEALTH');
  state.ytWarned = ytFailing;
  state.filters = Array.isArray(status?.filters) ? status.filters.filter(f => typeof f === 'string') : null;
  $('cnt-guilds').textContent = health?.guilds ?? '—';

  const queues = Array.isArray(status?.queues) ? status.queues : [];
  const party  = $('party');
  party.replaceChildren();
  queues.slice(0, 4).forEach((q, i) => {
    const name = typeof q.guildName === 'string' ? q.guildName : 'Server';
    const chip = el('span', 'party-chip', initials(name));
    chip.title = name;
    chip.style.background = PARTY_COLORS[i % PARTY_COLORS.length];
    party.append(chip);
  });

  const live = queues.find(q => q.current) ?? queues[0] ?? null;
  state.live = live;
  state.liveAt = performance.now(); // desde aquí se cuenta el tiempo en local
  if (live?.current) {
    updateNowPlaying(live.current);
    renderQueue(live.tracks ?? [], live.total ?? 0);
  } else if (live) {
    updateNowPlaying(null);
    renderQueue(live.tracks ?? [], live.total ?? 0);
  }
  paintSongsSub();
  paintControls();
  if (state.tab === 'health') paintHealth();
});

function initials(name) {
  const words = name.replace(/[^\p{L}\p{N} ]/gu, ' ').trim().split(/\s+/).filter(Boolean);
  return (words.length > 1 ? words[0][0] + words[1][0] : (words[0] || '?').slice(0, 2)).toUpperCase();
}

function paintSongsSub() {
  const sub = $('songs-sub');
  if (!state.running) sub.textContent = 'THE BOT IS ASLEEP';
  else if (state.live?.guildName) sub.textContent = `SERVER «${state.live.guildName}»`;
  else sub.textContent = 'ONLINE · NO MUSIC YET';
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
const SEGS = 64;
for (let i = 0; i < SEGS; i++) $('np-segs').append(el('span'));
const segBars = [...$('np-segs').children];
const progressPainted = { lit: 0, ghost: false, time: null };

let lastTrackKey = '';
function updateNowPlaying(track) {
  state.current = track;
  const key = track ? `${track.title}|${track.url}` : '';
  if (key !== lastTrackKey) {
    lastTrackKey = key;
    // El historial cambia cuando empieza otra canción
    if (state.tab === 'songs' && state.listView === 'history') setTimeout(refreshHistory, 800);
  }
  $('np-card').classList.toggle('idle', !track);
  if (!track) {
    $('home-np-title').textContent = 'Nothing playing';
    $('home-np-time').textContent  = ''; progressPainted.time = null;
    $('np-req').textContent = '';
    paintProgress();
    return;
  }
  const title = track.title || '—';
  $('home-np-title').textContent = title;
  $('np-title').textContent = title;
  $('np-req').textContent   = track.requester ? `requested by ${track.requester}` : '';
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

// El bot dice por dónde va cada 2 s; entre medias el launcher sigue contando
// solo, así la barra y el reloj avanzan seguidos en vez de saltar de 2 en 2.
function livePosition() {
  const t = state.current;
  const live = state.live;
  if (!live?.current || !t || live.current.title !== t.title || !Number.isFinite(live.positionSec)) return null;
  const dur = live.current.durationSec || Infinity;
  const running = !live.paused && state.running;
  const extra = running && state.liveAt ? (performance.now() - state.liveAt) / 1000 : 0;
  return Math.min(dur, live.positionSec + Math.min(extra, 10)); // sin noticias 10 s: no inventar más
}

function paintProgress() {
  const t   = state.current;
  const pos = livePosition();
  const dur = state.live?.current?.durationSec;
  const ratio = seekRatio ?? (pos != null && dur ? pos / dur : 0);
  // Only touch the bars that changed: repainting 64 bars 4 times a second is wasted work.
  const lit = Math.floor(ratio * SEGS);
  const ghost = seekRatio != null;
  if (lit !== progressPainted.lit || ghost !== progressPainted.ghost) {
    const bars = segBars;
    const from = ghost !== progressPainted.ghost ? 0 : Math.min(lit, progressPainted.lit);
    const to   = ghost !== progressPainted.ghost ? SEGS : Math.max(lit, progressPainted.lit);
    for (let i = Math.max(0, from); i < Math.min(SEGS, to); i++) {
      bars[i].classList.toggle('on', i < lit);
      bars[i].classList.toggle('ghost', ghost);
    }
    progressPainted.lit = lit;
    progressPainted.ghost = ghost;
  }
  const time = seekRatio != null && dur ? `→ ${formatSec(seekRatio * dur)} / ${formatSec(dur)}`
    : pos != null && dur ? `${formatSec(Math.floor(pos))} / ${formatSec(dur)}` : (t?.duration || '');
  if (time !== progressPainted.time) {
    progressPainted.time = time;
    $('np-time').textContent = time;
    $('home-np-time').textContent = t ? time : '';
  }
}

function paintControls() {
  const ready = state.running && !!state.live;
  const playing = ready && !!state.live.current;
  $('pause-btn').disabled = !playing;
  $('replay-btn').disabled = !playing;
  $('skip-btn').disabled  = !playing;
  $('np-card').classList.toggle('playing', playing && !state.live.paused);
  $('np-segs').classList.toggle('seekable', canSeek());
  $('queue-clear').disabled = !ready || !state.queueTotal;
  $('vol').disabled = !ready;
  if (Date.now() > volHoldUntil) {
    const vol = Number.isFinite(state.live?.volume) ? state.live.volume : 100;
    $('vol').value = String(vol);
    $('vol-val').textContent = Number.isFinite(state.live?.volume) ? `${vol} %` : '— %';
  }
  paintFilters(ready);
  $('stop-music-btn').disabled = !playing;
  $('autoplay-btn').disabled = !ready;
  const paused = !!state.live?.paused;
  $('pause-btn').textContent = paused ? '▶' : 'II';
  $('pause-btn').setAttribute('aria-label', paused ? 'Resume' : 'Pause');
  const auto = !!state.live?.autoplay;
  $('autoplay-btn').textContent = `AUTOPLAY ${auto ? 'ON' : 'OFF'}`;
  $('autoplay-btn').classList.toggle('on', auto);
  $('autoplay-btn').setAttribute('aria-pressed', String(auto));
  $('queue-meta').textContent = state.live && state.listView === 'queue'
    ? `FILTER: ${(state.live.filter || 'none').toUpperCase()} · AUTOPLAY ${auto ? 'ON' : 'OFF'}`
    : '';
  paintProgress();
}

// Acciones que solo tiene el bot nuevo: si falla, seguramente falta actualizarlo.
const NEW_ACTIONS = new Set(['replay', 'clear', 'volume', 'seek', 'remove', 'move', 'filter']);

async function control(action, opts = {}) {
  const res = await window.ayame.control(action, { guildId: state.live?.guildId, ...opts });
  if (res?.ok && res.state && state.live && res.state.guildId === state.live.guildId) {
    // La respuesta trae el estado nuevo: se pinta ya, sin esperar al siguiente sondeo.
    Object.assign(state.live, res.state);
    state.liveAt = performance.now();
    paintControls();
    paintProgress();
  }
  if (!res?.ok) {
    let msg = res?.error || 'no answer';
    if (NEW_ACTIONS.has(action) && res?.code === 'failed') msg += ' Old bot? Update and restart it.';
    appendRuntime(`[Launcher] Could not do "${action}": ${msg}`, 'warn');
    $('search-status').textContent = `Could not: ${msg}`;
  }
  return res;
}
$('pause-btn').addEventListener('click', () => control(state.live?.paused ? 'resume' : 'pause'));
$('replay-btn').addEventListener('click', () => control('replay'));
$('skip-btn').addEventListener('click', () => control('skip'));
$('stop-music-btn').addEventListener('click', () => control('stop'));
$('autoplay-btn').addEventListener('click', () => control('autoplay', { enabled: !state.live?.autoplay }));
$('queue-clear').addEventListener('click', () => control('clear'));

// Volumen: se envía 250 ms después de soltar/mover, y durante 3 s no lo pisa la API
let volTimer = null;
let volHoldUntil = 0;
$('vol').addEventListener('input', () => {
  const v = Number($('vol').value);
  $('vol-val').textContent = `${v} %`;
  volHoldUntil = Date.now() + 3000;
  clearTimeout(volTimer);
  volTimer = setTimeout(() => control('volume', { value: v }), 250);
});

// Filtro: lista que anuncia el bot en /status, más "ninguno"
function paintFilters(ready) {
  const sel  = $('filter-sel');
  const list = state.filters ?? [];
  const key  = list.join(',');
  if (sel.dataset.key !== key) {
    sel.replaceChildren(new Option('NONE', ''));
    list.forEach(f => sel.append(new Option(f.toUpperCase(), f)));
    sel.dataset.key = key;
  }
  if (document.activeElement !== sel) sel.value = list.includes(state.live?.filter) ? state.live.filter : '';
  sel.disabled = !ready || !list.length;
  sel.title = ready && !list.length ? 'Update and restart the bot to use filters' : '';
}
$('filter-sel').addEventListener('change', () => {
  control('filter', { name: $('filter-sel').value || null });
  $('filter-sel').blur();
});

// Seek: clic o arrastre sobre la barra de segmentos (solo si se sabe la duración)
let seekRatio = null;
const segsBar = $('np-segs');
function canSeek() { return state.running && state.live?.current?.durationSec > 0; }
function ratioAt(e) {
  const r = segsBar.getBoundingClientRect();
  return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
}
segsBar.addEventListener('pointerdown', e => {
  if (!canSeek() || e.button !== 0) return;
  segsBar.setPointerCapture(e.pointerId);
  seekRatio = ratioAt(e);
  paintProgress();
});
segsBar.addEventListener('pointermove', e => {
  if (seekRatio == null) return;
  seekRatio = ratioAt(e);
  paintProgress();
});
segsBar.addEventListener('pointerup', () => {
  if (seekRatio == null) return;
  const dur = state.live?.current?.durationSec;
  const sec = Math.round(seekRatio * dur);
  seekRatio = null;
  if (dur > 0) {
    state.live.positionSec = sec;
    state.liveAt = performance.now();
    control('seek', { seconds: Math.min(sec, Math.max(0, dur - 1)) });
  }
  paintProgress();
});
segsBar.addEventListener('pointercancel', () => { seekRatio = null; paintProgress(); });

function qBtn(text, label, disabled, onClick, extra = '') {
  const b = el('button', `q-btn ${extra}`.trim(), text);
  b.setAttribute('aria-label', label);
  b.title = label;
  b.disabled = disabled;
  b.addEventListener('click', onClick);
  return b;
}

const queueEmpty = $('queue-empty');

// El bot envía solo las primeras canciones; `total` es la cola completa.
function renderQueue(tracks, total = tracks.length) {
  state.queueTotal = total;
  const list = $('queue-list');
  list.replaceChildren();
  if (state.listView === 'queue') $('queue-count').textContent = total ? `${total} song${total === 1 ? '' : 's'}` : '';
  paintHomeStats();
  if (!tracks.length) { list.append(queueEmpty); return; }
  // Nodos DOM con textContent: los títulos vienen de YouTube y nunca son HTML.
  tracks.forEach((t, i) => {
    const row = el('div', 'q-row');
    row.append(
      el('span', 'q-num', String(i + 1)),
      el('span', 'q-title', t.title || 'Untitled'),
      el('span', 'q-by', t.requester || ''),
      el('span', 'q-dur', t.duration || '—'),
    );
    // Mover y quitar van por la API: sin ella (solo líneas [AYAME:QUEUE]) no hay botones
    if (state.live) {
      const pos = i + 1; // posición en la cola, desde 1
      const btns = el('div', 'q-btns');
      btns.append(
        qBtn('↑', 'Move up', pos === 1, () => control('move', { from: pos, to: pos - 1 })),
        qBtn('↓', 'Move down', pos >= total, () => control('move', { from: pos, to: pos + 1 })),
        qBtn('✕', 'Remove from queue', false, () => control('remove', { index: pos }), 'x'),
      );
      row.append(btns);
    }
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

// ── Historial (Canciones) ──────────────────────────────────────────────────
// Se pide al abrir la vista y cuando cambia la canción, no cada 2 s.
document.querySelectorAll('#list-view .seg').forEach(b => b.addEventListener('click', () => {
  state.listView = b.dataset.view;
  document.querySelectorAll('#list-view .seg').forEach(x => x.classList.toggle('active', x === b));
  const hist = state.listView === 'history';
  $('queue-list').hidden = hist;
  $('history-list').hidden = !hist;
  $('queue-clear').style.display = hist ? 'none' : '';
  $('queue-count').textContent = '';
  if (hist) refreshHistory(); else renderQueue(state.live?.tracks ?? [], state.live?.total ?? state.queueTotal);
  paintControls();
}));

// Fecha de la API: ISO o milisegundos (o segundos) → ms
function toTime(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v < 1e11 ? v * 1000 : v;
  if (typeof v === 'string') { const t = Date.parse(v); return Number.isNaN(t) ? null : t; }
  return null;
}
function agoShort(t) {
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 60) return 'NOW';
  if (s < 3600) return `${Math.floor(s / 60)}M AGO`;
  if (s < 86400) return `${Math.floor(s / 3600)}H AGO`;
  return `${Math.floor(s / 86400)}D AGO`;
}
// "hace 2 h" / "en 45 min"
function relTime(t) {
  if (t == null) return '—';
  const d = (t - Date.now()) / 1000;
  const a = Math.abs(d);
  if (a < 60) return d < 0 ? 'right now' : 'in a moment';
  const txt = a < 3600 ? `${Math.round(a / 60)} min` : a < 86400 ? `${Math.round(a / 3600)} h` : `${Math.round(a / 86400)} d`;
  return d < 0 ? `hace ${txt}` : `in ${txt}`;
}

function paintHistoryMsg(text) {
  const list = $('history-list');
  list.replaceChildren(el('div', 'empty', text));
  if (state.listView === 'history') $('queue-count').textContent = '';
}

let historyBusy = false;
async function refreshHistory() {
  if (!state.running) { paintHistoryMsg('Start the bot to see the history.'); return; }
  if (historyBusy) return;
  historyBusy = true;
  try {
    const res = await window.ayame.history(40);
    if (!res?.ok) {
      paintHistoryMsg(res?.code === 'missing' ? 'This bot does not keep history yet: update and restart it.'
        : res?.code === 'offline' ? 'Waiting for the bot to answer…'
        : `Could not read the history: ${res?.error ?? 'no answer'}`);
      return;
    }
    renderHistory(Array.isArray(res.data?.items) ? res.data.items : []);
  } finally {
    historyBusy = false;
  }
}

function renderHistory(items) {
  const list = $('history-list');
  list.replaceChildren();
  if (state.listView === 'history') $('queue-count').textContent = items.length ? `${items.length} recientes` : '';
  if (!items.length) { list.append(el('div', 'empty', 'Nothing has played yet.')); return; }
  items.forEach(it => {
    const t = toTime(it.playedAt);
    const row = el('div', 'q-row');
    if (typeof it.guildName === 'string') row.title = it.guildName;
    const url = typeof it.url === 'string' && /^https?:\/\//.test(it.url) ? it.url : '';
    const play = qBtn('▶', 'Request it again', !state.running || !url, () => {
      if (!state.running || !url) return;
      window.ayame.play(url);
      $('search-status').textContent = `Pedido: ${it.title || url}`;
    }, 'play');
    const btns = el('div', 'q-btns');
    btns.append(play);
    row.append(
      el('span', 'q-ago', t ? agoShort(t) : '—'),
      el('span', 'q-title', it.title || 'Untitled'),
      el('span', 'q-by', it.requester || ''),
      el('span', 'q-dur', it.duration || '—'),
      btns,
    );
    list.append(row);
  });
}

// ── Avisos: juegos gratis y ofertas ────────────────────────────────────────
let alGuildId = null;   // servidor elegido en la configuración
let alBusy = false;

function setAlStatus(text, kind = '') {
  $('al-status').textContent = text;
  $('al-status').className = kind;
}

async function refreshAlerts() {
  if (!state.running) { paintAlerts(null); return; }
  if (alBusy) return;
  alBusy = true;
  $('alerts-sub').textContent = 'LOADING…';
  try {
    const res = await window.ayame.alerts();
    if (!res?.ok) {
      state.alerts = null;
      paintAlerts(res?.code === 'missing' ? 'This bot has no alerts yet: update and restart it.'
        : res?.code === 'offline' ? 'Waiting for the bot… Press Reload in a few seconds.'
        : `Could not read the alerts: ${res?.error ?? 'no answer'}`);
      return;
    }
    state.alerts = res.data;
    paintAlerts();
  } finally {
    alBusy = false;
  }
}

function fmtPrice(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v === 0 ? 'FREE' : `$${v.toFixed(2)}`;
  if (typeof v === 'string' && v.trim()) return /^\d+(\.\d+)?$/.test(v.trim()) ? `$${Number(v).toFixed(2)}` : v.trim();
  return '';
}
function fmtDiscount(v) {
  const n = typeof v === 'number' ? v : Number.parseFloat(v);
  return Number.isFinite(n) ? `-${Math.round(Math.abs(n))}%` : '—';
}

async function openLink(url) {
  const ok = await window.ayame.openExternal(url);
  if (!ok) setAlStatus('That link is not from a known store: not opening it.', 'err');
}

function gameCard(g) {
  const card = el('button', 'game');
  card.title = g.title || '';
  const noImg = () => el('div', 'g-noimg', '鬼');
  const src = safeImgUrl(g.image);
  if (src) {
    const img = el('img');
    img.alt = '';
    img.addEventListener('error', () => img.replaceWith(noImg()));
    img.src = src;
    card.append(img);
  } else card.append(noImg());
  const txt  = el('div', 'g-txt');
  const meta = el('span', 'g-meta', (g.store || 'STORE').toUpperCase());
  const ends = toTime(g.endsAt);
  if (ends) meta.append(' · UNTIL ', el('b', null, new Date(ends).toLocaleDateString('en', { day: 'numeric', month: 'short' }).toUpperCase()));
  txt.append(el('span', 'g-title', g.title || 'Untitled'), meta);
  card.append(txt);
  card.addEventListener('click', () => openLink(g.url));
  return card;
}

function dealRow(d) {
  const row = el('button', 'deal');
  row.title = d.title || '';
  row.append(
    el('span', 'd-chip', fmtDiscount(d.discount)),
    el('span', 'd-title', d.title || 'Untitled'),
    el('span', 'd-store', (d.store || '').toUpperCase()),
    el('span', 'd-price', fmtPrice(d.price)),
    el('span', 'd-old', fmtPrice(d.normalPrice)),
  );
  row.addEventListener('click', () => openLink(d.url));
  return row;
}

function paintAlerts(errMsg) {
  const a = state.running ? state.alerts : null;
  const free  = Array.isArray(a?.free)  ? a.free  : [];
  const deals = Array.isArray(a?.deals) ? a.deals : [];
  const msg = !state.running ? 'Start the bot to see free games and deals.' : errMsg;

  $('alerts-sub').textContent = !state.running ? 'THE BOT IS ASLEEP'
    : !a ? 'NO DATA'
    : `${free.length} FREE · ${deals.length} DEALS${Number.isFinite(a.everyHours) ? ` · EVERY ${a.everyHours} H` : ''}`;

  $('al-free').replaceChildren(...(a && free.length ? free.map(gameCard)
    : [el('div', 'empty', msg || (a ? 'No free games right now.' : 'Cargando…'))]));
  $('al-deals').replaceChildren(...(a && deals.length ? deals.map(dealRow)
    : [el('div', 'empty', a ? 'No deals above the minimum.' : '—')]));

  $('al-last').textContent = relTime(toTime(a?.lastCheck));
  $('al-next').textContent = relTime(toTime(a?.nextCheck));
  $('al-check').disabled = !state.running || !a;

  // Servidores
  const guilds = Array.isArray(a?.guilds) ? a.guilds.filter(g => typeof g?.guildId === 'string') : [];
  const sel = $('al-guild');
  if (!guilds.some(g => g.guildId === alGuildId)) alGuildId = guilds[0]?.guildId ?? null;
  sel.replaceChildren(...(guilds.length ? guilds.map(g => new Option(g.guildName || g.guildId, g.guildId)) : [new Option('—', '')]));
  sel.value = alGuildId ?? '';
  sel.disabled = guilds.length < 2;
  fillGuildConfig();
}

function currentGuild() {
  return (state.alerts?.guilds ?? []).find(g => g?.guildId === alGuildId) ?? null;
}

function fillGuildConfig() {
  const g = state.running ? currentGuild() : null;
  setOpt('al-enabled', !!g?.enabled);
  const ch = $('al-channel');
  const channels = Array.isArray(g?.channels) ? g.channels.filter(c => typeof c?.id === 'string') : [];
  ch.replaceChildren(new Option('— no channel —', ''), ...channels.map(c => new Option(`#${c.name || c.id}`, c.id)));
  ch.value = channels.some(c => c.id === g?.channelId) ? g.channelId : '';
  $('al-min').value = Number.isFinite(g?.minDiscount) ? String(g.minDiscount) : '';
  ['al-enabled', 'al-channel', 'al-min', 'al-save'].forEach(id => { $(id).disabled = !g; });
}

$('al-guild').addEventListener('change', () => { alGuildId = $('al-guild').value || null; fillGuildConfig(); setAlStatus(''); });
$('al-enabled').addEventListener('click', () => setOpt('al-enabled', !optOn('al-enabled')));
$('al-refresh').addEventListener('click', () => { setAlStatus(''); refreshAlerts(); });

$('al-save').addEventListener('click', async () => {
  const g = currentGuild();
  if (!g) return;
  const min = Number($('al-min').value);
  if (!Number.isInteger(min) || min < 0 || min > 100) { setAlStatus('The minimum discount goes from 0 to 100.', 'err'); $('al-min').focus(); return; }
  $('al-save').disabled = true;
  const res = await window.ayame.alertsConfig({
    guildId: g.guildId, enabled: optOn('al-enabled'), channelId: $('al-channel').value || null, minDiscount: min,
  });
  $('al-save').disabled = false;
  if (!res?.ok) { setAlStatus(res?.error ?? 'Could not save.', 'err'); return; }
  if (res.data?.guildId === g.guildId) Object.assign(g, res.data);
  fillGuildConfig();
  setAlStatus('Saved.', 'ok');
});

$('al-check').addEventListener('click', async () => {
  const btn = $('al-check');
  btn.disabled = true;
  btn.textContent = 'CHECKING…';
  setAlStatus('Looking for free games and deals…');
  const res = await window.ayame.alertsCheck();
  btn.textContent = 'CHECK NOW';
  btn.disabled = false;
  if (!res?.ok) { setAlStatus(res?.error ?? 'Could not check.', 'err'); return; }
  const count = v => Array.isArray(v) ? v.length : Number.isFinite(v) ? v : 0;
  setAlStatus(`Revisado: ${count(res.data.free)} gratis · ${count(res.data.deals)} ofertas.`, 'ok');
  refreshAlerts();
});

// ── Salud ──────────────────────────────────────────────────────────────────
// Cada fila: OK / AVISO / ERROR, o "—" si no se puede saber (bot dormido).
const HEALTH_ROWS = [
  ['bot', 'BOT'], ['discord', 'DISCORD'], ['token', 'TOKEN'], ['node', 'NODE.JS'],
  ['ytdlp', 'YT-DLP'], ['youtube', 'YOUTUBE'], ['ffmpeg', 'FFMPEG'], ['launcher', 'LAUNCHER · RAM / CPU'], ['botram', 'BOT RAM'],
  ['updlauncher', 'LAUNCHER VERSION'], ['updbot', 'BOT VERSION'],
];
const CHIP_TEXT = { ok: 'OK', warn: 'WARN', err: 'ERROR', off: '—' };

HEALTH_ROWS.forEach(([key, name]) => {
  const row = el('div', 'hl-row off');
  row.dataset.k = key;
  const txt = el('div', 'hl-txt');
  txt.append(el('span', 'hl-name', name), el('span', 'hl-val', '—'));
  row.append(el('span', 'chip', '—'), txt);
  if (key === 'ytdlp') {
    const b = el('button', 'btn-dark', 'UPDATE YT-DLP');
    b.id = 'ytdlp-btn';
    b.disabled = true;
    row.append(b);
  }
  if (key === 'updlauncher' || key === 'updbot') {
    const b = el('button', 'btn-dark', 'UPDATE');
    b.id = `${key}-btn`;
    b.hidden = true;
    row.append(b);
  }
  $('hl-grid').append(row);
});

function setHealth(key, kind, value) {
  const row = $('hl-grid').querySelector(`[data-k="${key}"]`);
  row.className = `hl-row ${kind}`;
  row.querySelector('.chip').textContent = CHIP_TEXT[kind];
  row.querySelector('.hl-val').textContent = value;
  row.querySelector('.hl-val').title = value;
}

function refreshToken() {
  window.ayame.readEnv(botDir()).then(r => {
    state.hasToken = r?.ok ? !!r.hasToken : null;
    paintHealth();
  });
}

// yt-dlp se versiona por fecha (2024.12.06): más de 90 días es viejo
function ytdlpAgeDays(v) {
  const m = /^(\d{4})\.(\d{2})\.(\d{2})/.exec(v);
  return m ? (Date.now() - Date.UTC(+m[1], +m[2] - 1, +m[3])) / 86_400_000 : null;
}

let ytdlpBusy = false;

function paintHealth() {
  const on = state.running && !state.busy;
  const h  = on ? state.health : null;
  const later = 'Start the bot to see it';
  const update = 'Update and restart the bot to see it';
  const has = k => !!h && Object.hasOwn(h, k);

  // Bot
  if (state.busy) setHealth('bot', 'warn', state.running ? 'SHUTTING DOWN…' : 'WAKING UP…');
  else if (state.running) {
    const ver = typeof h?.version === 'string' ? ` · ${h.version.startsWith('v') ? '' : 'v'}${h.version}` : '';
    setHealth('bot', 'ok', `ONLINE · UP ${formatUptime(Number.isFinite(h?.uptimeSec) ? Math.floor(h.uptimeSec) : state.uptime)}${ver}`);
  } else setHealth('bot', 'warn', 'ASLEEP · press Start on Home');

  // Discord
  const user = typeof h?.user === 'string' ? h.user : (h?.user?.tag || h?.user?.username || '');
  const g = Number.isFinite(h?.guilds) ? h.guilds : null;
  if (!on) setHealth('discord', 'off', later);
  else if (!h) setHealth('discord', 'warn', 'Waiting for the bot API…');
  else if (!user) setHealth('discord', 'warn', has('user') ? 'Connecting to Discord…' : update);
  else setHealth('discord', 'ok', `${user}${g != null ? ` · ${g} server${g === 1 ? '' : 's'}` : ''}`);

  // Token (solo si existe; el valor nunca llega aquí)
  if (state.hasToken == null) setHealth('token', 'off', 'Bot folder is not valid');
  else setHealth('token', state.hasToken ? 'ok' : 'err', state.hasToken ? 'Saved in .env (never shown)' : 'Missing: add it in Settings');

  // Node
  if (!on || !h) setHealth('node', 'off', later);
  else if (typeof h.node !== 'string') setHealth('node', 'warn', update);
  else {
    const major = Number.parseInt(h.node.replace(/^v/, ''), 10);
    setHealth('node', major >= 18 ? 'ok' : 'warn', major >= 18 ? h.node : `${h.node} · too old (min. 18)`);
  }

  // yt-dlp
  if (!on || !h) setHealth('ytdlp', 'off', later);
  else if (!has('ytdlp')) setHealth('ytdlp', 'warn', update);
  else {
    // El bot manda { path, version, autoUpdate }; versiones viejas, solo el texto.
    const v = typeof h.ytdlp === 'string' ? h.ytdlp : h.ytdlp?.version;
    if (typeof v !== 'string' || !v) setHealth('ytdlp', 'err', 'Not found');
    else {
      const age = ytdlpAgeDays(v);
      setHealth('ytdlp', age != null && age > 90 ? 'warn' : 'ok', age != null && age > 90 ? `${v} · antigua` : v);
    }
  }
  $('ytdlp-btn').disabled = !on || ytdlpBusy;

  // YouTube: ¿deja reproducir? (el bot lo apunta con cada canción)
  const yt = h?.youtube;
  if (!on || !h) setHealth('youtube', 'off', later);
  else if (!yt) setHealth('youtube', 'warn', update);
  else if (yt.status === 'failing') {
    const why = yt.lastError?.reason ? ` · ${yt.lastError.reason}` : '';
    setHealth('youtube', 'err', `FAILING${why} · press UPDATE YT-DLP`);
  } else if (yt.status === 'ok') setHealth('youtube', 'ok', 'Playing fine');
  else setHealth('youtube', 'off', 'Nothing played yet');

  // ffmpeg
  if (!on || !h) setHealth('ffmpeg', 'off', later);
  else if (!has('ffmpeg')) setHealth('ffmpeg', 'warn', update);
  else if (typeof h.ffmpeg !== 'string' || !h.ffmpeg) setHealth('ffmpeg', 'err', 'Not found');
  else setHealth('ffmpeg', 'ok', h.ffmpeg);

  // Launcher y bot
  const L = state.launcherRes;
  if (!L) setHealth('launcher', 'off', '—');
  else setHealth('launcher', L.ram > 700 ? 'warn' : 'ok', `${L.ram} MB · CPU ${Number(L.cpu).toFixed(1)} %`);
  if (!state.running || state.botRam == null) setHealth('botram', 'off', state.running ? 'Measuring…' : later);
  else setHealth('botram', state.botRam > 1024 ? 'warn' : 'ok', `${state.botRam} MB (with npm, yt-dlp and ffmpeg)`);

  paintUpdates();

  const rows = [...$('hl-grid').children];
  const n = cls => rows.filter(r => r.classList.contains(cls)).length;
  const [ok, warn, err] = [n('ok'), n('warn'), n('err')];
  $('health-sub').textContent = `${ok} OK · ${warn} WARNING${warn === 1 ? '' : 'S'} · ${err} ERROR${err === 1 ? '' : 'S'}`;
}

$('ytdlp-btn').addEventListener('click', async () => {
  if (ytdlpBusy) return;
  ytdlpBusy = true;
  const b = $('ytdlp-btn');
  b.textContent = 'UPDATING…';
  paintHealth();
  const st = $('ytdlp-status');
  st.textContent = 'Updating yt-dlp… it can take a minute.';
  st.className = '';
  const res = await window.ayame.updateYtdlp();
  ytdlpBusy = false;
  b.textContent = 'UPDATE YT-DLP';
  if (!res?.ok || res.data?.ok === false) {
    st.textContent = `yt-dlp: ${res?.data?.message || res?.error || 'could not update'}`;
    st.className = 'err';
  } else {
    const v = typeof res.data.version === 'string' ? res.data.version : '';
    st.textContent = `yt-dlp ${v}${res.data.message ? ` · ${res.data.message}` : ' · updated'}`.trim();
    st.className = 'ok';
    if (v && state.health) state.health.ytdlp = v;
  }
  paintHealth();
});

// ── Pedir canciones ────────────────────────────────────────────────────────
$('search-input').addEventListener('keydown', e => {
  if (e.key === 'Enter' && !$('search-btn').disabled) triggerPlay();
});
$('search-btn').addEventListener('click', triggerPlay);

function triggerPlay() {
  const query = $('search-input').value.trim();
  if (!query || !state.running) return;
  window.ayame.play(query);
  $('search-status').textContent = `Requested: ${query}`;
  toast('SONG REQUESTED');
  $('search-input').value = '';
  setTimeout(() => {
    if ($('search-status').textContent.startsWith('Requested:'))
      $('search-status').textContent = 'Sent. Waiting for Ayame to play it…';
  }, 2000);
}

// Repinta la barra 4 veces por segundo mientras suena algo.
setInterval(() => {
  if (state.live?.current && !state.live.paused && seekRatio == null && !document.hidden) paintProgress();
}, 250);

// Aviso flotante corto ("Guardado", "Canción pedida"...)
let toastTimer = null;
function toast(text) {
  const t = $('toast');
  t.textContent = text;
  t.classList.remove('show');
  void t.offsetWidth; // reinicia la animación
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2200);
}
setTimeout(() => $('splash')?.remove(), 1600);

// ── Clock (Home and the status pill) ───────────────────────────────────────
function paintClock() {
  const d = new Date();
  const hm = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const day = d.toLocaleDateString('en-US', { weekday: 'long', month: '2-digit', day: '2-digit' });
  $('home-clock').textContent = hm;
  $('home-date').textContent = day;
  $('sp-clock').textContent = `${hm} · ${d.toLocaleDateString('en-US', { weekday: 'short', month: '2-digit', day: '2-digit' })}`;
}
paintClock();
setInterval(paintClock, 10_000);

// ── Actualizaciones: launcher (GitHub Releases) y bot (git) ────────────────
// Solo la versión Tauri las tiene; en Electron las filas dicen que no.
const upd = { launcher: null, bot: null, busy: null, warned: new Set() };
const CAN_UPDATE = typeof window.ayame.launcherUpdateCheck === 'function';

function paintUpdates() {
  const lb = $('updlauncher-btn'), bb = $('updbot-btn');
  if (!CAN_UPDATE) {
    setHealth('updlauncher', 'off', 'Only in the new launcher');
    setHealth('updbot', 'off', 'Only in the new launcher');
    return;
  }
  const L = upd.launcher;
  lb.hidden = true;
  if (upd.busy === 'launcher') setHealth('updlauncher', 'warn', 'DOWNLOADING… it closes and reopens by itself');
  else if (!L) setHealth('updlauncher', 'off', 'Checking GitHub…');
  else if (!L.ok) setHealth('updlauncher', 'off', L.current ? `v${L.current} · could not check GitHub` : (L.error || 'Could not check'));
  else if (L.available) {
    setHealth('updlauncher', 'warn', `v${L.current} → v${L.latest} AVAILABLE`);
    lb.hidden = false;
  } else setHealth('updlauncher', 'ok', `v${L.current} · UP TO DATE`);
  lb.disabled = !!upd.busy;

  const B = upd.bot;
  bb.hidden = true;
  const ver = v => (v ? `v${v}` : '');
  if (upd.busy === 'bot') setHealth('updbot', 'warn', 'UPDATING… (see Console)');
  else if (!B) setHealth('updbot', 'off', 'Checking GitHub…');
  else if (!B.ok) setHealth('updbot', 'off', B.error || 'Could not check');
  else if (B.behind > 0) {
    const what = B.latest && B.latest !== B.current ? `${ver(B.current)} → ${ver(B.latest)}` : `${B.behind} new change${B.behind === 1 ? '' : 's'}`;
    if (B.dirty || B.ahead > 0) setHealth('updbot', 'warn', `${what} · the folder has local changes: update it by hand`);
    else {
      setHealth('updbot', 'warn', `${what} AVAILABLE · branch ${B.branch}`);
      bb.hidden = false;
    }
    const row = $('hl-grid').querySelector('[data-k="updbot"] .hl-val');
    if (Array.isArray(B.changes) && B.changes.length) row.title = 'What is new:\n• ' + B.changes.join('\n• ');
  } else setHealth('updbot', 'ok', `${ver(B.current)} · UP TO DATE · branch ${B.branch}`);
  bb.disabled = !!upd.busy;
}

function warnUpdate(key, text) {
  if (upd.warned.has(key)) return;
  upd.warned.add(key);
  toast(text);
}

async function checkUpdates() {
  if (!CAN_UPDATE || upd.busy) return;
  const [L, B] = await Promise.all([window.ayame.launcherUpdateCheck(), window.ayame.botUpdateCheck(botDir())]);
  upd.launcher = L;
  upd.bot = B;
  paintHealth();
  if (L?.ok && L.available) warnUpdate(`l${L.latest}`, `LAUNCHER v${L.latest} AVAILABLE · SEE HEALTH`);
  else if (B?.ok && B.behind > 0 && !B.dirty && !B.ahead) warnUpdate(`b${B.latest}${B.behind}`, 'NEW BOT AVAILABLE · SEE HEALTH');
}

if (CAN_UPDATE) {
  $('updlauncher-btn').addEventListener('click', async () => {
    if (upd.busy) return;
    upd.busy = 'launcher';
    paintHealth();
    toast('DOWNLOADING THE NEW LAUNCHER…');
    const res = await window.ayame.launcherUpdateInstall();
    if (!res?.ok) {
      upd.busy = null;
      toast(res?.error || 'COULD NOT UPDATE');
      checkUpdates();
    }
    // Si fue bien, el launcher se cierra solo y el instalador lo vuelve a abrir.
  });
  $('updbot-btn').addEventListener('click', async () => {
    if (upd.busy) return;
    upd.busy = 'bot';
    paintHealth();
    const res = await window.ayame.botUpdateApply(botDir());
    upd.busy = null;
    toast(res?.ok ? 'BOT UPDATED' : (res?.error || 'COULD NOT UPDATE'));
    checkUpdates();
  });
  // Al abrir (después del arranque) y cada 3 horas.
  setTimeout(checkUpdates, 8000);
  setInterval(checkUpdates, 3 * 3600_000);
}

// ── Init ───────────────────────────────────────────────────────────────────
paintPower();
paintHomeStats();
paintConsoleStats();
paintLogCounts();
updateNowPlaying(null);
// ── Bienvenida: solo la primera vez ────────────────────────────────────────
const WELCOMED = 'ayame.welcomed.v1';
function welcomeStep(n) {
  document.querySelectorAll('#welcome .w-step').forEach(st => st.classList.toggle('active', Number(st.dataset.step) === n));
  document.querySelectorAll('#welcome .w-dots span').forEach((d, i) => d.classList.toggle('on', i <= n));
}
async function welcomeCheck() {
  const res = await window.ayame.readEnv($('w-dir').value.trim());
  const txt = $('w-check-text');
  if (!res?.ok) {
    txt.textContent = `✗ ${res?.error || 'Bot not found there.'}`;
    txt.className = 'w-check err';
    $('w-token-box').hidden = true;
    return false;
  }
  txt.textContent = res.hasToken ? '✓ Bot found, token saved.' : '✓ Bot found. Only the token is missing.';
  txt.className = 'w-check ok';
  $('w-token-box').hidden = !!res.hasToken;
  return true;
}
function showWelcome() {
  $('w-dir').value = settings.botDir;
  setOpt('w-autostart', true);
  setOpt('w-login', settings.openAtLogin);
  $('welcome').classList.add('show');
  welcomeStep(0);
}
['w-autostart', 'w-login'].forEach(id => $(id).addEventListener('click', () => setOpt(id, !optOn(id))));
$('w-start').addEventListener('click', () => { welcomeStep(1); welcomeCheck(); });
$('w-check').addEventListener('click', welcomeCheck);
$('w-back1').addEventListener('click', () => welcomeStep(0));
$('w-back2').addEventListener('click', () => welcomeStep(1));
$('w-next1').addEventListener('click', async () => { if (await welcomeCheck()) welcomeStep(2); });
$('w-done').addEventListener('click', async () => {
  // Se reutiliza Ajustes: mismos campos, mismas comprobaciones y mismo guardado.
  $('bot-dir-input').value = $('w-dir').value.trim();
  await loadEnv();
  setOpt('opt-autostart', optOn('w-autostart'));
  setOpt('opt-login', optOn('w-login'));
  $('set-token').value = $('w-token').value;
  $('w-token').value = '';
  await saveAll();
  if ($('set-status').className === 'err') { welcomeStep(1); $('w-check-text').textContent = `✗ ${$('set-status').textContent}`; $('w-check-text').className = 'w-check err'; return; }
  localStorage.setItem(WELCOMED, '1');
  $('welcome').classList.add('out');
  setTimeout(() => $('welcome').classList.remove('show', 'out'), 400);
  toast('ALL SET!');
  if (settings.autoStart && !state.running) startBot();
});

initSettings().then(() => {
  if (!localStorage.getItem(WELCOMED)) { showWelcome(); return; }
  if (settings.autoStart) startBot();
});
