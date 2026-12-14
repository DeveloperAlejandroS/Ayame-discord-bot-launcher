# 🌸 Ayame Launcher

App de escritorio (Electron, Linux y Windows) para arrancar y parar el bot
[Ayame](https://github.com/DeveloperAlejandroS/Ayame_discord_bot), ver sus logs y pedirle canciones.

## Uso

```bash
./launch.sh        # Linux: instala dependencias la primera vez y abre el launcher
```

En Windows, haz doble clic en `launch.cmd` (hace lo mismo).

En la pestaña de inicio elige la carpeta del bot (por defecto `../bot` o `../Ayame_discord_bot` si existen, y si no `~/Ayame_discord_bot`) y pulsa Start.

- **Runtime / Logs:** salida del bot; la pestaña Logs solo muestra errores y avisos.
- **Song List:** escribe una canción o URL; el launcher la deja en `.play-trigger` dentro de la
  carpeta del bot y el bot la reproduce en el canal de voz donde esté (o donde haya gente).
- **Now Playing, cola y estadísticas:** salen de las líneas `[AYAME:TRACK]`, `[AYAME:QUEUE]`,
  `[AYAME:IDLE]` y `[AYAME:SKIP]` que imprime el bot.
- **Stop y cierre de la ventana:** el bot sale del canal de voz y se apaga. En Linux se le envía
  `SIGTERM` y en Windows se escribe `shutdown` en su entrada estándar. Si no cierra en 5 s, se fuerza.
- **Resource Usage:** RAM y CPU solo de la app, no del sistema. **Bot** incluye npm, yt-dlp y ffmpeg;
  **Launcher** incluye todos los procesos de Electron. La CPU es el % del total del equipo.

## Nota sobre `--no-sandbox`

`launch.sh` y `npm start` usan `--no-sandbox` (`launch.cmd` no lo necesita) porque en muchas distros (p. ej. Ubuntu 24.04)
el sandbox de Chromium no arranca desde `node_modules` sin configurar `chrome-sandbox` como
root. Si tu sistema lo permite, puedes quitarlo:

```bash
sudo chown root node_modules/electron/dist/chrome-sandbox
sudo chmod 4755 node_modules/electron/dist/chrome-sandbox
```
