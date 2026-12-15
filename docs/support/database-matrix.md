# 数据库支持矩阵

本页说明每个数据库支持哪些能力，以及**哪些不支持**。

判断依据分两类，文中分别标注：

- **驱动声明**：来自代码里的静态能力声明（`DriverCapabilities`），是驱动接入时给出的。
- **验证条目**：`scripts/verify-manifest.mjs` 里的测试 id。它标记对应自动化覆盖范围；所有测试只通过 GitHub Actions workflow 执行，不能据此推断当前分支已有通过证据。

> 说明：本表只描述**当前版本**。MySQL / MariaDB 已支持连接、元数据、查询、写入、传输、比较、DDL 与 SSL/SSH；已知边界（版本要求、部分索引、DDL 隐式提交）见文末。

---

## 总览

| 能力 | SQLite | PostgreSQL | Redis | Kafka | MySQL |
|---|---|---|---|---|---|
| 连接与浏览 | ✅ | ✅ | ✅ | ✅ | ✅ |
| 表结构（列 / 主键） | ✅ | ✅ | — | — | ✅ |
| Schema 层 | ❌ 无此概念 | ✅ | — | — | ✅（database 即 schema） |
| Catalog 层 | ❌ 无此概念 | ✅ | — | — | ❌ 无此概念 |
| SQL 查询 | ✅ | ✅ | ❌ | ❌ | ✅ |
| 多语句脚本 | ✅ | ✅ | ❌ | ❌ | ✅ |
| 参数绑定 | ✅ | ✅ | ❌ | ❌ | ✅（`?` 占位符） |
| 执行计划（EXPLAIN） | ✅ | ✅ | ❌ | ❌ | ✅（单条无绑定 SELECT） |
| 取消执行中的查询 | ❌ 驱动限制 | ✅ | ❌ | ❌ | ✅（KILL QUERY） |
| 服务端分页 | ✅ | ✅ | ❌ | ❌ | ✅ |
| 网格在线编辑 | ✅ | ✅ | ❌ 只读 | ❌ 只读 | ✅ |
| 外键 / 索引 / 唯一约束 | ✅ | ✅ | — | — | ✅ |
| CHECK / 触发器 | ✅ | ✅ | — | — | ✅（MySQL 8.0.16+ / MariaDB 10.2+） |
| ER 图（真实外键） | ✅ | ✅ | — | — | ✅ |
| 结构比较（表 / 视图 / 例程） | ✅ | ✅ | ❌ | ❌ | ✅ |
| 数据比较 | ✅ | ✅ | ❌ | ❌ | ✅（跳过二进制列） |
| DDL 结构编辑（建表/删表/视图/重命名） | ✅ | ✅ | ❌ | ❌ | ✅ |
| 表分区管理 | — | — | — | — | ✅（查看 + 追加/拆分/删除） |
| 修改既有索引 | — | — | — | — | ✅（单条 DROP+ADD） |
| 会话进程列表与终止 | — | — | — | — | ✅（拒绝终止自身） |
| 事件调度 | — | — | — | — | ✅（读事件与调度器状态） |
| 用户与权限管理 | — | — | — | — | ✅（增删账号、授权、回收） |
| 跨库对象搜索 | — | — | — | — | ✅ |
| 字段血缘 | — | — | — | — | ✅（certain / likely / possible 分档） |
| 对象源码（视图/例程/触发器） | — | — | — | — | ✅ |
| 新建数据库 | — | — | — | — | ✅ |
| 分批导出（内存有界） | ✅ | ✅ | ❌ | ❌ | ✅ |
| CSV 导入 | ✅ | ✅ | ❌ | ❌ | ✅（importBatch，端到端 GUI 待补测） |
| SSL/TLS | — | ✅ | ✅ | ✅ | ✅ 直连（disable / require / verify-ca / verify-full；MySQL 自定义 CA 与系统 roots 合并）；SSH 隧道下 verify-full 明确拒绝 |
| SSH 隧道 | — | ✅ | ❌ | ❌ | ✅（显式主机指纹；SSH 隧道下 MySQL verify-full 当前为安全边界，不支持） |

「—」表示该数据库没有这个概念（例如 Redis 没有表结构），不是"不支持"。

「❌」表示当前版本未支持。MySQL / MariaDB 的能力已与 SQLite/PostgreSQL 基本对齐，剩余差异是方言本身不提供的能力（如部分索引），见文末。

---

## SQLite

| 能力 | 状态 | 说明 | 验证 |
|---|---|---|---|
| 连接 | ✅ | 单文件数据库 | `test:connection-lifecycle` |
| 表 / 视图 / 列 / 主键 | ✅ | 读 `sqlite_master` 与 PRAGMA | `test:sqlite-metadata` |
| 外键 / 索引 / 唯一约束 / CHECK / 触发器 | ✅ | 全部可读 | `test:metadata-contract`、`test:sqlite-metadata` |
| SQL 查询与多语句 | ✅ | | `test:resultset`、`test:sql-script-parse` |
| 参数绑定 | ✅ | 位置参数 `?` | `test:sql-params` |
| 执行计划 | ✅ | `EXPLAIN QUERY PLAN` | `test:explain` |
| 服务端分页 | ✅ | | `test:resultset` |
| 网格在线编辑 | ✅ | 需要唯一键 | `test:edit`、`test:mutations` |
| 结构比较（表 / 视图） | ✅ | 视图定义读自 `sqlite_master.sql` | `test:structure-compare`、`test:compare-live` |
| 数据比较 | ✅ | 需要可靠比较键 | `test:data-compare` |
| 分批导出 | ✅ | 内存有界，但**非时间点快照** | `test:transfer-task`、`test:transfer-wizard` |
| CSV 导入 | ✅ | | `test:import-task`、`test:gui-import` |
| **取消执行中的查询** | ❌ | **驱动限制**：`node:sqlite` 是同步 API，没有 `interrupt()`。界面会如实提示"当前驱动不支持取消"，不会假装取消成功。 | `test:cancel-sqlite` |

## PostgreSQL

| 能力 | 状态 | 说明 | 验证 |
|---|---|---|---|
| 连接 | ✅ | 支持 SSL 与 SSH 隧道 | `test:connection-lifecycle` |
| Schema / Catalog 层 | ✅ | 连接即一个 database | `test:postgresql-metadata` |
| 表 / 视图 / 列 / 主键 | ✅ | 读 `pg_catalog` | `test:postgresql-metadata` |
| 外键 / 索引 / 唯一约束 / CHECK / 触发器 | ✅ | 全部可读 | `test:metadata-contract`、`test:postgresql-metadata` |
| SQL 查询与多语句 | ✅ | | `test:resultset`、`test:sql-script-parse` |
| 参数绑定 | ✅ | `$1, $2 …` | `test:sql-params-postgres` |
| 执行计划 | ✅ | `EXPLAIN (FORMAT JSON)` | `test:explain-postgres` |
| **取消执行中的查询** | ✅ | 用独立连接执行 `pg_cancel_backend(pid)`，是**真取消** | `test:cancel` |
| 服务端分页 | ✅ | | `test:resultset` |
| 网格在线编辑 | ✅ | 需要唯一键 | `test:postgres-edits`、`test:mutations` |
| 结构比较（表 / 视图 / 函数 / 过程） | ✅ | 视图用 `pg_get_viewdef`，例程用 `pg_proc`；支持函数重载 | `test:structure-compare` |
| 数据比较 | ✅ | | `test:data-compare` |
| 分批导出 | ✅ | 内存有界，但**非时间点快照** | `test:transfer-task`、`test:transfer-wizard` |
| CSV 导入 | ✅ | 导入失败按事务回滚 | `test:import-task`、`test:import-pg-transaction-state` |
| SSL/TLS | ✅ | `disable` / `require` / `verify-ca` / `verify-full`；默认 `require`，拒绝会回退明文的 `allow` / `prefer`；verify 模式显式校验证书，verify-full 另校验主机名 | `test:postgres-ssl` |
| SSH 隧道 | ✅ | 主机指纹不做 TOFU | `test:ssh-tunnel` |

## Redis

| 能力 | 状态 | 说明 | 验证 |
|---|---|---|---|
| 连接 | ✅ | host / port | `test:nosql-drivers` |
| 键空间浏览 | ✅ | 按 db 分组展开到 key | `test:nosql-drivers`、`test:nosql-external` |
| 节点 id 解析 | ✅ | 含带冒号的 key 名 | `test:nosql-drivers` |
| TLS | ✅ | | `test:nosql-drivers` |
| **写入 / 编辑** | ❌ | **只读浏览**。所有 SQL/编辑方法一律拒绝，不是"悄悄失败"。 | `test:nosql-drivers` |
| **结构化查询 / 分页 / 取消** | ❌ | Redis 没有这些概念 | — |
| 结构比较 / 导出 / 导入 | ❌ | 无表结构，不能参与 | `test:compare-cross-dialect` |

## Kafka

| 能力 | 状态 | 说明 | 验证 |
|---|---|---|---|
| 连接 | ✅ | brokers 列表 | `test:nosql-drivers` |
| 主题 / 分区浏览 | ✅ | 展开到 topic → partition | `test:nosql-drivers`、`test:nosql-external` |
| SSL / SASL 认证 | ✅ | | `test:nosql-drivers` |
| **写入 / 生产消息** | ❌ | **只读浏览**，不提供生产者能力 | `test:nosql-drivers` |
| 结构化查询 / 分页 / 取消 | ❌ | Kafka 没有这些概念 | — |
| 结构比较 / 导出 / 导入 | ❌ | 无表结构，不能参与 | `test:compare-cross-dialect` |

---

## 数据语义（各数据库通用）

这些语义容易误解，单独说明。

### 事务

- 网格里的编辑是**未应用**状态，不碰数据库。点「应用修改」后进入事务，点「提交」才真正落盘，点「回滚」撤销。
- 有未提交事务时离开或关闭应用会被拦下，不会静默丢弃。
- 每条连接有独立的事务状态；同连接所有标签共享事务。点「提交」会先应用同连接所有标签的未应用修改，再提交连接事务；点「回滚」会放弃该连接所有标签的本地修改及未提交事务。

### 导出范围与一致性

- 「全部」导出的是**当前查询**的全部结果，不受网格已加载行数限制。
- 导出采用**分批读取**（每次读完一批即写入并丢弃），因此**内存占用与总行数无关**，百万行也不会把内存吃满。
- **但这不是时间点快照**：导出过程中如果底层表被并发修改，分批之间的行可能重复或遗漏。契约里用 `consistency: 'live-paged'` 显式标注了这一点。需要严格快照请先停止写入，或等待后续版本提供真正的流式游标。
- 内容不完整时（例如超长字段被截断）会**拒绝导出并说明是哪个列、哪一行**，不会导出一份看起来正常但缺字段的文件。

### 长字段与 BLOB

- 结果集里超长文本在网格中折叠显示，比较与导出时按**全文**处理，不是拿截断后的预览去比。
- BLOB 列**不参与数据比较**——二进制内容的等价判断不可靠，我们不猜。

### NULL

- `NULL` 与空字符串是两个不同的值，比较和导出都分别对待。

### 查询取消

- PostgreSQL 是真取消（`pg_cancel_backend`）。
- SQLite **无法取消**（驱动限制），界面会明确告知，不会让用户以为已经停了。

---

## 数据库详情（补充）

### MySQL / MariaDB

**Beta：与 PostgreSQL 基本对齐**。连接列表中已出现该选项，可连接真实 MySQL 8 / MariaDB。

已支持：
- 连接、`database` 作为命名空间层的目录浏览；表 / 视图 / 列的主键、索引、外键（含 ON UPDATE / ON DELETE）、唯一约束、CHECK 约束、触发器；
- 分页查询、受支持 SQL 语句执行（DDL/DML 走影响行数）、EXPLAIN（仅单条无绑定 `SELECT`；不支持 `ANALYZE`）、取消（`KILL QUERY`）；
- **参数绑定**（`?` 占位符，注入防护走参数化）；
- **网格在线编辑**（主键定位的 UPDATE）、**插入 / 删除行**、**事务**（提交/回滚/状态）；
- **完整值读取**（不截断）、**分批导出**（CSV / JSON / JSONL / SQL INSERT）、**CSV 批量导入**（`importBatch`）；
- **结构比较**（表 / 视图 / 存储过程与函数，生成反引号限定的同步 SQL）、**数据比较**（跳过二进制列）；
- **DDL 结构编辑**（建表/删表/建视图/删视图/重命名表）；
- **SSL/TLS**（直连支持 `disable / require / verify-ca / verify-full`；通过 SSH 隧道时 `verify-full` 明确拒绝，避免将本地转发端点用于 hostname 校验）与 **SSH 隧道**（与 PostgreSQL 共用同一套主机指纹确认，不做 TOFU；MySQL 隧道连接不会因无法安全保留原始 TLS server name 而降级）。

已知边界（界面对应操作会明确拒绝或给出告警，不会静默降级）：
- CHECK 约束读取需要 MySQL 8.0.16+ 或 MariaDB 10.2+；更早版本该项显示为"未知"而不是"没有"；
- MySQL 本身不支持部分索引（`CREATE INDEX ... WHERE`），结构比较不会为带条件的索引生成语句；
- DDL 会隐式提交事务：存在未提交编辑时，DDL 操作会被拒绝，需先提交或回滚；
- 数据比较跳过 BLOB/BINARY 等二进制列，并在结果里列出被跳过的列；
- `CALL` 与存储过程多结果集尚未支持；「打开 SQL 文件」只读入编辑器，不自动执行，审阅后需显式执行；
- SQL 窗口里手写的 `BEGIN/COMMIT` 不由驱动的事务跟踪覆盖；事务工具栏与网格编辑走专用的 commit/rollback 方法。

CI 验收：通过 GitHub Actions `native-verify` workflow 的 `scope: databases` 执行；`scripts/native-database-fixture.mjs` 建立合成 MySQL 8 与 PostgreSQL fixtures，并要求每条指定 Rust integration test 实际运行且不得 ignored。数据库 suite 状态行显示在该 Actions step log；上传的 `native-secure-status` artifact 仅覆盖 Redis/Kafka secure fixture，不能替代数据库 step 的结果。

> MySQL `network_live` fixture 覆盖 native `importBatch` 事务路径；当前该数据库 workflow 不等同于桌面 CSV 导入向导的真实 UI 验收，需单独补入受控的 CI UI 用例。
