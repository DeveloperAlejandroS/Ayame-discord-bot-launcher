// El proceso del bot: arrancar con `npm start`, leer su salida y pararlo sin
// cortar en seco, para que salga del canal de voz.

use serde::Serialize;
use serde_json::json;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, State};

use crate::{api, envfile, settings, AppState};

const STOP_GRACE: Duration = Duration::from_secs(5);
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Default)]
struct Inner {
    pid: Option<u32>,
    stdin: Option<ChildStdin>,
    stopping: bool,
    exit_after: bool,
    started_at: Option<Instant>,
    dir: Option<PathBuf>,
    generation: u64,
}

#[derive(Clone)]
pub struct BotManager {
    app: AppHandle,
    inner: Arc<Mutex<Inner>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BotStatus {
    pub running: bool,
    pub stopping: bool,
    pub pid: Option<u32>,
    pub uptime_sec: u64,
    bot_dir: Option<String>,
}

/// Lee un flujo por líneas completas (sin romper caracteres) y emite cada una.
fn pump(app: AppHandle, stream: impl Read + Send + 'static, name: &'static str) {
    thread::spawn(move || {
        let mut reader = BufReader::new(stream);
        let mut buf = Vec::new();
        loop {
            buf.clear();
            match reader.read_until(b'\n', &mut buf) {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    let text = String::from_utf8_lossy(&buf).trim_end_matches(['\r', '\n']).to_string();
                    let _ = app.emit("bot-log", json!({ "text": text, "stream": name }));
                }
            }
        }
    });
}

pub fn hidden(cmd: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

impl BotManager {
    pub fn new(app: AppHandle) -> Self {
        Self { app, inner: Arc::new(Mutex::new(Inner::default())) }
    }

    pub fn is_running(&self) -> bool {
        self.inner.lock().unwrap().pid.is_some()
    }

    pub fn dir(&self) -> Option<PathBuf> {
        self.inner.lock().unwrap().dir.clone()
    }

    pub fn generation(&self) -> u64 {
        self.inner.lock().unwrap().generation
    }

    pub fn pid(&self) -> Option<u32> {
        self.inner.lock().unwrap().pid
    }

    pub fn status(&self) -> BotStatus {
        let i = self.inner.lock().unwrap();
        BotStatus {
            running: i.pid.is_some(),
            stopping: i.stopping,
            pid: i.pid,
            uptime_sec: i.started_at.map(|t| t.elapsed().as_secs()).unwrap_or(0),
            bot_dir: i.dir.as_ref().map(|d| d.display().to_string()),
        }
    }

    pub fn start(&self, dir: PathBuf) -> Result<(), String> {
        let mut i = self.inner.lock().unwrap();
        if i.pid.is_some() {
            return Err("El bot ya está en marcha.".into());
        }
        // Una petición de la versión anterior del launcher no debe sonar al arrancar.
        let _ = std::fs::remove_file(dir.join(".play-trigger"));

        #[cfg(windows)]
        let mut cmd = {
            // npm es un .cmd y solo se lanza a través de cmd.exe. La orden es fija
            // (la carpeta va en current_dir), así que no entra texto del usuario.
            let root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into());
            let mut c = Command::new(PathBuf::from(root).join("System32").join("cmd.exe"));
            c.args(["/d", "/s", "/c", "npm start"]);
            c
        };
        #[cfg(unix)]
        let mut cmd = {
            use std::os::unix::process::CommandExt;
            let mut c = Command::new("npm");
            c.arg("start").process_group(0); // grupo propio: npm y node se paran juntos
            c
        };
        cmd.current_dir(&dir)
            .env("AYAME_LAUNCHER", "1") // el bot atiende "shutdown" por su entrada estándar
            .env("NO_COLOR", "1")
            .env("FORCE_COLOR", "0")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        hidden(&mut cmd);

        let mut child = cmd.spawn().map_err(|e| format!("No se pudo arrancar el bot: {e}"))?;
        pump(self.app.clone(), child.stdout.take().unwrap(), "stdout");
        pump(self.app.clone(), child.stderr.take().unwrap(), "stderr");

        i.generation += 1;
        let generation = i.generation;
        i.pid = Some(child.id());
        i.stdin = child.stdin.take();
        i.stopping = false;
        i.started_at = Some(Instant::now());
        i.dir = Some(dir.clone());
        drop(i);

        let me = self.clone();
        thread::spawn(move || {
            let code = child.wait().ok().and_then(|s| s.code());
            let exit_after = {
                let mut i = me.inner.lock().unwrap();
                i.pid = None;
                i.stdin = None;
                i.stopping = false;
                i.started_at = None;
                i.exit_after
            };
            let _ = me.app.emit("bot-stopped", json!({ "code": code }));
            if exit_after {
                me.app.exit(0);
            }
        });

        api::spawn_events(self.clone(), self.app.clone(), dir, generation);
        let _ = self.app.emit("bot-started", json!({}));
        Ok(())
    }

    /// Linux: SIGTERM al grupo. Windows (sin SIGTERM entre procesos): "shutdown"
    /// por la entrada estándar. Si no cierra a tiempo, se fuerza.
    pub fn stop(&self) {
        let mut i = self.inner.lock().unwrap();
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
                let i = me.inner.lock().unwrap();
                i.pid == Some(pid) && i.generation == generation
            };
            if !still {
                return;
            }
            force_kill(pid);
            thread::sleep(Duration::from_secs(2));
            let (alive, exit_after) = {
                let i = me.inner.lock().unwrap();
                (i.pid == Some(pid), i.exit_after)
            };
            if alive && exit_after {
                me.app.exit(1); // no dejar el launcher vivo sin ventana
            }
        });
    }

    pub fn stop_then_exit(&self) {
        self.inner.lock().unwrap().exit_after = true;
        if self.is_running() {
            self.stop();
        } else {
            self.app.exit(0);
        }
    }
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

// ── Comandos ─────────────────────────────────────────────────────────────────

#[tauri::command]
pub fn bot_start(state: State<AppState>) -> Result<BotStatus, String> {
    let dir = settings::bot_dir(&state).ok_or("No encuentro la carpeta del bot. Elígela en Ajustes.")?;
    state.bot.start(dir)?;
    Ok(state.bot.status())
}

#[tauri::command]
pub fn bot_stop(state: State<AppState>) -> BotStatus {
    state.bot.stop();
    state.bot.status()
}

#[tauri::command]
pub fn bot_status(state: State<AppState>) -> BotStatus {
    state.bot.status()
}

fn logs_dir(dir: &PathBuf) -> PathBuf {
    let env = envfile::read_map(dir);
    let logs = env.get("LOG_DIR").cloned().unwrap_or_else(|| "logs".into());
    let p = PathBuf::from(&logs);
    if p.is_absolute() { p } else { dir.join(p) }
}

/// Últimas líneas del archivo de log más reciente del bot.
#[tauri::command]
pub fn read_log_tail(state: State<AppState>, lines: Option<usize>) -> Result<serde_json::Value, String> {
    let dir = settings::bot_dir(&state).ok_or("Sin carpeta del bot.")?;
    let logs = logs_dir(&dir);
    let newest = std::fs::read_dir(&logs)
        .map_err(|_| "Todavía no hay logs.".to_string())?
        .filter_map(|e| e.ok())
        .filter(|e| {
            let n = e.file_name().to_string_lossy().to_string();
            n.starts_with("ayame-") && n.ends_with(".log")
        })
        .max_by_key(|e| e.file_name());
    let Some(file) = newest else { return Ok(json!({ "file": null, "lines": [] })) };
    let text = std::fs::read(file.path()).map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&text);
    let all: Vec<&str> = text.lines().collect();
    let n = lines.unwrap_or(400).min(5000);
    let tail = &all[all.len().saturating_sub(n)..];
    Ok(json!({ "file": file.file_name().to_string_lossy(), "lines": tail }))
}

#[tauri::command]
pub fn open_folder(app: AppHandle, state: State<AppState>, which: String) -> Result<(), String> {
    let path = match which.as_str() {
        "bot" => settings::bot_dir(&state),
        "logs" => settings::bot_dir(&state).map(|d| logs_dir(&d)),
        "art" => crate::art::art_dir(&app, &state),
        _ => None,
    }
    .ok_or("No encuentro esa carpeta.")?;
    std::fs::create_dir_all(&path).ok();
    tauri_plugin_opener::open_path(path, None::<&str>).map_err(|e| e.to_string())
}

/// `yt-dlp -U` con la ruta que use el bot.
#[tauri::command]
pub async fn ytdlp_update(state: State<'_, AppState>) -> Result<String, String> {
    let dir = settings::bot_dir(&state);
    let exe = dir
        .as_ref()
        .and_then(|d| envfile::read_map(d).get("YTDLP_PATH").cloned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "yt-dlp".into());
    tauri::async_runtime::spawn_blocking(move || {
        let mut c = Command::new(&exe);
        c.arg("-U");
        if let Some(d) = dir {
            c.current_dir(d);
        }
        let out = hidden(&mut c).output().map_err(|e| format!("No se pudo ejecutar yt-dlp: {e}"))?;
        let mut text = String::from_utf8_lossy(&out.stdout).to_string();
        text.push_str(&String::from_utf8_lossy(&out.stderr));
        Ok(text.trim().to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}
