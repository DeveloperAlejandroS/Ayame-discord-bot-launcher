// Lectura y escritura del .env del bot para la pantalla de Ajustes.
// Es una copia fiel de envfile.js (Electron): mismas reglas, mismos mensajes y
// mismo formato de respuesta. El token nunca sale de aquí hacia la ventana:
// solo se dice si existe.

use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::path::Path;

const DEFAULTS: &[(&str, &str)] = &[
    ("PREFIX", "!"),
    ("IDLE_TIMEOUT_MIN", "3"),
    ("ALERTS_EVERY_HOURS", "3"),
    ("LOG_KEEP_DAYS", "7"),
    ("SLASH_COMMANDS", "true"),
    ("YTDLP_AUTO_UPDATE", "true"),
];

const INT_RANGES: &[(&str, i64, i64, &str)] = &[
    ("IDLE_TIMEOUT_MIN", 1, 120, "Salir tras inactividad"),
    ("ALERTS_EVERY_HOURS", 1, 48, "Avisos de juegos"),
    ("LOG_KEEP_DAYS", 1, 365, "Guardar logs"),
];

/// Error de validación: el campo que falla y el mensaje para el usuario.
#[derive(Debug, PartialEq)]
pub struct EnvError {
    pub field: Option<String>,
    pub message: String,
}

fn fail<T>(field: &str, message: impl Into<String>) -> Result<T, EnvError> {
    Err(EnvError { field: Some(field.to_string()), message: message.into() })
}

// ── Equivalentes de las reglas de JavaScript ────────────────────────────────

/// `\s` de JavaScript (incluye el BOM y los espacios Unicode).
fn js_space(c: char) -> bool {
    c.is_whitespace() || c == '\u{feff}'
}

fn js_trim(s: &str) -> &str {
    s.trim_matches(js_space)
}

/// `String(valor)` de JavaScript para lo que llega por JSON.
fn js_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => js_number_text(n.as_f64().unwrap_or(f64::NAN)),
        Value::Array(a) => a.iter().map(|x| if x.is_null() { String::new() } else { js_string(x) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

fn js_number_text(n: f64) -> String {
    if n.is_nan() {
        "NaN".into()
    } else if n.is_infinite() {
        if n > 0.0 { "Infinity".into() } else { "-Infinity".into() }
    } else if n.fract() == 0.0 && n.abs() < 1e21 {
        format!("{}", n as i64)
    } else {
        format!("{n}")
    }
}

/// `Number(valor)` de JavaScript.
fn js_number(v: &Value) -> f64 {
    match v {
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::Bool(b) => f64::from(u8::from(*b)),
        Value::Null => 0.0,
        Value::String(s) => {
            let t = js_trim(s);
            if t.is_empty() {
                return 0.0;
            }
            let radix = |p: &str, r: u32| t.get(2..).filter(|_| t[..2].eq_ignore_ascii_case(p)).map(|d| u64::from_str_radix(d, r));
            for (p, r) in [("0x", 16), ("0o", 8), ("0b", 2)] {
                if let Some(parsed) = radix(p, r) {
                    return parsed.map(|n| n as f64).unwrap_or(f64::NAN);
                }
            }
            let body = t.trim_start_matches(['+', '-']);
            if body == "Infinity" {
                return if t.starts_with('-') { f64::NEG_INFINITY } else { f64::INFINITY };
            }
            // Rust acepta "inf" o "nan", JavaScript no.
            if !body.starts_with(|c: char| c.is_ascii_digit() || c == '.') {
                return f64::NAN;
            }
            t.parse::<f64>().unwrap_or(f64::NAN)
        }
        Value::Array(a) if a.is_empty() => 0.0,
        Value::Array(a) if a.len() == 1 => js_number(&Value::String(js_string(&a[0]))),
        _ => f64::NAN,
    }
}

/// Verdadero/falso al estilo de JavaScript (`value ? ... : ...`).
fn js_truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// `Number.parseInt(texto, 10)`: el número entero del principio, si lo hay.
fn js_parse_int(s: &str) -> Option<i64> {
    let t = s.trim_start_matches(js_space);
    let (neg, rest) = match t.as_bytes().first() {
        Some(b'-') => (true, &t[1..]),
        Some(b'+') => (false, &t[1..]),
        _ => (false, t),
    };
    let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
    let n: i64 = digits.parse().ok()?;
    Some(if neg { -n } else { n })
}

// ── Formato del .env ────────────────────────────────────────────────────────

/// `LINE` de envfile.js: `^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$`.
fn match_line(line: &str) -> Option<(&str, &str)> {
    // En JavaScript, `.` no casa con \r,   ni  .
    if line.contains(['\r', '\u{2028}', '\u{2029}']) {
        return None;
    }
    let mut s = line.trim_start_matches(js_space);
    if let Some(rest) = s.strip_prefix("export") {
        let after = rest.trim_start_matches(js_space);
        if after.len() < rest.len() && key_end(after).is_some_and(|k| after[k..].trim_start_matches(js_space).starts_with('=')) {
            s = after;
        }
    }
    let end = key_end(s)?;
    let key = &s[..end];
    let rest = s[end..].trim_start_matches(js_space).strip_prefix('=')?;
    Some((key, rest.trim_start_matches(js_space)))
}

/// Largo de la clave al principio de `s` ([A-Za-z_][A-Za-z0-9_]*).
fn key_end(s: &str) -> Option<usize> {
    let b = s.as_bytes();
    if !b.first().is_some_and(|c| c.is_ascii_alphabetic() || *c == b'_') {
        return None;
    }
    Some(b.iter().take_while(|c| c.is_ascii_alphanumeric() || **c == b'_').count())
}

fn unquote(raw: &str) -> String {
    let v = js_trim(raw);
    if let Some(q) = v.chars().next() {
        if (q == '"' || q == '\'' || q == '`') && v.len() >= 2 && v.ends_with(q) {
            return v[1..v.len() - 1].to_string();
        }
    }
    // Comentario al final de la línea: /\s+#.*$/
    let mut cut = v.len();
    for (i, c) in v.char_indices() {
        if c == '#' && v[..i].ends_with(js_space) {
            cut = v[..i].trim_end_matches(js_space).len();
            break;
        }
    }
    js_trim(&v[..cut]).to_string()
}

/// Divide como `text.split(/\r?\n/)`.
fn split_lines(text: &str) -> Vec<&str> {
    text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect()
}

/// KEY=valor de cada línea activa (las comentadas se ignoran).
pub fn parse(text: &str) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    for line in split_lines(text) {
        if let Some((k, v)) = match_line(line) {
            let v = unquote(v);
            match out.iter_mut().find(|(key, _)| key == k) {
                Some(slot) => slot.1 = v,
                None => out.push((k.to_string(), v)),
            }
        }
    }
    out
}

fn get<'a>(env: &'a [(String, String)], key: &str) -> Option<&'a str> {
    env.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str())
}

fn is_false(v: &str) -> bool {
    matches!(js_trim(v).to_ascii_lowercase().as_str(), "0" | "false" | "no" | "off")
}

/// Valida y normaliza los cambios (en el orden en que llegan).
pub fn validate(patch: &Map<String, Value>) -> Result<Vec<(String, String)>, EnvError> {
    let mut out: Vec<(String, String)> = Vec::new();
    for (key, value) in patch {
        let v = match key.as_str() {
            "DISCORD_TOKEN" => {
                let t = js_trim(&js_string(value)).to_string();
                if t.is_empty() {
                    continue; // vacío = no cambiar
                }
                let ok = (50..=120).contains(&t.len())
                    && t.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'));
                if !ok {
                    return fail(key, "El token no parece válido: cópialo entero del Developer Portal.");
                }
                t
            }
            "PREFIX" => {
                let p = js_trim(&js_string(value)).to_string();
                let units = p.encode_utf16().count(); // {1,5} cuenta unidades UTF-16
                let ok = (1..=5).contains(&units) && !p.chars().any(|c| js_space(c) || matches!(c, '"' | '\'' | '`' | '\\'));
                if !ok {
                    return fail(key, "El prefijo debe tener de 1 a 5 caracteres, sin espacios ni comillas.");
                }
                p
            }
            "SLASH_COMMANDS" | "YTDLP_AUTO_UPDATE" => (if js_truthy(value) { "true" } else { "false" }).to_string(),
            k => match INT_RANGES.iter().find(|r| r.0 == k) {
                Some(&(_, min, max, label)) => {
                    let n = js_number(value);
                    if !(n.is_finite() && n.fract() == 0.0 && n >= min as f64 && n <= max as f64) {
                        return fail(key, format!("{label}: pon un número entre {min} y {max}."));
                    }
                    js_number_text(n)
                }
                None => return fail(key, format!("Ajuste desconocido: {key}")),
            },
        };
        match out.iter_mut().find(|(k, _)| k == key) {
            Some(slot) => slot.1 = v,
            None => out.push((key.clone(), v)),
        }
    }
    Ok(out)
}

/// Cambia las claves en el texto del .env sin tocar el resto de líneas.
pub fn apply_patch(text: &str, patch: &[(String, String)]) -> String {
    let lines = if text.is_empty() { Vec::new() } else { split_lines(text) };
    let eol = if text.contains("\r\n") { "\r\n" } else { "\n" };
    let fmt = |k: &str, v: &str| if k == "PREFIX" { format!("{k}=\"{v}\"") } else { format!("{k}={v}") };
    let mut done: HashSet<&str> = HashSet::new();
    let mut next: Vec<String> = Vec::new();
    for line in lines {
        let Some((k, _)) = match_line(line) else {
            next.push(line.to_string());
            continue;
        };
        let Some((key, value)) = patch.iter().find(|(pk, _)| pk == k) else {
            next.push(line.to_string());
            continue;
        };
        if done.contains(key.as_str()) {
            continue; // clave repetida: se queda solo la primera
        }
        done.insert(key);
        next.push(fmt(key, value));
    }
    while next.last().is_some_and(String::is_empty) {
        next.pop();
    }
    for (k, v) in patch {
        if !done.contains(k.as_str()) {
            next.push(fmt(k, v));
        }
    }
    next.join(eol) + eol
}

/// Lo que ve la pantalla de Ajustes: { exists, hasToken, values }.
pub fn read_env(dir: &Path) -> Value {
    let (text, exists) = match std::fs::read(dir.join(".env")) {
        Ok(bytes) => (String::from_utf8_lossy(&bytes).into_owned(), true),
        Err(_) => (String::new(), false),
    };
    let env = parse(&text);
    let value = |k: &str| get(&env, k).unwrap_or_else(|| DEFAULTS.iter().find(|d| d.0 == k).map(|d| d.1).unwrap_or(""));
    let int = |k: &str, def: i64| js_parse_int(value(k)).filter(|n| *n != 0).unwrap_or(def);
    json!({
        "exists": exists,
        "hasToken": get(&env, "DISCORD_TOKEN").is_some_and(|t| !js_trim(t).is_empty()),
        "values": {
            "PREFIX":             value("PREFIX"),
            "IDLE_TIMEOUT_MIN":   int("IDLE_TIMEOUT_MIN", 3),
            "ALERTS_EVERY_HOURS": int("ALERTS_EVERY_HOURS", 3),
            "LOG_KEEP_DAYS":      int("LOG_KEEP_DAYS", 7),
            "SLASH_COMMANDS":     !is_false(value("SLASH_COMMANDS")),
            "YTDLP_AUTO_UPDATE":  !is_false(value("YTDLP_AUTO_UPDATE")),
        },
    })
}

/// Escribe los cambios de forma atómica (archivo temporal + rename).
pub fn write_env(dir: &Path, raw_patch: &Map<String, Value>) -> Result<Value, EnvError> {
    let patch = validate(raw_patch)?;
    let io = |e: std::io::Error| EnvError { field: None, message: e.to_string() };
    let file = dir.join(".env");
    let text = std::fs::read(&file).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default();
    let tmp = dir.join(format!(".env.{}.tmp", std::process::id()));
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    {
        use std::io::Write;
        let mut f = opts.open(&tmp).map_err(io)?;
        f.write_all(apply_patch(&text, &patch).as_bytes()).map_err(io)?;
    }
    std::fs::rename(&tmp, &file).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        io(e)
    })?;
    Ok(read_env(dir))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn patch(v: Value) -> Map<String, Value> {
        v.as_object().unwrap().clone()
    }

    #[test]
    fn parse_como_envfile_js() {
        let env = parse("A=1\n# B=2\nexport C = \"x y\"\nD='z' \nE=val # nota\nF=a#b\n\u{feff}G=bom\nA=3");
        assert_eq!(get(&env, "A"), Some("3"));
        assert_eq!(get(&env, "B"), None);
        assert_eq!(get(&env, "C"), Some("x y"));
        assert_eq!(get(&env, "D"), Some("z"));
        assert_eq!(get(&env, "E"), Some("val"));
        assert_eq!(get(&env, "F"), Some("a#b"));
        assert_eq!(get(&env, "G"), Some("bom"));
        assert_eq!(get(&env, "export"), None);
        assert_eq!(get(&parse("export=1"), "export"), Some("1"));
    }

    #[test]
    fn validate_mensajes_y_campos() {
        let err = validate(&patch(json!({ "PREFIX": "a b" }))).unwrap_err();
        assert_eq!(err.field.as_deref(), Some("PREFIX"));
        assert_eq!(err.message, "El prefijo debe tener de 1 a 5 caracteres, sin espacios ni comillas.");
        let err = validate(&patch(json!({ "IDLE_TIMEOUT_MIN": 0 }))).unwrap_err();
        assert_eq!(err.message, "Salir tras inactividad: pon un número entre 1 y 120.");
        let err = validate(&patch(json!({ "LOG_KEEP_DAYS": 2.5 }))).unwrap_err();
        assert_eq!(err.field.as_deref(), Some("LOG_KEEP_DAYS"));
        let err = validate(&patch(json!({ "DISCORD_TOKEN": "corto" }))).unwrap_err();
        assert_eq!(err.message, "El token no parece válido: cópialo entero del Developer Portal.");
        let err = validate(&patch(json!({ "OTRA": 1 }))).unwrap_err();
        assert_eq!(err.message, "Ajuste desconocido: OTRA");

        let ok = validate(&patch(json!({
            "PREFIX": " ?? ", "IDLE_TIMEOUT_MIN": "15", "ALERTS_EVERY_HOURS": 48,
            "SLASH_COMMANDS": false, "YTDLP_AUTO_UPDATE": 1, "DISCORD_TOKEN": "  ",
        })))
        .unwrap();
        assert_eq!(
            ok,
            vec![
                ("PREFIX".into(), "??".into()),
                ("IDLE_TIMEOUT_MIN".into(), "15".into()),
                ("ALERTS_EVERY_HOURS".into(), "48".into()),
                ("SLASH_COMMANDS".into(), "false".into()),
                ("YTDLP_AUTO_UPDATE".into(), "true".into()),
            ]
        );
    }

    #[test]
    fn apply_patch_como_envfile_js() {
        let p = vec![("PREFIX".to_string(), "?".to_string()), ("LOG_KEEP_DAYS".to_string(), "9".to_string())];
        let text = "# Token\r\nDISCORD_TOKEN=abc\r\nPREFIX=!\r\nPREFIX=#\r\n\r\n";
        assert_eq!(apply_patch(text, &p), "# Token\r\nDISCORD_TOKEN=abc\r\nPREFIX=\"?\"\r\nLOG_KEEP_DAYS=9\r\n");
        assert_eq!(apply_patch("", &p), "PREFIX=\"?\"\nLOG_KEEP_DAYS=9\n");
    }

    #[test]
    fn leer_y_escribir() {
        let dir = std::env::temp_dir().join(format!("ayame-envtest-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let v = read_env(&dir);
        assert_eq!(v["exists"], false);
        assert_eq!(v["hasToken"], false);
        assert_eq!(v["values"]["PREFIX"], "!");
        assert_eq!(v["values"]["IDLE_TIMEOUT_MIN"], 3);
        assert_eq!(v["values"]["SLASH_COMMANDS"], true);

        std::fs::write(dir.join(".env"), "IDLE_TIMEOUT_MIN=0\nLOG_KEEP_DAYS=12 dias\nSLASH_COMMANDS=off\n").unwrap();
        let v = read_env(&dir);
        assert_eq!(v["values"]["IDLE_TIMEOUT_MIN"], 3); // parseInt(...) || 3
        assert_eq!(v["values"]["LOG_KEEP_DAYS"], 12);
        assert_eq!(v["values"]["SLASH_COMMANDS"], false);

        let token = "a".repeat(60);
        let v = write_env(&dir, &patch(json!({ "DISCORD_TOKEN": token, "PREFIX": "$" }))).unwrap();
        assert_eq!(v["hasToken"], true);
        assert_eq!(v["values"]["PREFIX"], "$");
        let text = std::fs::read_to_string(dir.join(".env")).unwrap();
        assert!(text.ends_with(&format!("DISCORD_TOKEN={token}\nPREFIX=\"$\"\n")));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
