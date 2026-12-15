// La API local del bot (127.0.0.1, con token en .ayame-api.json). La interfaz
// nunca ve el token: todas las llamadas pasan por aquí.

use serde_json::{json, Value};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Emitter, State};

use crate::{bot::BotManager, envfile, settings, AppState};

const GET_PATHS: &[&str] = &["/health", "/status", "/guilds"];
const POST_PATHS: &[&str] = &["/play", "/control", "/settings", "/alerts/run"];

struct Info {
    port: u16,
    token: String,
}

fn info_file(dir: &Path) -> PathBuf {
    let name = envfile::read_map(dir)
        .get("API_INFO_FILE")
        .cloned()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| ".ayame-api.json".into());
    let p = PathBuf::from(name);
    if p.is_absolute() { p } else { dir.join(p) }
}

fn read_info(dir: &Path) -> Option<Info> {
    let v: Value = serde_json::from_str(&std::fs::read_to_string(info_file(dir)).ok()?).ok()?;
    Some(Info {
        port: u16::try_from(v.get("port")?.as_u64()?).ok()?,
        token: v.get("token")?.as_str()?.to_string(),
    })
}

fn request(dir: &Path, method: &str, path: &str, body: Option<Value>) -> Result<Value, String> {
    let info = read_info(dir).ok_or("La API del bot todavía no está lista.")?;
    let url = format!("http://127.0.0.1:{}{}", info.port, path);
    let req = ureq::request(method, &url)
        .set("Authorization", &format!("Bearer {}", info.token))
        .timeout(Duration::from_secs(15));
    let res = match body {
        Some(b) => req.send_json(b),
        None => req.call(),
    };
    match res {
        Ok(r) => r.into_json::<Value>().map_err(|e| e.to_string()),
        // 4xx/409: el bot explica el motivo en { ok: false, error }
        Err(ureq::Error::Status(_, r)) => Ok(r.into_json::<Value>().unwrap_or_else(|_| json!({ "ok": false, "error": "respuesta no válida" }))),
        Err(e) => Err(format!("No se pudo hablar con el bot: {e}")),
    }
}

#[tauri::command]
pub async fn api_get(state: State<'_, AppState>, path: String) -> Result<Value, String> {
    if !GET_PATHS.contains(&path.as_str()) {
        return Err("ruta no permitida".into());
    }
    let dir = state.bot.dir().or_else(|| settings::bot_dir(&state)).ok_or("Sin carpeta del bot.")?;
    tauri::async_runtime::spawn_blocking(move || request(&dir, "GET", &path, None))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn api_post(state: State<'_, AppState>, path: String, body: Value) -> Result<Value, String> {
    if !POST_PATHS.contains(&path.as_str()) {
        return Err("ruta no permitida".into());
    }
    let dir = state.bot.dir().or_else(|| settings::bot_dir(&state)).ok_or("Sin carpeta del bot.")?;
    tauri::async_runtime::spawn_blocking(move || request(&dir, "POST", &path, Some(body)))
        .await
        .map_err(|e| e.to_string())?
}

/// Escucha /events (SSE) mientras siga vivo este arranque del bot y reenvía
/// cada evento a la interfaz como "api-event".
pub fn spawn_events(bot: BotManager, app: AppHandle, dir: PathBuf, generation: u64) {
    thread::spawn(move || {
        let alive = || bot.is_running() && bot.generation() == generation;
        // El archivo de un arranque anterior puede seguir ahí: se espera a que cambie.
        let stale = std::fs::metadata(info_file(&dir)).and_then(|m| m.modified()).ok();
        while alive() {
            let fresh = std::fs::metadata(info_file(&dir)).and_then(|m| m.modified()).ok();
            let info = if fresh.is_some() && fresh != stale { read_info(&dir) } else { None };
            let Some(info) = info else {
                thread::sleep(Duration::from_millis(800));
                continue;
            };
            let url = format!("http://127.0.0.1:{}/events", info.port);
            let res = ureq::get(&url)
                .set("Authorization", &format!("Bearer {}", info.token))
                .set("Accept", "text/event-stream")
                .call();
            let Ok(res) = res else {
                thread::sleep(Duration::from_secs(2));
                continue;
            };
            let _ = app.emit("api-state", json!({ "connected": true }));
            let mut event = String::from("message");
            let mut data = String::new();
            for line in BufReader::new(res.into_reader()).lines() {
                let Ok(line) = line else { break };
                if !alive() {
                    break;
                }
                if line.is_empty() {
                    if !data.is_empty() {
                        let parsed = serde_json::from_str::<Value>(&data).unwrap_or(Value::String(data.clone()));
                        let _ = app.emit("api-event", json!({ "event": event, "data": parsed }));
                    }
                    event = "message".into();
                    data.clear();
                } else if let Some(v) = line.strip_prefix("event:") {
                    event = v.trim().to_string();
                } else if let Some(v) = line.strip_prefix("data:") {
                    if !data.is_empty() {
                        data.push('\n');
                    }
                    data.push_str(v.trim_start());
                }
            }
            let _ = app.emit("api-state", json!({ "connected": false }));
            thread::sleep(Duration::from_secs(1));
        }
    });
}
