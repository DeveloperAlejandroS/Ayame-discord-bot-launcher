'use strict';

// Imágenes con fallo de carga (avatar del título y del estado)
document.querySelectorAll('img.hide-on-error').forEach(img => {
  img.addEventListener('error', () => { img.style.display = 'none'; });
});

// ── State ──────────────────────────────────────────────────────────────────
const state = {
  running:    false,
  theme:      'dark',
  autoScroll: { runtime: true },
  lines:      0,
  errors:     0,
  restarts:   0,
  djState:    { current: null, queue: [] },
};

// ── Settings ───────────────────────────────────────────────────────────────
async function initSettings() {
  const s = await window.ayame.loadSettings();
  if (s.botDir)  document.getElementById('bot-dir-input').value = s.botDir;
  if (s.theme)   applyTheme(s.theme);
  if (!s.botDir) {
    const d = await window.ayame.getDefaultDir();
    document.getElementById('bot-dir-input').value = d;
  }
}

function saveSettings() {
  window.ayame.saveSettings({
    botDir: document.getElementById('bot-dir-input').value,
    theme:  state.theme,
  });
}

// ── Theme ──────────────────────────────────────────────────────────────────
function applyTheme(t) {
  state.theme = t;
  document.body.classList.toggle('light', t === 'light');
  document.getElementById('theme-btn').textContent = t === 'light' ? '🌙 Dark' : '☀ Light';
}

document.getElementById('theme-btn').addEventListener('click', () => {
  applyTheme(state.theme === 'dark' ? 'light' : 'dark');
  saveSettings();
});

// ── Tabs ───────────────────────────────────────────────────────────────────
document.querySelectorAll('.tb-tab').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tb-tab').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById('tab-' + btn.dataset.tab).classList.add('active');
  });
});

// ── Window controls ────────────────────────────────────────────────────────
document.getElementById('btn-min').addEventListener('click',   () => window.ayame.minimize());
document.getElementById('btn-max').addEventListener('click',   () => window.ayame.maximize());
document.getElementById('btn-close').addEventListener('click', () => window.ayame.close());

// ── Bot controls ───────────────────────────────────────────────────────────
document.getElementById('start-btn').addEventListener('click', () => {
  const dir = document.getElementById('bot-dir-input').value.trim();
  if (!dir) return;
  saveSettings();
  window.ayame.start(dir);
});

document.getElementById('stop-btn').addEventListener('click', () => {
  document.getElementById('status-badge').textContent = 'Stopping…';
  window.ayame.stop();
});

window.ayame.onStarted(() => {
  state.running = true;
  document.getElementById('status-badge').className = 'online';
  document.getElementById('status-badge').textContent = 'Online';
  document.getElementById('start-btn').style.display = 'none';
  document.getElementById('stop-btn').style.display  = 'block'; // el CSS lo oculta por defecto
  document.getElementById('search-btn').disabled = false;
  document.getElementById('search-status').textContent = 'Bot is running — type a song or URL~';
  appendRuntime('🌸 Ayame is starting~!', 'success');
});

window.ayame.onStarted(() => {
  if (state.startedOnce) {
    state.restarts++;
    document.getElementById('stat-restarts').textContent = state.restarts;
  }
  state.startedOnce = true;
});

window.ayame.onStopped(code => {
  state.running = false;
  document.getElementById('status-badge').className = 'offline';
  document.getElementById('status-badge').textContent = 'Offline';
  document.getElementById('start-btn').style.display = '';
  document.getElementById('stop-btn').style.display  = 'none';
  document.getElementById('search-btn').disabled = true;
  document.getElementById('search-status').textContent = 'Start the bot to use this feature~';
  appendRuntime(`Bot stopped (code ${code})`, 'warn');
  // Clear DJ state
  state.djState = { current: null, queue: [] };
  renderQueue([]);
  document.getElementById('home-np-card').style.display = 'none';
  document.getElementById('np-card').style.display = 'none';
});

// ── Log routing ────────────────────────────────────────────────────────────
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
const SUCCESS_PATTERNS = [
  /online as/i, /🌸/i, /✅/i, /ready/i,
  /\[Resolver\] Found/i, /\[Stream\]/i,
];
const AYAME_PATTERNS = [/\[AYAME:/i];

function classifyLine(text) {
  if (AYAME_PATTERNS.some(r => r.test(text))) return 'ayame';
  if (ERROR_PATTERNS.some(r => r.test(text)))   return 'error';
  if (WARN_PATTERNS.some(r => r.test(text)))     return 'warn';
  if (SUCCESS_PATTERNS.some(r => r.test(text)))  return 'success';
  return 'info';
}

function isErrorWorthy(cls) {
  return cls === 'error' || cls === 'warn';
}

const MAX_LINES = 500;

function appendRuntime(text, forceClass) {
  const con  = document.getElementById('runtime-console');
  const lines = text.split('\n');
  lines.forEach(line => {
    if (!line.trim()) return;
    const cls   = forceClass || classifyLine(line);
    const el    = document.createElement('div');
    el.className = `log-line ${cls === 'ayame' ? 'gold' : cls}`;
    el.textContent = line;
    con.appendChild(el);
    state.lines++;
    // Trim old lines
    while (con.children.length > MAX_LINES) con.removeChild(con.firstChild);
  });
  document.getElementById('stat-lines').textContent = state.lines;
  document.getElementById('runtime-count').textContent = `${con.children.length} lines`;
  if (state.autoScroll.runtime) con.scrollTop = con.scrollHeight;
}

function appendLog(text, cls) {
  const con = document.getElementById('logs-console');
  const el  = document.createElement('div');
  const ts  = new Date().toLocaleTimeString();
  el.className = `log-line ${cls}`;
  el.textContent = `[${ts}] ${text.trim()}`;
  con.appendChild(el);
  state.errors++;
  document.getElementById('stat-errors').textContent = state.errors;
  document.getElementById('logs-count').textContent  = `${con.children.length} entries`;
  con.scrollTop = con.scrollHeight;
}

window.ayame.onLog(({ text, stream }) => {
  const lines = text.split('\n');
  lines.forEach(line => {
    if (!line.trim()) return;
    const cls = classifyLine(line);

    // Runtime — show everything except raw AYAME structured lines
    if (cls !== 'ayame') {
      appendRuntime(line, cls);
    } else {
      // Parse structured state for DJ view
      parseDJState(line);
      return;
    }

    // Logs tab — errors and warnings only
    if (stream === 'stderr' || cls === 'error') {
      appendLog(line, 'error');
    } else if (cls === 'warn') {
      appendLog(line, 'warn');
    }
  });
});

// ── Runtime console toolbar ────────────────────────────────────────────────
document.getElementById('runtime-clear').addEventListener('click', () => {
  document.getElementById('runtime-console').replaceChildren();
  document.getElementById('runtime-count').textContent = '0 lines';
});
document.getElementById('logs-clear').addEventListener('click', () => {
  document.getElementById('logs-console').replaceChildren();
  document.getElementById('logs-count').textContent  = '0 entries';
  state.errors = 0;
  document.getElementById('stat-errors').textContent = '0';
});

const rScrollBtn = document.getElementById('runtime-scroll');
rScrollBtn.addEventListener('click', () => {
  state.autoScroll.runtime = !state.autoScroll.runtime;
  rScrollBtn.textContent = `⬇ Auto-scroll: ${state.autoScroll.runtime ? 'ON' : 'OFF'}`;
});

// ── Resource updates ───────────────────────────────────────────────────────
function showUsage(id, usage, total, emptyText) {
  document.getElementById(`res-${id}-ram`).textContent = usage ? `${usage.ram} MB` : '—';
  document.getElementById(`res-${id}-cpu`).textContent = usage ? `CPU ${usage.cpu.toFixed(1)}%` : emptyText;
  const bar = document.getElementById(`res-${id}-bar`);
  if (bar) bar.style.width = usage && total.ram ? `${Math.round(usage.ram / total.ram * 100)}%` : '0%';
}

window.ayame.onResources(({ bot, launcher, uptime, songs, skips }) => {
  const total = { ram: launcher.ram + (bot?.ram ?? 0), cpu: launcher.cpu + (bot?.cpu ?? 0) };
  showUsage('total', total, total);
  showUsage('bot', bot, total, state.running ? 'Measuring…' : 'Offline');
  showUsage('launcher', launcher, total);
  document.getElementById('stat-uptime').textContent = formatUptime(uptime);
  document.getElementById('stat-songs').textContent  = songs;
  document.getElementById('stat-skips').textContent  = skips;
});

function formatUptime(sec) {
  if (!sec) return '—';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

// ── DJ State parser ────────────────────────────────────────────────────────
function parseDJState(line) {
  try {
    const trackMatch = line.match(/\[AYAME:TRACK\] ({.+})/);
    const queueMatch = line.match(/\[AYAME:QUEUE\] ({.+})/);
    const idleMatch  = line.match(/\[AYAME:IDLE\]/);

    if (trackMatch) {
      const track = JSON.parse(trackMatch[1]);
      state.djState.current = track;
      updateNowPlaying(track);
    }
    if (queueMatch) {
      const { tracks = [], total = tracks.length } = JSON.parse(queueMatch[1]);
      state.djState.queue = tracks;
      renderQueue(tracks, total);
    }
    if (idleMatch) {
      state.djState.current = null;
      state.djState.queue   = [];
      updateNowPlaying(null);
      renderQueue([]);
    }
  } catch {}
}

// Sin miniatura (o si no carga) se oculta, en vez de mostrar el icono de imagen rota.
function setThumb(id, url) {
  const img = document.getElementById(id);
  const src = safeImgUrl(url);
  img.style.visibility = src ? '' : 'hidden';
  img.onerror = () => { img.style.visibility = 'hidden'; };
  if (src) img.src = src;
  else img.removeAttribute('src');
}

function updateNowPlaying(track) {
  // Home tab NP card
  const homeCard = document.getElementById('home-np-card');
  // Song list NP card
  const npCard   = document.getElementById('np-card');

  if (!track) {
    homeCard.style.display = 'none';
    npCard.style.display   = 'none';
    return;
  }

  homeCard.style.display = '';
  npCard.style.display   = '';

  // Home
  setThumb('np-thumb', track.thumbnail);
  document.getElementById('np-title').textContent = track.title || '—';
  document.getElementById('np-meta').textContent  = `${track.duration || '—'} • ${track.requester || '—'}`;

  // Song list
  setThumb('np-thumb2', track.thumbnail);
  document.getElementById('np-title2').textContent = track.title || '—';
  document.getElementById('np-meta2').textContent  = `${track.duration || '—'} • req: ${track.requester || '—'}`;
}

// Se guarda la referencia: al pintar la cola este nodo sale del documento y
// getElementById ya no lo encontraría la próxima vez.
const queueEmpty = document.getElementById('queue-empty');

// El bot envía solo las primeras canciones; `total` es la cola completa.
function renderQueue(tracks, total = tracks.length) {
  const list  = document.getElementById('queue-list');
  const count = document.getElementById('queue-count');

  list.replaceChildren();

  if (!tracks.length) {
    list.appendChild(queueEmpty);
    queueEmpty.style.display = '';
    count.textContent = '';
    return;
  }

  queueEmpty.style.display = 'none';
  count.textContent   = `${total} track${total !== 1 ? 's' : ''}`;

  // Se construye con nodos DOM y textContent: los títulos y URLs vienen de
  // YouTube y nunca deben interpretarse como HTML.
  tracks.forEach((t, i) => {
    const item = el('div', 'queue-item');
    item.append(
      el('div', 'q-num', String(i + 1)),
      thumbImg('q-thumb', t.thumbnail),
      (() => {
        const info = el('div', 'q-info');
        info.append(el('div', 'q-title', t.title || 'Unknown'), el('div', 'q-meta', t.requester || '—'));
        return info;
      })(),
      el('div', 'q-dur', t.duration || '—'),
    );
    list.appendChild(item);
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

function thumbImg(className, url) {
  const img = el('img', className);
  img.alt = '';
  img.src = safeImgUrl(url);
  img.addEventListener('error', () => { img.removeAttribute('src'); });
  return img;
}

// ── Song List — search / play ──────────────────────────────────────────────
const searchInput = document.getElementById('search-input');
const searchBtn   = document.getElementById('search-btn');
const searchStatus = document.getElementById('search-status');

searchInput.addEventListener('keydown', e => {
  if (e.key === 'Enter' && !searchBtn.disabled) triggerPlay();
});
searchBtn.addEventListener('click', triggerPlay);

function triggerPlay() {
  const query = searchInput.value.trim();
  if (!query || !state.running) return;
  window.ayame.play(query);
  searchStatus.textContent = `Requesting: ${query}`;
  searchInput.value = '';
  setTimeout(() => {
    if (searchStatus.textContent.startsWith('Requesting:'))
      searchStatus.textContent = 'Sent! Waiting for bot response~';
  }, 2000);
}

// ── Init ───────────────────────────────────────────────────────────────────
initSettings();
