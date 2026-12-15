// Ayame Launcher: arranca y para el bot, muestra su salida y habla con su API local.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod api;
mod art;
mod bot;
mod envfile;
mod resources;
mod settings;

use std::sync::Mutex;
use tauri::{Manager, WindowEvent};

pub struct AppState {
    pub bot: bot::BotManager,
    pub settings: Mutex<settings::Settings>,
    pub monitor: Mutex<resources::Monitor>,
}

fn main() {
    tauri::Builder::default()
        // Solo un launcher: abrirlo otra vez trae al frente el que ya está abierto.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let loaded = settings::load(app.handle());
            app.manage(AppState {
                bot: bot::BotManager::new(app.handle().clone()),
                settings: Mutex::new(loaded),
                monitor: Mutex::new(resources::Monitor::new()),
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            // Antes de cerrar se para el bot para que salga del canal de voz.
            if let WindowEvent::CloseRequested { api, .. } = event {
                let state = window.state::<AppState>();
                if state.bot.is_running() {
                    api.prevent_close();
                    let _ = window.hide();
                    state.bot.stop_then_exit();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            settings::get_settings,
            settings::save_settings,
            bot::bot_start,
            bot::bot_stop,
            bot::bot_status,
            resources::resources,
            api::api_get,
            api::api_post,
            envfile::env_read,
            envfile::env_write,
            art::art_images,
            bot::read_log_tail,
            bot::open_folder,
            bot::ytdlp_update,
        ])
        .run(tauri::generate_context!())
        .expect("no se pudo abrir el launcher");
}
