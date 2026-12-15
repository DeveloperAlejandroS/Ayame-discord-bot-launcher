// Ajustes del launcher (carpeta del bot, carpeta de arte, tema), guardados en la
// carpeta de configuración de la app.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager, State};

use crate::AppState;

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub bot_dir: Option<String>,
    pub art_dir: Option<String>,
    pub theme: Option<String>,
    pub start_with_launcher: Option<bool>,
}

fn file(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join("settings.json"))
}

pub fn load(app: &AppHandle) -> Settings {
    file(app)
        .and_then(|f| std::fs::read_to_string(f).ok())
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save(app: &AppHandle, s: &Settings) -> Result<(), String> {
    let f = file(app).ok_or("sin carpeta de configuración")?;
    if let Some(dir) = f.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    std::fs::write(&f, serde_json::to_string_pretty(s).unwrap()).map_err(|e| e.to_string())
}

pub fn is_bot_dir(dir: &Path) -> bool {
    dir.is_absolute() && dir.join("package.json").is_file() && dir.join("src").join("index.js").is_file()
}

/// Carpetas desde el ejecutable hacia arriba (y la de trabajo), para encontrar
/// el bot y el arte junto al launcher sin configurar nada.
fn ancestors() -> Vec<PathBuf> {
    let mut out = Vec::new();
    for start in [std::env::current_exe().ok(), std::env::current_dir().ok()].into_iter().flatten() {
        for a in start.ancestors().take(6) {
            out.push(a.to_path_buf());
        }
    }
    out
}

pub fn guess_bot_dir() -> Option<PathBuf> {
    for a in ancestors() {
        for name in ["bot", "Ayame_discord_bot"] {
            let d = a.join(name);
            if is_bot_dir(&d) {
                return Some(d);
            }
        }
    }
    let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })?;
    let d = PathBuf::from(home).join("Ayame_discord_bot");
    is_bot_dir(&d).then_some(d)
}

pub fn guess_art_dir(app: &AppHandle) -> Option<PathBuf> {
    for a in ancestors() {
        let d = a.join("art");
        if a.join("src-tauri").is_dir() && d.is_dir() {
            return Some(d);
        }
    }
    let d = app.path().app_config_dir().ok()?.join("art");
    d.is_dir().then_some(d)
}

/// Carpeta del bot en uso: la guardada si sigue siendo válida, si no la que se encuentre.
pub fn bot_dir(state: &AppState) -> Option<PathBuf> {
    let saved = state.settings.lock().unwrap().bot_dir.clone();
    saved.map(PathBuf::from).filter(|d| is_bot_dir(d)).or_else(guess_bot_dir)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsView {
    #[serde(flatten)]
    saved: Settings,
    bot_dir_resolved: Option<String>,
    bot_dir_valid: bool,
    art_dir_resolved: Option<String>,
}

#[tauri::command]
pub fn get_settings(app: AppHandle, state: State<AppState>) -> SettingsView {
    let saved = state.settings.lock().unwrap().clone();
    let bot = bot_dir(&state);
    let art = saved
        .art_dir
        .clone()
        .map(PathBuf::from)
        .filter(|d| d.is_dir())
        .or_else(|| guess_art_dir(&app));
    SettingsView {
        bot_dir_valid: bot.is_some(),
        bot_dir_resolved: bot.map(|p| p.display().to_string()),
        art_dir_resolved: art.map(|p| p.display().to_string()),
        saved,
    }
}

#[tauri::command]
pub fn save_settings(app: AppHandle, state: State<AppState>, settings: Settings) -> Result<SettingsView, String> {
    if let Some(dir) = settings.bot_dir.as_deref() {
        if !is_bot_dir(Path::new(dir)) {
            return Err(format!("\"{dir}\" no es la carpeta del bot (falta package.json o src/index.js)."));
        }
    }
    save(&app, &settings)?;
    *state.settings.lock().unwrap() = settings;
    Ok(get_settings(app, state))
}
