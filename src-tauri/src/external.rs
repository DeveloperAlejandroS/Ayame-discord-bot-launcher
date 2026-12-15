// Enlaces de las tiendas (pantalla Avisos), como `open-external` en main.js:
// solo https, sin usuario, contraseña ni puerto, y solo estas webs. Se abren en
// el navegador del sistema con tauri-plugin-opener; la lista se comprueba aquí,
// en Rust, y la ventana no tiene permiso para usar el plugin directamente.

use serde_json::Value;
use url::Url;

pub const ALLOWED_HOSTS: &[&str] = &[
    "store.epicgames.com",
    "store.steampowered.com",
    "www.cheapshark.com",
    "cheapshark.com",
    "gog.com",
    "www.gog.com",
    "humblebundle.com",
    "www.humblebundle.com",
];

/// El enlace normalizado (`u.href`) si se puede abrir, o None.
pub fn allowed(url: Option<&Value>) -> Option<String> {
    // `String(url)` en main.js: lo que no es texto no da un enlace https válido.
    let u = Url::parse(url?.as_str()?).ok()?;
    let ok = u.scheme() == "https"
        && u.username().is_empty()
        && u.password().is_none()
        && u.port().is_none()
        && u.host_str().is_some_and(|h| ALLOWED_HOSTS.contains(&h));
    ok.then(|| u.as_str().to_string())
}

/// Abre el enlace si está permitido. Como shell.openExternal, no espera al navegador.
pub fn open(url: Option<&Value>) -> bool {
    let Some(href) = allowed(url) else { return false };
    std::thread::spawn(move || {
        if let Err(e) = tauri_plugin_opener::open_url(&href, None::<&str>) {
            eprintln!("[Launcher] No se pudo abrir el enlace: {e}");
        }
    });
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn solo_tiendas_conocidas() {
        let a = |s: &str| allowed(Some(&json!(s)));
        assert_eq!(a("https://store.steampowered.com/app/1"), Some("https://store.steampowered.com/app/1".into()));
        assert_eq!(a("https://STORE.epicgames.com/p/x"), Some("https://store.epicgames.com/p/x".into()));
        assert_eq!(a("https://www.gog.com:443/x"), Some("https://www.gog.com/x".into()));
        assert_eq!(a("http://store.steampowered.com/"), None);
        assert_eq!(a("https://store.steampowered.com:8443/"), None);
        assert_eq!(a("https://user@store.steampowered.com/"), None);
        assert_eq!(a("https://evil.com/?store.steampowered.com"), None);
        assert_eq!(a("https://store.steampowered.com.evil.com/"), None);
        assert_eq!(a("file:///etc/passwd"), None);
        assert_eq!(a("no es un enlace"), None);
        assert_eq!(allowed(Some(&json!(42))), None);
        assert_eq!(allowed(None), None);
    }
}
