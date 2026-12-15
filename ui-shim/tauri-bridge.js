'use strict';

// Puente de la versión Tauri: define window.ayame con la misma API que
// preload.js en Electron, para que index.html y renderer.js funcionen igual en
// las dos versiones sin tocarlos. Cada método llama a un comando de Rust
// (src-tauri/src/main.rs) con los mismos datos que el canal de ipcMain de main.js.
//
// scripts/build-ui.js lo copia a ui/ y lo carga antes de renderer.js.

(() => {
  const T = window.__TAURI__;
  if (!T?.core?.invoke) {
    console.error('[tauri-bridge] No está la API de Tauri (app.withGlobalTauri).');
    return;
  }
  const { invoke } = T.core;
  const { listen } = T.event;
  const appWindow  = T.window.getCurrentWindow();

  // ── Errores de la ventana a la salida del launcher (para depurar) ─────────
  let reporting = false;
  function report(level, parts) {
    if (reporting) return;
    reporting = true;
    try {
      const message = parts.map(p => (p instanceof Error ? `${p.message}\n${p.stack || ''}` : typeof p === 'string' ? p : safeJson(p))).join(' ');
      invoke('ui_log', { level, message }).catch(() => {});
    } finally {
      reporting = false;
    }
  }
  function safeJson(v) {
    try { return JSON.stringify(v); } catch { return String(v); }
  }
  for (const level of ['error', 'warn']) {
    const original = console[level].bind(console);
    console[level] = (...args) => { original(...args); report(level, args); };
  }
  window.addEventListener('error', e => {
    if (e.target && e.target !== window) return; // recursos que no cargan: se ven abajo
    report('error', [`${e.message} (${e.filename}:${e.lineno}:${e.colno})`]);
  });
  window.addEventListener('unhandledrejection', e => report('error', ['Promesa rechazada:', e.reason]));

  // ── Llamadas ─────────────────────────────────────────────────────────────
  // ipcRenderer.send (no devuelve nada) e ipcRenderer.invoke (devuelve una promesa).
  const send = (cmd, args) => { invoke(cmd, args).catch(err => console.error(`[tauri-bridge] ${cmd}:`, err)); };
  const on   = (event, pick) => cb => {
    listen(event, e => cb(pick(e.payload))).catch(err => console.error(`[tauri-bridge] listen ${event}:`, err));
  };
  const same = p => p;
  // Si falla la propia llamada a Rust, lo mismo que devolvería main.js ante un fallo.
  const api  = (cmd, args) => invoke(cmd, args).catch(err => ({ ok: false, code: 'failed', error: `Sin respuesta del launcher (${err}).` }));

  const ayame = {
    minimize:      () => { appWindow.minimize().catch(() => {}); },
    maximize:      () => { appWindow.toggleMaximize().catch(() => {}); },
    close:         () => send('app_quit'),
    start:         dir => send('bot_start', { dir }),
    stop:          () => send('bot_stop'),
    play:          query => send('bot_play', { query }),
    // Llamadas a la API del bot: siempre { ok: true, data } o { ok: false, code, error }.
    control:       (action, opts) => api('bot_control', { action, opts }),
    updateYtdlp:   () => api('bot_ytdlp_update'),
    history:       limit => api('bot_history', { limit }),
    alerts:        () => api('bot_alerts'),
    alertsCheck:   () => api('bot_alerts_check'),
    alertsConfig:  cfg => api('bot_alerts_config', { cfg }),
    openExternal:  url => invoke('open_external', { url }).catch(() => false),
    getDefaultDir: () => invoke('get_default_dir'),
    loadSettings:  () => invoke('load_settings'),
    saveSettings:  d => send('save_settings', { data: d }),
    readEnv:       dir => invoke('env_read', { dir }),
    writeEnv:      (dir, patch) => invoke('env_write', { dir, patch }),
    // Actualizaciones (solo en la versión Tauri).
    launcherUpdateCheck:   () => api('launcher_update_check'),
    launcherUpdateInstall: () => api('launcher_update_install'),
    botUpdateCheck:        dir => api('bot_update_check', { dir }),
    botUpdateApply:        dir => api('bot_update_apply', { dir }),
    onLog:         on('bot-log', same),
    onStarted:     cb => on('bot-started', same)(() => cb()),
    onStopped:     on('bot-stopped', same),
    onResources:   on('resource-update', same),
    onStatus:      on('bot-status', same),
  };
  Object.defineProperty(window, 'ayame', { value: Object.freeze(ayame), writable: false, configurable: false });

  // ── Ilustraciones (art/ junto al launcher) ───────────────────────────────
  // build-ui.js cambia src="art/x.jpg" por data-art-src="x.jpg"; aquí se piden al
  // launcher como data URL. Si falta una, se esconde la imagen, igual que en Electron.
  async function loadArt(img, name) {
    let url = null;
    try { url = await invoke('art_image', { name }); } catch {}
    if (url) {
      img.src = url;
      img.style.display = '';
    } else {
      img.style.display = 'none';
    }
  }
  function loadOne(img) {
    const name = img.getAttribute('data-art-src');
    img.removeAttribute('data-art-src');
    loadArt(img, name);
  }
  const loadIn = root => root.querySelectorAll('img[data-art-src]').forEach(loadOne);
  // Each picture is a few MB once decoded: load the wallpaper, the welcome and the
  // screen on show now, and every other screen the first time it opens.
  function loadAllArt() {
    document.querySelectorAll('body > img[data-art-src], #welcome img[data-art-src], .panel.active img[data-art-src]')
      .forEach(loadOne);
    const panels = document.querySelectorAll('.panel');
    const seen = new MutationObserver(list => {
      for (const m of list) {
        const p = m.target;
        if (p.classList.contains('active') && p.querySelector('img[data-art-src]')) loadIn(p);
      }
    });
    panels.forEach(p => seen.observe(p, { attributes: true, attributeFilter: ['class'] }));
  }
  // Una imagen que se ponga más tarde desde el código con src="art/..." tampoco
  // carga (art/ no va en la app): se reintenta por el launcher.
  window.addEventListener('error', e => {
    const img = e.target;
    if (!(img instanceof HTMLImageElement) || img.dataset.artTried) return;
    const m = (img.getAttribute('src') || '').match(/^(?:\.\/)?art\/([^/?#]+)$/);
    if (!m) return;
    img.dataset.artTried = '1';
    loadArt(img, m[1]);
  }, true);

  // ── Arrastrar la ventana ─────────────────────────────────────────────────
  // En Electron lo hace el CSS (-webkit-app-region: drag); WebView2/WebKitGTK no
  // lo entienden, así que build-ui.js saca esos selectores y se hace aquí.
  // Doble clic en la zona de arrastre maximiza, como en Windows.
  const rules = window.__AYAME_DRAG_RULES__ || { drag: [], noDrag: [] };
  const INTERACTIVE = 'button, input, select, textarea, a[href], [contenteditable=""], [contenteditable="true"]';
  const closest = (el, selectors) => selectors.some(sel => {
    try { return !!el.closest(sel); } catch { return false; }
  });
  document.addEventListener('mousedown', e => {
    if (e.button !== 0 || !(e.target instanceof Element)) return;
    const el = e.target;
    if (!closest(el, rules.drag) || closest(el, rules.noDrag) || el.closest(INTERACTIVE)) return;
    e.preventDefault();
    if (e.detail === 2) appWindow.toggleMaximize().catch(() => {});
    else appWindow.startDragging().catch(() => {});
  });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', loadAllArt);
  else loadAllArt();
})();
