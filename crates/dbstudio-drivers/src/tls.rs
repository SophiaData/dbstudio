//! Explicit native TLS policy. Secure modes never silently downgrade to plaintext.
use dbstudio_protocol::{ConnectionConfig, DriverError, DriverResult};
use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TlsMode {
    Disable,
    /// Retained as a named policy for source compatibility, but rejected by `mode`.
    /// The PostgreSQL wire client's `Prefer` mode permits a plaintext fallback.
    Prefer,
    Require,
    VerifyCa,
    VerifyFull,
}

pub fn mode(config: &ConnectionConfig, pg: bool) -> DriverResult<TlsMode> {
    let default = if pg { "require" } else { "disable" };
    let value = match config.options.get("sslmode") {
        None => default,
        Some(value) => value
            .as_str()
            .ok_or_else(|| DriverError::invalid("TLS模式必须是字符串"))?,
    };
    match value {
        "disable" => Ok(TlsMode::Disable),
        "require" => Ok(TlsMode::Require),
        "verify-ca" => Ok(TlsMode::VerifyCa),
        "verify-full" => Ok(TlsMode::VerifyFull),
        "prefer" if pg => Err(DriverError::unsupported(
            "PostgreSQL prefer 模式会允许回退到明文，原生驱动不支持；请明确选择require、verify-ca、verify-full或disable",
        )),
        "allow" => Err(DriverError::unsupported(
            "Rust驱动不支持allow模式或明文回退，请明确选择require、verify-ca、verify-full或disable",
        )),
        _ => Err(DriverError::invalid("TLS模式无效")),
    }
}

fn root_cert_path(config: &ConnectionConfig) -> DriverResult<Option<String>> {
    match config.options.get("sslrootcert") {
        None => Ok(None),
        Some(Value::String(path)) if !path.is_empty() => Ok(Some(path.clone())),
        Some(Value::String(_)) => Ok(None),
        Some(_) => Err(DriverError::invalid("TLS CA证书路径必须是字符串")),
    }
}

/// Validate the mode/CA contract before a driver opens a socket or SSH tunnel.
/// MySQL's `SslOpts` only accepts a path, so it uses this shared preflight instead
/// of the PostgreSQL-specific native connector construction below.
fn validated_root_cert_path(config: &ConnectionConfig, mode: TlsMode) -> DriverResult<Option<String>> {
    if mode == TlsMode::Prefer {
        return Err(DriverError::unsupported(
            "PostgreSQL prefer 模式会允许回退到明文，原生驱动不支持",
        ));
    }
    let path = root_cert_path(config)?;
    if mode == TlsMode::Require && path.is_some() {
        return Err(DriverError::unsupported(
            "require只保证TLS加密，不验证证书或主机名；sslrootcert请与verify-ca或verify-full一起使用",
        ));
    }
    if matches!(mode, TlsMode::VerifyCa | TlsMode::VerifyFull) && path.is_none() {
        return Err(DriverError::invalid(
            "verify-ca或verify-full需要提供sslrootcert CA证书文件",
        ));
    }
    if let Some(path) = path.as_deref() {
        let info = std::fs::symlink_metadata(path)
            .map_err(|_| DriverError::new("connection_failed", "无法读取TLS CA文件"))?;
        if info.file_type().is_symlink() || !info.is_file() || info.len() > 1024 * 1024 {
            return Err(DriverError::invalid("TLS CA必须是最多1MiB的普通文件"));
        }
        let bytes = std::fs::read(path)
            .map_err(|_| DriverError::new("connection_failed", "无法读取TLS CA文件"))?;
        native_tls::Certificate::from_pem(&bytes)
            .or_else(|_| native_tls::Certificate::from_der(&bytes))
            .map_err(|_| DriverError::new("connection_failed", "TLS CA证书无效"))?;
    }
    Ok(path)
}

/// MySQL preflight result. The caller must invoke this before `tunnel::open`.
pub fn mysql_ca_path(config: &ConnectionConfig, mode: TlsMode) -> DriverResult<Option<String>> {
    validated_root_cert_path(config, mode)
}

pub fn connector(
    config: &ConnectionConfig,
    mode: TlsMode,
) -> DriverResult<native_tls::TlsConnector> {
    let path = validated_root_cert_path(config, mode)?;

    let mut builder = native_tls::TlsConnector::builder();
    builder.min_protocol_version(Some(native_tls::Protocol::Tlsv12));
    // `require` deliberately has libpq's encryption-only semantics. It must not
    // be presented as certificate or hostname verification by the schema/docs.
    builder.danger_accept_invalid_certs(mode == TlsMode::Require);
    builder.danger_accept_invalid_hostnames(mode == TlsMode::Require || mode == TlsMode::VerifyCa);

    if let Some(path) = path {
        let info = std::fs::symlink_metadata(&path)
            .map_err(|_| DriverError::new("connection_failed", "无法读取TLS CA文件"))?;
        if info.file_type().is_symlink() || !info.is_file() || info.len() > 1024 * 1024 {
            return Err(DriverError::invalid("TLS CA必须是最多1MiB的普通文件"));
        }
        let bytes = std::fs::read(&path)
            .map_err(|_| DriverError::new("connection_failed", "无法读取TLS CA文件"))?;
        let cert = native_tls::Certificate::from_pem(&bytes)
            .or_else(|_| native_tls::Certificate::from_der(&bytes))
            .map_err(|_| DriverError::new("connection_failed", "TLS CA证书无效"))?;
        // An explicit CA is an explicit trust boundary. Do not silently widen it
        // with platform roots, otherwise a certificate signed by an unrelated
        // public CA could pass while the user believes this file was authoritative.
        builder.disable_built_in_roots(true);
        builder.add_root_certificate(cert);
    }
    builder
        .build()
        .map_err(|_| DriverError::new("connection_failed", "TLS初始化失败"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn config(options: Value) -> ConnectionConfig {
        serde_json::from_value(json!({
            "dialectId": "postgresql",
            "name": "synthetic",
            "options": options
        }))
        .unwrap()
    }

    #[test]
    fn postgres_default_requires_tls_instead_of_plaintext_fallback() {
        assert_eq!(mode(&config(json!({})), true).unwrap(), TlsMode::Require);
    }

    #[test]
    fn prefer_is_explicitly_unsupported_because_it_can_downgrade() {
        let error = mode(&config(json!({ "sslmode": "prefer" })), true).unwrap_err();
        assert_eq!(error.code, "unsupported");
        assert!(error.message.contains("明文"));
    }

    #[test]
    fn malformed_tls_options_do_not_fall_back_to_the_default() {
        let mode_error = mode(&config(json!({ "sslmode": true })), true).unwrap_err();
        assert_eq!(mode_error.code, "invalid-argument");

        let ca_error = connector(
            &config(json!({ "sslrootcert": false })),
            TlsMode::VerifyFull,
        )
        .err()
        .unwrap();
        assert_eq!(ca_error.code, "invalid-argument");
    }

    #[test]
    fn verify_modes_require_an_explicit_ca_path() {
        let error = connector(&config(json!({})), TlsMode::VerifyFull).err().unwrap();
        assert_eq!(error.code, "invalid-argument");
        assert!(error.message.contains("需要提供"));
    }

    #[test]
    fn require_with_a_ca_path_cannot_look_like_certificate_verification() {
        let error = connector(
            &config(json!({ "sslmode": "require", "sslrootcert": "/not-used.crt" })),
            TlsMode::Require,
        )
        .err()
        .unwrap();
        assert_eq!(error.code, "unsupported");
        assert!(error.message.contains("不验证证书"));
    }
}
