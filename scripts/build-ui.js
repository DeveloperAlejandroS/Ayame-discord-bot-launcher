#!/usr/bin/env node
'use strict';

// Genera ui/ (la interfaz de la versión Tauri) a partir de la interfaz de
// Electron, sin copiarla a mano: index.html, renderer.js y todo lo local que
// cargue index.html (css, fuentes, imágenes...). Así cualquier cambio en la
// interfaz de Electron vale también para Tauri.
//
// Cambios que se hacen al copiar (solo en ui/, nunca en los originales):
//  · Se añade <script src="tauri-bridge.js"> antes de renderer.js: define
//    window.ayame (lo que en Electron hace preload.js) sobre la API de Tauri.
//  · Se quita la CSP de index.html: la pone Tauri (tauri.conf.json → app.security.csp),
//    que además tiene que dejar pasar su propio canal (ipc:). Si las dos dejan de
//    coincidir en lo demás, se avisa.
//  · Las ilustraciones (src="art/...") pasan a data-art-src: art/ es arte de
//    terceros, no se copia ni va en el instalador. El puente las pide al
//    launcher, que las lee de la carpeta art/ junto al ejecutable.
//  · Las zonas para arrastrar la ventana (-webkit-app-region en el CSS, que solo
//    entiende Electron) se pasan al puente para que haga lo mismo.
//
// Uso: node scripts/build-ui.js   (lo lanza solo `tauri dev` / `tauri build`)

const fs   = require('fs');
const path = require('path');

const ROOT    = path.join(__dirname, '..');
const OUT     = path.join(ROOT, 'ui');
const SHIM    = path.join(ROOT, 'ui-shim', 'tauri-bridge.js');
const ENTRY   = 'index.html';
const BRIDGE  = 'tauri-bridge.js';

function die(msg) {
  console.error(`[build-ui] ❌ ${msg}`);
  process.exit(1);
}

/** Ruta local y relativa dentro del repo, o null (URLs, data:, anclas, art/...). */
function localRef(ref) {
  const clean = ref.trim().split(/[?#]/)[0];
  if (!clean || /^[a-z][a-z0-9+.-]*:/i.test(clean) || clean.startsWith('//') || clean.startsWith('/')) return null;
  const norm = path.posix.normalize(clean.replace(/\\/g, '/'));
  if (norm.startsWith('..') || norm === '.') return null;
  return norm;
}
const isArt = rel => rel === 'art' || rel.startsWith('art/');

/** Selectores con -webkit-app-region: drag / no-drag en un texto CSS. */
function dragRules(css, rules) {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const m of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const region = m[2].match(/-webkit-app-region\s*:\s*(no-drag|drag)\b/i);
    if (!region) continue;
    const list = region[1].toLowerCase() === 'drag' ? rules.drag : rules.noDrag;
    list.push(m[1].trim());
  }
}

/** Referencias url(...) locales de un CSS (fuentes, imágenes). */
function cssRefs(css) {
  return [...css.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g)].map(m => m[2]);
}

/**
 * Avisa si la CSP de index.html (Electron) y la de tauri.conf.json no dicen lo
 * mismo: si la interfaz empieza a cargar algo nuevo (p. ej. imágenes de otra
 * web), hay que permitirlo también en Tauri. connect-src es distinto a propósito:
 * Tauri necesita su canal (ipc:) y Electron no deja conectar a nada.
 */
function checkCsp(page) {
  const meta = page.match(/<meta\b[^>]*http-equiv=(["'])Content-Security-Policy\1[^>]*>/i);
  const content = meta?.[0].match(/\bcontent=(["'])(.*?)\1/i)?.[2];
  let tauri;
  try { tauri = JSON.parse(fs.readFileSync(path.join(ROOT, 'src-tauri', 'tauri.conf.json'), 'utf8')).app?.security?.csp; } catch {}
  if (!content || !tauri || typeof tauri !== 'object') return;
  const norm = v => v.trim().split(/\s+/).sort().join(' ');
  const electron = Object.fromEntries(content.split(';').map(d => d.trim()).filter(Boolean)
    .map(d => { const [k, ...v] = d.split(/\s+/); return [k, norm(v.join(' '))]; }));
  for (const k of new Set([...Object.keys(electron), ...Object.keys(tauri)])) {
    if (k === 'connect-src') continue;
    if (electron[k] !== (typeof tauri[k] === 'string' ? norm(tauri[k]) : undefined))
      console.warn(`[build-ui] ⚠ CSP distinta en ${k}: index.html "${electron[k] ?? '—'}" · tauri.conf.json "${tauri[k] ?? '—'}".`);
  }
}

// ── index.html ───────────────────────────────────────────────────────────────

let html;
try { html = fs.readFileSync(path.join(ROOT, ENTRY), 'utf8'); } catch (e) { die(`No se pudo leer ${ENTRY}: ${e.message}`); }

const rendererTag = /<script\b[^>]*\bsrc=(["'])renderer\.js\1[^>]*>\s*<\/script>/i;
if (!rendererTag.test(html)) die(`${ENTRY} no carga renderer.js con <script src="renderer.js">.`);

checkCsp(html);
html = html.replace(/<meta\b[^>]*http-equiv=(["'])Content-Security-Policy\1[^>]*>\s*/gi, '');
html = html.replace(/\bsrc=(["'])art\/([^"']+)\1/g, (_, q, name) => `data-art-src=${q}${name}${q}`);
html = html.replace(rendererTag, tag => `<script src="${BRIDGE}"></script>\n${tag}`);

// ── Archivos locales que carga la interfaz ─────────────────────────────────

const rules  = { drag: [], noDrag: [] };
const queue  = [];
const seen   = new Set();
const enqueue = (ref, base = '') => {
  const rel = localRef(base ? path.posix.join(base, ref) : ref);
  if (!rel || isArt(rel) || rel === BRIDGE || rel === ENTRY || seen.has(rel)) return;
  seen.add(rel);
  queue.push(rel);
};

for (const m of html.matchAll(/(?<![\w-])(?:src|href)=(["'])([^"']+)\1/g)) enqueue(m[2]);
for (const css of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
  dragRules(css[1], rules);
  cssRefs(css[1]).forEach(r => enqueue(r));
}
for (const m of html.matchAll(/\bstyle=(["'])([^"']*)\1/g)) cssRefs(m[2]).forEach(r => enqueue(r));

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

const copied = [];
while (queue.length) {
  const rel = queue.shift();
  const src = path.join(ROOT, ...rel.split('/'));
  let stat;
  try { stat = fs.statSync(src); } catch { console.warn(`[build-ui] ⚠ ${rel} no existe (lo pide ${ENTRY}).`); continue; }
  if (!stat.isFile()) continue;
  const dest = path.join(OUT, ...rel.split('/'));
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  copied.push(rel);
  if (rel.endsWith('.css')) {
    const css = fs.readFileSync(src, 'utf8');
    dragRules(css, rules);
    cssRefs(css).forEach(r => enqueue(r, path.posix.dirname(rel)));
  }
}
if (!copied.includes('renderer.js')) die('No se pudo copiar renderer.js.');

// ── Puente de Tauri ──────────────────────────────────────────────────────────

let shim;
try { shim = fs.readFileSync(SHIM, 'utf8'); } catch (e) { die(`No se pudo leer ui-shim/${BRIDGE}: ${e.message}`); }
const header = '// Generado por scripts/build-ui.js: zonas de arrastre sacadas del CSS de index.html.\n' +
  `window.__AYAME_DRAG_RULES__ = ${JSON.stringify(rules)};\n\n`;
fs.writeFileSync(path.join(OUT, BRIDGE), header + shim);
fs.writeFileSync(path.join(OUT, ENTRY), html);

console.log(`[build-ui] ✅ ui/ lista: ${[ENTRY, BRIDGE, ...copied].join(', ')}`);
console.log(`[build-ui]    arrastre: ${rules.drag.join(' | ') || '—'} · sin arrastre: ${rules.noDrag.join(' | ') || '—'}`);
