//! `kura`'s own files: `config.json` (server, issuer, device, attached
//! folders) and `credentials.json` (the refresh token, owner-only), in
//! `$KURA_CLI_HOME`, else `$XDG_CONFIG_HOME/kura`, else `~/.config/kura`.

use std::collections::BTreeMap;
use std::io::Write as _;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    pub server: String,
    pub issuer: String,
    pub client_id: String,
    pub device: Option<Uuid>,
    pub device_name: String,
    #[serde(default)]
    pub vaults: BTreeMap<String, Attached>,
    /// When the version notice was last shown, ms (RFC 0010 §4.2).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version_notice: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Attached {
    pub id: Uuid,
    pub path: PathBuf,
    #[serde(default)]
    pub last_sync: Option<u64>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Credentials {
    refresh_token: Option<String>,
}

/// The default home: `$KURA_CLI_HOME`, `$XDG_CONFIG_HOME/kura` or `~/.config/kura`.
pub fn default_home() -> Result<PathBuf, String> {
    home_from(|k| std::env::var_os(k))
}

/// [`default_home`] from the variables `var` reads.
fn home_from(var: impl Fn(&str) -> Option<std::ffi::OsString>) -> Result<PathBuf, String> {
    if let Some(h) = var("KURA_CLI_HOME") {
        return Ok(PathBuf::from(h));
    }
    if let Some(x) = var("XDG_CONFIG_HOME") {
        return Ok(PathBuf::from(x).join("kura"));
    }
    var("HOME")
        .map(|h| PathBuf::from(h).join(".config/kura"))
        .ok_or_else(|| "no home folder: set KURA_CLI_HOME".to_owned())
}

/// Written whole through a temporary file, readable by the owner only.
fn write_private(path: &std::path::Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    }
    let tmp = path.with_extension("tmp");
    let mut o = std::fs::OpenOptions::new();
    o.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
    let mut f = o
        .open(&tmp)
        .map_err(|e| format!("{}: {e}", tmp.display()))?;
    f.write_all(bytes).map_err(|e| e.to_string())?;
    f.sync_all().map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

impl Config {
    pub fn load(home: &Path) -> Result<Option<Self>, String> {
        let p = home.join("config.json");
        match std::fs::read(&p) {
            Ok(b) => serde_json::from_slice(&b)
                .map(Some)
                .map_err(|e| format!("{}: {e}", p.display())),
            Err(_) => Ok(None),
        }
    }

    pub fn save(&self, home: &Path) -> Result<(), String> {
        let bytes = serde_json::to_vec_pretty(self).map_err(|e| e.to_string())?;
        write_private(&home.join("config.json"), &bytes)
    }

    /// Applies `change` here and to the file as it is now: `kura watch` runs
    /// for days while `kura attach` or `kura login` write the same file.
    pub fn update(&mut self, home: &Path, change: impl Fn(&mut Self)) -> Result<(), String> {
        change(self);
        let mut stored = Self::load(home)?.unwrap_or_else(|| self.clone());
        change(&mut stored);
        stored.save(home)
    }
}

// shortcut: the refresh token is a 0600 file, not the OS keyring §6.2 names (plan D45);
// move it to the keyring before the CLI is distributed beyond the owner.
pub fn refresh_token(home: &Path) -> Result<Option<String>, String> {
    let p = home.join("credentials.json");
    match std::fs::read(&p) {
        Ok(b) => Ok(serde_json::from_slice::<Credentials>(&b)
            .ok()
            .and_then(|c| c.refresh_token)),
        Err(_) => Ok(None),
    }
}

/// Held while a refresh token is read, used and replaced: it works once, so
/// `kura watch` and another `kura` using the same one would end the session.
/// Released when dropped; `None` on a disk without file locks.
pub async fn lock_credentials(home: &Path) -> Result<Option<std::fs::File>, String> {
    std::fs::create_dir_all(home).map_err(|e| format!("{}: {e}", home.display()))?;
    let p = home.join("credentials.lock");
    let f = std::fs::File::create(&p).map_err(|e| format!("{}: {e}", p.display()))?;
    loop {
        match f.try_lock() {
            Ok(()) => return Ok(Some(f)),
            Err(std::fs::TryLockError::WouldBlock) => {
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
            Err(std::fs::TryLockError::Error(_)) => return Ok(None),
        }
    }
}

/// Stored before the new token is used: rotation invalidates the old one (§6.2).
pub fn set_refresh_token(home: &Path, token: Option<&str>) -> Result<(), String> {
    let c = Credentials {
        refresh_token: token.map(str::to_owned),
    };
    let bytes = serde_json::to_vec(&c).map_err(|e| e.to_string())?;
    write_private(&home.join("credentials.json"), &bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_home_follows_kura_cli_home_then_xdg_then_home() {
        let only = |key: &'static str, value: &'static str| {
            move |k: &str| (k == key).then(|| value.into())
        };
        assert_eq!(
            home_from(only("KURA_CLI_HOME", "/k")),
            Ok(PathBuf::from("/k"))
        );
        assert_eq!(
            home_from(only("XDG_CONFIG_HOME", "/x")),
            Ok(PathBuf::from("/x/kura"))
        );
        assert_eq!(
            home_from(only("HOME", "/h")),
            Ok(PathBuf::from("/h/.config/kura"))
        );
        assert!(home_from(|_| None).is_err());
    }

    /// Review 2026-12-12 #3: a long run keeps what another command wrote.
    #[test]
    fn an_update_keeps_what_another_command_wrote() {
        let home = std::env::temp_dir().join(format!("kura-cli-update-{}", std::process::id()));
        drop(std::fs::remove_dir_all(&home));
        let vault = |last_sync| Attached {
            id: Uuid::nil(),
            path: PathBuf::from("/v"),
            last_sync,
        };
        let mut watching = Config::default();
        watching.vaults.insert("a".into(), vault(None));
        assert!(watching.save(&home).is_ok());
        let mut other = watching.clone();
        other.server = "https://new.example.org".into();
        other.vaults.insert("b".into(), vault(None));
        assert!(other.save(&home).is_ok());
        let r = watching.update(&home, |c| {
            if let Some(v) = c.vaults.get_mut("a") {
                v.last_sync = Some(7);
            }
        });
        assert!(r.is_ok());
        let last = |c: &Config| c.vaults.get("a").and_then(|v| v.last_sync);
        assert_eq!(last(&watching), Some(7));
        let stored = Config::load(&home).ok().flatten().unwrap_or_default();
        assert_eq!(last(&stored), Some(7));
        assert!(stored.vaults.contains_key("b"));
        assert_eq!(stored.server, "https://new.example.org");
        drop(std::fs::remove_dir_all(&home));
    }

    /// Two commands never use the same refresh token: the second waits.
    #[tokio::test]
    async fn the_credentials_are_held_by_one_command() {
        let home = std::env::temp_dir().join(format!("kura-cli-lock-{}", std::process::id()));
        let wait = std::time::Duration::from_millis(300);
        let first = lock_credentials(&home).await;
        assert!(matches!(first, Ok(Some(_))));
        let second = tokio::time::timeout(wait, lock_credentials(&home)).await;
        assert!(second.is_err(), "held by the first");
        drop(first);
        let second = tokio::time::timeout(wait, lock_credentials(&home)).await;
        assert!(matches!(second, Ok(Ok(Some(_)))));
        drop(std::fs::remove_dir_all(&home));
    }

    #[test]
    fn config_and_credentials_round_trip_privately() {
        let home = std::env::temp_dir().join(format!("kura-cli-config-{}", std::process::id()));
        drop(std::fs::remove_dir_all(&home));
        assert!(matches!(Config::load(&home), Ok(None)));
        assert_eq!(refresh_token(&home), Ok(None));
        let cfg = Config {
            server: "https://kura.example.org".into(),
            ..Config::default()
        };
        assert!(cfg.save(&home).is_ok());
        let loaded = Config::load(&home).ok().flatten().map(|c| c.server);
        assert_eq!(loaded.as_deref(), Some("https://kura.example.org"));
        assert!(set_refresh_token(&home, Some("r1")).is_ok());
        assert_eq!(refresh_token(&home), Ok(Some("r1".into())));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = std::fs::metadata(home.join("credentials.json"))
                .map(|m| m.permissions().mode() & 0o777)
                .ok();
            assert_eq!(mode, Some(0o600));
        }
        assert!(std::fs::write(home.join("config.json"), b"{").is_ok());
        assert!(Config::load(&home).is_err(), "a broken config is an error");
        drop(std::fs::remove_dir_all(&home));
    }
}
