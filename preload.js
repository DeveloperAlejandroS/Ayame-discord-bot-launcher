'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ayame', {
  minimize:       () => ipcRenderer.send('win-minimize'),
  maximize:       () => ipcRenderer.send('win-maximize'),
  close:          () => ipcRenderer.send('win-close'),
  start:          (dir) => ipcRenderer.send('bot-start', dir),
  stop:           () => ipcRenderer.send('bot-stop'),
  play:           (query) => ipcRenderer.send('bot-play', query),
  control:        (action, opts) => ipcRenderer.invoke('bot-control', action, opts),
  getDefaultDir:  () => ipcRenderer.invoke('get-default-dir'),
  loadSettings:   () => ipcRenderer.invoke('load-settings'),
  saveSettings:   (d) => ipcRenderer.send('save-settings', d),
  readEnv:        (dir) => ipcRenderer.invoke('env-read', dir),
  writeEnv:       (dir, patch) => ipcRenderer.invoke('env-write', dir, patch),
  onLog:          (cb) => ipcRenderer.on('bot-log',         (_, d) => cb(d)),
  onStarted:      (cb) => ipcRenderer.on('bot-started',     ()    => cb()),
  onStopped:      (cb) => ipcRenderer.on('bot-stopped',     (_, c) => cb(c)),
  onResources:    (cb) => ipcRenderer.on('resource-update', (_, d) => cb(d)),
  onStatus:       (cb) => ipcRenderer.on('bot-status',      (_, d) => cb(d)),
});