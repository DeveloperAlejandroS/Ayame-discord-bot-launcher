'use strict';

// Uso de recursos de la app: RAM y CPU del bot (con npm, yt-dlp y ffmpeg) y del
// launcher (todos los procesos de Electron), sin contar el resto del sistema.
// La CPU es el % del total del equipo, igual que en el Administrador de tareas.

const { spawn } = require('child_process');
const fs   = require('fs');
const os   = require('os');
const path = require('path');

const MB    = 1024 * 1024;
const CORES = Math.max(1, os.cpus().length);

/** Pids de rootPid y todos sus descendientes. */
function treePids(processes, rootPid) {
  const byPid = new Map(processes.map(p => [p.pid, p]));
  const tree  = new Set(byPid.has(rootPid) ? [rootPid] : []);
  for (let size = -1; size !== tree.size;) {
    size = tree.size;
    for (const p of processes) {
      // Windows reutiliza pids: un hijo no puede ser más viejo que su padre.
      if (tree.has(p.parent) && p.start >= byPid.get(p.parent).start) tree.add(p.pid);
    }
  }
  return tree;
}

/**
 * RAM y CPU de un grupo de procesos. `prev` es la muestra anterior, para la CPU.
 * Muestra: { time (ms), processes: [{ pid, parent, start, ram (bytes), cpu (ms acumulados) }] }
 */
function usage(sample, prev, pids) {
  const before = new Map((prev?.processes ?? []).map(p => [p.pid, p]));
  let ram = 0;
  let cpu = 0;
  for (const p of sample.processes) {
    if (!pids.has(p.pid)) continue;
    ram += p.ram;
    const old = before.get(p.pid);
    if (old && old.start === p.start) cpu += Math.max(0, p.cpu - old.cpu);
  }
  const elapsed = prev ? sample.time - prev.time : 0;
  return {
    ram: Math.round(ram / MB),
    cpu: elapsed > 0 ? Math.min(100, cpu / elapsed / CORES * 100) : 0,
  };
}

// ── Windows ───────────────────────────────────────────────────────────────────
// No hay /proc. Arrancar PowerShell para cada lectura es lento, así que se deja
// uno abierto que responde a cada línea que recibe y termina al cerrarse su
// entrada (también si el launcher muere). Su consumo se suma al del launcher.

const WIN_SCRIPT = `
$ErrorActionPreference = 'Stop'
while ($null -ne [Console]::In.ReadLine()) {
  try {
    $rows = Get-CimInstance Win32_PerfRawData_PerfProc_Process -Property IDProcess,CreatingProcessID,ElapsedTime,WorkingSetPrivate,PercentProcessorTime
    $out = foreach ($r in $rows) { if ($r.IDProcess) { "$($r.IDProcess) $($r.CreatingProcessID) $($r.ElapsedTime) $($r.WorkingSetPrivate) $($r.PercentProcessorTime)" } }
    [Console]::Out.WriteLine($out -join ';')
  } catch { [Console]::Out.WriteLine('') }
}`;

/** Una línea "pid padre inicio ram cpu;..." → procesos. CPU en unidades de 100 ns. */
function parseWinSample(line) {
  return line.split(';').filter(Boolean).map(row => {
    const [pid, parent, start, ram, cpu] = row.trim().split(' ').map(Number);
    return { pid, parent, start, ram, cpu: cpu / 10_000 };
  });
}

function createWinMonitor() {
  const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const ps  = spawn(exe, [
    '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(WIN_SCRIPT, 'utf16le').toString('base64'),
  ], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });

  let alive   = true;
  let waiting = false;
  let last    = null; // { sample, prev }
  ps.on('error', () => { alive = false; });
  ps.on('close', () => { alive = false; });
  ps.stdin.on('error', () => {});
  require('readline').createInterface({ input: ps.stdout }).on('line', line => {
    waiting = false;
    const processes = parseWinSample(line);
    if (processes.length) last = { sample: { time: Date.now(), processes }, prev: last?.sample };
  });

  return {
    /** Última lectura; pide la siguiente en segundo plano. null si aún no hay. */
    read(botPid, launcherPids) {
      if (!alive) return null;
      if (!waiting) { waiting = true; ps.stdin.write('\n'); }
      if (!last) return null;
      const { sample, prev } = last;
      return {
        bot:      botPid ? usage(sample, prev, treePids(sample.processes, botPid)) : null,
        launcher: usage(sample, prev, new Set([...launcherPids, ps.pid])),
      };
    },
    stop() { ps.stdin.end(); },
  };
}

// ── Linux ─────────────────────────────────────────────────────────────────────

/** Procesos del grupo `pgid` (el bot se lanza en su propio grupo). */
function linuxGroup(pgid) {
  const processes = [];
  for (const pid of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      const stat   = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (Number(fields[2]) !== pgid) continue; // fields[2] = pgrp
      processes.push({
        pid:    Number(pid),
        parent: Number(fields[1]),
        start:  Number(fields[19]),
        ram:    Number(fs.readFileSync(`/proc/${pid}/statm`, 'utf8').split(' ')[1]) * 4096,
        cpu:    (Number(fields[11]) + Number(fields[12])) * 10, // utime + stime, a 100 ticks/s
      });
    } catch { /* el proceso terminó mientras se leía */ }
  }
  return processes;
}

function createLinuxMonitor() {
  let prev = null;
  return {
    read(botPid) {
      if (!botPid) { prev = null; return { bot: null }; }
      try {
        const sample = { time: Date.now(), processes: linuxGroup(botPid) };
        const bot    = usage(sample, prev, new Set(sample.processes.map(p => p.pid)));
        prev = sample;
        return { bot };
      } catch { return { bot: null }; }
    },
    stop() {},
  };
}

// ── API ───────────────────────────────────────────────────────────────────────

/**
 * @param {() => Electron.ProcessMetric[]} getAppMetrics
 * @returns {{ read(botPid?: number): { bot: object|null, launcher: object }, stop(): void }}
 */
function createMonitor(getAppMetrics) {
  const monitor = process.platform === 'win32' ? createWinMonitor()
    : process.platform === 'linux' ? createLinuxMonitor()
    : { read: () => null, stop() {} };

  return {
    read(botPid) {
      const metrics  = getAppMetrics();
      const measured = monitor.read(botPid, metrics.map(m => m.pid));
      return {
        bot: measured?.bot ?? null,
        // Sin medición propia, lo que informa Electron (incluye memoria compartida).
        launcher: measured?.launcher ?? {
          ram: Math.round(metrics.reduce((sum, m) => sum + m.memory.workingSetSize, 0) / 1024),
          cpu: metrics.reduce((sum, m) => sum + m.cpu.percentCPUUsage, 0),
        },
      };
    },
    stop: () => monitor.stop(),
  };
}

module.exports = { createMonitor, treePids, usage, parseWinSample };
