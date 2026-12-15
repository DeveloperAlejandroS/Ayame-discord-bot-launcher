// El proceso del bot y todo lo que main.js (Electron) hace alrededor de él:
// arrancar con `npm start`, reenviar su salida a la ventana, pararlo sin cortar
// en seco (para que salga del canal de voz), contar canciones y saltos, pedir
// canciones por .play-trigger, consultar la API local cada 2 s, las llamadas a la
// API que pide la ventana (control, historial, avisos, yt-dlp) y medir RAM/CPU.
// Los eventos y sus datos son los mismos que en Electron:
//   bot-log { text, stream } · bot-started · bot-stopped código
//   resource-update { bot, launcher, uptime, songs, skips } · bot-status { health, status }

use serde_json::{json, Value};
use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};

use crate::api::{self, ApiInfo};
use crate::settings::truthy;
use crate::resources::Monitor;

const STOP_GRACE: Duration = Duration::from_secs(5);
const POLL_EVERY: Duration = Duration::from_secs(2);
const TRIGGER_EVERY: Duration = Duration::from_millis(250);
/// Posición más alta de la cola que se acepta en remove y move.
const MAX_POS: f64 = 10_000.0;
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Default)]
struct Inner {
    pid: Option<u32>,
    stdin: Option<ChildStdin>,
    starting: bool,         // comprobando si ya hay otro bot de esa carpeta
    stopping: bool,         // Stop pulsado, esperando a que el bot cierre
    quitting: bool,         // se sale del launcher en cuanto el bot cierre
    started: Option<(Instant, i64)>, // arranque: reloj monotónico y ms desde 1970
    dir: Option<PathBuf>,
    generation: u64,        // cada arranque tiene la suya (descarta hilos viejos)
    songs: u64,
    skips: u64,
    api: Option<ApiInfo>,   // { port, token } de la sesión actual
    filters: Vec<String>,   // filtros que anunció el bot en el último /status
    play_requests: VecDeque<String>,
}

#[derive(Clone)]
pub struct BotManager {
    app: AppHandle,
    inner: Arc<Mutex<Inner>>,
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

pub fn hidden(cmd: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

/// Texto como lo pondría una plantilla de JavaScript (`${dir}`).
fn js_text(v: Option<&Value>) -> String {
    match v {
        None => "undefined".into(),
        Some(Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
    }
}

impl BotManager {
    pub fn new(app: AppHandle) -> Self {
        Self { app, inner: Arc::new(Mutex::new(Inner::default())) }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn is_running(&self) -> bool {
        self.lock().pid.is_some()
    }

    fn log(&self, text: impl Into<String>, stream: &str) {
        let _ = self.app.emit("bot-log", json!({ "text": text.into(), "stream": stream }));
    }

    /// Lee un flujo por líneas completas: un bloque de salida puede cortar por
    /// la mitad una línea [AYAME:*] larga o un carácter.
    fn pump(&self, stream: impl Read + Send + 'static, name: &'static str, generation: u64) {
        let me = self.clone();
        thread::spawn(move || {
            let mut reader = BufReader::new(stream);
            let mut buf = Vec::new();
            loop {
                buf.clear();
                match reader.read_until(b'\n', &mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        let line = String::from_utf8_lossy(&buf);
                        let line = line.strip_suffix('\n').unwrap_or(&line);
                        let line = line.strip_suffix('\r').unwrap_or(line);
                        if name == "stdout" {
                            // Estadísticas a partir de las líneas estructuradas del bot
                            let mut i = me.lock();
                            if i.generation == generation {
                                if line.starts_with("[AYAME:TRACK]") {
                                    i.songs += 1;
                                }
                                if line.starts_with("[AYAME:SKIP]") {
                                    i.skips += 1;
                                }
                            }
                        }
                        me.log(format!("{line}\n"), name);
                    }
                }
            }
        });
    }

    /// `bot-start`: arranca `npm start` en la carpeta elegida. Antes se mira si
    /// ya hay un bot de esa carpeta encendido fuera del launcher (otra terminal,
    /// otro launcher): dos bots con el mismo token se pisan. La comprobación va
    /// en otro hilo para no congelar la ventana (tarda hasta 1 s).
    pub fn start(&self, dir_arg: Option<&Value>) {
        let mut i = self.lock();
        if i.pid.is_some() || i.starting {
            return;
        }
        let Some(dir) = crate::settings::bot_dir_arg(dir_arg) else {
            drop(i);
            self.log(format!("[Launcher] ❌ \"{}\" is not a bot folder (package.json is missing).\n", js_text(dir_arg)), "stderr");
            let _ = self.app.emit("bot-stopped", 1);
            return;
        };
        i.starting = true;
        drop(i);

        let me = self.clone();
        thread::spawn(move || {
            let busy = api::other_bot_running(&dir);
            let mut i = me.lock();
            i.starting = false;
            if i.pid.is_some() {
                return;
            }
            if busy {
                drop(i);
                me.log("[Launcher] ❌ A bot from this folder is already running outside the launcher. Close it first (two bots with the same token clash).\n", "stderr");
                let _ = me.app.emit("bot-stopped", 1);
                return;
            }
            me.spawn_bot(i, dir);
        });
    }

    /// Lanza `npm start` (el resto de bot-start en main.js).
    fn spawn_bot(&self, mut i: std::sync::MutexGuard<'_, Inner>, dir: PathBuf) {
        i.dir = Some(dir.clone());
        i.started = Some((Instant::now(), now_ms()));
        i.api = None;
        i.songs = 0;
        i.skips = 0;
        // Que no suene una petición de la sesión anterior.
        i.play_requests.clear();
        let _ = std::fs::remove_file(dir.join(".play-trigger"));

        // `"start": "node src/index.js"`: run node straight away. Going through
        // cmd.exe + npm costs two extra processes (~50 MB) for the whole session.
        let direct = node_entry(&dir);
        #[cfg(windows)]
        let mut cmd = if let Some(entry) = &direct {
            let mut c = Command::new("node");
            c.arg(entry);
            c.env("AYAME_LAUNCHER", "1");
            c
        } else {
            // npm es un .cmd y solo se lanza a través de cmd.exe. La orden es fija
            // (la carpeta va en current_dir), así que no entra texto del usuario.
            let root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into());
            let mut c = Command::new(PathBuf::from(root).join("System32").join("cmd.exe"));
            c.args(["/d", "/s", "/c", "npm start"]);
            c.env("AYAME_LAUNCHER", "1"); // el bot atiende "shutdown" por su entrada estándar
            c
        };
        #[cfg(unix)]
        let mut cmd = {
            use std::os::unix::process::CommandExt;
            let mut c = match &direct {
                Some(entry) => { let mut c = Command::new("node"); c.arg(entry); c }
                None => { let mut c = Command::new("npm"); c.arg("start"); c }
            };
            c.process_group(0); // grupo propio: se paran juntos
            c
        };
        cmd.current_dir(&dir)
            .env("FORCE_COLOR", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        hidden(&mut cmd);

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                i.started = None;
                drop(i);
                self.log(format!("[Launcher] ❌ Could not start the bot: {e}\n"), "stderr");
                let _ = self.app.emit("bot-stopped", e.raw_os_error().map(|c| -c).unwrap_or(1));
                return;
            }
        };

        i.generation += 1;
        let generation = i.generation;
        i.pid = Some(child.id());
        i.stdin = child.stdin.take();
        i.stopping = false;
        drop(i);

        self.pump(child.stdout.take().expect("stdout"), "stdout", generation);
        self.pump(child.stderr.take().expect("stderr"), "stderr", generation);

        let me = self.clone();
        thread::spawn(move || {
            let code = child.wait().ok().and_then(|s| s.code());
            let quitting = {
                let mut i = me.lock();
                i.pid = None;
                i.stdin = None;
                i.stopping = false;
                i.started = None;
                i.api = None;
                i.filters.clear();
                i.quitting
            };
            let _ = me.app.emit("bot-stopped", code);
            if quitting {
                me.app.exit(0);
            }
        });

        let _ = self.app.emit("bot-started", ());
    }

    /// Para el bot sin cortar en seco, para que salga del canal de voz: en
    /// Linux/macOS con SIGTERM al grupo; en Windows, que no tiene SIGTERM entre
    /// procesos, escribiendo "shutdown" en su entrada estándar. Si no cierra a
    /// tiempo, se fuerza. Hasta que el proceso termina no se puede arrancar
    /// otro, así nunca hay dos bots con el mismo token.
    pub fn stop(&self) {
        let mut i = self.lock();
        let Some(pid) = i.pid else { return };
        if i.stopping {
            return;
        }
        i.stopping = true;
        let generation = i.generation;
        if cfg!(windows) {
            if let Some(stdin) = i.stdin.as_mut() {
                let _ = stdin.write_all(b"shutdown\n").and_then(|_| stdin.flush());
            }
        } else {
            signal_group(pid, false);
        }
        drop(i);

        let me = self.clone();
        thread::spawn(move || {
            thread::sleep(STOP_GRACE);
            let still = {
                let i = me.lock();
                i.pid == Some(pid) && i.generation == generation
            };
            if !still {
                return;
            }
            force_kill(pid);
            // Si ni así termina, no dejar el launcher abierto sin ventana.
            thread::sleep(Duration::from_secs(2));
            let (alive, quitting) = {
                let i = me.lock();
                (i.pid == Some(pid), i.quitting)
            };
            if alive && quitting {
                me.app.exit(1);
            }
        });
    }

    /// Salir del launcher: si el bot está encendido, se esconde la ventana, se
    /// para el bot y se sale en cuanto cierre (como `before-quit` en Electron).
    pub fn quit(&self) {
        let running = {
            let mut i = self.lock();
            i.quitting = true;
            i.pid.is_some()
        };
        if !running {
            self.app.exit(0);
            return;
        }
        if let Some(w) = self.app.get_webview_window("main") {
            let _ = w.hide();
        }
        self.stop();
    }

    /// Carpeta del bot encendido (None si está apagado).
    pub fn running_dir(&self) -> Option<PathBuf> {
        let i = self.lock();
        i.pid.and(i.dir.clone())
    }

    /// ¿Suena algo en algún servidor? None si no se puede saber.
    pub fn music_playing(&self) -> Option<bool> {
        let res = self.api_call("GET", "/status", None, api::TIMEOUT);
        let queues = res.get("data")?.get("queues")?.as_array()?;
        Some(queues.iter().any(|q| q.get("current").is_some_and(|c| !c.is_null())))
    }

    /// Para el bot y espera a que cierre (hasta `wait`). true si quedó apagado.
    pub fn stop_and_wait(&self, wait: Duration) -> bool {
        self.stop();
        let until = Instant::now() + wait;
        while Instant::now() < until {
            if !self.is_running() {
                return true;
            }
            thread::sleep(Duration::from_millis(200));
        }
        !self.is_running()
    }

    pub fn log_line(&self, text: String) {
        self.log(text, "stdout");
    }

    pub fn is_quitting(&self) -> bool {
        self.lock().quitting
    }

    /// `bot-play`: deja la petición en cola; el hilo de .play-trigger la envía.
    pub fn play(&self, query: Option<&Value>) {
        let Some(query) = query.and_then(Value::as_str) else { return };
        let mut i = self.lock();
        if i.pid.is_none() {
            return;
        }
        let clean = clean_query(query);
        if clean.is_empty() {
            return;
        }
        i.play_requests.push_back(clean.clone());
        drop(i);
        self.log(format!("[Launcher] Requesting: !play {clean}\n"), "stdout");
    }

    /// { port, token } si se puede llamar a la API (`!botProcess || stopping || !api` en main.js).
    fn api_ready(&self) -> Option<ApiInfo> {
        let i = self.lock();
        if i.pid.is_none() || i.stopping {
            return None;
        }
        i.api.clone()
    }

    /// apiCall() de main.js con la API de la sesión actual.
    pub fn api_call(&self, method: &str, route: &str, body: Option<&Value>, timeout: Duration) -> Value {
        api::call(self.api_ready(), method, route, body, timeout)
    }

    /// `bot-control` → { ok: true } o { ok: false, code, error }. Lo que llega de
    /// la ventana nunca pasa tal cual a la API: se reconstruye campo a campo.
    pub fn control(&self, action: Option<&Value>, opts: Option<&Value>) -> Value {
        let filters = self.lock().filters.clone();
        let body = match control_body(action, opts, &filters) {
            Ok(b) => b,
            Err(e) => return e,
        };
        let res = self.api_call("POST", "/control", Some(&body), api::TIMEOUT);
        if res["ok"] == true {
            json!({ "ok": true })
        } else {
            res
        }
    }

    /// Hilos de fondo: recursos y API cada 2 s, y .play-trigger cada 250 ms.
    pub fn spawn_loops(&self) {
        // ── Recursos ──
        let me = self.clone();
        thread::spawn(move || {
            let mut monitor = Monitor::new();
            loop {
                thread::sleep(POLL_EVERY);
                let (pid, uptime, songs, skips) = {
                    let i = me.lock();
                    let uptime = i.started.map(|(t, _)| t.elapsed().as_secs()).unwrap_or(0);
                    (i.pid, uptime, i.songs, i.skips)
                };
                let (bot, launcher) = monitor.read(pid);
                let _ = me.app.emit(
                    "resource-update",
                    json!({ "bot": bot, "launcher": launcher, "uptime": uptime, "songs": songs, "skips": skips }),
                );
            }
        });

        // ── Estado de la API local ──
        let me = self.clone();
        thread::spawn(move || loop {
            thread::sleep(POLL_EVERY);
            me.poll_status();
        });

        // ── .play-trigger ──
        // El bot vigila este archivo en su carpeta (ver src/index.js del bot) y lo
        // borra al leerlo. Solo cabe una petición: la siguiente espera a que desaparezca.
        let me = self.clone();
        thread::spawn(move || loop {
            thread::sleep(TRIGGER_EVERY);
            let mut i = me.lock();
            if i.pid.is_none() || i.stopping || i.play_requests.is_empty() {
                continue;
            }
            let Some(file) = i.dir.as_ref().map(|d| d.join(".play-trigger")) else { continue };
            if file.exists() {
                continue;
            }
            let query = i.play_requests.pop_front().unwrap_or_default();
            drop(i);
            if let Err(e) = std::fs::write(&file, query) {
                me.log(format!("[Launcher] ❌ Could not send the song: {e}\n"), "stderr");
            }
        });
    }

    fn poll_status(&self) {
        let (generation, dir, start_ms, api) = {
            let i = self.lock();
            if i.pid.is_none() || i.stopping {
                return;
            }
            let (Some(dir), Some((_, start_ms))) = (i.dir.clone(), i.started) else { return };
            (i.generation, dir, start_ms, i.api.clone())
        };
        let Some(api) = api.or_else(|| api::read_info(&dir, start_ms)) else { return };
        {
            let mut i = self.lock();
            if i.generation != generation {
                return;
            }
            i.api = Some(api.clone());
        }
        let (health, status) = thread::scope(|s| {
            let h = s.spawn(|| api::request(&api, "GET", "/health", None, api::TIMEOUT));
            let st = api::request(&api, "GET", "/status", None, api::TIMEOUT);
            (h.join().unwrap_or_else(|_| Err("error".into())), st)
        });
        match (health, status) {
            (Ok((200, health)), Ok((200, status))) if truthy(Some(&health)) && truthy(Some(&status)) => {
                let mut i = self.lock();
                if i.generation == generation {
                    i.filters = valid_filters(status.get("filters"));
                    drop(i);
                    let _ = self.app.emit("bot-status", json!({ "health": health, "status": status }));
                }
            }
            (Ok(_), Ok(_)) => {}
            // Se vuelve a leer el archivo en la próxima vuelta.
            _ => {
                let mut i = self.lock();
                if i.generation == generation {
                    i.api = None;
                }
            }
        }
    }
}

/// `Number.isInteger(v) && v >= min && v <= max`.
fn int_in(v: Option<&Value>, min: f64, max: f64) -> Option<&Value> {
    let n = v?.as_f64()?;
    (n.fract() == 0.0 && n >= min && n <= max).then_some(v?)
}

/// Id de Discord: solo cifras, de 5 a 25.
pub fn is_snowflake(v: Option<&Value>) -> bool {
    v.and_then(Value::as_str).is_some_and(|s| (5..=25).contains(&s.len()) && s.bytes().all(|c| c.is_ascii_digit()))
}

/// Filtros que anuncia /status: texto de 1 a 32 letras, cifras, _ o -.
fn valid_filters(v: Option<&Value>) -> Vec<String> {
    let Some(Value::Array(list)) = v else { return Vec::new() };
    list.iter()
        .filter_map(Value::as_str)
        .filter(|f| (1..=32).contains(&f.len()) && f.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-'))
        .map(str::to_string)
        .collect()
}

fn invalid(error: &str) -> Value {
    json!({ "ok": false, "code": "invalid", "error": error })
}

/// CONTROL_ACTIONS de main.js: el cuerpo de /control para esta acción, o el
/// error que se devuelve a la ventana sin llamar al bot.
fn control_body(action: Option<&Value>, opts: Option<&Value>, filters: &[String]) -> Result<Value, Value> {
    let Some(action) = action.and_then(Value::as_str) else { return Err(invalid("Invalid action.")) };
    let get = |k: &str| opts.and_then(|o| o.as_object()).and_then(|o| o.get(k));
    let args: Option<Value> = match action {
        "skip" | "stop" | "pause" | "resume" | "replay" | "clear" => Some(json!({})),
        "volume" => int_in(get("value"), 0.0, 200.0).map(|v| json!({ "value": v })),
        "seek" => get("seconds")
            .and_then(Value::as_f64)
            .filter(|s| s.is_finite() && *s >= 0.0 && *s <= 86_400.0)
            .map(|s| json!({ "seconds": s.floor() as u64 })),
        "remove" => int_in(get("index"), 1.0, MAX_POS).map(|v| json!({ "index": v })),
        "move" => match (int_in(get("from"), 1.0, MAX_POS), int_in(get("to"), 1.0, MAX_POS)) {
            (Some(f), Some(t)) if f.as_f64() != t.as_f64() => Some(json!({ "from": f, "to": t })),
            _ => None,
        },
        "filter" => match get("name") {
            Some(Value::Null) => Some(json!({ "name": null })),
            Some(Value::String(n)) if filters.contains(n) => Some(json!({ "name": n })),
            _ => None,
        },
        "autoplay" => get("enabled").filter(|v| v.is_boolean()).map(|v| json!({ "enabled": v })),
        _ => return Err(invalid("Invalid action.")),
    };
    let Some(Value::Object(args)) = args else { return Err(invalid("Invalid value.")) };
    let mut body = serde_json::Map::new();
    body.insert("action".into(), json!(action));
    body.extend(args);
    if is_snowflake(get("guildId")) {
        body.insert("guildId".into(), get("guildId").cloned().unwrap_or_default());
    }
    Ok(Value::Object(body))
}

/// `bot-alerts-config`: el cuerpo de /alerts/config, campo a campo como main.js.
pub fn alerts_config_body(cfg: Option<&Value>) -> Result<Value, Value> {
    let get = |k: &str| cfg.and_then(|o| o.as_object()).and_then(|o| o.get(k));
    if !is_snowflake(get("guildId")) {
        return Err(invalid("Invalid server."));
    }
    let mut body = serde_json::Map::new();
    body.insert("guildId".into(), get("guildId").cloned().unwrap_or_default());
    // Un campo que no llega es `undefined` en main.js: no se toca.
    if let Some(v) = get("enabled") {
        if !v.is_boolean() {
            return Err(invalid("Invalid value."));
        }
        body.insert("enabled".into(), v.clone());
    }
    if let Some(v) = get("channelId") {
        if !v.is_null() && !is_snowflake(Some(v)) {
            return Err(invalid("Invalid channel."));
        }
        body.insert("channelId".into(), v.clone());
    }
    if let Some(v) = get("minDiscount") {
        let Some(v) = int_in(Some(v), 0.0, 100.0) else { return Err(invalid("The minimum discount goes from 0 to 100.")) };
        body.insert("minDiscount".into(), v.clone());
    }
    Ok(Value::Object(body))
}

/// `bot-history`: el límite si es un entero de 1 a 100; si no, 30.
pub fn history_limit(limit: Option<&Value>) -> u64 {
    int_in(limit, 1.0, 100.0).and_then(Value::as_f64).map(|n| n as u64).unwrap_or(30)
}

/// Como main.js: saltos de línea → espacio, sin espacios a los lados, 500 caracteres como mucho.
fn clean_query(query: &str) -> String {
    let mut out = String::new();
    let mut in_break = false;
    for c in query.chars() {
        if c == '\r' || c == '\n' {
            if !in_break {
                out.push(' ');
            }
            in_break = true;
        } else {
            out.push(c);
            in_break = false;
        }
    }
    out.trim().chars().take(500).collect()
}

#[cfg(unix)]
fn signal_group(pid: u32, kill: bool) {
    let sig = if kill { libc::SIGKILL } else { libc::SIGTERM };
    unsafe {
        if libc::kill(-(pid as i32), sig) != 0 {
            libc::kill(pid as i32, sig);
        }
    }
}
#[cfg(not(unix))]
fn signal_group(_pid: u32, _kill: bool) {}

fn force_kill(pid: u32) {
    #[cfg(windows)]
    {
        let root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into());
        let mut c = Command::new(PathBuf::from(root).join("System32").join("taskkill.exe"));
        c.args(["/PID", &pid.to_string(), "/T", "/F"]); // /T: también npm, yt-dlp y ffmpeg
        let _ = hidden(&mut c).output();
    }
    #[cfg(unix)]
    signal_group(pid, true);
}

/// The file of a plain `"start": "node <file>.js"` script, if it lives inside `dir`.
pub(crate) fn node_entry(dir: &std::path::Path) -> Option<String> {
    let text = std::fs::read_to_string(dir.join("package.json")).ok()?;
    let pkg: Value = serde_json::from_str(&text).ok()?;
    let entry = start_entry(pkg.get("scripts")?.get("start")?.as_str()?)?;
    dir.join(&entry).is_file().then_some(entry)
}

fn start_entry(script: &str) -> Option<String> {
    let mut parts = script.split_whitespace();
    if parts.next()? != "node" { return None; }
    let file = parts.next()?;
    if parts.next().is_some() { return None; }
    let ok = (file.ends_with(".js") || file.ends_with(".mjs") || file.ends_with(".cjs"))
        && !file.starts_with('-') && !file.starts_with('/') && !file.starts_with('\\')
        && !file.contains(':') && !file.split(['/', '\\']).any(|p| p == "..")
        && file.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'/' | b'\\' | b'.' | b'-' | b'_'));
    ok.then(|| file.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn arranque_directo() {
        assert_eq!(start_entry("node src/index.js").as_deref(), Some("src/index.js"));
        assert_eq!(start_entry("node --watch src/index.js"), None);
        assert_eq!(start_entry("node ../x.js"), None);
        assert_eq!(start_entry("node C:/x.js"), None);
        assert_eq!(start_entry("node src/index.js && rm -rf"), None);
        assert_eq!(start_entry("npm run x"), None);
    }

    #[test]
    fn control_como_main_js() {
        let f = vec!["bassboost".to_string()];
        let b = |a: Value, o: Value| control_body(Some(&a), Some(&o), &f);
        assert_eq!(b(json!("skip"), json!({ "guildId": "123456" })).unwrap(), json!({ "action": "skip", "guildId": "123456" }));
        assert_eq!(b(json!("skip"), json!({ "guildId": "12" })).unwrap(), json!({ "action": "skip" }));
        assert_eq!(control_body(Some(&json!("pause")), None, &f).unwrap(), json!({ "action": "pause" }));
        assert_eq!(b(json!("volume"), json!({ "value": 150 })).unwrap(), json!({ "action": "volume", "value": 150 }));
        assert_eq!(b(json!("volume"), json!({ "value": 201 })).unwrap_err()["error"], "Invalid value.");
        assert_eq!(b(json!("volume"), json!({ "value": 1.5 })).unwrap_err()["code"], "invalid");
        assert_eq!(b(json!("seek"), json!({ "seconds": 12.9 })).unwrap(), json!({ "action": "seek", "seconds": 12 }));
        assert!(b(json!("seek"), json!({ "seconds": -1 })).is_err());
        assert!(b(json!("seek"), json!({ "seconds": "5" })).is_err());
        assert_eq!(b(json!("move"), json!({ "from": 2, "to": 1 })).unwrap(), json!({ "action": "move", "from": 2, "to": 1 }));
        assert!(b(json!("move"), json!({ "from": 2, "to": 2 })).is_err());
        assert!(b(json!("remove"), json!({ "index": 0 })).is_err());
        assert_eq!(b(json!("filter"), json!({ "name": null })).unwrap(), json!({ "action": "filter", "name": null }));
        assert_eq!(b(json!("filter"), json!({ "name": "bassboost" })).unwrap()["name"], "bassboost");
        assert!(b(json!("filter"), json!({ "name": "nightcore" })).is_err());
        assert!(b(json!("filter"), json!({})).is_err());
        assert_eq!(b(json!("autoplay"), json!({ "enabled": false })).unwrap(), json!({ "action": "autoplay", "enabled": false }));
        assert!(b(json!("autoplay"), json!({ "enabled": 1 })).is_err());
        assert_eq!(b(json!("hack"), json!({})).unwrap_err()["error"], "Invalid action.");
        assert_eq!(b(json!("toString"), json!({})).unwrap_err()["error"], "Invalid action.");
        assert_eq!(control_body(None, None, &f).unwrap_err()["error"], "Invalid action.");
    }

    #[test]
    fn avisos_e_historial() {
        let c = |v: Value| alerts_config_body(Some(&v));
        assert_eq!(c(json!({ "guildId": "x" })).unwrap_err()["error"], "Invalid server.");
        assert_eq!(c(json!({ "guildId": "123456" })).unwrap(), json!({ "guildId": "123456" }));
        assert_eq!(
            c(json!({ "guildId": "123456", "enabled": true, "channelId": null, "minDiscount": 50, "otro": 1 })).unwrap(),
            json!({ "guildId": "123456", "enabled": true, "channelId": null, "minDiscount": 50 })
        );
        assert_eq!(c(json!({ "guildId": "123456", "enabled": null })).unwrap_err()["error"], "Invalid value.");
        assert_eq!(c(json!({ "guildId": "123456", "channelId": "abc" })).unwrap_err()["error"], "Invalid channel.");
        assert_eq!(c(json!({ "guildId": "123456", "minDiscount": 101 })).unwrap_err()["error"], "The minimum discount goes from 0 to 100.");
        assert!(alerts_config_body(None).is_err());
        assert_eq!(history_limit(Some(&json!(40))), 40);
        assert_eq!(history_limit(Some(&json!(0))), 30);
        assert_eq!(history_limit(Some(&json!(2.5))), 30);
        assert_eq!(history_limit(None), 30);
        assert_eq!(valid_filters(Some(&json!(["bass-boost", "a b", "", 3, "x".repeat(33)]))), vec!["bass-boost"]);
    }

    #[test]
    fn peticion_limpia() {
        assert_eq!(clean_query("  hola\r\n\nmundo  "), "hola mundo");
        assert_eq!(clean_query(&"a".repeat(600)).len(), 500);
        assert_eq!(clean_query("\n"), "");
    }
}
