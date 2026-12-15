// Ilustraciones de Ayame. No van en el repositorio ni en el instalador (son arte
// de terceros): se leen en tiempo de ejecución de la carpeta art/ junto al
// launcher, como hace la versión Electron, y se pasan a la ventana como data URL.

use base64::Engine;

use crate::settings;

const MAX_BYTES: u64 = 8 * 1024 * 1024;

fn mime(name: &str) -> Option<&'static str> {
    let ext = name.rsplit_once('.')?.1.to_ascii_lowercase();
    match ext.as_str() {
        "jpg" | "jpeg" => Some("image/jpeg"),
        "png" => Some("image/png"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        _ => None,
    }
}

/// Solo un nombre de archivo simple (nada de rutas ni "..").
fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 100
        && !name.starts_with('.')
        && name.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.'))
}

/// "art/home.jpg" → "data:image/jpeg;base64,...", o null si no está.
#[tauri::command]
pub async fn art_image(name: String) -> Option<String> {
    if !valid_name(&name) {
        return None;
    }
    let m = mime(&name)?;
    tauri::async_runtime::spawn_blocking(move || {
        let path = settings::art_dir()?.join(&name);
        let meta = std::fs::metadata(&path).ok()?;
        if !meta.is_file() || meta.len() > MAX_BYTES {
            return None;
        }
        let bytes = std::fs::read(&path).ok()?;
        Some(format!("data:{m};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes)))
    })
    .await
    .ok()
    .flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nombres() {
        assert!(valid_name("home.jpg"));
        assert!(!valid_name("../home.jpg"));
        assert!(!valid_name("a/b.jpg"));
        assert!(!valid_name("a\\b.jpg"));
        assert!(!valid_name(".env"));
        assert_eq!(mime("x.JPG"), Some("image/jpeg"));
        assert_eq!(mime("x.svg"), None);
    }
}
