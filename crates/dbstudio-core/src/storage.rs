use crate::AppError;
use dbstudio_protocol::ConnectionConfig;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::HashSet, fs::{self, OpenOptions}, io::{Read, Write}, path::{Path, PathBuf}};
use uuid::Uuid;

const SECRET_KEY_PREFIX: &str = "dbstudio-native-";
fn owned_secret_key(key: &str) -> bool {
    let suffix = key.strip_prefix(SECRET_KEY_PREFIX).unwrap_or("");
    Uuid::parse_str(suffix).is_ok_and(|id| id.to_string() == suffix)
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum CredentialState {
    Persisted,
    MemoryOnly,
    CleanupPending,
}
impl Default for CredentialState {
    fn default() -> Self { Self::Persisted }
}
impl CredentialState {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Persisted => "persisted",
            Self::MemoryOnly => "memory-only",
            Self::CleanupPending => "cleanup-pending",
        }
    }
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SavedConnection {
    pub id: String,
    pub config: ConnectionConfig,
    pub secret_key: String,
    #[serde(default)] pub legacy_secret_requires_reentry: bool,
    /// Indicates whether the record can be reconnected after a process restart.
    /// `memory-only` records are never written by a successful add operation.
    #[serde(default)] pub credential_state: CredentialState,
    #[serde(default)] pub cleanup_pending_key: Option<String>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ConnectionsFile {
    pub schema_version: u32,
    pub connections: Vec<SavedConnection>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CredentialCleanupFile { schema_version: u32, keys: Vec<String> }
#[derive(Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Library {
    pub history: Vec<Value>,
    pub saved: Vec<Value>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LibraryFile { schema_version: u32, library: Library }

pub(crate) fn storage_error() -> AppError { AppError::new("storage-failed", "无法安全读取或保存应用数据；原文件保持保留") }
fn regular_file(path: &Path) -> Result<bool, AppError> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() && !meta.file_type().is_symlink() => Ok(true),
        Ok(_) => Err(storage_error()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(_) => Err(storage_error()),
    }
}
pub(crate) fn read_json(path: &Path) -> Result<Option<Value>, AppError> {
    if !regular_file(path)? { return Ok(None) }
    let file = fs::File::open(path).map_err(|_| storage_error())?;
    if file.metadata().map_err(|_| storage_error())?.len() > 8 * 1024 * 1024 { return Err(storage_error()) }
    let mut bytes = Vec::new();
    file.take(8 * 1024 * 1024 + 1).read_to_end(&mut bytes).map_err(|_| storage_error())?;
    if bytes.len() > 8 * 1024 * 1024 { return Err(storage_error()) }
    serde_json::from_slice(&bytes).map(Some).map_err(|_| storage_error())
}
pub(crate) fn write_json(path: &Path, value: &impl Serialize) -> Result<(), AppError> {
    regular_file(path)?;
    let bytes = serde_json::to_vec_pretty(value).map_err(|_| storage_error())?;
    if bytes.len().saturating_add(1) > 8 * 1024 * 1024 { return Err(AppError::new("resource-limit", "应用数据超过8MiB上限，原文件和内存状态保持不变")) }
    let parent = path.parent().ok_or_else(storage_error)?;
    let temp: PathBuf = parent.join(format!(".dbstudio-{}.tmp", Uuid::new_v4()));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)] { use std::os::unix::fs::OpenOptionsExt; options.mode(0o600); }
    let mut file = options.open(&temp).map_err(|_| storage_error())?;
    file.write_all(&bytes).and_then(|_| file.write_all(b"\n")).and_then(|_| file.sync_all()).map_err(|_| storage_error())?;
    // temp 与目标都在核心控制的同一目录；不删除旧版文件或失败后的临时文件。
    fs::rename(&temp, path).map_err(|_| storage_error())?;
    Ok(())
}
fn validate_saved_connections(connections: &[SavedConnection]) -> Result<(), AppError> {
    let mut seen_ids = HashSet::new();
    let mut seen_secret_keys = HashSet::new();
    for item in connections {
        validate_config(&item.config)?;
        if item.id.is_empty() || item.id.contains('|') || !owned_secret_key(&item.secret_key)
            || item.credential_state == CredentialState::MemoryOnly
            || (item.credential_state == CredentialState::CleanupPending && item.cleanup_pending_key.is_none())
            || (item.credential_state != CredentialState::CleanupPending && item.cleanup_pending_key.is_some())
            || !seen_ids.insert(item.id.clone()) || !seen_secret_keys.insert(item.secret_key.clone()) {
            return Err(storage_error())
        }
        if let Some(key) = item.cleanup_pending_key.as_deref() {
            if !owned_secret_key(key) || (key != item.secret_key && !seen_secret_keys.insert(key.to_owned())) {
                return Err(storage_error())
            }
        }
    }
    Ok(())
}

fn is_credential_option_key(normalized: &str) -> bool {
    // Connection options may contain server-local paths and public identifiers, so
    // preserve the supported SSH key path, SSH host-key fingerprint, and Redis key
    // filter. Other key-bearing names are rejected: values like accessKey,
    // encryptionKey, or privateKeyPem must never reach config/summary serialization.
    if ["sshprivatekey", "sshhostkeysha256", "keypattern"].contains(&normalized) { return false; }
    if ["pass", "dbpass", "sshpass", "mysqlpass", "postgrespass", "pgpass", "userpass", "clientpass"].contains(&normalized)
        || normalized.ends_with("pwd") {
        return true;
    }
    [
        "password", "passwd", "passphrase", "passcode", "token", "secret", "credential",
        "authorization", "authheader", "cookie", "key",
    ].iter().any(|marker| normalized.contains(*marker))
}
fn is_private_key_material(value: &str) -> bool {
    let trimmed = value.trim_start();
    (trimmed.contains("-----BEGIN") && trimmed.contains("PRIVATE KEY-----"))
        || trimmed.to_ascii_lowercase().starts_with("putty-user-key-file-")
        || trimmed.contains("BEGIN SSH2 ENCRYPTED PRIVATE KEY")
}

pub(crate) fn validate_config(config: &ConnectionConfig) -> Result<(), AppError> {
    if config.name.trim().is_empty() || config.dialect_id.trim().is_empty() || config.name.len() > 1024 {
        return Err(AppError::invalid("连接名称或方言无效"))
    }
    for (key, value) in &config.options {
        let normalized = key.to_ascii_lowercase().replace(['_', '-'], "");
        if is_credential_option_key(&normalized) {
            return Err(AppError::invalid("机密参数必须使用独立凭据通道"))
        }
        if normalized == "sshprivatekey" && value.as_str().is_some_and(is_private_key_material) {
            return Err(AppError::invalid("SSH私钥选项必须是文件路径，私钥内容必须使用独立凭据通道"))
        }
        if !value.is_string() && !value.is_number() && !value.is_boolean() { return Err(AppError::invalid("连接参数必须是字符串、数字或布尔值")) }
    }
    Ok(())
}
/// Validate the legacy path only when a loader actually needs to import from it.
/// Existing native v2 files do not depend on an obsolete framework directory staying accessible.
fn migration_source<'a>(base: &'a Path, legacy_dir: Option<&'a Path>) -> Result<&'a Path, AppError> {
    let Some(path) = legacy_dir else { return Ok(base) };
    match fs::symlink_metadata(path) {
        Ok(meta) if !meta.is_dir() || meta.file_type().is_symlink() => Err(storage_error()),
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(storage_error()),
        _ => Ok(path),
    }
}
pub(crate) fn load_connections(base: &Path, legacy_dir: Option<&Path>) -> Result<(Vec<SavedConnection>, Value), AppError> {
    let v2 = base.join("connections-v2.json");
    if let Some(value) = read_json(&v2)? {
        let file: ConnectionsFile = serde_json::from_value(value).map_err(|_| storage_error())?;
        if file.schema_version != 2 { return Err(storage_error()) }
        validate_saved_connections(&file.connections)?;
        let legacy = file.connections.iter().any(|item| item.legacy_secret_requires_reentry);
        return Ok((file.connections, migration_status(false, legacy)))
    }
    let source = migration_source(base, legacy_dir)?;
    let Some(value) = read_json(&source.join("connections.json"))? else {
        return Ok((Vec::new(), migration_status(false, false)))
    };
    if value.get("schemaVersion").and_then(Value::as_u64) != Some(1) { return Err(storage_error()) }
    let entries = value.get("connections").and_then(Value::as_array).ok_or_else(storage_error)?;
    // 仅检查旧密文文件存在，不读取其内容，也绝不尝试跨框架解密。
    let has_old_secrets = regular_file(&source.join("secrets.json"))?;
    let mut seen = HashSet::new();
    let mut seen_secret_keys = HashSet::new();
    let mut connections = Vec::new();
    for entry in entries {
        let id = entry.get("id").and_then(Value::as_str).filter(|id| !id.is_empty() && !id.contains('|')).ok_or_else(storage_error)?;
        if !seen.insert(id.to_owned()) { return Err(storage_error()) }
        let config: ConnectionConfig = serde_json::from_value(entry.get("config").cloned().ok_or_else(storage_error)?).map_err(|_| storage_error())?;
        validate_config(&config)?;
        let legacy_secret_requires_reentry = has_old_secrets && config.dialect_id != "sqlite";
        let secret_key = loop {
            let candidate = format!("{SECRET_KEY_PREFIX}{}", Uuid::new_v4());
            if seen_secret_keys.insert(candidate.clone()) { break candidate; }
        };
        connections.push(SavedConnection { id: id.into(), config, secret_key, legacy_secret_requires_reentry, credential_state: CredentialState::Persisted, cleanup_pending_key: None });
    }
    validate_saved_connections(&connections)?;
    let legacy = connections.iter().any(|item| item.legacy_secret_requires_reentry);
    write_json(&v2, &ConnectionsFile { schema_version: 2, connections: connections.clone() })?;
    Ok((connections, migration_status(true, legacy)))
}
fn migration_status(imported: bool, legacy: bool) -> Value {
    json!({"legacyConfigImported": imported, "legacySecretsRequireReentry": legacy,
        "warnings": if legacy { vec!["旧版Electron密文无法由原生核心解密，请重新录入凭据；旧文件已保留"] } else { Vec::<&str>::new() }})
}
pub(crate) fn save_connections(base: &Path, connections: &[SavedConnection]) -> Result<(), AppError> {
    // Memory-only credentials are deliberately absent from durable storage. The live
    // state may still contain such a record so the current process can use it, but a
    // later config update must not turn that record into a restart-visible connection.
    let persisted = connections.iter()
        .filter(|connection| connection.credential_state != CredentialState::MemoryOnly)
        .cloned()
        .collect::<Vec<_>>();
    write_json(&base.join("connections-v2.json"), &ConnectionsFile { schema_version: 2, connections: persisted })
}
pub(crate) fn load_credential_cleanup_keys(base: &Path) -> Result<Vec<String>, AppError> {
    let Some(value) = read_json(&base.join("credential-cleanup-v1.json"))? else { return Ok(Vec::new()) };
    let file: CredentialCleanupFile = serde_json::from_value(value).map_err(|_| storage_error())?;
    if file.schema_version != 1 || file.keys.iter().any(|key| !owned_secret_key(key))
        || file.keys.iter().collect::<HashSet<_>>().len() != file.keys.len() {
        return Err(storage_error());
    }
    Ok(file.keys)
}
pub(crate) fn save_credential_cleanup_keys(base: &Path, keys: &[String]) -> Result<(), AppError> {
    if keys.iter().any(|key| !owned_secret_key(key))
        || keys.iter().collect::<HashSet<_>>().len() != keys.len() {
        return Err(storage_error());
    }
    write_json(&base.join("credential-cleanup-v1.json"), &CredentialCleanupFile { schema_version: 1, keys: keys.to_vec() })
}
pub(crate) fn load_library(base: &Path, legacy_dir: Option<&Path>) -> Result<(Library, bool, bool), AppError> {
    if let Some(value) = read_json(&base.join("sql-library-v2.json"))? {
        let file: LibraryFile = serde_json::from_value(value).map_err(|_| storage_error())?;
        if file.schema_version != 2 { return Err(storage_error()) }
        validate_library(&file.library)?;
        return Ok((file.library, false, false))
    }
    let source = migration_source(base, legacy_dir)?;
    let mut library = Library::default();
    let mut history_imported = false;
    let mut saved_imported = false;
    for (name, history) in [("sql-history.json", true), ("saved-sql.json", false)] {
        if let Some(value) = read_json(&source.join(name))? {
            if value.get("schemaVersion").and_then(Value::as_u64) != Some(1) { return Err(storage_error()) }
            let entries = value.get("entries").and_then(Value::as_array).ok_or_else(storage_error)?.clone();
            if history { library.history = entries.into_iter().take(500).collect(); history_imported = true; }
            else { library.saved = entries; saved_imported = true; }
        }
    }
    validate_library(&library)?;
    if history_imported || saved_imported { save_library(base, &library)?; }
    Ok((library, history_imported, saved_imported))
}
fn validate_library(library: &Library) -> Result<(), AppError> {
    for entry in &library.saved {
        let object = entry.as_object().ok_or_else(storage_error)?;
        if object.keys().any(|key| !["id", "name", "sql", "updatedAt"].contains(&key.as_str())) ||
            ["id", "name", "sql"].iter().any(|key| !entry.get(*key).and_then(Value::as_str).is_some_and(|text| !text.trim().is_empty())) ||
            entry.get("updatedAt").and_then(Value::as_u64).is_none() { return Err(storage_error()) }
    }
    for entry in &library.history {
        let object = entry.as_object().ok_or_else(storage_error)?;
        if object.keys().any(|key| !["id", "sql", "connectionId", "connectionName", "dialectId", "startedAt", "elapsedMs", "status", "error", "returnedRows"].contains(&key.as_str())) ||
            ["id", "sql", "connectionId", "connectionName", "dialectId"].iter().any(|key| entry.get(*key).and_then(Value::as_str).is_none()) ||
            !entry.get("sql").and_then(Value::as_str).is_some_and(|sql| !sql.trim().is_empty()) ||
            entry.get("startedAt").and_then(Value::as_u64).is_none() ||
            !entry.get("elapsedMs").and_then(Value::as_f64).is_some_and(|elapsed| elapsed.is_finite() && elapsed >= 0.0) ||
            !entry.get("status").and_then(Value::as_str).is_some_and(|status| ["success", "error"].contains(&status)) ||
            !entry.get("error").is_some_and(|error| error.is_null() || error.is_string()) ||
            !entry.get("returnedRows").is_some_and(|rows| rows.is_null() || rows.as_u64().is_some()) { return Err(storage_error()) }
    }
    Ok(())
}
pub(crate) fn save_library(base: &Path, library: &Library) -> Result<(), AppError> {
    write_json(&base.join("sql-library-v2.json"), &LibraryFile { schema_version: 2, library: library.clone() })
}

#[cfg(test)]
mod tests {
    use super::*;
    use dbstudio_protocol::ConnectionConfig;
    use serde_json::{json, Map};
    use std::collections::BTreeMap;

    fn config(name: &str, dialect: &str, options: Map<String, Value>) -> ConnectionConfig {
        ConnectionConfig { dialect_id: dialect.into(), name: name.into(), options }
    }
    fn options_of(pairs: &[(&str, Value)]) -> Map<String, Value> {
        pairs.iter().map(|(k, v)| ((*k).to_owned(), v.clone())).collect()
    }

    #[test]
    fn validate_config_rejects_empty_name_or_dialect() {
        let empty = Map::new();
        assert!(validate_config(&config("", "sqlite", empty.clone())).is_err());
        assert!(validate_config(&config("   ", "sqlite", empty.clone())).is_err());
        assert!(validate_config(&config("ok", "", empty.clone())).is_err());
        assert!(validate_config(&config("ok", "sqlite", empty)).is_ok());
    }

    #[test]
    fn validate_config_rejects_oversized_name() {
        let empty = Map::new();
        assert!(validate_config(&config(&"x".repeat(1024), "sqlite", empty.clone())).is_ok());
        assert!(validate_config(&config(&"x".repeat(1025), "sqlite", empty)).is_err());
    }

    #[test]
    fn validate_config_blocks_secrets_in_any_key_spelling() {
        // 键名先归一化（小写、去掉 _ 与 -）再比对，任何拼写都不应绕过。
        for key in [
            "password", "Password", "DB_PASSWORD", "dbPassword", "DB-PASSWORD",
            "ssh_password", "sshPassphrase", "pass", "pwd", "passwd", "token", "accessToken", "ACCESS-TOKEN",
            "refreshToken", "clientSecret", "apiKey", "API_KEY", "secret", "credential", "credentials",
            "privateKey", "privateKeyData", "privateKeyPem", "clientPrivateKey", "dbPass",
            "accessKey", "secretKey", "authToken", "apiSecret", "saslPassword", "encryptionKey", "signingKey",
            "passcode", "authorization", "authHeader", "cookie", "dbPwd", "sshPwd", "redisPwd",
        ] {
            let options = options_of(&[(key, json!("hunter2"))]);
            assert!(validate_config(&config("ok", "sqlite", options)).is_err(),
                "机密参数应以任何拼写被拒绝：{key}");
        }
    }

    #[test]
    fn validate_config_allows_ordinary_options() {
        let options = options_of(&[("host", json!("127.0.0.1")), ("port", json!(3306)), ("ssl", json!(true)), ("sshPrivateKey", json!("/private/key.pem")), ("sshHostKeySha256", json!("SHA256:synthetic")), ("keyPattern", json!("*"))]);
        assert!(validate_config(&config("ok", "mysql", options)).is_ok());
    }

    #[test]
    fn saved_connections_require_core_owned_unique_secret_keys_and_consistent_state() {
        let saved = |id: &str, secret_key: String, credential_state: CredentialState, cleanup_pending_key: Option<String>| SavedConnection {
            id: id.into(), config: config(id, "postgresql", Map::new()), secret_key,
            legacy_secret_requires_reentry: false, credential_state, cleanup_pending_key,
        };
        let live_key = format!("dbstudio-native-{}", Uuid::new_v4());
        assert!(validate_saved_connections(&[saved("a", live_key.clone(), CredentialState::Persisted, None)]).is_ok());
        assert!(validate_saved_connections(&[saved("a", "external-secret-key".into(), CredentialState::Persisted, None)]).is_err());
        assert!(validate_saved_connections(&[saved("a", live_key.clone(), CredentialState::CleanupPending, None)]).is_err());
        assert!(validate_saved_connections(&[saved("a", live_key.clone(), CredentialState::Persisted, Some("external-secret-key".into()))]).is_err());
        assert!(validate_saved_connections(&[saved("a", live_key.clone(), CredentialState::MemoryOnly, None)]).is_err());

        let other_key = format!("dbstudio-native-{}", Uuid::new_v4());
        let cleanup_owner = saved("a", live_key.clone(), CredentialState::CleanupPending, Some(other_key.clone()));
        let other_owner = saved("b", other_key, CredentialState::Persisted, None);
        assert!(validate_saved_connections(&[cleanup_owner, other_owner]).is_err());
    }

    #[test]
    fn validate_config_rejects_private_key_contents_in_path_option() {
        for material in [
            "-----BEGIN OPENSSH PRIVATE KEY-----\nsynthetic-private-material\n-----END OPENSSH PRIVATE KEY-----",
            "PuTTY-User-Key-File-3: ssh-ed25519\nEncryption: none\nPrivate-Lines: 1\nsynthetic-private-material",
        ] {
            let options = options_of(&[("sshPrivateKey", json!(material))]);
            assert!(validate_config(&config("ok", "mysql", options)).is_err());
        }
    }

    #[test]
    fn validate_config_rejects_non_scalar_option_values() {
        for value in [json!({"nested": 1}), json!([1, 2]), json!(null)] {
            let options = options_of(&[("host", value.clone())]);
            assert!(validate_config(&config("ok", "sqlite", options)).is_err(),
                "嵌套值应被拒绝：{value}");
        }
    }

    #[test]
    fn validate_library_accepts_well_formed_entries() {
        let library = Library {
            saved: vec![json!({"id": "s1", "name": "q", "sql": "select 1", "updatedAt": 1})],
            history: vec![json!({"id": "h1", "sql": "select 1", "connectionId": "c1",
                "connectionName": "n", "dialectId": "sqlite", "startedAt": 1, "elapsedMs": 1.5,
                "status": "success", "error": null, "returnedRows": 1})],
        };
        assert!(validate_library(&library).is_ok());
    }

    #[test]
    fn validate_library_rejects_unknown_keys_and_bad_shapes() {
        // 未知键说明数据来源不可信，直接拒绝而不是忽略。
        assert!(validate_library(&Library {
            saved: vec![json!({"id": "s1", "name": "q", "sql": "s", "updatedAt": 1, "evil": 1})],
            history: vec![],
        }).is_err());
        assert!(validate_library(&Library {
            saved: vec![json!({"id": "s1", "name": "q", "sql": "   ", "updatedAt": 1})],
            history: vec![],
        }).is_err());
        assert!(validate_library(&Library {
            saved: vec![json!({"id": "s1", "name": "q", "sql": "s"})],
            history: vec![],
        }).is_err());
    }

    #[test]
    fn validate_library_rejects_bad_history_status_and_metrics() {
        let with_patch = |patch: Value| {
            let mut entry = json!({"id": "h1", "sql": "s", "connectionId": "c1",
                "connectionName": "n", "dialectId": "sqlite", "startedAt": 1,
                "elapsedMs": 1.0, "status": "success", "error": null, "returnedRows": null});
            if let (Some(target), Some(src)) = (entry.as_object_mut(), patch.as_object()) {
                for (k, v) in src { target.insert(k.clone(), v.clone()); }
            }
            Library { saved: vec![], history: vec![entry] }
        };
        assert!(validate_library(&with_patch(json!({}))).is_ok());
        assert!(validate_library(&with_patch(json!({"status": "running"}))).is_err());
        assert!(validate_library(&with_patch(json!({"elapsedMs": -1.0}))).is_err());
        assert!(validate_library(&with_patch(json!({"elapsedMs": "1"}))).is_err());
        assert!(validate_library(&with_patch(json!({"error": 1}))).is_err());
        assert!(validate_library(&with_patch(json!({"returnedRows": -1}))).is_err());
    }

    #[test]
    fn migration_status_warns_only_when_legacy_secrets_exist() {
        let plain = migration_status(true, false);
        assert_eq!(plain["warnings"].as_array().map(|w| w.len()), Some(0));
        let legacy = migration_status(true, true);
        assert_eq!(legacy["legacySecretsRequireReentry"], json!(true));
        assert_eq!(legacy["warnings"].as_array().map(|w| w.len()), Some(1));
        assert_eq!(migration_status(false, false)["legacyConfigImported"], json!(false));
    }
}
