// Ayame Launcher (Tauri): la misma interfaz que la versión Electron (index.html y
// renderer.js), con ui-shim/tauri-bridge.js haciendo de preload.js. Cada comando
// de aquí es un canal de ipcMain de main.js, con los mismos datos.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod api;
mod art;
mod bot;
mod envfile;
mod resources;
mod settings;

use serde_json::{json, Value};
use std::path::Path;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, State, WindowEvent};

pub struct AppState {
    pub bot: bot::BotManager,
}

const TRAY_ID: &str = "ayame";

fn show_window(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

// ── Bandeja del sistema ──────────────────────────────────────────────────────
// Con "Minimizar a la bandeja", cerrar la ventana (Alt+F4) la esconde y el bot
// sigue sonando; se sale de verdad con "Cerrar launcher" o desde la bandeja.
fn apply_tray(app: &AppHandle, enabled: bool) {
    if !enabled {
        let _ = app.remove_tray_by_id(TRAY_ID);
        return;
    }
    if app.tray_by_id(TRAY_ID).is_some() {
        return;
    }
    if !tray_supported() {
        eprintln!("[Launcher] Sin bandeja: falta libayatana-appindicator3 (o libappindicator3).");
        return;
    }
    let build = || -> tauri::Result<()> {
        let open = MenuItem::with_id(app, "open", "Abrir", true, None::<&str>)?;
        let sep = PredefinedMenuItem::separator(app)?;
        let quit = MenuItem::with_id(app, "quit", "Cerrar launcher", true, None::<&str>)?;
        let menu = Menu::with_items(app, &[&open, &sep, &quit])?;
        let mut tray = TrayIconBuilder::with_id(TRAY_ID)
            .tooltip("Ayame")
            .menu(&menu)
            .show_menu_on_left_click(false)
            .on_menu_event(|app, event| match event.id().as_ref() {
                "open" => show_window(app),
                "quit" => app.state::<AppState>().bot.quit(),
                _ => {}
            })
            .on_tray_icon_event(|tray, event| {
                if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                    show_window(tray.app_handle());
                }
            });
        if let Some(icon) = app.default_window_icon() {
            tray = tray.icon(icon.clone());
        }
        tray.build(app)?;
        Ok(())
    };
    if let Err(e) = build() {
        eprintln!("[Launcher] No se pudo crear el icono de la bandeja: {e}");
    }
}

/// En Linux la bandeja necesita libayatana-appindicator3 (o libappindicator3), que
/// se carga en tiempo de ejecución; si falta, tao aborta el programa entero. Se
/// comprueba antes con los mismos nombres que usa libappindicator-sys.
#[cfg(target_os = "linux")]
fn tray_supported() -> bool {
    ["libayatana-appindicator3.so.1\0", "libappindicator3.so.1\0"].iter().any(|name| unsafe {
        let lib = libc::dlopen(name.as_ptr().cast(), libc::RTLD_LAZY);
        !lib.is_null() // se deja cargada: la usará la bandeja
    })
}
#[cfg(not(target_os = "linux"))]
fn tray_supported() -> bool {
    true
}

// ── Comandos (los canales de ipcMain de main.js) ─────────────────────────────

/// `win-close`: salir del launcher (parando antes el bot).
#[tauri::command]
fn app_quit(state: State<AppState>) {
    state.bot.quit();
}

#[tauri::command]
fn bot_start(state: State<AppState>, dir: Option<Value>) {
    state.bot.start(dir.as_ref());
}

#[tauri::command]
fn bot_stop(state: State<AppState>) {
    state.bot.stop();
}

#[tauri::command]
fn bot_play(state: State<AppState>, query: Option<Value>) {
    state.bot.play(query.as_ref());
}

/// `bot-control` → { ok }.
#[tauri::command]
async fn bot_control(state: State<'_, AppState>, action: Option<Value>, opts: Option<Value>) -> Result<Value, ()> {
    let bot = state.bot.clone();
    tauri::async_runtime::spawn_blocking(move || bot.control(action.as_ref(), opts.as_ref()))
        .await
        .or(Ok(json!({ "ok": false })))
}

#[tauri::command]
fn get_default_dir() -> String {
    settings::default_dir()
}

#[tauri::command]
fn load_settings() -> Value {
    settings::load()
}

#[tauri::command]
fn save_settings(app: AppHandle, data: Option<Value>) {
    let clean = settings::save(&data.unwrap_or(Value::Null));
    apply_tray(&app, clean["tray"] == true);
}

const NOT_BOT_DIR: &str = "Esa carpeta no es la del bot (falta package.json).";

/// `env-read` → { ok, exists, hasToken, values } o { ok: false, error }.
#[tauri::command]
fn env_read(dir: Option<Value>) -> Value {
    let Some(dir) = settings::bot_dir_arg(dir.as_ref()) else { return json!({ "ok": false, "error": NOT_BOT_DIR }) };
    with_ok(envfile::read_env(&dir))
}

/// `env-write` → lo mismo que env-read, o { ok: false, error, field }.
#[tauri::command]
fn env_write(dir: Option<Value>, patch: Option<Value>) -> Value {
    let Some(dir) = settings::bot_dir_arg(dir.as_ref()) else { return json!({ "ok": false, "error": NOT_BOT_DIR }) };
    let patch = match patch {
        Some(Value::Object(m)) => m,
        _ => Default::default(),
    };
    match envfile::write_env(Path::new(&dir), &patch) {
        Ok(v) => with_ok(v),
        Err(e) => json!({ "ok": false, "error": e.message, "field": e.field }),
    }
}

fn with_ok(v: Value) -> Value {
    let mut out = serde_json::Map::new();
    out.insert("ok".into(), Value::Bool(true));
    if let Value::Object(m) = v {
        out.extend(m);
    }
    Value::Object(out)
}

/// Errores de la ventana en la salida estándar (para depurar sin DevTools).
#[tauri::command]
fn ui_log(level: String, message: String) {
    let message: String = message.chars().take(4000).collect();
    eprintln!("[ui:{level}] {message}");
}

fn main() {
    tauri::Builder::default()
        // Solo un launcher: dos arrancarían dos bots con el mismo token. Abrirlo
        // otra vez trae al frente la ventana que ya está abierta.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| show_window(app)))
        .setup(|app| {
            let bot = bot::BotManager::new(app.handle().clone());
            bot.spawn_loops();
            app.manage(AppState { bot });
            apply_tray(app.handle(), settings::truthy(settings::load().get("tray")));
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let app = window.app_handle();
                let bot = &app.state::<AppState>().bot;
                if bot.is_quitting() {
                    return;
                }
                api.prevent_close();
                if app.tray_by_id(TRAY_ID).is_some() {
                    // Con bandeja, cerrar solo esconde la ventana y la música sigue.
                    let _ = window.hide();
                } else {
                    // Antes de salir se para el bot, para que deje el canal de voz.
                    bot.quit();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            app_quit,
            bot_start,
            bot_stop,
            bot_play,
            bot_control,
            get_default_dir,
            load_settings,
            save_settings,
            env_read,
            env_write,
            art::art_image,
            ui_log,
        ])
        .run(tauri::generate_context!())
        .expect("no se pudo abrir el launcher");
}
