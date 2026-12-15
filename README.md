# 🌸 Ayame Launcher

App de escritorio (Electron, Linux y Windows) para arrancar y parar el bot
[Ayame](https://github.com/DeveloperAlejandroS/Ayame_discord_bot), ver sus logs y pedirle canciones.

## Uso

```bash
./launch.sh        # Linux: instala dependencias la primera vez y abre el launcher
```

En Windows, haz doble clic en `launch.cmd` (hace lo mismo).

La carpeta del bot se elige en **Ajustes** (el engranaje de arriba a la derecha) (por defecto `../bot` o
`../Ayame_discord_bot` si existen, y si no `~/Ayame_discord_bot`). Para encender o apagar el bot,
pulsa las barras de **ESTADO** en Inicio.

- **Inicio:** estado, barras de stats (tiempo activa, canciones, cola, RAM del bot) y lo que suena.
- **Consola / Logs:** salida del bot con filtros; Logs solo guarda errores y avisos.
- **Canciones:** escribe una canción o URL; el launcher la deja en `.play-trigger` dentro de la
  carpeta del bot y el bot la reproduce en el canal de voz donde esté (o donde haya gente).
  Pausa, saltar, detener y autoplay van por la API local del bot (`.ayame-api.json`, solo 127.0.0.1).
- **Más control en Canciones:** volumen (0–200 %), clic o arrastre en la barra de segmentos para
  saltar a un punto, filtro de audio (los que anuncie el bot), volver a empezar, vaciar la cola y
  botones ↑ ↓ ✕ en cada canción de la cola. El selector **COLA | HISTORIAL** muestra las últimas
  canciones que han sonado; ▶ vuelve a pedirla.
- **Avisos:** juegos gratis y mejores ofertas que ha encontrado el bot, cuándo revisó y cuándo
  revisará, botón **Revisar ahora** y, por servidor, si avisa, en qué canal y con qué descuento
  mínimo. Al pulsar un juego se abre en el navegador (solo enlaces https de Epic, Steam, GOG,
  Humble y CheapShark).
- **Salud:** estado del bot, Discord, token (solo si existe), Node, yt-dlp (con botón para
  actualizarlo), ffmpeg y RAM/CPU, cada uno con OK, AVISO o ERROR.
- Si el bot es de una versión sin estas funciones, esas pantallas piden actualizarlo y reiniciarlo.
- **Sonando, cola y servidores:** salen de la API local del bot y, si no está, de las líneas
  `[AYAME:TRACK]`, `[AYAME:QUEUE]`, `[AYAME:IDLE]` y `[AYAME:SKIP]` que imprime el bot.
- **Ajustes:** edita el `.env` del bot sin abrir archivos (token, prefijo, minutos antes de salir
  del canal, cada cuántas horas mira juegos gratis, días de logs, comandos con / y actualizar yt-dlp).
  El token nunca se muestra: solo se puede poner uno nuevo. Si falta, sale una guía de primera vez.
  Si el bot está encendido, al guardar se reinicia para aplicarlo. También: **iniciar el bot al
  abrir**, **abrir con Windows** (el launcher se abre al iniciar sesión) y **minimizar a la bandeja** (Alt+F4 esconde la ventana y la música sigue; se sale con
  "Cerrar launcher" o desde el icono de la bandeja).
- **Detener y cierre de la ventana:** el bot sale del canal de voz y se apaga. En Linux se le envía
  `SIGTERM` y en Windows se escribe `shutdown` en su entrada estándar. Si no cierra en 5 s, se fuerza.
- **RAM y CPU:** solo de la app, no del sistema. El bot incluye npm, yt-dlp y ffmpeg; el launcher
  incluye todos los procesos de Electron. La CPU es el % del total del equipo.

### Ilustraciones

Las imágenes de Ayame van en `art/` (`home.jpg`, `console.jpg`, `logs.jpg`, `songs.jpg`) y **no se
suben al repositorio** (están en `.gitignore`), porque son arte de terceros. Si falta alguna, esa
pantalla se ve igual pero sin ilustración.

## Versión Tauri

La versión nueva del launcher (más ligera que Electron) está en `src-tauri/` y usa **la misma
interfaz**: `index.html` y `renderer.js` no se copian a mano. `scripts/build-ui.js` genera `ui/`
(no se sube) a partir de ellos y añade `ui-shim/tauri-bridge.js`, que define `window.ayame` igual que
`preload.js` pero sobre Tauri. Cualquier cambio en la interfaz de Electron vale para las dos.

Hace falta Node 22, Rust estable y, en Linux, `libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev
libayatana-appindicator3-dev`.

```bash
npm install
npm run tauri:dev     # abre el launcher en modo desarrollo
npm run tauri:build   # compila y crea el instalador
```

- **Instalador de Windows:** `src-tauri/target/release/bundle/nsis/Ayame Launcher_*_x64-setup.exe`.
  GitHub Actions (`.github/workflows/tauri-windows.yml`) lo compila en cada push a `main` y a
  `claude/**` y lo deja como artefacto `ayame-launcher-windows`.
- **Ilustraciones:** igual que en Electron, en una carpeta `art/` junto al launcher (al lado del
  `.exe` instalado, o en la raíz del repositorio en desarrollo). No van en el instalador ni en el
  repositorio: el launcher las lee al abrirse.
- **Ajustes:** se guardan en el mismo `~/.ayame-launcher.json` que Electron, así que las dos
  versiones comparten la carpeta del bot, "iniciar al abrir" y la bandeja.
- **Transición:** la versión Electron sigue funcionando como siempre (`launch.cmd`, `launch.sh` o
  `npm start`). No abras las dos a la vez con el bot encendido.

## Nota sobre `--no-sandbox`

`launch.sh` y `npm start` usan `--no-sandbox` (`launch.cmd` no lo necesita) porque en muchas distros (p. ej. Ubuntu 24.04)
el sandbox de Chromium no arranca desde `node_modules` sin configurar `chrome-sandbox` como
root. Si tu sistema lo permite, puedes quitarlo:

```bash
sudo chown root node_modules/electron/dist/chrome-sandbox
sudo chmod 4755 node_modules/electron/dist/chrome-sandbox
```
