// Ajustes del launcher: { botDir, autoStart, tray, openAtLogin }. Se guardan en el mismo
// archivo que la versión Electron (~/.ayame-launcher.json), así las dos
// versiones comparten carpeta del bot y opciones durante la transición.

use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};

pub fn home_dir() -> PathBuf {
    let var = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    std::env::var_os(var).map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."))
}

fn settings_path() -> PathBuf {
    home_dir().join(".ayame-launcher.json")
}

/// Lo guardado tal cual (un objeto), o {} si no hay archivo o no se entiende.
pub fn load() -> Value {
    std::fs::read_to_string(settings_path())
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| Value::Object(Map::new()))
}

/// Verdadero/falso al estilo de `!!valor` en JavaScript.
pub fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// Limpia y guarda como saveSettings() de main.js. Devuelve lo guardado.
pub fn save(data: &Value) -> Value {
    let clean = json!({
        "botDir":    data.get("botDir").and_then(Value::as_str).unwrap_or(""),
        "autoStart": truthy(data.get("autoStart")),
        "tray":      truthy(data.get("tray")),
        "openAtLogin": truthy(data.get("openAtLogin")),
    });
    let _ = std::fs::write(settings_path(), serde_json::to_string_pretty(&clean).unwrap_or_default());
    clean
}

/// Igual que isBotDir() de main.js: ruta absoluta, carpeta y con package.json.
pub fn is_bot_dir(dir: &Path) -> bool {
    dir.is_absolute() && dir.is_dir() && dir.join("package.json").exists()
}

/// Lo mismo, para un valor que llega de la ventana (puede no ser texto).
pub fn bot_dir_arg(v: Option<&Value>) -> Option<PathBuf> {
    let s = v?.as_str()?;
    let p = PathBuf::from(s);
    is_bot_dir(&p).then_some(p)
}

/// Carpeta del launcher (la del ejecutable) y sus superiores, y la de trabajo.
/// En Electron el launcher es la carpeta de main.js; aquí, la del .exe.
fn launcher_dirs() -> Vec<PathBuf> {
    let mut out = Vec::new();
    let exe_dir = std::env::current_exe().ok().and_then(|e| e.parent().map(Path::to_path_buf));
    for start in [exe_dir, std::env::current_dir().ok()].into_iter().flatten() {
        for a in start.ancestors().take(6) {
            if !out.contains(&a.to_path_buf()) {
                out.push(a.to_path_buf());
            }
        }
    }
    out
}

/// Carpeta por defecto: el bot junto al launcher si está ahí (`../bot` o
/// `../Ayame_discord_bot`); si no, ~/Ayame_discord_bot.
pub fn default_dir() -> String {
    for base in launcher_dirs() {
        let Some(parent) = base.parent() else { continue };
        for name in ["bot", "Ayame_discord_bot"] {
            let d = parent.join(name);
            if is_bot_dir(&d) {
                return d.display().to_string();
            }
        }
    }
    home_dir().join("Ayame_discord_bot").display().to_string()
}

/// Carpeta art/ junto al launcher (como Electron: art/ al lado de index.html).
/// Instalado: junto al .exe. En desarrollo: la raíz del repositorio.
pub fn art_dir() -> Option<PathBuf> {
    launcher_dirs().into_iter().map(|d| d.join("art")).find(|d| d.is_dir())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn truthy_como_js() {
        assert!(!truthy(None));
        assert!(!truthy(Some(&json!(0))));
        assert!(!truthy(Some(&json!(""))));
        assert!(truthy(Some(&json!("x"))));
        assert!(truthy(Some(&json!({}))));
    }

    #[test]
    fn carpeta_del_bot() {
        let dir = std::env::temp_dir().join(format!("ayame-settest-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert!(!is_bot_dir(&dir));
        std::fs::write(dir.join("package.json"), "{}").unwrap();
        assert!(is_bot_dir(&dir));
        assert!(!is_bot_dir(Path::new("relativa")));
        assert_eq!(bot_dir_arg(Some(&json!(42))), None);
        assert_eq!(bot_dir_arg(Some(&json!(dir.display().to_string()))), Some(dir.clone()));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
