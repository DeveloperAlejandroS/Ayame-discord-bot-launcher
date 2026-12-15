// API local del bot. El bot escucha en 127.0.0.1 y deja el puerto y un token en
// .ayame-api.json (ver src/api.js del bot). De ahí salen los servidores, la
// posición de la canción, la pausa y el autoplay, y por ahí van los botones de
// Canciones, Avisos, Salud e historial. La ventana nunca ve el token: todo pasa
// por aquí.

use serde_json::{json, Value};
use std::path::Path;
use std::time::Duration;

/// Tiempo por defecto de una petición (apiRequest de main.js).
pub const TIMEOUT: Duration = Duration::from_millis(1500);
const MAX_BODY: u64 = 1_000_000;

#[derive(Clone, Debug)]
pub struct ApiInfo {
    pub port: u16,
    pub token: String,
}

/// Lee .ayame-api.json. Un archivo de una sesión anterior (el bot se cerró de
/// golpe) no vale: `startedAt` tiene que ser de este arranque (`start_ms`).
pub fn read_info(dir: &Path, start_ms: i64) -> Option<ApiInfo> {
    let v: Value = serde_json::from_str(&std::fs::read_to_string(dir.join(".ayame-api.json")).ok()?).ok()?;
    let started = parse_iso_ms(v.get("startedAt")?.as_str()?)?;
    if started < start_ms - 2000 {
        return None;
    }
    let port = v.get("port")?.as_f64().filter(|p| p.fract() == 0.0 && *p >= 0.0 && *p <= 65535.0)? as u16;
    Some(ApiInfo { port, token: v.get("token")?.as_str()?.to_string() })
}

/// Lee .ayame-api.json sin mirar la fecha: para saber si hay un bot de esta
/// carpeta encendido fuera del launcher (otherBotRunning de main.js).
pub fn read_info_any(dir: &Path) -> Option<ApiInfo> {
    let v: Value = serde_json::from_str(&std::fs::read_to_string(dir.join(".ayame-api.json")).ok()?).ok()?;
    let port = v.get("port")?.as_f64().filter(|p| p.fract() == 0.0 && *p >= 0.0 && *p <= 65535.0)? as u16;
    Some(ApiInfo { port, token: v.get("token")?.as_str()?.to_string() })
}

/// ¿Responde con 200 el /health de ese bot? (1 s como mucho, como main.js).
pub fn other_bot_running(dir: &Path) -> bool {
    let Some(info) = read_info_any(dir) else { return false };
    matches!(request(&info, "GET", "/health", None, Duration::from_millis(1000)), Ok((200, _)))
}

/// Pide `route` a la API. Devuelve (código HTTP, JSON de la respuesta). Si la
/// respuesta no es JSON, el JSON es null (como main.js), no un error.
pub fn request(info: &ApiInfo, method: &str, route: &str, body: Option<&Value>, timeout: Duration) -> Result<(u16, Value), String> {
    let agent = ureq::AgentBuilder::new().timeout(timeout).build();
    let req = agent
        .request(method, &format!("http://127.0.0.1:{}{}", info.port, route))
        .set("Authorization", &format!("Bearer {}", info.token));
    let res = match body {
        Some(b) => req.send_json(b),
        None => req.call(),
    };
    let res = match res {
        Ok(r) => r,
        Err(ureq::Error::Status(_, r)) => r,
        Err(e) => return Err(error_text(&e.to_string())),
    };
    let status = res.status();
    let mut bytes = Vec::new();
    use std::io::Read;
    res.into_reader().take(MAX_BODY).read_to_end(&mut bytes).map_err(|e| error_text(&e.to_string()))?;
    let json = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    Ok((status, json))
}

/// Node dice "timeout" cuando se acaba el tiempo; ureq, "timed out".
fn error_text(e: &str) -> String {
    let low = e.to_ascii_lowercase();
    if low.contains("timed out") || low.contains("timeout") {
        "timeout".into()
    } else {
        e.to_string()
    }
}

/// `body?.campo` de JavaScript: el campo si la respuesta es un objeto.
fn field<'a>(body: &'a Value, key: &str) -> Option<&'a Value> {
    body.as_object()?.get(key)
}

/// `a || b` de JavaScript con campos de la respuesta: el primero que sea "verdadero".
fn first_truthy<'a>(body: &'a Value, keys: &[&str]) -> Option<&'a Value> {
    keys.iter().filter_map(|k| field(body, k)).find(|v| crate::settings::truthy(Some(v)))
}

pub fn no_api() -> Value {
    json!({ "ok": false, "code": "offline", "error": "The bot is not running or its API is not answering yet." })
}

/// apiCall() de main.js: llamada a la API para la ventana. Siempre devuelve
/// { ok: true, data } o { ok: false, code, error }, con los mismos códigos:
/// offline (sin bot o sin API), missing (404: bot sin actualizar), busy (409),
/// failed (cualquier otro fallo).
pub fn call(info: Option<ApiInfo>, method: &str, route: &str, body: Option<&Value>, timeout: Duration) -> Value {
    let Some(info) = info else { return no_api() };
    match request(&info, method, route, body, timeout) {
        Ok((status, res)) => result(status, res),
        Err(e) => json!({ "ok": false, "code": "failed", "error": format!("No answer from the bot ({e}).") }),
    }
}

/// Lo que devuelve apiCall() para una respuesta con este código y este cuerpo.
fn result(status: u16, body: Value) -> Value {
    if status == 404 {
        return json!({ "ok": false, "code": "missing", "error": "This bot version does not have it: update and restart the bot." });
    }
    if status == 409 {
        let msg = first_truthy(&body, &["message", "error"]).cloned().unwrap_or_else(|| json!("Already in progress."));
        return json!({ "ok": false, "code": "busy", "error": msg });
    }
    // En JavaScript una lista también es un objeto.
    if status != 200 || !(body.is_object() || body.is_array()) {
        let error = match first_truthy(&body, &["error", "message"]) {
            Some(Value::String(s)) => s.encode_utf16().take(300).collect::<Vec<_>>(),
            _ => format!("The bot answered {status}.").encode_utf16().collect(),
        };
        return json!({ "ok": false, "code": "failed", "error": String::from_utf16_lossy(&error) });
    }
    json!({ "ok": true, "data": body })
}

/// `Date.parse` para fechas ISO 8601 como las de `toISOString()`.
/// Devuelve milisegundos desde 1970.
pub fn parse_iso_ms(s: &str) -> Option<i64> {
    let s = s.trim();
    let num = |a: usize, b: usize| -> Option<i64> {
        let t = s.get(a..b)?;
        t.bytes().all(|c| c.is_ascii_digit()).then(|| t.parse().ok())?
    };
    let (y, mo, d) = (num(0, 4)?, num(5, 7)?, num(8, 10)?);
    if s.get(4..5)? != "-" || s.get(7..8)? != "-" {
        return None;
    }
    let (mut h, mut mi, mut sec, mut ms, mut offset) = (0, 0, 0, 0, 0i64);
    let mut rest = &s[10..];
    if !rest.is_empty() {
        if !(rest.starts_with('T') || rest.starts_with(' ')) {
            return None;
        }
        let t = &rest[1..];
        h = t.get(0..2)?.parse().ok()?;
        if t.get(2..3)? != ":" {
            return None;
        }
        mi = t.get(3..5)?.parse().ok()?;
        rest = &t[5..];
        if let Some(r) = rest.strip_prefix(':') {
            sec = r.get(0..2)?.parse().ok()?;
            rest = &r[2..];
            if let Some(r) = rest.strip_prefix('.') {
                let digits: String = r.chars().take_while(char::is_ascii_digit).collect();
                if digits.is_empty() {
                    return None;
                }
                ms = format!("{:0<3}", &digits[..digits.len().min(3)]).parse().ok()?;
                rest = &r[digits.len()..];
            }
        }
        if rest == "Z" || rest == "z" {
            rest = "";
        } else if let Some(sign) = rest.chars().next().filter(|c| *c == '+' || *c == '-') {
            let oh: i64 = rest.get(1..3)?.parse().ok()?;
            let om: i64 = rest.get(rest.len() - 2..)?.parse().ok()?;
            offset = (oh * 60 + om) * if sign == '+' { 1 } else { -1 };
            rest = "";
        }
        if !rest.is_empty() {
            return None;
        }
    }
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) || h > 24 || mi > 59 || sec > 59 {
        return None;
    }
    // Días desde 1970 (algoritmo de Howard Hinnant).
    let yy = if mo <= 2 { y - 1 } else { y };
    let era = yy.div_euclid(400);
    let yoe = yy - era * 400;
    let mp = (mo + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(((days * 24 + h) * 60 + mi - offset) * 60_000 + sec * 1000 + ms)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fechas_iso() {
        assert_eq!(parse_iso_ms("1970-01-01T00:00:00.000Z"), Some(0));
        assert_eq!(parse_iso_ms("2024-05-06T07:08:09.123Z"), Some(1_714_979_289_123));
        assert_eq!(parse_iso_ms("2024-05-06T09:08:09.123+02:00"), Some(1_714_979_289_123));
        assert_eq!(parse_iso_ms("2024-05-06"), Some(1_714_953_600_000));
        assert_eq!(parse_iso_ms("ayer"), None);
    }

    #[test]
    fn respuestas_como_apicall() {
        assert_eq!(result(200, json!({ "a": 1 })), json!({ "ok": true, "data": { "a": 1 } }));
        assert_eq!(result(404, Value::Null)["code"], "missing");
        assert_eq!(result(409, json!({ "message": "ya", "error": "x" }))["error"], "ya");
        assert_eq!(result(409, json!({ "message": "", "error": "x" }))["error"], "x");
        assert_eq!(result(409, Value::Null)["error"], "Already in progress.");
        assert_eq!(result(500, json!({ "error": "roto" })), json!({ "ok": false, "code": "failed", "error": "roto" }));
        assert_eq!(result(500, json!({ "error": "x".repeat(400) }))["error"].as_str().unwrap().len(), 300);
        assert_eq!(result(500, json!({ "error": 3 }))["error"], "The bot answered 500.");
        assert_eq!(result(200, Value::Null)["error"], "The bot answered 200.");
        assert_eq!(result(200, json!("texto"))["code"], "failed");
        assert_eq!(call(None, "GET", "/alerts", None, TIMEOUT), no_api());
    }

    #[test]
    fn archivo_de_otra_sesion() {
        let dir = std::env::temp_dir().join(format!("ayame-apitest-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join(".ayame-api.json");
        std::fs::write(&f, r#"{"port":4567,"token":"t","startedAt":"2024-05-06T07:08:09.123Z"}"#).unwrap();
        assert!(read_info(&dir, 1_714_979_289_123 + 1000).is_some());
        assert!(read_info(&dir, 1_714_979_289_123 + 5000).is_none());
        std::fs::write(&f, r#"{"port":"4567","token":"t","startedAt":"2024-05-06T07:08:09.123Z"}"#).unwrap();
        assert!(read_info(&dir, 0).is_none());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
