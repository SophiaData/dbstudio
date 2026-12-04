# DBeaver/dbx 核心能力对标实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: 按任务逐项执行；每个纵向切片先写回归，再实现，再由 GitHub Actions 验证。不要在本机运行测试、构建或打包。

**Goal:** 在保持 Tauri 2 + Vue 3 + Rust 原生架构和现有安全边界的前提下，分阶段补齐 dbx 与 DBeaver 的高频数据库工作流，并用可追溯的 GitHub Actions 证据替代“代码存在即完成”。

**Architecture:** 采用纵向切片，每个切片只拥有自己明确的 protocol/driver/core/Tauri/Vue/CI 文件。跨层接口先由负责人冻结 JSON/Rust/TypeScript 契约，再由实现者改动消费者；不在同一切片内重构无关代码。所有自动化测试、真实数据库 fixture、Tauri WebView、候选安装包构建和 Windows/macOS runner 验收均由 GitHub Actions 执行；本机不执行测试、类型检查、构建、打包或本地 server，本机只做源码审阅和下载候选后的实机验收。

**Tech Stack:** Rust 1.85+、Tauri 2、Vue 3、TypeScript、MySQL 8/MariaDB、PostgreSQL、SQLite、GitHub Actions、现有 `native-verify.yml` / `windows-installed-candidate.yml` / `release.yml`。

---

## 当前基线和已确认差距

- 当前基线：`main` / `61bbc563`；整合分支：`feat/dbeaver-parity-program`。
- 已有能力不能重复宣称：MySQL 基础查询、编辑、事务、结构/数据比较、ER、导入导出核心、TLS/SSH 基础入口已经存在，但部分仅有驱动或 DOM 证据。
- 第一批代码缺口：
  - `apps/desktop/src/workbench.ts` 已支持任意 `offset` 的 `fetchTabPage`，但 `pageTab` 只允许前后翻页；`ResultGrid.vue` 只有上一页/下一页。
  - `crates/dbstudio-drivers/src/mysql.rs` 明确拒绝 SSH + `verify-full` 组合；静态核对 `mysql 26.0.1` 后确认公开 API 无法把 SSH 本地 TCP endpoint 与原始 TLS server name 分离，因此本轮保留该显式拒绝，不伪造支持。真正实现需要上游/fork API 或协议层改造，另立高风险设计任务。
  - `native-secure-fixture.mjs` 与 `native-sql-secure-fixture.mjs` 的 live Cargo 调用缺少 `--locked`；SQL SSH 镜像构建失败时需报告 `blocked/not-run`，不能计为通过。
  - release gate 的内部 Linux 合成收集器测试可保留，但正式候选只发布 macOS arm64 和 Windows x64。
  - 没有 macOS 候选安装/启动 GitHub workflow；候选 DMG 的真实首次启动仍必须在实际 Mac 上人工验收。
- 第二批高价值差距：CALL/多结果集、结构化 ALTER DDL、BLOB/全类型编辑、对象树 routine/trigger/event 层级、GUI 导入导出独立回读、MySQL deadlock/lock-timeout/重连恢复真实验收。
- `docs/support/mysql-parity/coverage-map.md` 与当前 `SqlEditor` 实现存在过期矛盾；任何能力状态必须以当前源码和同一次 workflow 的证据为准，不直接复制旧表格结论。

---

## 文件所有权总表

| 切片 | 主要修改文件 | 不得同时修改 |
|---|---|---|
| CI 证据和安全 fixture | `.github/workflows/native-verify.yml`、`.github/workflows/release.yml`、新增 `.github/workflows/macos-installed-candidate.yml`、`scripts/native-secure-fixture.mjs`、`scripts/native-sql-secure-fixture.mjs` | Vue 工作台、Rust driver 业务实现 |
| 随机跳页 | `apps/desktop/src/components/ResultGrid.vue`、`apps/desktop/src/workbench.ts`、对应 UI/model 回归 | Rust protocol/driver、DDL 组件 |
| MySQL SSH + TLS | `crates/dbstudio-drivers/src/mysql.rs`、`crates/dbstudio-drivers/src/network_secure.rs`、`crates/dbstudio-drivers/src/network.rs`、secure fixture 断言 | Vue 工作台分页、release workflow |
| 多结果集 | `crates/dbstudio-protocol/src/lib.rs`、`crates/dbstudio-drivers/src/mysql.rs`、`crates/dbstudio-core/src/session.rs`、`apps/desktop/src/backend.ts`、`apps/desktop/src/workbench.ts`、`ResultGrid.vue` | 随机跳页切片，必须串行开始 |
| 结构化 DDL | `crates/dbstudio-protocol/src/lib.rs`、各 SQL driver DDL 方法、`src-tauri/src/lib.rs`、`apps/desktop/src/components/DdlDialog.vue`、`SchemaPanel.vue` | 多结果集切片 |
| 类型编辑 | `src/core/resultset.ts`、`apps/desktop/src/components/ResultGrid.vue`、MySQL driver 类型编码 | 随机跳页切片，必须在分页接口稳定后开始 |
| 对象树 | `crates/dbstudio-drivers/src/mysql.rs`、`apps/desktop/src/components/MetadataTree.vue`、`TreeBranch.vue`、`MysqlAdminDialog.vue` | DDL 对象操作实现文件 |
| 导入/导出 GUI | `apps/desktop/src/components/TransferDialog.vue`、`LoadedExportDialog.vue`、`scripts/windows-mysql-acceptance.ps1`、MySQL fixture | CI 证据 job 只增验收入口，不改核心传输模型 |

每个切片由一个实现 Agent 负责，其他 Agent 只能只读审阅。跨切片公共协议必须先提交契约 PR，再提交消费者 PR。

---

## Task 0：建立 GitHub-only 验证合同

**Files:**
- Modify: `.github/workflows/native-verify.yml`
- Modify: `scripts/native-secure-fixture.mjs`
- Modify: `scripts/native-sql-secure-fixture.mjs`
- Modify: `.github/workflows/release.yml`
- Create: `.github/workflows/macos-installed-candidate.yml`
- Modify: `docs/architecture/native-ci.md`
- Modify: `docs/support/acceptance/v0.8.1/issues.md`

- [ ] 在两个 secure fixture 的 live Cargo 命令中显式加入 `--locked`，并让命令输出记录 `cargo ... --locked` 的实际参数；不改变 fixture 数据和服务范围。
- [ ] 给 SQL secure fixture 增加阶段化结果：`fixture_build`、`driver_tests`、`evidence`。SSH 镜像构建失败时返回非零并写 `status: blocked`、`testsRun: false`、`reason: SSH_IMAGE_BUILD_FAILED`；不得输出 `passed`。
- [ ] 在 `native-verify.yml` 中把 SQL secure fixture 的结果上传为公共 JSON；即使 job 失败也上传 `if: always()` 的诊断摘要，但不上传证书、密码、私有日志或 Docker secrets。
- [ ] 新增 macOS 候选验收 workflow：只下载同一次 release candidate artifact，验证来源/版本/SHA-256，再在 `macos-15` 上挂载 DMG、复制到新临时目录、检查 arm64 和 bundle 完整性；workflow 只标记静态安装证据，不宣称首次启动、签名公证或人工系统交互通过。
- [ ] release workflow 仍只聚合 `mac-arm64` 和 `win-x64`；保留 Linux synthetic collector 的测试，但不要将其加入发布矩阵。
- [ ] 文档明确三类状态：`passed`（断言真实运行）、`blocked`（前置环境拒绝）、`not-run`（没有执行）；所有状态都必须带 workflow run、attempt、commit 和 artifact 路径。
- [ ] 只提交 workflow/script/docs，不在本机运行 YAML lint、Node、Cargo、pnpm 或构建。提交后由 GitHub Actions 的 workflow syntax、native verify 和 release gate job 验证。

**GitHub verification:**

```text
workflow_dispatch: native-verify(scope=sql-security)
workflow_dispatch: native-verify(scope=all)
workflow_dispatch: native-release-candidates
workflow_dispatch: macOS installed candidate acceptance(candidate_run_id=<candidate run>)
```

Expected evidence: `cargo --locked` visible in logs; SQL fixture build rejection is `blocked/not-run`, not a false green; release artifact contains only mac-arm64/win-x64; macOS static candidate report exists.

---

## Task 1：结果网格随机跳页

**Files:**
- Modify: `apps/desktop/src/workbench.ts` (`pageTab` and page state)
- Modify: `apps/desktop/src/components/ResultGrid.vue` (page controls)
- Modify: `apps/desktop/src/components/ConnectionContext.vue` only if page-size/offset state must be passed through
- Test: existing `apps/desktop/tests/grid-workflow-regressions.mjs` or a new focused `apps/desktop/tests/pagination-workflow-regressions.mjs`
- Modify: `scripts/windows-mysql-acceptance.ps1` only to add the installed UI path after the model is stable

- [ ] 先写红回归：给 805 行结果设置页大小 100，输入页码 `4`，断言调用 `fetchTabPage(tabId, 300, 100)`，结果第一行 id 为 301；输入 `0`、负数、超过总页数和非数字时不发 IPC，并显示可见错误。
- [ ] 复用 `fetchTabPage(tabId, offset, limit)`，不要重新执行 SQL；保留结果标签、连接上下文、草稿保护和迟到响应 token。
- [ ] 在 `workbench.ts` 提供 `jumpTabToPage(tabId, pageNumber)`：读取当前页大小和已知 total；total 未知时先触发已有 COUNT 任务，COUNT 取消/失败不改变当前页；成功后计算有界 offset。
- [ ] 在 `ResultGrid.vue` 增加页码输入和“跳转”按钮，按钮与输入使用 `aria-label`，键盘 Enter 与点击走同一个 handler；页码变化前执行现有未应用修改 guard。
- [ ] 保持上一页/下一页行为不变；最后一页、空结果和 total 不精确时显示实际状态，不伪造总页数。
- [ ] 添加 100k 深页 GitHub native database fixture 场景，独立连接按 id 回读第 1000 页首尾值；UI smoke 只验证工作台请求 offset，不把 Node DOM 结果写成 Windows/macOS 安装通过。
- [ ] 不在本机执行回归或构建。提交后由 `verify.yml` 的 Vue/model job、`native-verify.yml` 的 Tauri WebView job、`windows-installed-candidate.yml` 的 installed MySQL job 验证。

**Acceptance:** page 1 → 4 → 10 → 1 记录无重复/漏行；两连接同名表不会串页；输入非法页码不发请求；旧结果失效时迟到页不覆盖新标签。

---

## Task 2：MySQL SSH + `verify-full` 安全限制固化

**静态结论：本轮不移除 `unsupported`。** `mysql 26.0.1` 的公开 API 把 TCP endpoint 与 TLS server name 绑定在同一个 `host` 字段：SSH 需要连接 `127.0.0.1:<forwarded-port>`，而 `verify-full` 必须校验原始 MySQL hostname/SNI。当前写域不能安全表达两个值；删除拒绝会造成错误 hostname 校验、绕过 tunnel 或隐式降级，因此不实现伪支持。

**Files:**
- Inspect only: `crates/dbstudio-drivers/src/mysql.rs`, `crates/dbstudio-drivers/tests/network_secure.rs`
- Modify only if needed to clarify the existing contract: `docs/user-guide/connections.md`, `docs/support/database-matrix.md`, `docs/support/mysql-parity/mysql-driver-gaps.md`
- Future design (separate approved task): `mysql` dependency/fork or a protocol adapter exposing `connect(endpoint, tls_server_name)`; not part of this batch

- [x] 核对 `mysql 26.0.1` `Conn::switch_to_ssl` 和 `native_tls_io`：同一 `host` 同时用于 TCP 目标与 TLS domain。
- [x] 保留 MySQL SSH + `verify-full` 的显式 `unsupported`，并保留错误 CA、错误 hostname、错误 SSH 指纹、SSH-only 和取消的 fail-closed 断言。
- [x] 文档明确：MySQL SSH-only 可用；MySQL 直连 `verify-full` 可用；MySQL SSH + `verify-full` 当前不支持，不能用直连测试替代。
- [ ] 未来 driver API 设计必须先给出独立 endpoint/server-name 类型、取消和 tunnel owner 生命周期，再另开实现 PR；未有该 API 前不得修改安全拒绝。
- [ ] 本机不得执行 cargo test 或启动 Docker；现有安全断言由 GitHub Actions 的 `native-sql-secure-fixture` job 运行。

**Acceptance boundary:** 本批目标是“安全限制正确且可追溯”，不是宣称 SSH + `verify-full` 已支持。只有未来独立 endpoint/server-name API 和真实 CA/hostname/fingerprint/取消证据同时通过后，才能改变矩阵状态。

---

## Task 3：CALL 与多结果集合同（第二批，串行）

**Files:**
- Modify: `crates/dbstudio-protocol/src/lib.rs` (`StatementResult` / result-set contract)
- Modify: `crates/dbstudio-drivers/src/mysql.rs`
- Modify: `crates/dbstudio-core/src/session.rs`
- Modify: `apps/desktop/src/backend.ts`、`apps/desktop/src/workbench.ts`、`ResultGrid.vue`
- Test: native MySQL fixture and installed candidate acceptance

- [ ] 先冻结向后兼容 JSON：单结果继续暴露旧字段；多结果以有序 `resultSets[]` 暴露，每个集合包含 columns、rows/page cursor、affectedRows、warnings；DDL/事务语句不生成伪 result set。
- [ ] 写红回归：`CALL` 返回两个 SELECT 结果时两组列名/行数/顺序均保留；第二结果读取失败时显示错误且不把第一结果伪装为完整成功。
- [ ] Rust driver 按 MySQL protocol 消费所有 result set，设置上限（集合数、行数、字节数）；超限返回可见 unsupported/limit 错误并清理连接状态。
- [ ] Vue 以结果集 tab/下拉切换，分页和导出绑定当前集合；切换标签不重发 CALL，不丢弃后续集合。
- [ ] 专用 MySQL workflow 创建只属于本 run 的 procedure，独立 observer 回读 procedure 副作用和各结果集；不使用 DROP/TRUNCATE 清理。

---

## Task 4：结构化 DDL editor（第二批）

**Files:**
- Modify: `crates/dbstudio-protocol/src/lib.rs`
- Modify: `crates/dbstudio-drivers/src/sqlite.rs`, `postgresql.rs`, `mysql.rs`
- Modify: `src-tauri/src/lib.rs`
- Modify: `apps/desktop/src/components/DdlDialog.vue`, `SchemaPanel.vue`, `App.vue`
- Test: DDL preview regression + native real database workflow

- [ ] 先实现纯 preview：alter column type/nullability/default/comment、add/drop/rename column、index/FK changes；返回方言生成 SQL、隐式提交/不可回滚警告和精确目标。
- [ ] 所有标识符独立转义，禁止把用户输入拼接成权限/对象范围；删除列、索引、约束必须二次确认并显示对象名。
- [ ] 预览确认前不发数据库请求；目标连接/数据库/schema 变化使旧计划失效；执行失败显示原始错误和语句，不宣称回滚成功。
- [ ] MySQL、PostgreSQL、SQLite 分开声明支持矩阵；不支持的方言返回明确 unsupported，不生成看似可执行 SQL。
- [ ] GitHub workflow 以专用新表/新 schema 验证真实结构回读，避免使用固定已有对象和 destructive cleanup。

---

## Task 5：完整类型编辑和对象树（第二批）

**Files:**
- Modify: `src/core/resultset.ts`
- Modify: `apps/desktop/src/components/ResultGrid.vue`
- Modify: `crates/dbstudio-drivers/src/mysql.rs`
- Modify: `apps/desktop/src/components/MetadataTree.vue`, `TreeBranch.vue`, `MysqlAdminDialog.vue`
- Test: native MySQL installed candidate + independent observer

- [ ] BLOB/BINARY/JSON/DECIMAL/BIGINT/时区值定义精确 UI 类型和编辑器；任何读取截断、无法编码或不支持类型都显示只读原因，不把预览值写回数据库。
- [ ] 新增/编辑/粘贴路径统一走 text/bytes/NULL discriminated value，不经过 JavaScript `Number`；observer 用 HEX/CAST/精确文本回读。
- [ ] MetadataTree 增加 routines/triggers/events/source 层级，节点 ID 必须包含连接、schema、对象类型和对象名，避免 Redis/SQL 同名碰撞。
- [ ] routine/trigger/event 的 source 读取失败必须传播；不以空 source 表示成功。
- [ ] GitHub Windows installed candidate 验证实际树展开、完整值读取、提交前后独立连接回读；本机只在候选包下载后做人工 Mac 实机验收。

---

## Task 6：导入/导出和验收闭环（第二批）

**Files:**
- Modify: `apps/desktop/src/components/TransferDialog.vue`, `LoadedExportDialog.vue`
- Modify: `scripts/windows-mysql-acceptance.ps1`
- Modify: `scripts/native-database-fixture.mjs`
- Modify: `docs/support/dbeaver-replacement.md`

- [ ] 导入：从系统文件框选择 CSV，显式映射 NULL/空串/引号/换行/编码，显示批次进度和取消语义；失败后状态只能是 failed/rollback-required，不可提交半批数据。
- [ ] 导出：CSV/JSON/JSONL/SQL INSERT 当前查询或全部结果范围明确；内存有界、完整值读取失败拒绝导出；覆盖、私有应用目录和 SQLite sidecar 保护保持启用。
- [ ] Windows workflow 用 installed candidate 走真实文件框，独立 parser 验证文件，再由 observer 回读行数和值；macOS 候选人工验收只记录系统保存框和剪贴板，不把自动化缺失写成通过。
- [ ] 文档把驱动层、浏览器 DOM、真实 Tauri、Windows installed、macOS manual 五种证据等级分开。

---

## GitHub Actions 合并门禁

每个 PR 必须使用与改动路径匹配的 workflow；本机只做 `git diff`、源码审阅和候选包实机验收，不执行下面命令。

| 改动 | 必须通过的 GitHub job |
|---|---|
| `apps/desktop/src/**` / `src/core/**` | `verify.yml` Vue/type/model jobs + 相关 native WebView job |
| `crates/**` / `src-tauri/**` | `native-verify.yml` desktop + native-databases；真实服务相关 job 不得以 skipped 计通过 |
| MySQL/TLS/SSH | `native-verify.yml` SQL secure fixture + MySQL fixture；失败分类为 failed 或 blocked |
| `.github/workflows/**` / `scripts/native-*` | workflow syntax、脚本回归、对应完整 workflow；证据 JSON 上传且不含 secrets |
| 候选包 | `native-release-candidates.yml` + Windows installed candidate；macOS installed candidate 只做静态/安装边界，首次启动由本机人工验收 |

每个切片提交前由只读 reviewer 检查：接口消费者完整性、精度/NULL/时区、事务/取消/资源释放、破坏性操作目标、证据状态和文档是否越界宣称。只有 GitHub Actions 结果为 green 且对应实际用户任务有独立回读，切片才可合并。

---

## 自检清单

- [ ] 没有把旧 `coverage-map.md` 的矛盾表格直接作为当前状态。
- [ ] 没有把 `skipped`、`blocked`、静态哈希或 Node DOM 回归写成安装包通过。
- [ ] 没有在本机运行测试、类型检查、构建、打包、Docker fixture 或本地 server。
- [ ] 没有新增 destructive fixture 清理或访问用户真实数据库/凭据。
- [ ] 每个跨层接口修改都同步 protocol、Rust、Tauri、Vue 和迁移/兼容说明。
- [ ] 每个高风险数据操作都有精确目标、确认、失败状态和独立外部回读。
