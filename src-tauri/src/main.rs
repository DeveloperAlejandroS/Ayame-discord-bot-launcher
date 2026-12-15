// Ayame Launcher (Tauri): la misma interfaz que la versión Electron (index.html y
// renderer.js), con ui-shim/tauri-bridge.js haciendo de preload.js. Cada comando
// de aquí es un canal de ipcMain de main.js, con los mismos datos.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod api;
mod art;
mod bot;
mod envfile;
mod external;
mod resources;
mod settings;
mod updater;

use serde_json::{json, Value};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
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
        let open = MenuItem::with_id(app, "open", "Abrir Ayame", true, None::<&str>)?;
        let sep = PredefinedMenuItem::separator(app)?;
        let quit = MenuItem::with_id(app, "quit", "Salir (apaga el bot)", true, None::<&str>)?;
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

// ── Abrir con Windows ────────────────────────────────────────────────────────
// Como applyLoginItem() de main.js: solo en Windows y macOS (en Linux no hace
// nada). En Windows es el valor "Ayame Launcher" de HKCU\...\CurrentVersion\Run
// apuntando a este .exe (tauri-plugin-autostart); en macOS, un LaunchAgent.
#[cfg(any(windows, target_os = "macos"))]
fn apply_login_item(app: &AppHandle, open_at_login: bool) {
    use tauri_plugin_autostart::ManagerExt;
    let launcher = app.autolaunch();
    let res = if open_at_login { launcher.enable() } else { launcher.disable() };
    if let Err(e) = res {
        eprintln!("[Launcher] No se pudo cambiar \"abrir con Windows\": {e}");
    }
}
#[cfg(not(any(windows, target_os = "macos")))]
fn apply_login_item(_app: &AppHandle, _open_at_login: bool) {}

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

/// Llama a la API del bot en un hilo aparte (puede tardar hasta 2 minutos) y
/// devuelve lo mismo que apiCall() de main.js.
async fn on_bot(state: State<'_, AppState>, f: impl FnOnce(&bot::BotManager) -> Value + Send + 'static) -> Result<Value, ()> {
    let bot = state.bot.clone();
    Ok(tauri::async_runtime::spawn_blocking(move || f(&bot)).await.unwrap_or_else(|e| {
        json!({ "ok": false, "code": "failed", "error": format!("Sin respuesta del bot ({e}).") })
    }))
}

/// `bot-control` → { ok: true } o { ok: false, code, error }.
#[tauri::command]
async fn bot_control(state: State<'_, AppState>, action: Option<Value>, opts: Option<Value>) -> Result<Value, ()> {
    on_bot(state, move |bot| bot.control(action.as_ref(), opts.as_ref())).await
}

/// `bot-ytdlp-update`: POST /ytdlp/update, 120 s.
#[tauri::command]
async fn bot_ytdlp_update(state: State<'_, AppState>) -> Result<Value, ()> {
    on_bot(state, |bot| bot.api_call("POST", "/ytdlp/update", Some(&json!({})), Duration::from_secs(120))).await
}

/// `bot-history`: GET /history?limit=n (1–100, si no 30).
#[tauri::command]
async fn bot_history(state: State<'_, AppState>, limit: Option<Value>) -> Result<Value, ()> {
    let route = format!("/history?limit={}", bot::history_limit(limit.as_ref()));
    on_bot(state, move |bot| bot.api_call("GET", &route, None, api::TIMEOUT)).await
}

/// `bot-alerts`: GET /alerts, 5 s.
#[tauri::command]
async fn bot_alerts(state: State<'_, AppState>) -> Result<Value, ()> {
    on_bot(state, |bot| bot.api_call("GET", "/alerts", None, Duration::from_secs(5))).await
}

/// `bot-alerts-check`: POST /alerts/check, 60 s.
#[tauri::command]
async fn bot_alerts_check(state: State<'_, AppState>) -> Result<Value, ()> {
    on_bot(state, |bot| bot.api_call("POST", "/alerts/check", Some(&json!({})), Duration::from_secs(60))).await
}

/// `bot-alerts-config`: POST /alerts/config, 5 s, con los campos validados.
#[tauri::command]
async fn bot_alerts_config(state: State<'_, AppState>, cfg: Option<Value>) -> Result<Value, ()> {
    let body = match bot::alerts_config_body(cfg.as_ref()) {
        Ok(b) => b,
        Err(e) => return Ok(e),
    };
    on_bot(state, move |bot| bot.api_call("POST", "/alerts/config", Some(&body), Duration::from_secs(5))).await
}

/// `open-external`: abre en el navegador un enlace de tienda (pantalla Avisos).
/// Solo https y solo las webs de external::ALLOWED_HOSTS; devuelve si se abre.
#[tauri::command]
fn open_external(url: Option<Value>) -> bool {
    external::open(url.as_ref())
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
    apply_login_item(&app, clean["openAtLogin"] == true);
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

// ── Actualizaciones ──────────────────────────────────────────────────────────

static UPDATING: AtomicBool = AtomicBool::new(false);

/// Solo una actualización a la vez (doble clic, launcher y bot a la vez).
struct UpdateGuard;
impl UpdateGuard {
    fn take() -> Option<Self> {
        (!UPDATING.swap(true, Ordering::SeqCst)).then_some(UpdateGuard)
    }
}
impl Drop for UpdateGuard {
    fn drop(&mut self) {
        UPDATING.store(false, Ordering::SeqCst);
    }
}

fn busy_update() -> Value {
    json!({ "ok": false, "code": "busy", "error": "Ya se está actualizando." })
}

/// ¿Hay launcher nuevo en GitHub?
#[tauri::command]
async fn launcher_update_check(app: AppHandle) -> Result<Value, ()> {
    let current = app.package_info().version.to_string();
    Ok(tauri::async_runtime::spawn_blocking(move || updater::launcher_check(&current)).await.unwrap_or_else(|_| busy_update()))
}

/// Baja el instalador nuevo, cierra el launcher (parando bien el bot) y el
/// instalador lo vuelve a abrir ya actualizado.
#[tauri::command]
async fn launcher_update_install(app: AppHandle, state: State<'_, AppState>) -> Result<Value, ()> {
    let Some(guard) = UpdateGuard::take() else { return Ok(busy_update()) };
    let current = app.package_info().version.to_string();
    let bot = state.bot.clone();
    Ok(tauri::async_runtime::spawn_blocking(move || {
        let _guard = guard;
        let (setup, version) = match updater::download_setup(&current) {
            Ok(x) => x,
            Err(e) => return e,
        };
        if let Err(e) = updater::run_setup_after_exit(&setup) {
            return json!({ "ok": false, "code": "failed", "error": format!("No se pudo abrir el instalador: {e}") });
        }
        bot.log_line(format!("[Launcher] ⬆ Actualizando el launcher a la v{version}. Se vuelve a abrir solo en unos segundos.\n"));
        // Dejar que la ventana pinte el aviso antes de cerrarse.
        std::thread::sleep(Duration::from_millis(1200));
        bot.quit();
        json!({ "ok": true, "version": version })
    })
    .await
    .unwrap_or_else(|_| busy_update()))
}

/// La carpeta del bot: la del bot encendido o la de Ajustes.
fn update_dir(bot: &bot::BotManager, dir: Option<&Value>) -> Option<std::path::PathBuf> {
    bot.running_dir().or_else(|| settings::bot_dir_arg(dir))
}

/// ¿Hay commits nuevos del bot en su rama?
#[tauri::command]
async fn bot_update_check(state: State<'_, AppState>, dir: Option<Value>) -> Result<Value, ()> {
    let bot = state.bot.clone();
    Ok(tauri::async_runtime::spawn_blocking(move || match update_dir(&bot, dir.as_ref()) {
        Some(d) => updater::bot_check(&d),
        None => json!({ "ok": false, "code": "nodir", "error": "Elige la carpeta del bot en Ajustes." }),
    })
    .await
    .unwrap_or_else(|_| busy_update()))
}

/// Para el bot, baja la versión nueva (git pull + npm ci) y lo vuelve a encender.
/// Con música sonando no se hace: cortaría la canción.
#[tauri::command]
async fn bot_update_apply(state: State<'_, AppState>, dir: Option<Value>) -> Result<Value, ()> {
    let Some(guard) = UpdateGuard::take() else { return Ok(busy_update()) };
    let bot = state.bot.clone();
    Ok(tauri::async_runtime::spawn_blocking(move || {
        let _guard = guard;
        let Some(d) = update_dir(&bot, dir.as_ref()) else {
            return json!({ "ok": false, "code": "nodir", "error": "Elige la carpeta del bot en Ajustes." });
        };
        let was_running = bot.is_running();
        if was_running {
            match bot.music_playing() {
                Some(false) => {}
                Some(true) => {
                    return json!({ "ok": false, "code": "playing", "error": "Está sonando música. Actualiza cuando acabe (o para la música)." })
                }
                None => return json!({ "ok": false, "code": "busy", "error": "El bot aún está arrancando. Prueba en unos segundos." }),
            }
        }
        if was_running {
            bot.log_line("[Launcher] Apagando el bot para actualizarlo...\n".into());
            if !bot.stop_and_wait(Duration::from_secs(20)) {
                return json!({ "ok": false, "code": "failed", "error": "El bot no se apagó. Prueba otra vez." });
            }
        }
        let log = |t: String| bot.log_line(t);
        let res = updater::bot_pull(&d, &log);
        let out = match &res {
            Ok(()) => {
                bot.log_line("[Launcher] ✅ Bot actualizado.\n".into());
                json!({ "ok": true })
            }
            Err(e) => {
                bot.log_line(format!("[Launcher] ❌ No se pudo actualizar el bot: {e}\n"));
                json!({ "ok": false, "code": "failed", "error": e })
            }
        };
        // Se vuelve a encender aunque falle: el código viejo sigue ahí.
        if was_running {
            bot.start(Some(&json!(d.to_string_lossy())));
        }
        out
    })
    .await
    .unwrap_or_else(|_| busy_update()))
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
        // "Abrir con Windows": se usa solo desde Rust (save_settings); la ventana
        // no tiene permisos para sus comandos.
        .plugin(tauri_plugin_autostart::Builder::new().build())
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
            bot_ytdlp_update,
            bot_history,
            bot_alerts,
            bot_alerts_check,
            bot_alerts_config,
            open_external,
            get_default_dir,
            load_settings,
            save_settings,
            env_read,
            env_write,
            art::art_image,
            launcher_update_check,
            launcher_update_install,
            bot_update_check,
            bot_update_apply,
            ui_log,
        ])
        .run(tauri::generate_context!())
        .expect("no se pudo abrir el launcher");
}
