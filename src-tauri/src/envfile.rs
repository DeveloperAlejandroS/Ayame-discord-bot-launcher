// Editor del .env del bot. El token nunca sale completo hacia la interfaz.

use serde::Serialize;
use std::collections::HashMap;
use std::path::Path;
use tauri::State;

use crate::{settings, AppState};

/// Claves que se pueden editar desde Ajustes.
pub const KEYS: &[&str] = &[
    "DISCORD_TOKEN",
    "PREFIX",
    "SLASH_COMMANDS",
    "ALERTS_EVERY_HOURS",
    "IDLE_TIMEOUT_MIN",
    "LOG_LEVEL",
    "LOG_KEEP_DAYS",
    "YTDLP_PATH",
    "YTDLP_AUTO_UPDATE",
    "LAUNCHER_GUILD_ID",
    "LAUNCHER_TEXT_CHANNEL_ID",
];

fn parse_line(line: &str) -> Option<(String, String)> {
    let t = line.trim();
    if t.starts_with('#') {
        return None;
    }
    let (k, v) = t.split_once('=')?;
    let k = k.trim().trim_start_matches("export ").trim();
    if k.is_empty() {
        return None;
    }
    let v = v.trim();
    let v = v
        .strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        .or_else(|| v.strip_prefix('\'').and_then(|s| s.strip_suffix('\'')))
        .unwrap_or(v);
    Some((k.to_string(), v.to_string()))
}

pub fn read_map(dir: &Path) -> HashMap<String, String> {
    std::fs::read_to_string(dir.join(".env"))
        .unwrap_or_default()
        .lines()
        .filter_map(parse_line)
        .collect()
}

/// Cambia el contenido de un .env conservando comentarios y orden. Un valor
/// vacío vuelve a comentar la línea (el bot usa su valor por defecto).
pub fn apply(text: &str, updates: &HashMap<String, String>) -> String {
    let mut lines: Vec<String> = text.lines().map(str::to_string).collect();
    for (key, value) in updates {
        let active = lines.iter().position(|l| parse_line(l).is_some_and(|(k, _)| &k == key));
        let commented = lines.iter().position(|l| {
            let t = l.trim_start();
            t.starts_with('#') && t.trim_start_matches('#').trim_start().starts_with(&format!("{key}="))
        });
        let new_line = if value.is_empty() { format!("# {key}=") } else { format!("{key}={value}") };
        match (active, commented) {
            (Some(i), _) => lines[i] = new_line,
            (None, Some(i)) if !value.is_empty() => lines[i] = new_line,
            (None, _) if !value.is_empty() => lines.push(new_line),
            _ => {}
        }
    }
    let mut out = lines.join("\n");
    out.push('\n');
    out
}

#[derive(Serialize)]
pub struct Entry {
    key: &'static str,
    value: String,
    set: bool,
}

#[tauri::command]
pub fn env_read(state: State<AppState>) -> Result<Vec<Entry>, String> {
    let dir = settings::bot_dir(&state).ok_or("Sin carpeta del bot.")?;
    let map = read_map(&dir);
    Ok(KEYS
        .iter()
        .map(|&key| {
            let raw = map.get(key).cloned().unwrap_or_default();
            let set = !raw.is_empty();
            let value = if key == "DISCORD_TOKEN" {
                if set {
                    let tail: String = raw.chars().rev().take(4).collect::<Vec<_>>().into_iter().rev().collect();
                    format!("••••••••{tail}")
                } else {
                    String::new()
                }
            } else {
                raw
            };
            Entry { key, value, set }
        })
        .collect())
}

#[tauri::command]
pub fn env_write(state: State<AppState>, updates: HashMap<String, String>) -> Result<(), String> {
    let dir = settings::bot_dir(&state).ok_or("Sin carpeta del bot.")?;
    let mut clean = HashMap::new();
    for (k, v) in updates {
        if !KEYS.contains(&k.as_str()) {
            return Err(format!("\"{k}\" no se puede editar aquí."));
        }
        if v.contains(['\n', '\r']) {
            return Err(format!("\"{k}\" no puede tener saltos de línea."));
        }
        if k == "DISCORD_TOKEN" && v.trim().is_empty() {
            continue; // vacío = no tocar el token
        }
        clean.insert(k, v.trim().to_string());
    }
    let path = dir.join(".env");
    let text = std::fs::read_to_string(&path).unwrap_or_default();
    let tmp = dir.join(".env.tmp");
    std::fs::write(&tmp, apply(&text, &clean)).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn apply_keeps_comments_and_order() {
        let text = "# Token\nDISCORD_TOKEN=abc\n\n# PREFIX=!\n";
        let mut up = HashMap::new();
        up.insert("PREFIX".to_string(), "?".to_string());
        up.insert("LOG_LEVEL".to_string(), "debug".to_string());
        let out = apply(text, &up);
        assert_eq!(out, "# Token\nDISCORD_TOKEN=abc\n\nPREFIX=?\nLOG_LEVEL=debug\n");
        let mut back = HashMap::new();
        back.insert("PREFIX".to_string(), String::new());
        assert_eq!(apply(&out, &back), "# Token\nDISCORD_TOKEN=abc\n\n# PREFIX=\nLOG_LEVEL=debug\n");
    }

    #[test]
    fn parse_handles_quotes_and_comments() {
        assert_eq!(parse_line("A=\"x y\""), Some(("A".into(), "x y".into())));
        assert_eq!(parse_line("# A=1"), None);
        assert_eq!(parse_line("export B=2"), Some(("B".into(), "2".into())));
    }
}
