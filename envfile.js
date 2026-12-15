'use strict';

// Lectura y escritura del .env del bot para la pantalla de Ajustes.
// El token nunca sale de aquí hacia la ventana: solo se dice si existe.

const fs   = require('fs');
const path = require('path');

const DEFAULTS = {
  PREFIX:             '!',
  IDLE_TIMEOUT_MIN:   '3',
  ALERTS_EVERY_HOURS: '3',
  LOG_KEEP_DAYS:      '7',
  SLASH_COMMANDS:     'true',
  YTDLP_AUTO_UPDATE:  'true',
};

const INT_RANGES = {
  IDLE_TIMEOUT_MIN:   [1, 120, 'Salir tras inactividad'],
  ALERTS_EVERY_HOURS: [1, 48,  'Avisos de juegos'],
  LOG_KEEP_DAYS:      [1, 365, 'Guardar logs'],
};

function fail(field, message) {
  const err = new Error(message);
  err.field = field;
  throw err;
}

const LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/;

function unquote(raw) {
  const v = raw.trim();
  const q = v[0];
  if ((q === '"' || q === "'" || q === '`') && v.endsWith(q) && v.length >= 2) return v.slice(1, -1);
  return v.replace(/\s+#.*$/, '').trim(); // comentario al final de la línea
}

/** KEY=valor de cada línea activa (las comentadas se ignoran). */
function parse(text) {
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(LINE);
    if (m) out[m[1]] = unquote(m[2]);
  }
  return out;
}

function isFalse(v) { return /^(0|false|no|off)$/i.test(String(v).trim()); }

/** Valida y normaliza los cambios. Lanza Error con un mensaje para el usuario. */
function validate(patch) {
  const out = {};
  for (const [key, value] of Object.entries(patch || {})) {
    if (key === 'DISCORD_TOKEN') {
      const t = String(value).trim();
      if (!t) continue; // vacío = no cambiar
      if (!/^[A-Za-z0-9._-]{50,120}$/.test(t)) fail(key, 'El token no parece válido: cópialo entero del Developer Portal.');
      out[key] = t;
    } else if (key === 'PREFIX') {
      const p = String(value).trim();
      if (!/^[^\s"'`\\]{1,5}$/.test(p)) fail(key, 'El prefijo debe tener de 1 a 5 caracteres, sin espacios ni comillas.');
      out[key] = p;
    } else if (key in INT_RANGES) {
      const [min, max, label] = INT_RANGES[key];
      const n = Number(value);
      if (!Number.isInteger(n) || n < min || n > max) fail(key, `${label}: pon un número entre ${min} y ${max}.`);
      out[key] = String(n);
    } else if (key === 'SLASH_COMMANDS' || key === 'YTDLP_AUTO_UPDATE') {
      out[key] = value ? 'true' : 'false';
    } else {
      fail(key, `Ajuste desconocido: ${key}`);
    }
  }
  return out;
}

/** Cambia las claves en el texto del .env sin tocar el resto de líneas. */
function applyPatch(text, patch) {
  const lines = text.length ? text.split(/\r?\n/) : [];
  const eol   = /\r\n/.test(text) ? '\r\n' : '\n';
  const done  = new Set();
  const fmt   = (k, v) => k === 'PREFIX' ? `${k}="${v}"` : `${k}=${v}`;
  const next  = lines.map(line => {
    const m = line.match(LINE);
    if (!m || !(m[1] in patch)) return line;
    if (done.has(m[1])) return null; // clave repetida: se queda solo la primera
    done.add(m[1]);
    return fmt(m[1], patch[m[1]]);
  }).filter(l => l !== null);
  while (next.length && next[next.length - 1] === '') next.pop();
  for (const [k, v] of Object.entries(patch)) if (!done.has(k)) next.push(fmt(k, v));
  return next.join(eol) + eol;
}

/** Lo que ve la pantalla de Ajustes: valores actuales y si hay token. */
function readEnv(dir) {
  const file = path.join(dir, '.env');
  let text = '';
  let exists = true;
  try { text = fs.readFileSync(file, 'utf8'); } catch { exists = false; }
  const env = parse(text);
  const values = {};
  for (const k of Object.keys(DEFAULTS)) values[k] = env[k] ?? DEFAULTS[k];
  return {
    exists,
    hasToken: !!(env.DISCORD_TOKEN && env.DISCORD_TOKEN.trim()),
    values: {
      PREFIX:             values.PREFIX,
      IDLE_TIMEOUT_MIN:   Number.parseInt(values.IDLE_TIMEOUT_MIN, 10) || 3,
      ALERTS_EVERY_HOURS: Number.parseInt(values.ALERTS_EVERY_HOURS, 10) || 3,
      LOG_KEEP_DAYS:      Number.parseInt(values.LOG_KEEP_DAYS, 10) || 7,
      SLASH_COMMANDS:     !isFalse(values.SLASH_COMMANDS),
      YTDLP_AUTO_UPDATE:  !isFalse(values.YTDLP_AUTO_UPDATE),
    },
  };
}

/** Escribe los cambios de forma atómica (archivo temporal + rename). */
function writeEnv(dir, rawPatch) {
  const patch = validate(rawPatch);
  const file  = path.join(dir, '.env');
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch {}
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, applyPatch(text, patch), { mode: 0o600 });
  fs.renameSync(tmp, file);
  return readEnv(dir);
}

module.exports = { parse, validate, applyPatch, readEnv, writeEnv, DEFAULTS };
