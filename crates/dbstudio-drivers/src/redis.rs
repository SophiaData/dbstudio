//! Native Redis metadata browsing only. No command execution, value reads or business writes.
//! TCP/TLS + ACL/password authentication. TLS always verifies system roots and hostnames.
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use dbstudio_protocol::{ConnectionConfig, Driver, DriverError, DriverResult, SecretMap};
use redis::{Connection, ConnectionAddr, ConnectionInfo, RedisConnectionInfo};
use serde_json::{json, Value};
use std::{collections::{BTreeMap, BTreeSet}, time::{Duration, Instant}};

pub const MAX_KEYS: usize = 500;
const TIMEOUT: Duration = Duration::from_secs(5);
const SCAN_ROUNDS: usize = 1000;

pub fn capabilities() -> Value {
    json!({"supportsInlineEdit":false,"supportsServerPagination":false,"hasCatalog":false,
        "hasSchema":false,"supportsCancel":false})
}

fn option(config: &ConnectionConfig, key: &str, fallback: &str) -> DriverResult<String> {
    match config.options.get(key) {
        None => Ok(fallback.into()),
        Some(Value::String(value)) => Ok(value.trim().to_owned()),
        _ => Err(DriverError::invalid(format!("Redis {key} 必须是字符串"))),
    }
}

fn redis_error(_: redis::RedisError) -> DriverError {
    // Server/URL errors can contain credentials or private values. Do not forward them.
    DriverError::new("transport-failed", "Redis 操作失败，请检查连接、权限及服务状态")
}

pub fn connect(config: &ConnectionConfig, secret: &SecretMap) -> DriverResult<Box<dyn Driver>> {
    if config.dialect_id != "redis" { return Err(DriverError::invalid("Redis 方言不匹配")); }
    let tls = match option(config, "tls", "off")?.as_str() {
        "off" | "" => false,
        "on" => true,
        _ => return Err(DriverError::invalid("Redis TLS 选项无效")),
    };
    let host = option(config, "host", "127.0.0.1")?;
    if host.is_empty() { return Err(DriverError::invalid("Redis 主机不能为空")); }
    let port = match config.options.get("port") {
        None => 6379,
        Some(value) => value.as_u64().or_else(|| value.as_str()?.parse().ok())
            .filter(|port| *port > 0 && *port <= 65535)
            .ok_or_else(|| DriverError::invalid("Redis 端口无效"))? as u16,
    };
    let user = option(config, "user", "")?;
    // MATCH patterns are data: whitespace is meaningful and must never broaden a scan.
    let pattern = match config.options.get("keyPattern") {
        None => "*".to_owned(),
        Some(Value::String(value)) if value.is_empty() => "*".to_owned(),
        Some(Value::String(value)) => value.clone(),
        _ => return Err(DriverError::invalid("Redis keyPattern 必须是字符串")),
    };
    let password = match secret.get("dbPassword") {
        None => None,
        Some(Value::String(value)) => Some(value.clone()),
        _ => return Err(DriverError::invalid("Redis 凭据格式无效")),
    };
    let info = ConnectionInfo {
        addr: if tls {
            ConnectionAddr::TcpTls { host, port, insecure: false, tls_params: None }
        } else {
            ConnectionAddr::Tcp(host, port)
        },
        redis: RedisConnectionInfo {
            db: 0,
            username: if user.is_empty() { None } else { Some(user) },
            password,
            ..Default::default()
        },
    };
    let client = redis::Client::open(info).map_err(redis_error)?;
    let mut connection = client.get_connection_with_timeout(TIMEOUT).map_err(redis_error)?;
    connection.set_read_timeout(Some(TIMEOUT)).map_err(redis_error)?;
    connection.set_write_timeout(Some(TIMEOUT)).map_err(redis_error)?;
    let _: String = redis::cmd("PING").query(&mut connection).map_err(redis_error)?;
    Ok(Box::new(RedisDriver { connection: Some(connection), pattern }))
}

/// Parse INFO keyspace without exposing arbitrary server text.
pub fn parse_keyspace(info: &str) -> Vec<(u32, u64)> {
    let mut dbs = BTreeMap::new();
    for line in info.lines() {
        let Some((db, fields)) = line.trim().split_once(':') else { continue };
        let Some(db) = db.strip_prefix("db").and_then(|db| db.parse::<u32>().ok()) else { continue };
        if let Some(keys) = fields.split(',').find_map(|field| field.strip_prefix("keys=").and_then(|count| count.parse::<u64>().ok())) {
            dbs.insert(db, keys);
        }
    }
    dbs.entry(0).or_insert(0);
    dbs.into_iter().collect()
}

pub struct RedisDriver { connection: Option<Connection>, pattern: String }

/// Render a Redis key for display without using it as an identity. UTF-8 keys are shown unchanged;
/// binary keys escape invalid bytes as `\\xNN` and double their backslashes.
fn display_key(key: &[u8]) -> String {
    if let Ok(text) = std::str::from_utf8(key) { return text.to_owned() }
    let mut output = String::with_capacity(key.len());
    let mut rest = key;
    while !rest.is_empty() {
        match std::str::from_utf8(rest) {
            Ok(valid) => { append_text(valid, &mut output); break },
            Err(error) => {
                let valid_len = error.valid_up_to();
                if let Ok(valid) = std::str::from_utf8(&rest[..valid_len]) { append_text(valid, &mut output); }
                let invalid_len = error.error_len().unwrap_or(rest.len() - valid_len);
                for byte in &rest[valid_len..valid_len + invalid_len] { output.push_str(&format!("\\x{byte:02x}")); }
                rest = &rest[valid_len + invalid_len..];
            }
        }
    }
    output
}
fn append_text(text: &str, output: &mut String) {
    for character in text.chars() {
        if character == '\\' { output.push_str("\\\\") } else { output.push(character) }
    }
}

/// Encode key bytes into the opaque node identity. The display name must never be parsed back into bytes.
fn key_id(db: u32, key: &[u8]) -> String {
    format!("key:{db}:{}", URL_SAFE_NO_PAD.encode(key))
}

fn decode_key_id(id: &str) -> DriverResult<(u32, Vec<u8>)> {
    let rest = id.strip_prefix("key:")
        .ok_or_else(|| DriverError::new("not-found", "Redis 节点不存在"))?;
    let (db, token) = rest.split_once(':')
        .ok_or_else(|| DriverError::invalid("Redis key 节点标识无效"))?;
    let db = db.parse::<u32>()
        .map_err(|_| DriverError::invalid("Redis key 节点标识无效"))?;
    let key = URL_SAFE_NO_PAD.decode(token.as_bytes())
        .map_err(|_| DriverError::invalid("Redis key 节点标识无效"))?;
    Ok((db, key))
}

impl RedisDriver {
    fn list_children(&mut self, parent: Option<&str>) -> DriverResult<Value> {
        let connection = self.connection.as_mut().ok_or_else(|| DriverError::new("backend-unavailable", "Redis 已断开"))?;
        let Some(parent) = parent else {
            let info: String = redis::cmd("INFO").arg("keyspace").query(connection).map_err(redis_error)?;
            return Ok(Value::Array(parse_keyspace(&info).into_iter().map(|(db, keys)| json!({
                "id":format!("db:{db}"),"kind":"schema","name":format!("db{db}"),
                "parentId":null,"hasChildren":keys > 0,"meta":{"keys":keys,"pattern":self.pattern}
            })).collect()));
        };
        if parent.starts_with("key:") {
            // Validate and decode the opaque identity even though keys are leaves.
            // This prevents forged/legacy display IDs from being silently accepted.
            let (db, key) = decode_key_id(parent)?;
            let _: () = redis::cmd("SELECT").arg(db).query(connection).map_err(redis_error)?;
            let kind: String = redis::cmd("TYPE").arg(&key).query(connection).map_err(redis_error)?;
            if kind == "none" { return Err(DriverError::new("not-found", "Redis 节点不存在")); }
            return Ok(json!([]));
        }
        if parent.strip_prefix("more:").and_then(|db| db.parse::<u32>().ok()).is_some() { return Ok(json!([])); }
        let db = parent.strip_prefix("db:").and_then(|db| db.parse::<u32>().ok())
            .ok_or_else(|| DriverError::new("not-found", "Redis 节点不存在"))?;
        let _: () = redis::cmd("SELECT").arg(db).query(connection).map_err(redis_error)?;
        let started = Instant::now();
        // SCAN replies are arbitrary bytes: key identity stays raw through
        // deduplication and TYPE/PTTL, and only the display boundary decodes.
        let mut keys = BTreeSet::<Vec<u8>>::new();
        let mut cursor = 0u64;
        let mut truncated = false;
        for round in 0..SCAN_ROUNDS {
            let (next, batch): (u64, Vec<Vec<u8>>) = redis::cmd("SCAN").arg(cursor)
                .arg("MATCH").arg(&self.pattern).arg("COUNT").arg(200)
                .query(connection).map_err(redis_error)?;
            cursor = next;
            for key in batch {
                if keys.contains(&key) { continue; }
                if keys.len() == MAX_KEYS { truncated = true; break; }
                keys.insert(key);
            }
            if truncated || cursor == 0 { break; }
            if round + 1 == SCAN_ROUNDS || started.elapsed() >= TIMEOUT { truncated = true; break; }
        }
        let mut refs = Vec::new();
        // A synchronous &mut Driver serializes SELECT and the complete scan/metadata sequence.
        for key in keys {
            let kind: String = redis::cmd("TYPE").arg(&key).query(connection).map_err(redis_error)?;
            let ttl: i64 = redis::cmd("PTTL").arg(&key).query(connection).map_err(redis_error)?;
            let ttl = if ttl == -1 { "永久".to_owned() } else if ttl < 0 { "已过期".to_owned() }
                else { format!("{} 秒", ttl / 1000 + i64::from(ttl % 1000 != 0)) };
            let key_id = key_id(db, &key);
            let name = display_key(&key);
            refs.push(json!({"id":key_id,"kind":"folder","name":name,
                "parentId":parent,"hasChildren":false,"meta":{"type":kind,"ttl":ttl}}));
        }
        if truncated {
            refs.push(json!({"id":format!("more:{db}"),"kind":"folder",
                "name":format!("…仅显示前 {MAX_KEYS} 个 key，请缩小键过滤范围"),
                "parentId":parent,"hasChildren":false,"meta":{"truncated":true}}));
        }
        Ok(Value::Array(refs))
    }
}

impl Driver for RedisDriver {
    fn dialect_id(&self) -> &str { "redis" }
    fn capabilities(&self) -> Value { capabilities() }
    fn call(&mut self, method: &str, args: Vec<Value>) -> DriverResult<Value> {
        match method {
            "listChildren" => {
                let parent = match args.first() {
                    Some(Value::Null) => None,
                    Some(Value::String(parent)) => Some(parent.as_str()),
                    _ => return Err(DriverError::invalid("parentId 必须是字符串或 null")),
                };
                self.list_children(parent)
            },
            _ => Err(DriverError::unsupported("Redis 仅支持只读元数据浏览")),
        }
    }
    fn disconnect(&mut self) -> DriverResult<()> {
        // Drop closes TCP directly, with no business command or reconnect.
        self.connection.take();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::{capabilities, display_key, parse_keyspace};
    use serde_json::json;

    #[test]
    fn key_display_keeps_text_unchanged_and_binary_keys_lossless() {
        assert_eq!(display_key(b"alpha"), "alpha");
        assert_eq!(display_key(b""), "");
        assert_eq!(display_key("键:β".as_bytes()), "键:β");
        assert_eq!(display_key(b"a\\b"), "a\\b");
        assert_eq!(display_key(b"\xff"), "\\xff");
        assert_eq!(display_key(b"a\xffb\xfe"), "a\\xffb\\xfe");
        assert_ne!(display_key(b"\xffalpha"), display_key(b"\xfealpha"));
        assert_ne!(display_key(b"\xff"), display_key(b"\xff\x00"));
        assert_ne!(display_key(b"\\\xff"), display_key(b"\xff"));
    }
    #[test]
    fn keyspace_parses_standard_info_output() {
        // 真实 INFO keyspace 的典型形状。
        let info = "# Keyspace\ndb0:keys=1,expires=0,avg_ttl=0\ndb3:keys=42,expires=7,avg_ttl=900";
        assert_eq!(parse_keyspace(info), vec![(0, 1), (3, 42)]);
    }

    #[test]
    fn keyspace_always_reports_db0_even_when_absent() {
        // 空实例或没有 db0 时仍要给出 db0，否则界面缺少默认库入口。
        assert_eq!(parse_keyspace(""), vec![(0, 0)]);
        assert_eq!(parse_keyspace("# Keyspace"), vec![(0, 0)]);
        assert_eq!(parse_keyspace("db5:keys=9"), vec![(0, 0), (5, 9)]);
    }

    #[test]
    fn keyspace_ignores_unparsable_lines() {
        // 非 db 前缀、缺 keys 字段、数字非法、字段顺序不同的行都不能让解析崩。
        let info = [
            "redis_version:7.2.0",
            "used_memory_human:1.2M",
            "db_extra:keys=1",
            "dbx:keys=2",
            "db1:expires=5",
            "db2:keys=abc",
            "db4:avg_ttl=1,keys=8,expires=0",
            "db-1:keys=3",
            "db:keys=4",
        ]
        .join("\n");
        // 只有 db4 的 keys= 能解析出来；db2 数字非法被丢；db-1/db 前缀不成立被丢。
        assert_eq!(parse_keyspace(&info), vec![(0, 0), (4, 8)]);
    }

    #[test]
    fn keyspace_output_is_sorted_and_deduplicated() {
        // BTreeMap 保证按库号升序，重复的 db 行后者覆盖前者。
        let info = "db9:keys=9\ndb1:keys=1\ndb1:keys=11\ndb0:keys=2";
        assert_eq!(parse_keyspace(info), vec![(0, 2), (1, 11), (9, 9)]);
    }

    #[test]
    fn keyspace_handles_large_counts_and_zero() {
        let info = "db0:keys=0\ndb1:keys=18446744073709551615";
        assert_eq!(parse_keyspace(info), vec![(0, 0), (1, u64::MAX)]);
    }

    #[test]
    fn capabilities_declare_read_only_and_unpaginated() {
        let caps = capabilities();
        assert_eq!(caps["supportsInlineEdit"], json!(false));
        assert_eq!(caps["supportsServerPagination"], json!(false));
        assert_eq!(caps["supportsCancel"], json!(false));
        assert_eq!(caps["hasCatalog"], json!(false));
        assert_eq!(caps["hasSchema"], json!(false));
    }
}
