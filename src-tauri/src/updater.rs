// Actualizaciones solas.
//
// Launcher: mira la última "release" de GitHub del repo del launcher. Si es más
// nueva que la instalada, la ventana muestra ACTUALIZAR; al pulsarlo se baja el
// instalador (setup.exe, silencioso), se cierra el launcher parando antes el bot
// para que salga del canal de voz, y el instalador lo vuelve a abrir. La dirección
// de descarga nunca viene de la ventana: se vuelve a pedir a GitHub y tiene que
// ser de las releases de este repo.
//
// Bot: la carpeta del bot es un clon de git. Se hace `git fetch` y se cuentan los
// commits nuevos de su rama (la que siga: main o la de pruebas). ACTUALIZAR BOT
// para el bot, hace `git pull --ff-only`, `npm ci` si cambiaron las dependencias,
// y lo vuelve a encender. No se hace con música sonando.

use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

pub const REPO: &str = "developeralejandros/ayame-discord-bot-launcher";
const MAX_SETUP: u64 = 80 * 1024 * 1024;

fn fail(code: &str, error: impl Into<String>) -> Value {
    json!({ "ok": false, "code": code, "error": error.into() })
}

// ── Versiones ────────────────────────────────────────────────────────────────

/// "v2.1.0" o "2.1.0" → [2, 1, 0]. Lo que no sea x.y.z no cuenta.
pub fn parse_version(s: &str) -> Option<[u64; 3]> {
    let s = s.trim().trim_start_matches(['v', 'V']);
    let core = s.split(['-', '+']).next()?;
    let mut it = core.split('.').map(|p| p.parse::<u64>().ok());
    let v = [it.next()??, it.next()??, it.next()??];
    if it.next().is_some() {
        return None;
    }
    Some(v)
}

pub fn is_newer(remote: &str, local: &str) -> bool {
    match (parse_version(remote), parse_version(local)) {
        (Some(r), Some(l)) => r > l,
        _ => false,
    }
}

// ── Launcher ─────────────────────────────────────────────────────────────────

pub struct Release {
    pub version: String,
    pub notes: String,
    pub url: String,
    pub size: u64,
    pub page: String,
}

/// Solo vale un instalador colgado en las releases de este repo.
pub fn trusted_asset_url(url: &str) -> bool {
    let prefix = format!("https://github.com/{REPO}/releases/download/");
    url.starts_with(&prefix) && !url.contains("..") && url.to_ascii_lowercase().ends_with("-setup.exe")
}

/// Del JSON de /releases/latest: versión, notas y el setup.exe.
pub fn parse_release(v: &Value) -> Option<Release> {
    if v.get("draft").and_then(Value::as_bool) == Some(true) {
        return None;
    }
    let tag = v.get("tag_name")?.as_str()?;
    let version = parse_version(tag)?;
    let asset = v.get("assets")?.as_array()?.iter().find(|a| {
        a.get("browser_download_url").and_then(Value::as_str).is_some_and(trusted_asset_url)
    })?;
    let notes: String = v.get("body").and_then(Value::as_str).unwrap_or("").chars().take(1500).collect();
    Some(Release {
        version: format!("{}.{}.{}", version[0], version[1], version[2]),
        notes,
        url: asset.get("browser_download_url")?.as_str()?.to_string(),
        size: asset.get("size").and_then(Value::as_u64).unwrap_or(0),
        page: v.get("html_url").and_then(Value::as_str).unwrap_or("").to_string(),
    })
}

fn agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(10))
        .timeout(Duration::from_secs(300))
        .user_agent(concat!("ayame-launcher/", env!("CARGO_PKG_VERSION")))
        .build()
}

fn latest_release() -> Result<Option<Release>, String> {
    let url = format!("https://api.github.com/repos/{REPO}/releases/latest");
    match agent()
        .get(&url)
        .timeout(Duration::from_secs(15))
        .set("Accept", "application/vnd.github+json")
        .call()
    {
        Ok(res) => {
            let v: Value = res.into_json().map_err(|e| e.to_string())?;
            Ok(parse_release(&v))
        }
        // Aún no hay ninguna release publicada.
        Err(ureq::Error::Status(404, _)) => Ok(None),
        Err(ureq::Error::Status(code, _)) => Err(format!("GitHub answered {code}")),
        Err(e) => Err(e.to_string()),
    }
}

/// { ok, current, latest, available, notes, page }
pub fn launcher_check(current: &str) -> Value {
    match latest_release() {
        Ok(Some(r)) => json!({
            "ok": true,
            "current": current,
            "latest": r.version,
            "available": is_newer(&r.version, current),
            "notes": r.notes,
            "page": r.page,
        }),
        Ok(None) => json!({ "ok": true, "current": current, "latest": null, "available": false }),
        Err(e) => {
            let mut v = fail("offline", format!("Could not check GitHub: {e}"));
            v["current"] = json!(current);
            v
        }
    }
}

/// Baja el instalador de la última release a la carpeta temporal.
pub fn download_setup(current: &str) -> Result<(PathBuf, String), Value> {
    let r = match latest_release() {
        Ok(Some(r)) => r,
        Ok(None) => return Err(fail("none", "No version has been published.")),
        Err(e) => return Err(fail("offline", format!("Could not check GitHub: {e}"))),
    };
    if !is_newer(&r.version, current) {
        return Err(fail("uptodate", "You already have the latest version."));
    }
    if r.size > MAX_SETUP {
        return Err(fail("failed", "The installer is too large."));
    }
    let res = agent().get(&r.url).call().map_err(|e| fail("offline", format!("Could not download: {e}")))?;
    let mut bytes = Vec::new();
    std::io::Read::read_to_end(&mut std::io::Read::take(res.into_reader(), MAX_SETUP + 1), &mut bytes)
        .map_err(|e| fail("offline", format!("The download was cut: {e}")))?;
    if bytes.len() as u64 > MAX_SETUP || (r.size > 0 && bytes.len() as u64 != r.size) || !bytes.starts_with(b"MZ") {
        return Err(fail("failed", "The download is incomplete. Try again."));
    }
    let path = std::env::temp_dir().join(format!("ayame-launcher-{}-setup.exe", r.version));
    std::fs::write(&path, &bytes).map_err(|e| fail("failed", format!("Could not save: {e}")))?;
    Ok((path, r.version))
}

/// Deja programado el instalador para cuando este launcher cierre. Lo lanza un
/// PowerShell oculto que espera a que salga este proceso: así el bot se para
/// bien antes (si el instalador cerrara el launcher a la fuerza, el bot se
/// quedaría encendido sin launcher). La ruta va por variable de entorno, no
/// dentro de la orden.
#[cfg(windows)]
pub fn run_setup_after_exit(setup: &Path) -> Result<(), String> {
    let root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into());
    let ps = PathBuf::from(root).join("System32").join("WindowsPowerShell").join("v1.0").join("powershell.exe");
    let mut c = Command::new(ps);
    c.args([
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-WindowStyle",
        "Hidden",
        "-Command",
        "Wait-Process -Id $env:AYAME_PID -Timeout 60 -ErrorAction SilentlyContinue; Start-Sleep -Milliseconds 500; Start-Process -FilePath $env:AYAME_SETUP",
    ])
    .env("AYAME_PID", std::process::id().to_string())
    .env("AYAME_SETUP", setup)
    .stdin(Stdio::null())
    .stdout(Stdio::null())
    .stderr(Stdio::null());
    crate::bot::hidden(&mut c);
    c.spawn().map(|_| ()).map_err(|e| e.to_string())
}

#[cfg(not(windows))]
pub fn run_setup_after_exit(_setup: &Path) -> Result<(), String> {
    Err("Auto-update is Windows only.".into())
}

// ── Bot (git) ────────────────────────────────────────────────────────────────

fn git(dir: &Path, args: &[&str]) -> Result<String, String> {
    let mut c = Command::new("git");
    c.arg("-C").arg(dir).args(args).env("GIT_TERMINAL_PROMPT", "0").stdin(Stdio::null());
    crate::bot::hidden(&mut c);
    let out = c.output().map_err(|e| format!("git is not available ({e})"))?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
    } else {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        Err(if err.is_empty() { format!("git {} failed", args.first().unwrap_or(&"")) } else { err })
    }
}

fn package_version(json_text: &str) -> Option<String> {
    let v: Value = serde_json::from_str(json_text).ok()?;
    Some(v.get("version")?.as_str()?.to_string())
}

/// La rama remota que sigue la carpeta (origin/main, origin/claude/...).
fn upstream(dir: &Path) -> Result<String, String> {
    if let Ok(u) = git(dir, &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]) {
        return Ok(u);
    }
    let branch = git(dir, &["rev-parse", "--abbrev-ref", "HEAD"])?;
    if branch == "HEAD" {
        return Err("The bot folder is not on any branch.".into());
    }
    Ok(format!("origin/{branch}"))
}

/// { ok, branch, behind, ahead, dirty, current, latest, changes: [..] }
pub fn bot_check(dir: &Path) -> Value {
    if !dir.join(".git").exists() {
        return fail("nogit", "The bot folder is not a git clone: it cannot update by itself.");
    }
    let up = match upstream(dir) {
        Ok(u) => u,
        Err(e) => return fail("nogit", e),
    };
    let (remote, branch) = up.split_once('/').unwrap_or(("origin", up.as_str()));
    if let Err(e) = git(dir, &["fetch", "--quiet", remote, branch]) {
        return fail("offline", format!("Could not check GitHub: {e}"));
    }
    let count = |range: &str| git(dir, &["rev-list", "--count", range]).ok().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    let behind = count(&format!("HEAD..{up}"));
    let ahead = count(&format!("{up}..HEAD"));
    let dirty = git(dir, &["status", "--porcelain", "--untracked-files=no"]).map(|s| !s.is_empty()).unwrap_or(false);
    let changes: Vec<String> = git(dir, &["log", "--format=%s", "-n", "8", &format!("HEAD..{up}")])
        .map(|s| s.lines().map(|l| l.chars().take(120).collect()).collect())
        .unwrap_or_default();
    let current = std::fs::read_to_string(dir.join("package.json")).ok().and_then(|t| package_version(&t));
    let latest = git(dir, &["show", &format!("{up}:package.json")]).ok().and_then(|t| package_version(&t));
    json!({
        "ok": true,
        "branch": branch,
        "behind": behind,
        "ahead": ahead,
        "dirty": dirty,
        "current": current,
        "latest": latest,
        "changes": changes,
    })
}

/// `git pull --ff-only` y `npm ci` si cambió package-lock.json. El bot tiene
/// que estar apagado. Devuelve las líneas para el registro.
pub fn bot_pull(dir: &Path, log: &dyn Fn(String)) -> Result<(), String> {
    let before = git(dir, &["rev-parse", "HEAD"])?;
    log("[Launcher] ⬇ Downloading the new bot version (git pull)...\n".into());
    git(dir, &["pull", "--ff-only", "--quiet"])?;
    let after = git(dir, &["rev-parse", "HEAD"])?;
    let changed = git(dir, &["diff", "--name-only", &before, &after]).unwrap_or_default();
    if changed.lines().any(|f| f == "package-lock.json" || f == "package.json") {
        log("[Launcher] 📦 Installing new dependencies (npm ci)...\n".into());
        npm_ci(dir)?;
    }
    Ok(())
}

fn npm_ci(dir: &Path) -> Result<(), String> {
    #[cfg(windows)]
    let mut c = {
        let root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into());
        let mut c = Command::new(PathBuf::from(root).join("System32").join("cmd.exe"));
        c.args(["/d", "/s", "/c", "npm ci --no-audit --no-fund"]);
        c
    };
    #[cfg(not(windows))]
    let mut c = {
        let mut c = Command::new("npm");
        c.args(["ci", "--no-audit", "--no-fund"]);
        c
    };
    c.current_dir(dir).stdin(Stdio::null());
    crate::bot::hidden(&mut c);
    let out = c.output().map_err(|e| format!("npm is not available ({e})"))?;
    if out.status.success() {
        Ok(())
    } else {
        let err = String::from_utf8_lossy(&out.stderr);
        let tail: Vec<&str> = err.lines().rev().take(6).collect();
        Err(format!("npm ci failed: {}", tail.into_iter().rev().collect::<Vec<_>>().join(" / ")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versiones() {
        assert_eq!(parse_version("v2.1.0"), Some([2, 1, 0]));
        assert_eq!(parse_version("2.10.3-beta"), Some([2, 10, 3]));
        assert_eq!(parse_version("2.1"), None);
        assert!(is_newer("v2.1.0", "2.0.0"));
        assert!(is_newer("2.10.0", "2.9.9"));
        assert!(!is_newer("2.0.0", "2.0.0"));
        assert!(!is_newer("basura", "2.0.0"));
    }

    #[test]
    fn solo_instaladores_de_este_repo() {
        let ok = format!("https://github.com/{REPO}/releases/download/v2.1.0/Ayame.Launcher_2.1.0_x64-setup.exe");
        assert!(trusted_asset_url(&ok));
        assert!(!trusted_asset_url("https://github.com/otro/repo/releases/download/v1/x-setup.exe"));
        assert!(!trusted_asset_url(&format!("https://github.com/{REPO}/releases/download/v1/../x-setup.exe")));
        assert!(!trusted_asset_url(&format!("https://github.com/{REPO}/releases/download/v1/notas.txt")));
    }

    #[test]
    fn release_de_github() {
        let url = format!("https://github.com/{REPO}/releases/download/v2.1.0/Ayame.Launcher_2.1.0_x64-setup.exe");
        let v = json!({
            "tag_name": "v2.1.0", "draft": false, "body": "Novedades", "html_url": "https://github.com/x",
            "assets": [
                { "browser_download_url": "https://example.com/malo-setup.exe", "size": 1 },
                { "browser_download_url": url, "size": 1500000 }
            ]
        });
        let r = parse_release(&v).unwrap();
        assert_eq!(r.version, "2.1.0");
        assert_eq!(r.url, url);
        assert_eq!(r.size, 1_500_000);
        assert!(parse_release(&json!({ "tag_name": "v2.1.0", "assets": [] })).is_none());
    }

    #[test]
    fn version_del_package() {
        assert_eq!(package_version(r#"{"name":"x","version":"2.9.0"}"#).as_deref(), Some("2.9.0"));
        assert_eq!(package_version("no"), None);
    }
}
