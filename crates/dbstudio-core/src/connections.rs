use crate::{parse_node_or_connection, safe_error, session::{lock, Session}, storage::{self, CredentialState, SavedConnection}, AppError, Application};
use dbstudio_protocol::{normalize_secret, ConnectionConfig, SecretMap};
use serde_json::{json, Value};
use std::{path::PathBuf, sync::{Arc, Mutex}, time::Instant};
use uuid::Uuid;

fn secret_error() -> AppError { AppError::new("secret-storage-unavailable", "安全凭据存储不可用，请重新录入；不会明文保存") }
impl Application {
    fn reserve_secret_key(&self) -> Result<String, AppError> {
        let mut state = lock(&self.state)?;
        for _ in 0..32 {
            let key = format!("dbstudio-native-{}", Uuid::new_v4());
            let in_use = state.connections.iter().any(|connection| {
                connection.secret_key == key || connection.cleanup_pending_key.as_deref() == Some(key.as_str())
            }) || state.pending_secret_cleanup_keys.iter().any(|pending| pending == &key)
                || state.reserved_secret_keys.contains(&key);
            if !in_use {
                state.reserved_secret_keys.insert(key.clone());
                return Ok(key);
            }
        }
        Err(AppError::new("internal", "无法分配唯一的凭据存储标识"))
    }

    fn release_secret_key(&self, key: &str) {
        if let Ok(mut state) = self.state.lock() { state.reserved_secret_keys.remove(key); }
    }

    pub(crate) fn retry_pending_secret_cleanups(&self) -> Result<(), AppError> {
        let pending = lock(&self.state)?.pending_secret_cleanup_keys.clone();
        if pending.is_empty() { return Ok(()) }
        let failed = pending.iter().filter(|key| self.secrets.remove(key).is_err()).cloned().collect::<Vec<_>>();
        let mut state = lock(&self.state)?;
        let next = state.pending_secret_cleanup_keys.iter()
            .filter(|key| !pending.contains(key) || failed.contains(key))
            .cloned().collect::<Vec<_>>();
        if storage::save_credential_cleanup_keys(&self.base_dir, &next).is_err() {
            return Err(AppError::new("secret-cleanup-pending", "凭据清理清单无法更新；清理状态仍保留，请保持应用打开并稍后重试"));
        }
        state.pending_secret_cleanup_keys = next;
        Ok(())
    }

    fn cleanup_staged_secret(&self, key: &str, operation_error: &AppError) -> Result<(), AppError> {
        let marker_persisted = {
            let mut state = lock(&self.state)?;
            if state.connections.iter().any(|connection| connection.secret_key == key || connection.cleanup_pending_key.as_deref() == Some(key)) {
                return Err(AppError::new("secret-cleanup-pending", format!("操作失败：{}；暂存凭据 key 与现有连接凭据冲突，未执行删除", operation_error.message)));
            }
            if !state.pending_secret_cleanup_keys.iter().any(|pending| pending == key) {
                state.pending_secret_cleanup_keys.push(key.to_owned());
            }
            storage::save_credential_cleanup_keys(&self.base_dir, &state.pending_secret_cleanup_keys).is_ok()
        };
        if self.secrets.remove(key).is_err() {
            let durability = if marker_persisted {
                "清理标记已保存，应用下次启动会重试"
            } else {
                "清理标记无法持久保存；系统凭据库可能残留未引用条目，请保持应用打开并刷新连接列表重试"
            };
            return Err(AppError::new("secret-cleanup-pending", format!("操作失败：{}；暂存凭据清理失败，{}", operation_error.message, durability)));
        }
        let mut state = lock(&self.state)?;
        let next = state.pending_secret_cleanup_keys.iter().filter(|pending| pending.as_str() != key)
            .cloned().collect::<Vec<_>>();
        if storage::save_credential_cleanup_keys(&self.base_dir, &next).is_err() {
            return Err(AppError::new("secret-cleanup-pending", format!("操作失败：{}；凭据已请求删除，但清理清单无法更新；请保持应用打开并刷新连接列表重试", operation_error.message)));
        }
        state.pending_secret_cleanup_keys = next;
        Ok(())
    }

    fn rollback_staged_secret(&self, key: &str, operation_error: AppError) -> AppError {
        let result = self.cleanup_staged_secret(key, &operation_error);
        self.release_secret_key(key);
        match result {
            Ok(()) => operation_error,
            Err(cleanup_error) => cleanup_error,
        }
    }
    pub(crate) fn connection_call(&self, method: &str, args: &[Value]) -> Option<Result<Value, AppError>> {
        if !["listConnections", "addConnection", "connectConnection", "disconnectConnection", "removeConnection", "testConnection", "updateConnection"].contains(&method) { return None }
        Some((|| match method {
            "listConnections" => { self.retry_pending_secret_cleanups()?; Ok(Value::Array(self.summaries()?)) },
            "addConnection" => {
                let config = self.read_config(args.first().cloned().ok_or_else(|| AppError::invalid("缺少连接配置"))?)?;
                let secret = normalize_secret(args.get(1))?;
                let id = format!("c-{}", Uuid::new_v4());
                let secret_key = self.reserve_secret_key()?;
                let mut record = SavedConnection { id: id.clone(), config, secret_key, legacy_secret_requires_reentry: false, credential_state: CredentialState::Persisted, cleanup_pending_key: None };
                let mut memory_only_warning = false;
                let mut cleanup_warning = None;
                if !secret.is_empty() {
                    if self.secrets.set(&record.secret_key, &secret).is_err() {
                        // Never publish a record that cannot be reconnected after restart.
                        // A failed set can still have provider-specific side effects, so
                        // make a best-effort idempotent cleanup and keep a retry marker.
                        record.credential_state = CredentialState::MemoryOnly;
                        memory_only_warning = true;
                        cleanup_warning = self.cleanup_staged_secret(&record.secret_key, &secret_error()).err().map(|error| error.message);
                    }
                }
                {
                    let mut state = lock(&self.state)?;
                    if state.closed {
                        drop(state);
                        let error = crate::closed();
                        if !secret.is_empty() { return Err(self.rollback_staged_secret(&record.secret_key, error)); }
                        self.release_secret_key(&record.secret_key);
                        return Err(error)
                    }
                    let mut next = state.connections.clone();
                    next.push(record.clone());
                    if !memory_only_warning {
                        if let Err(error) = storage::save_connections(&self.base_dir, &next) {
                            drop(state);
                            if !secret.is_empty() { return Err(self.rollback_staged_secret(&record.secret_key, error)); }
                            self.release_secret_key(&record.secret_key);
                            return Err(error);
                        }
                    }
                    state.reserved_secret_keys.remove(&record.secret_key);
                    state.connections = next;
                    if !secret.is_empty() { state.temporary_secrets.insert(id.clone(), secret.clone()); }
                }
                // A credential-store failure is visible and deliberately leaves only an in-memory connection.
                let _ = self.connect(&id);
                let mut summary = self.summary(&id)?;
                let mut warnings = summary.get("warnings").and_then(Value::as_array).cloned().unwrap_or_default();
                if memory_only_warning { warnings.push(json!("安全凭据存储不可用，连接仅保留在内存中；关闭应用后需要重新录入")); }
                if let Some(warning) = cleanup_warning { warnings.push(json!(warning)); }
                if !warnings.is_empty() { summary["warnings"] = json!(warnings); }
                Ok(summary)
            },
            "connectConnection" => { let id = connection_arg(args)?; self.connect(id) },
            "disconnectConnection" => {
                let id = connection_arg(args)?; let gate = self.gate(id)?; let _guard = lock(&gate)?;
                self.disconnect_session(id)?; self.summary(id)
            },
            "removeConnection" => {
                let id = connection_arg(args)?; let gate = self.gate(id)?; let _guard = lock(&gate)?;
                self.disconnect_session(id)?;
                let record = self.record(id)?;
                if record.credential_state == CredentialState::MemoryOnly {
                    let mut state = lock(&self.state)?;
                    let next = state.connections.iter().filter(|item| item.id != id).cloned().collect::<Vec<_>>();
                    state.connections = next;
                    state.temporary_secrets.remove(id);
                    return Ok(Value::Null);
                }
                // Stage cleanup in durable state before touching the credential store. This
                // prevents either a failed remove or a failed disk commit from orphaning a key.
                let cleanup_key = record.cleanup_pending_key.clone().unwrap_or_else(|| record.secret_key.clone());
                let mut pending = record.clone();
                pending.credential_state = CredentialState::CleanupPending;
                pending.cleanup_pending_key = Some(cleanup_key.clone());
                {
                    let mut state = lock(&self.state)?;
                    let mut next = state.connections.clone();
                    let target = next.iter_mut().find(|item| item.id == id).ok_or_else(|| AppError::new("not-found", "连接不存在"))?;
                    *target = pending.clone();
                    let save_result = storage::save_connections(&self.base_dir, &next);
                    // Retain the cleanup marker in live memory even when the durable write fails;
                    // a retry in this process must not forget that removal was already staged.
                    state.connections = next;
                    save_result?;
                }
                let mut cleanup_keys = vec![record.secret_key.clone()];
                if cleanup_key != record.secret_key {
                    cleanup_keys.push(cleanup_key.clone());
                }
                for key in cleanup_keys {
                    if self.secrets.remove(&key).is_err() {
                        return Err(AppError::new("secret-cleanup-pending", "连接仍保留，系统凭据未能清理；请稍后重试删除"));
                    }
                }
                {
                    let mut state = lock(&self.state)?;
                    let next = state.connections.iter().filter(|item| item.id != id).cloned().collect::<Vec<_>>();
                    if let Err(error) = storage::save_connections(&self.base_dir, &next) {
                        // Keep the cleanup marker and the removed secret; retrying delete
                        // must not attempt to remove an already-clean key as if it were live.
                        return Err(error);
                    }
                    state.connections = next; state.temporary_secrets.remove(id);
                }
                Ok(Value::Null)
            },
            "testConnection" => {
                let config = self.read_config(args.first().cloned().ok_or_else(|| AppError::invalid("缺少连接配置"))?)?;
                let secret = normalize_secret(args.get(1))?;
                let started = Instant::now();
                let result = (self.factory)(&config, &secret);
                let elapsed = started.elapsed().as_millis().min(u64::MAX as u128) as u64;
                match result {
                    Ok(mut driver) => { driver.disconnect().map_err(safe_error)?; Ok(json!({"ok":true,"elapsedMs":elapsed})) },
                    Err(_) => Ok(json!({"ok":false,"elapsedMs":elapsed,"error":"连接测试失败，请检查连接与凭据配置"})),
                }
            },
            "updateConnection" => self.update_connection(args),
            _ => unreachable!(),
        })())
    }
    fn read_config(&self, value: Value) -> Result<ConnectionConfig, AppError> {
        let config: ConnectionConfig = serde_json::from_value(value).map_err(|_| AppError::invalid("连接配置格式无效"))?;
        storage::validate_config(&config)?;
        let dialects = dbstudio_drivers::dialects();
        if !dialects.as_array().is_some_and(|items| items.iter().any(|item| item.get("id").and_then(Value::as_str) == Some(config.dialect_id.as_str()))) {
            return Err(AppError::unsupported("该方言尚未接入原生驱动"))
        }
        Ok(config)
    }
    fn record(&self, id: &str) -> Result<SavedConnection, AppError> {
        let state = lock(&self.state)?;
        if state.closed { return Err(crate::closed()) }
        state.connections.iter().find(|item| item.id == id).cloned().ok_or_else(|| AppError::new("not-found", "连接不存在"))
    }
    fn gate(&self, id: &str) -> Result<Arc<Mutex<()>>, AppError> {
        let mut state = lock(&self.state)?;
        if state.closed { return Err(crate::closed()) }
        if !state.connections.iter().any(|item| item.id == id) { return Err(AppError::new("not-found", "连接不存在")) }
        Ok(state.gates.entry(id.into()).or_insert_with(|| Arc::new(Mutex::new(()))).clone())
    }
    fn load_secret(&self, record: &SavedConnection) -> Result<SecretMap, AppError> {
        if let Some(secret) = lock(&self.state)?.temporary_secrets.get(&record.id).cloned() { return Ok(secret) }
        if record.credential_state == CredentialState::MemoryOnly {
            return Err(secret_error())
        }
        if record.legacy_secret_requires_reentry { return Err(AppError::new("secret-reentry-required", "旧版Electron密文无法在原生核心解密，请重新录入凭据；旧文件已保留")) }
        if record.config.dialect_id == "sqlite" { return Ok(SecretMap::new()) }
        self.secrets.get(&record.secret_key).map(|value| value.unwrap_or_default()).map_err(|_| secret_error())
    }
    fn connect(&self, id: &str) -> Result<Value, AppError> {
        let gate = self.gate(id)?; let _guard = lock(&gate)?;
        self.connect_locked(id)
    }
    fn connect_locked(&self, id: &str) -> Result<Value, AppError> {
        let record = self.record(id)?;
        let already_connected = lock(&self.state)?.sessions.get(id).is_some_and(|session| session.is_active());
        if already_connected { return self.summary(id) }
        let secret = self.load_secret(&record)?;
        let driver = (self.factory)(&record.config, &secret).map_err(safe_error)?;
        let session = Session::new(id.into(), driver);
        {
            let mut state = lock(&self.state)?;
            if state.closed || !state.connections.iter().any(|item| item.id == id) {
                drop(state); let _ = session.disconnect(); return Err(crate::closed())
            }
            state.sessions.insert(id.into(), session);
        }
        self.summary(id)
    }
    fn disconnect_session(&self, id: &str) -> Result<(), AppError> {
        let session = {
            let mut state = lock(&self.state)?;
            if !state.connections.iter().any(|item| item.id == id) { return Err(AppError::new("not-found", "连接不存在")) }
            let session = state.sessions.remove(id);
            state.cursors.retain(|_, cursor| cursor.connection_id != id);
            if let Some(session) = &session { session.mark_inactive() }
            session
        };
        if let Some(session) = session { session.disconnect().map_err(safe_error)? }
        Ok(())
    }
    fn update_connection(&self, args: &[Value]) -> Result<Value, AppError> {
        let id = connection_arg(args)?; let gate = self.gate(id)?; let _guard = lock(&gate)?;
        let old = self.record(id)?;
        if old.cleanup_pending_key.is_some() {
            return Err(AppError::new("secret-cleanup-pending", "连接存在待清理凭据，请先重试删除"));
        }
        let patch = args.get(1).and_then(Value::as_object).ok_or_else(|| AppError::invalid("连接更新必须是对象"))?;
        if patch.keys().any(|key| !["dialectId", "name", "options"].contains(&key.as_str())) { return Err(AppError::invalid("连接更新字段无效")) }
        let mut config = serde_json::to_value(&old.config).map_err(|_| storage::storage_error())?;
        for (key, value) in patch {
            if key == "options" {
                let options = value.as_object().ok_or_else(|| AppError::invalid("连接参数无效"))?;
                let target = config.get_mut("options").and_then(Value::as_object_mut).ok_or_else(storage::storage_error)?;
                for (name, option) in options { target.insert(name.clone(), option.clone()); }
            } else { config[key] = value.clone() }
        }
        let config = self.read_config(config)?;
        let mut record = SavedConnection { config, ..old.clone() };
        let secret_patch = args.get(2).filter(|value| !value.is_null());
        let next_secret = if let Some(patch) = secret_patch {
            normalize_secret(Some(patch))?;
            let mut secret = if old.legacy_secret_requires_reentry || old.credential_state == CredentialState::MemoryOnly { SecretMap::new() } else { self.load_secret(&old)? };
            match patch {
                Value::String(value) => { if value.is_empty() { secret.remove("dbPassword"); } else { secret.insert("dbPassword".into(), json!(value)); } },
                Value::Object(values) => for (key, value) in values {
                    if value.as_str() == Some("") { secret.remove(key); } else { secret.insert(key.clone(), value.clone()); }
                },
                _ => return Err(AppError::invalid("凭据更新格式无效")),
            }
            // An empty patch is not a successful re-entry. For a migrated legacy
            // record, leave its marker and generated placeholder key untouched rather
            // than staging a cleanup transaction for a key that never held a secret.
            let reentered = !secret.is_empty();
            if (old.legacy_secret_requires_reentry || old.credential_state == CredentialState::MemoryOnly) && !reentered {
                None
            } else {
                // Stage credentials under a new key. Persist the old key as a cleanup
                // marker before attempting removal, so a crash or remove failure remains retryable.
                record.secret_key = self.reserve_secret_key()?;
                record.credential_state = CredentialState::CleanupPending;
                record.cleanup_pending_key = Some(old.secret_key.clone());
                if !secret.is_empty() && self.secrets.set(&record.secret_key, &secret).is_err() {
                    let error = secret_error();
                    return Err(self.rollback_staged_secret(&record.secret_key, error));
                }
                record.legacy_secret_requires_reentry = false;
                Some(secret)
            }
        } else { None };
        let staged_secret_written = next_secret.as_ref().is_some_and(|secret| !secret.is_empty());
        let staged_key = next_secret.as_ref().map(|_| record.secret_key.clone());
        let committed = (|| {
            let mut state = lock(&self.state)?;
            if state.closed { return Err(crate::closed()) }
            let mut next = state.connections.clone();
            let target = next.iter_mut().find(|item| item.id == id).ok_or_else(|| AppError::new("not-found", "连接不存在"))?;
            *target = record;
            storage::save_connections(&self.base_dir, &next)?;
            state.connections = next;
            if let Some(key) = staged_key.as_ref() { state.reserved_secret_keys.remove(key); }
            if let Some(secret) = next_secret { state.temporary_secrets.insert(id.into(), secret); }
            let session = state.sessions.remove(id);
            state.cursors.retain(|_, cursor| cursor.connection_id != id);
            if let Some(session) = &session { session.mark_inactive() }
            Ok::<_, AppError>(session)
        })();
        let session = match committed {
            Ok(session) => session,
            Err(error) => {
                if let Some(key) = staged_key.as_ref() {
                    if staged_secret_written { return Err(self.rollback_staged_secret(key, error)); }
                    self.release_secret_key(key);
                }
                return Err(error)
            }
        };
        let reconnect = session.is_some();
        if let Some(session) = session { session.disconnect().map_err(safe_error)? }
        let cleanup_failed = staged_key.is_some() && self.secrets.remove(&old.secret_key).is_err();
        if staged_key.is_some() && !cleanup_failed {
            let mut state = lock(&self.state)?;
            let mut next = state.connections.clone();
            if let Some(target) = next.iter_mut().find(|item| item.id == id) {
                target.credential_state = CredentialState::Persisted;
                target.cleanup_pending_key = None;
            }
            // If this final save fails, the already-persisted cleanup marker remains
            // durable and the in-memory state remains pending for a later retry.
            let save_result = storage::save_connections(&self.base_dir, &next);
            if save_result.is_ok() { state.connections = next; }
            save_result?;
        }
        let reconnect_error = if reconnect { self.connect_locked(id).err() } else { None };
        let mut summary = self.summary(id)?;
        let mut warnings = summary.get("warnings").and_then(Value::as_array).cloned().unwrap_or_default();
        if cleanup_failed { warnings.push(json!("连接已更新，但旧凭据未能清理")); }
        if let Some(error) = reconnect_error {
            warnings.push(json!(format!("连接已更新，但自动重连失败：{}", error.message)));
        }
        if !warnings.is_empty() { summary["warnings"] = json!(warnings); }
        Ok(summary)
    }
    pub(crate) fn summaries(&self) -> Result<Vec<Value>, AppError> {
        let ids = lock(&self.state)?.connections.iter().map(|item| item.id.clone()).collect::<Vec<_>>();
        ids.iter().map(|id| self.summary(id)).collect()
    }
    fn summary(&self, id: &str) -> Result<Value, AppError> {
        let (record, session) = {
            let state = lock(&self.state)?;
            let record = state.connections.iter().find(|item| item.id == id).cloned().ok_or_else(|| AppError::new("not-found", "连接不存在"))?;
            (record, state.sessions.get(id).filter(|session| session.is_active()).cloned())
        };
        let (stored, secret_unavailable) = if record.credential_state == CredentialState::MemoryOnly {
            (false, false)
        } else {
            match self.secrets.get(&record.secret_key) { Ok(secret) => (secret.is_some_and(|secret| !secret.is_empty()), false), Err(_) => (false, true) }
        };
        let secret_stored = if record.config.dialect_id == "sqlite" { Value::Null } else { json!(stored) };
        let mut summary = json!({"id":record.id,"name":record.config.name,"dialectId":record.config.dialect_id,
            "connected":session.is_some(),"capabilities":session.as_ref().map(|session| session.capabilities.clone()),
            "persisted":record.credential_state != CredentialState::MemoryOnly,"credentialState":record.credential_state.as_str(),"secretStored":secret_stored,"options":record.config.options});
        let mut warnings = Vec::new();
        if record.legacy_secret_requires_reentry { warnings.push("旧版Electron凭据需要重新录入，旧文件已保留"); }
        if record.credential_state == CredentialState::MemoryOnly { warnings.push("安全凭据存储不可用，连接仅保留在内存中；关闭应用后需要重新录入"); }
        if record.credential_state == CredentialState::CleanupPending { warnings.push("系统凭据清理未完成，连接仍保留；请稍后重试删除"); }
        if secret_unavailable { warnings.push("安全凭据存储不可用，不会明文保存"); }
        if !warnings.is_empty() { summary["warnings"] = json!(warnings) }
        Ok(summary)
    }
    pub(crate) fn sqlite_database_paths(&self) -> Result<Vec<PathBuf>, AppError> {
        let state = lock(&self.state)?;
        if state.closed { return Err(crate::closed()) }
        Ok(crate::sqlite_database_paths_in(&state))
    }
}
fn connection_arg(args: &[Value]) -> Result<&str, AppError> {
    let value = crate::str_arg(args, 0)?;
    let (id, _) = parse_node_or_connection(value)?;
    Ok(id)
}
