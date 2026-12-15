// Arte de Ayame para cada pantalla. Las imágenes no van en el repositorio (son
// de Hololive o de fans): se leen de una carpeta local, por nombre.

use base64::Engine;
use serde_json::{Map, Value};
use std::path::PathBuf;
use tauri::{AppHandle, State};

use crate::{settings, AppState};

pub const SLOTS: &[&str] = &["inicio", "consola", "logs", "canciones", "avisos", "ajustes", "avatar"];
const MAX_BYTES: u64 = 8 * 1024 * 1024;

pub fn art_dir(app: &AppHandle, state: &AppState) -> Option<PathBuf> {
    let saved = state.settings.lock().unwrap().art_dir.clone();
    saved
        .map(PathBuf::from)
        .filter(|d| d.is_dir())
        .or_else(|| settings::guess_art_dir(app))
}

fn mime(ext: &str) -> Option<&'static str> {
    match ext {
        "jpg" | "jpeg" => Some("image/jpeg"),
        "png" => Some("image/png"),
        "webp" => Some("image/webp"),
        _ => None,
    }
}

/// { "inicio": "data:image/jpeg;base64,...", ... } con las que existan.
#[tauri::command]
pub async fn art_images(app: AppHandle, state: State<'_, AppState>) -> Result<Value, String> {
    let Some(dir) = art_dir(&app, &state) else { return Ok(Value::Object(Map::new())) };
    tauri::async_runtime::spawn_blocking(move || {
        let mut out = Map::new();
        let Ok(entries) = std::fs::read_dir(&dir) else { return Value::Object(out) };
        for e in entries.flatten() {
            let path = e.path();
            let (Some(stem), Some(ext)) = (path.file_stem(), path.extension()) else { continue };
            let stem = stem.to_string_lossy().to_lowercase();
            let ext = ext.to_string_lossy().to_lowercase();
            let (Some(slot), Some(m)) = (SLOTS.iter().find(|s| **s == stem), mime(&ext)) else { continue };
            if e.metadata().map(|m| m.len() > MAX_BYTES).unwrap_or(true) {
                continue;
            }
            if let Ok(bytes) = std::fs::read(&path) {
                let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
                out.insert((*slot).to_string(), Value::String(format!("data:{m};base64,{b64}")));
            }
        }
        Value::Object(out)
    })
    .await
    .map_err(|e| e.to_string())
}
