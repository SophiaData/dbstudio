# dbstudio

**默认桌面入口为 Tauri 2 + Vue 3 + Rust（0.8.1）。** 本地桌面通过 typed invoke 调用宿主无关的 Rust 业务核心及原生数据库驱动，参考 dbx 的共享核心与独立宿主边界。详见[目标架构](docs/architecture/tauri-vue-rust.md)、[验收台账](docs/support/native-migration-matrix.md)与[迁移计划](docs/superpowers/plans/2026-11-06-tauri-vue-rust-migration.md)。

```sh
pnpm install --frozen-lockfile
pnpm dev                # Tauri + Vue 开发桌面
pnpm verify             # 原生依赖边界、Vue 类型检查与回归、Rust 回归、候选包完整性门禁
pnpm build --no-bundle   # 全新无测试 hook 的前端目录 + Rust release 可执行文件
pnpm build:app          # 当前平台 Tauri 安装包/应用包
```

当前发布目标为 **macOS arm64 DMG** 和 **Windows x64 EXE**，分别使用 `pnpm build:app:mac`、`pnpm build:app:win` 在对应平台构建。需要 Rust stable、Node.js 与 pnpm；macOS 还需 Xcode Command Line Tools，详见[原生构建与 CI 说明](docs/architecture/native-ci.md)。Ubuntu 仅用于专用数据库测试，不生成 Linux 安装包。真实桌面测试通过显式 test-hooks 构建访问独立临时 SQLite，已有 64 项真实 Tauri WebView 检查通过；安装、签名与公证仍按实际结果另行验收。

默认 `pnpm verify` 的步骤由 `package.json` 定义；原生 CI 见 `.github/workflows/native-verify.yml`。发布工作流 `.github/workflows/release.yml` 调用原生 CI，构建 macOS arm64 与 Windows x64 候选包，核对来源、版本、workflow attempt 与摘要后上传候选产物，**不自动公开发布**。安装器执行、签名与公证需要平台验收，详见[原生发布说明](docs/architecture/native-release.md)。

旧配置、历史与收藏只读导入独立 v2 文件；旧 Electron safeStorage 密文保持原样，密码需要重新录入。新凭据使用 OS keyring，无明文回退。旧实现的构建与测试通过 `legacy:dev`、`legacy:build`、`legacy:test`、`legacy:verify` 保留为参照；以下历史说明中的旧进程模型不适用于当前 Rust 运行时。

## 0.7.0 参照实现与历史说明

以下各节描述 legacy Electron 参照实现；安装包表、验证计数、发布流程及验收状态属于历史记录。当前默认命令与原生候选发布边界以上文为准。历史区的开发、打包、完整验证使用 `legacy:*` 入口；`verify:node`、`verify:gui`、`verify:external`、`verify:ci`、`verify:headless` 及下列 Electron 定向测试均属于 legacy 路径。

旧版本数据库客户端的地基：**元数据/方言抽象 + 连接管理**，用 Node/TypeScript + Electron 实现。

架构不是凭空设计的，而是从对 DBeaver 源码的剖析结论里提炼的——剖析报告在
`../dbeaver-analysis/`（证据版本 `devel@cf0f184e`）。

---

## 一句话架构

> **驱动跑在独立子进程里，主进程只做编排，渲染进程只做展示。**

```
┌─────────────────────────────────────────────────┐
│  渲染进程 (src/renderer)                         │
│  虚拟化懒加载元数据树 · 详情面板 · 新建连接表单    │
│  只知道 window.dbstudio，不知道 SQLite 是什么      │
└─────────────────────┬───────────────────────────┘
                      │ 48 个白名单方法（src/core/api.ts）
┌─────────────────────▼───────────────────────────┐
│  preload (src/preload)                           │
│  contextBridge 显式枚举，多一个都不给              │
└─────────────────────┬───────────────────────────┘
                      │ ipcMain.handle（逐通道注册）
┌─────────────────────▼───────────────────────────┐
│  主进程 (src/main)                               │
│  ConnectionManager：连接生命周期 + 节点 id 作用域  │
│  DriverHostHandle：NDJSON over stdio 的 RPC 客户端 │
│  **一行数据库代码都没有**                          │
└─────────────────────┬───────────────────────────┘
                      │ spawn + JSON-RPC（NDJSON）
┌─────────────────────▼───────────────────────────┐
│  驱动宿主进程 (src/driver-host)  ← 一个连接一个   │
│  DriverRegistry → DriverAdapter                    │
│  SQLite / PostgreSQL / MySQL / Redis / Kafka       │
└──────────────────────────────────────────────────┘
```

---

## 为什么这样分层（三条来自剖析的硬结论）

### 1. 为什么驱动在子进程，而不是主进程里

DBeaver 给**每个驱动一个独立 `URLClassLoader`**
（`registry/.../DriverClassLoader.java`，全文 79 行），解决的是
「两个驱动依赖同一个库的不同版本，在同一 JVM 里必然打架」。

**Node 没有 ClassLoader，`require` 缓存是全局的，同一进程内无法并存两个版本。**
所以照抄类加载器隔离是不可能的，唯一正确的做法是**进程隔离**。

代价与收益：多一层 RPC 开销，换来某个驱动的原生崩溃 / 内存泄漏**只影响它自己那个进程**。

### 2. 为什么能力声明只有一套，而不是三套

DBeaver 的能力探测是「接口布尔方法 + 描述符声明 + 运行时探测」三机制并存
（剖析报告 `03-metadata-dialect.md` 问题 5），那是十余年的历史累积。

本项目只用**一套**：`DriverCapabilities`，由 adapter 在 `connect()` 时给出。
它可以是静态写死的，也可以是连上后探测的结果——但**出口只有一个**。

### 3. 为什么 `SqlDialect` 不给任何隐藏默认值

这是剖析里最值得抄的一条教训。DBeaver 的 `getOffsetLimitQueryPart` 全仓只有 2 处命中：
接口声明（`SQLDialect.java#L332`）和唯一一份默认实现
（`AbstractSQLDialect.java#L643-L645`，内容 `LIMIT %d OFFSET %d`）。
**MySQL 和 PostgreSQL 都没有覆盖它**——「默认值」实际承担了「多数方言的契约」，
而契约藏在默认实现里、没有文档、改默认值会静默影响所有方言。

所以本项目的 `SqlDialect` 每个方法都必须显式实现，宁可多写几行，
也不要一个会静默传播的默认。

---

## 不该照搬的（以及我们改成了什么）

| DBeaver 的做法 | 为什么不能照搬 | 本项目的做法 |
|---|---|---|
| 每驱动一个 `ClassLoader` | Node 没有 ClassLoader，`require` 缓存全局 | **进程隔离**：一个连接一个子进程 |
| LightGrid 自绘 Canvas 表格 | 自研动机是 SWT Table **给不了**多级列头/固定列，不是"慢" | **DOM 虚拟滚动**，保留浏览器原生无障碍与选区 |
| Eclipse Job + 泵事件循环 | SWT 单 UI 线程模型特有 | 渲染进程纯异步；主进程不做同步 DB 操作 |
| 365 个插件的扩展点体系 | 间接层成本巨大，过早抽象是这类项目最常见死法 | 起步就是 `Map<dialectId, factory>` |
| `cacheStructure(STRUCT_ALL)` 全量读 | 打开 ER 图会一次拉完所有元数据 | 懒加载契约：`listChildren` 只允许返回**直接子节点** |

---

## 目录

```
src/
  core/            契约层（无 I/O、无 UI）—— 所有并行工作的唯一事实源
    model.ts         ObjectRef / TableDescription / DriverCapabilities
    dialect.ts       SqlDialect / ConnectionConfig（不含密码）
    driver.ts        DriverAdapter / RPC 协议帧
    registry.ts      方言注册表
    api.ts           渲染进程 API 面 + IPC 通道 + NodeId 编解码
    resultset.ts     结果集契约：游标 / 分页 / 单元格值 / 大值截断
  drivers/
    index.ts         ★ 驱动清单唯一出口（新增方言只有这一处要改）
    sqlite/          SQLite 适配器（node:sqlite，零原生依赖）
    postgresql/      PostgreSQL 适配器（pg + ssh2，含 SSL / SSH 隧道）
    mysql/           MySQL / MariaDB 适配器（mysql2）
    redis/           Redis 只读浏览（ioredis）
    kafka/           Kafka 只读浏览（kafkajs）
  driver-host/     驱动宿主进程（纯 Node，禁止 import electron）
  backend/         application contract、transport facade 与 wire codec
  main/
    application/   连接、查询、写入、元数据、比较、导入、导出应用服务
    transport/     Electron IPC adapter
    index.ts       Electron 主进程组合根
  preload/         白名单桥（48 个方法）
  renderer/
    tree.ts         虚拟化懒加载元数据树
    grid.ts         结果集网格：虚拟滚动 + 按页取数
    main.ts         接线：树 / 网格 / SQL 执行条
scripts/
  build-driver-host.mjs  单独打包宿主（vite build API）
  make-fixture.mjs       造测试夹具（故意含无主键表与 sqlite_ 内部表）
  acceptance.mjs         在 Electron 内置 Node 下跑验收
  run-in-electron.mjs    在 Electron 环境跑脚本的包装器
tests/
  e2e.mjs                 43 条：元数据 / 连接 / 协议
  e2e-resultset.mjs       76 条：查询 / 分页 / 游标 / 编辑判定
  probe-entry.ts          探针入口（用真实注册表，避免"替答案写好"的假阳性）
```

---

## 用户文档

面向使用者的说明在 `docs/` 下：

| 文档 | 内容 |
|---|---|
| [连接管理](docs/user-guide/connections.md) | 新建/编辑/断开/删除连接，密码怎么存，SSL 与 SSH 隧道 |
| [SQL 工作台](docs/user-guide/sql-workbench.md) | 多语句、参数绑定、执行计划、取消、结果形态、草稿 |
| [导入与导出](docs/user-guide/import-export.md) | 四种导出格式、CSV 导入、失败回滚、非快照语义 |
| [元数据、ER 图与结构比较](docs/user-guide/metadata-and-er.md) | 表结构、ER 关系、结构/数据比较 |
| [MySQL 管理与诊断](docs/user-guide/mysql-management.md) | 分区、索引、会话、事件、用户权限、对象搜索、字段血缘、对象源码、新建库 |
| [数据库支持矩阵](docs/support/database-matrix.md) | 每个数据库支持什么、不支持什么，及对应验证条目 |
| [Backend contract 与 transport 边界](docs/architecture/backend-contract.md) | application services、Electron/HTTP capability、wire 与 driver-host handshake |

---

## 安装（普通用户）

从 [Releases](https://github.com/SophiaData/dbstudio/releases) 下载对应平台的安装包：

| 平台 | 文件 |
|---|---|
| macOS (Apple Silicon / arm64) | `dbstudio-<版本>-mac-arm64.dmg`（或 `.zip`） |
| Windows (x64) | `dbstudio-<版本>-win-x64.exe` |
| Linux (x64) | `dbstudio-<版本>-linux-x64.AppImage` |

> macOS **只提供 Apple Silicon 版本**，不提供 Intel（x64）安装包。

> ⚠️ **macOS 首次打开会被 Gatekeeper 拦**：当前版本未做代码签名与公证
> （需要苹果开发者账号，$99/年）。两个绕过办法：
> - 右键点 app → 「打开」→ 再点「打开」
> - 或执行 `xattr -dr com.apple.quarantine /Applications/dbstudio.app`

## 从源码运行（开发者）

```bash
pnpm install
pnpm legacy:dev     # legacy Electron 开发模式
```

### 自己打包安装包

```bash
pnpm legacy:build:app        # legacy Electron 当前平台
pnpm legacy:build:app:mac    # 或 legacy:build:app:linux / legacy:build:app:win
```

产物在 `release/`。

**打包有一个必须注意的点**：驱动宿主是 `child_process.spawn` 拉起的独立脚本，
而 `app.asar` 内的文件**无法被执行**。所以 `electron-builder.config.mjs` 里必须有：

```js
asarUnpack: ['out/driver-host/**', 'node_modules/**']
```

漏了这行，应用能启动、界面正常，但**连不上任何数据库**——症状很有迷惑性。
`node_modules` 也必须解包：驱动宿主从 `app.asar.unpacked` 执行时，
Node 的模块查找不会跨回 `app.asar` 去加载 `pg` / `ssh2`。
`src/main/DriverHostHandle.ts` 的路径候选列表里预留了
`app.asar.unpacked/out/driver-host/index.js`，与此配置对应。

---

## 验证

```bash
pnpm install
pnpm legacy:verify # legacy 全链验证（清单见 scripts/verify-manifest.mjs）
```

legacy 验证步骤的**唯一真相**是 `scripts/verify-manifest.mjs`。`pnpm legacy:verify` 与各 `verify:*` 分组使用这份清单；默认 `pnpm verify` 的原生步骤见本文开头。

按分组跑：

```bash
pnpm verify:node       # 纯 Node（不需要显示器）
pnpm verify:gui        # 需要真实 Electron 窗口（Linux 上需 xvfb）
pnpm verify:external   # 需要外部服务：PG / SSL / SSH
pnpm verify:ci         # 强制要求外部服务就绪（缺环境即判失败）
```

性能基线（已进 `verify:node`，因含百万行用例耗时较长；也可单独跑）：

```bash
pnpm run test:bench-resultset   # 首屏 / 分页 p95 / 深分页
pnpm run test:bench-transfer    # 导出吞吐与峰值内存线性度
pnpm run test:bench-metadata    # 元数据懒加载纪律
```

实测（2026-11-02，Apple Silicon 本机，SQLite）：

| 项目 | 100 万行实测 |
|---|---|
| 首屏（前 100 行） | ~3ms |
| 分页 p95 | ~19ms |
| 深分页（offset≈100 万） | ~21ms |
| 导出耗时 | ~56s（17.8k 行/秒） |
| 导出峰值内存 | 34MB（10 万行）→ 43MB（100 万行），行数 ×10 内存只 ×1.3 |
| 展开 51 张表的库 | `describeTable` 调用 **0** 次（懒加载生效） |

导出 100 万行要 ~56s，慢在 SQLite 的分页读取（每批 `LIMIT/OFFSET` 重执行并跳过
offset 行），见下文「一个已知代价」。这些数字是**基线**：门槛设得宽松，用来发现
数量级退化（比如某次改动让首屏从 3ms 变 2s），不是卡在几毫秒上。

| 分组 | 包含 |
|---|---|
| `node` | 类型检查、源码架构护栏、build 后 bundle 边界、API surface golden、backend contract、HTTP transport、driver-host handshake/version、夹具；元数据、结果集、编辑、持久化、增删改、DDL 与结构化 DDL 预览、连接恢复、驱动宿主连续启动与退出压力、PostgreSQL 主键解析、SQLite 取消、参数化 SQL、SQL 脚本切分与源码位置、SQL 库、语句执行契约、SQLite 执行计划 RPC、CSV 导入解析/预览契约与导入任务事务（SQLite；PG 分支可选）、导入驱动安全/RPC 超时竞态/PG 事务状态同步（模拟 pg Client，非真 PG）、导入终态结果文案分类（纯函数）、ER 关系与布局契约；清单一致性、执行器子进程、发布门禁与打包冒烟脚本回归；Electron 运行时、SDK 包外安装 |
| `gui` | 布局、后台模式、查询和元数据交互、SQL 编辑器、SQL 参数面板与 SQLite 取消状态、SQLite 执行计划与断线恢复、SSL/SSH 表单、SQL 库、多标签上下文、导出完整性、CSV 导入、事务与网格生命周期、真实窗口关闭/退出、连接断开/删除/更新保护、SQL 事务联动、工作台结果形态卡片、多语句脚本顺序执行与错误中断、SQL 草稿按连接恢复、ER 图关系/选表/布局隔离/SVG 导出 |
| `external` | 真实 PostgreSQL、PostgreSQL JSON 执行计划 RPC/GUI、查询取消、SSL/TLS 和 SSH 隧道；真实 MySQL（连接、元数据、参数、比较、DDL、写入、导出、CSV 导入、TLS，可选 SSH）；其中执行计划 GUI 需要显示器（Linux 使用 xvfb）；实际数量与运行环境记录在验收报告中 |

`node` 组的 `test:import-validation` 覆盖 CSV 解析与纯逻辑预览契约；`test:import-task` 始终覆盖 ImportManager 契约和真实 SQLite，设置 `DBSTUDIO_PG_URL` 后才追加 PostgreSQL 成功/回滚分支，未设置时会明确打印 `SKIP`。`test:import-result-messages` 是**纯函数**回归（不启 Electron、不连数据库），锁的是导入终态文案的措辞安全：提交结果未知、宿主被终止、回滚失败三类都不得谎称"已回滚"。`test:gui-import` 属于 `gui` 组，不会被 `verify:node` 执行。

注意：`test:import-task` 本身属于 `node` 组，验证器只对外部组的子测试 `SKIP` 做严格判定，
因此 `--require-external` **不会**自动把该步骤内嵌的 PostgreSQL `SKIP` 变成失败。
需要 PostgreSQL 导入证据时，必须显式设置 `DBSTUDIO_PG_URL` 并确认测试输出实际执行了
PostgreSQL 断言；只看 node 步骤为绿色不足以证明 PG 分支已运行。

**模拟 PG 的安全测试与真 PG 的区别**：`test:import-driver-safety`、`test:import-rpc-safety`、
`test:import-pg-transaction-state` 三条都在 `node` 组，用的是真实实现（vite 内存打包后求值）
配上**替身**——前两条与第三条分别用假 `pg` Client / 可控的假驱动宿主子进程 / 逐条记录 SQL 的假 `pg` Client，
覆盖的是影响行数与静默丢行、CRLF、错误脱敏、RPC 超时后的宿主隔离与在途拒绝、commit 结果未知、
事务控制语句与内部状态同步这些**契约**。它们不连服务器、不读凭据，
因此**通过不等于真 PG 已验证**；真 PG 的导入成功与失败回滚证据只有一条来源：
设置 `DBSTUDIO_PG_URL` 后运行 `test:import-task`，并确认输出里 PostgreSQL 分支没有打印 `SKIP`。

`external` 组在本地缺环境时**跳过**并明确打印缺哪个变量（退出码仍是 0）；
测试若打印 `BLOCKED_BY_SETUP`，表示连接或其它必要前置条件没有建立，验证器会将该步骤判为失败，避免把本地负例断言误认为功能通过。
CI 的外部步骤通过 `--require-external` 严格执行，缺环境或子测试报告 `SKIP`
均会失败。汇总分别列出选中、实际执行、通过、跳过和失败的步骤数。

`test:postgresql-metadata` 会在真实 PG 上创建随机 run 后缀 schema、表、索引与触发器，结束后保留不删除，必须指向一次性专用实例：除 `DBSTUDIO_PG_URL` 外还需设置 `DBSTUDIO_PG_DEDICATED=1`。已设置 URL 但缺该变量时测试以退出码 1 拒绝运行且不建立任何连接；未设置 URL 时明确跳过。`verify:external` / `verify:ci` 的外部服务就绪判定包含这两个变量。

```bash
node scripts/verify.mjs --only test:verify-manifest
node scripts/verify.mjs external --only test:postgres --require-external
```

`--only` 不会自动运行 build/fixture；调用方须先准备产物和服务。
错误分组（如 `node --only test:postgres`）、未知参数或空选择会非零退出。

本轮 Task D 定向验收已覆盖预览 API、固定样例与错误、latest-wins、`requiredOnInsert`/identity/generated 实时校验、原生 CSV 选择器、开始按钮禁用、task 跟踪和向导恢复：GUI 导入测试 165 通过 / 0 失败（fresh run `run-2026-10-30T17-36-31`），纯逻辑导入表单回归 28 通过 / 0 失败；5 个 node 测试登记合计 95 通过 / 0 失败，语法及 package/manifest diff-check 通过。独立后端回归报告为 203 PASS / 0 FAIL / 1 真 PG SKIP，日志见 `verify-task-d-backend-20261030T0127-EW31uq/REPORT.md`。这些是定向证据，不代表完整 `verify:node` / `verify:gui` 或整个项目已完成。

实现仍使用主进程 `readFile` 读取完整 CSV，再生成有界预览；这保证 renderer 只收到有限样例，但不等于流式读取，也不证明内存与文件大小无关。流式文件读取、超大 CSV 内存基准、真实 PostgreSQL 导入成功/回滚和完整项目验证仍列为后续工作。

关闭窗口、退出应用，以及断开、删除、更新连接前，会处理相关标签的未应用编辑和连接事务。
取消或事务处理失败会保留连接；等待确认不会因超时而自动放行。连接成功关闭或更新后，
旧结果标签会失效，须重新打开，防止旧主键和旧查询被用于替换后的数据库。

历史 Electron 发布流程按 `verify → 构建和打包应用冒烟 → 汇总门禁 → 单个发布任务` 执行。
手动分支构建只生成验证产物；tag 必须匹配版本。发布前核对同一 workflow attempt、
commit、version 的 macOS arm64/x64、Windows x64 和 Linux x64 产物，先上传 draft，
核对全部附件大小及摘要后才公开。打包可执行文件冒烟不等于安装器安装成功，
也不代表签名或公证已验证。当前验收证据见
[M0 验收报告](docs/superpowers/plans/2026-10-24-m0-acceptance-report.md)。

**历史 Electron 验收状态：**门禁代码与 25 条负例已通过，本机 mac/arm64 的打包产物冒烟已通过；
**远端三平台构建、安装器安装与签名/公证尚未验证**，因此尚未宣布 Beta 发布就绪。

单独跑：

```bash
pnpm legacy:dev         # legacy 开发模式（会先构建驱动宿主）
pnpm legacy:test        # legacy 元数据 e2e
pnpm test:resultset     # 结果集 e2e
pnpm test:electron      # Electron 内置 Node 验收
pnpm test:gui           # GUI 冒烟
pnpm test:gui:headless  # GUI 冒烟（隐藏窗口与 Dock）
pnpm verify:headless    # 完整验证；GUI 段全程隐藏窗口
```

定向回归脚本：`pnpm test:mysql-column-metadata-contract`、`pnpm test:mysql-legacy-repair`、`pnpm test:artifact-stream-errors`、`pnpm test:artifact-write-atomicity`、`pnpm test:store-write-atomicity`、`pnpm test:audit-legacy-regressions`、`pnpm test:audit-sdk-regressions`、`pnpm test:audit-sql-format`。MySQL 两条使用内存 fake 连接，不连真实 MySQL；artifact 与 store 原子写脚本在 Windows 上包含真实持柄 rename 用例。

`DBSTUDIO_TEST_HIDDEN=1` 在 macOS 上会让测试用 Electron 窗口 `show: false`，
同时切成 accessory 激活策略并隐藏 Dock。Playwright 仍操作真实 DOM、preload、
IPC 并生成截图，只是不把窗口带到桌面。Linux 已经在 Xvfb 虚拟桌面中运行，
因此保持窗口可见，避免 Chromium 隐藏窗口时截图等待合成结果超时。单独跑任意
`test:gui-*` 时也可显式设置该变量。

---

## 结果集：为什么必须分页而不是一次拉完

这是剖析报告「陷阱 5」的正面实现，值得单独说清楚。

DBeaver 单进程内直接持有 `ResultSet`，滚动条以**行**为单位、上限是「已加载行数 + 1」
（`LightGrid.java#L1057` / `#L2581-L2589`），所以它从不需要知道总数。

Electron 里照抄会翻车：数据库在驱动宿主进程、主进程居中转发、渲染进程只负责画。
一次性把 100 万行经 IPC 搬过去会序列化爆内存，而那 99% 用户根本看不到。

所以本项目的取数模型是：

```
runQuery(sql)                    → 只取第一页，返回 cursorId
  ↓ 网格滚动到可视区
fetchResultPage(cursor, offset)  → 按偏移量随机取那一页
  ↓ 用户切换查询
closeCursor(cursor)              → 立刻释放
```

网格侧配套三条约束（`src/renderer/grid.ts`）：
- **页缓存**：只缓存用户看过的页，页大小 100
- **在途去重**：同一页飞行中不重复发请求
- **耗尽标记**：`hasMore === false` 后停止请求

`hasMore` 是**推断**而非 `COUNT(*)`（本页拉满即认为可能还有），
因为大表上 COUNT 是全表扫描——这也是 DBeaver 的做法。

### 一个已知代价（不回避）

SQLite 的分页实现是 `SELECT * FROM (原始SQL) LIMIT ? OFFSET ?`，
**深翻页时数据库要跳过 offset 行**，越往后越慢。30 万行实测：
offset 0 → 0.09ms，10000 → 0.13ms，100000 → 0.78ms，299000 → 3.21ms。
代价已写进 `src/drivers/sqlite/results.ts` 注释；要根治需要键集分页（keyset pagination），
而它要求知道排序键，属于下一阶段。

---

## 在线编辑：为什么用主键值而不是行号

初版契约把 `RowUpdate.rowIndex`（结果集下标）当作行标识，**这是错的**：

1. **拼不出 WHERE** —— UPDATE 需要 `WHERE pk = ?`，下标不存在于数据库里
2. **下标会漂移** —— 用户重排序/重查/并发插入后，第 5 行早已不是那行，
   改数据会**静默改错行**，这比报错严重得多
3. 这正是 DBeaver 要求 `DBDRowIdentifier` 的原因：要的是"能唯一定位一行的列值"

所以改成 `keyValues`（主键值）+ `changes`（新值）。

### 事务语义

```
applyEdits → BEGIN IMMEDIATE，写入但不提交
  ↓
commitTransaction → 落库
或 rollbackTransaction → 撤销
```

- **缺唯一键直接拒绝**（消息含 DBeaver 原话 "No unique key defined"）
- **值一律参数化**（`?` 占位），表名列名走 `quoteIdentifier`
- **任一行失败不自动回滚**，把逐行 error 返回让上层决定
- `disconnect` 时若事务未提交 → 自动回滚，不留半提交状态

注入防护已验证到"反证"级别：把同一 payload 直接拼进 SQL 会改掉 3 行，
而走参数化 `affected=0` —— 证明挡住它的是参数化本身，不是"碰巧没匹配"。

---

## SSL：PostgreSQL TLS policy 必须显式且诚实

PostgreSQL 的 `sslmode` 只接受不会静默改成另一种传输安全级别的选项：

| 模式 | 语义 | 证书链 | 主机名 | plaintext fallback |
|---|---|---|---|---|
| `disable` | 明文连接 | 不验证 | 不验证 | 不适用 |
| `require` | 要求 TLS 加密 | **不验证** | **不验证** | **禁止** |
| `verify-ca` | 要求 TLS 加密 | 验证（使用 `sslrootcert`） | 不验证 | **禁止** |
| `verify-full` | 要求 TLS 加密 | 验证（使用 `sslrootcert`） | 验证连接主机名 | **禁止** |

`allow` / `prefer` 可能在服务端不支持 TLS 时回退到明文。原生驱动不接受这两个
模式：UI schema 不展示，绕过 UI 传入时返回 `unsupported`，不会把安全意图悄悄降级。
PostgreSQL 默认值也改为 `require`，避免“未配置”变成隐含的 plaintext fallback。

PostgreSQL 的 `sslrootcert` 是显式 trust boundary：选择 `verify-ca` / `verify-full` 时必须提供可读的
PEM CA 文件，且禁用系统内置根证书，避免一个不相关的系统/公共 CA 让连接被误认为由该
文件验证。`require` 若同时传入 `sslrootcert` 会明确拒绝，因为它不验证证书，不能把
这种配置伪装成已验证连接。没有提供 `sslrootcert` 的 verify 模式也会在建立网络连接前
明确失败，而不会退回系统根或不验证模式。

MySQL / MariaDB 的 `sslrootcert` 目前由锁定的 `mysql` crate 通过 `native-tls` 加入默认
根证书集合；该 API 没有提供 PostgreSQL connector 同等的 `disable_built_in_roots` 控制。
因此 MySQL 的自定义 CA 与系统 roots 是 union，不能宣称自定义 CA 会隔离系统 trust store；
这项差异是当前明确的支持边界。

取消查询**复用同一套 SSL policy**：它要另开一条连接发取消请求；若那条连接忘了带 SSL，
会被 `pg_hba` 拒绝，表现为“取消按钮点了没反应”。

## SSH 隧道：主机指纹不做 TOFU

跳板机后面的自建库只能经 SSH 到达。实现放在 Rust native driver
（`crates/dbstudio-drivers/src/tunnel.rs`），隧道生命周期与数据库连接一致；
TLS policy 会在隧道建立前完成校验，断开或重连时重新建立隧道。

安全上的关键选择是**首次连接不静默信任**：

1. 没有预置 `sshHostKeySha256` 时，连接被拒绝，错误里带实际
   `SHA256:...` 指纹（与 `ssh-keygen -lf` 同格式）；
2. 新连接界面会弹出独立确认框展示 SSH 主机、端口与实际指纹，用户确认后
   写回 `sshHostKeySha256` 并自动重试；已保存指纹不一致时同时展示期望值与
   实际值，并明确警告“可能是中间人攻击，或跳板机重装过”；
3. 私钥只读文件路径，私钥口令/SSH 登录口令/数据库口令分别存放，
   不会拼成一个字符串，也不会进入 `connections-v2.json` 或 OS SecretStore 以外的应用文件。

`testConnection` 会建立真实连接后关闭，并返回成功/失败与耗时；失败信息经过 native core 的安全映射。
SSH 主机指纹缺失或不匹配、TLS/CA 校验失败和凭据问题都会 fail closed，不会伪装成连通。

native SSH forwarding 由 `crates/dbstudio-drivers/src/tunnel.rs` 负责；它使用有界缓冲、反压和
half-close，避免慢速对端导致无界内存增长。

## 持久化：配置与凭据分两条通道

```
connections-v2.json ← 配置（id/name/dialect/options），无任何密码
OS SecretStore     ← 凭据，由系统凭据库管理，不写入应用自管文件
```

- 原生 Tauri/Rust 使用 OS SecretStore，不使用 Electron `safeStorage` 或应用自管加密文件回退
- 系统不支持安全存储或写入失败时，连接标记为 `memory-only`，只保留在当前进程，不能成为重启可见配置
- 删除/更新旧凭据清理失败时保留 `cleanup-pending` marker，UI 明确显示警告，后续可重试
- **原子写**（临时文件 + rename），避免写一半断电；临时文件权限为 `0600`
- **坏文件不删**，原文件保持保留，拒绝不安全的符号链接、非普通文件或超大 JSON
- **载入不等于连接**：启动只载配置，不挨个连库（否则启动慢且可能弹一堆错误）

---

## 升级与兼容

换版本时最怕的是"新版本读不懂旧配置 → 直接覆盖，用户的连接和密码全没了"。
这里的策略是**不猜、不覆盖**：

- **同版本配置**：正常加载。
- **未知版本**（来自更旧或更新的版本）、**结构损坏**、**JSON 坏**：拒绝加载并保留原文件，
  不删除、不覆盖，避免用户配置丢失。
- **不安全的文件边界**：符号链接、非普通文件、超大 JSON 或未知字段会被拒绝，原文件保持保留。
- **配置与密码分通道**：旧 Electron 配置只读迁移非机密字段；旧 `secrets.json` 只检查存在性，
  不读取或尝试解密。旧凭据必须重新录入；新凭据使用 OS SecretStore。
- **memory-only 连接**：安全存储写入失败时当前进程仍可使用，但不会写入 `connections-v2.json`，
  应用重启后不会恢复。

打包产物的冒烟测试还会验证一条更贴近用户的路径：**启动 → 建连接 → 查询 → 编辑连接名 →
退出 → 重新启动 → 连接配置（含改名）恢复**。（`test:upgrade-compat` 在 Node 层覆盖上述
存储语义；`scripts/smoke-packaged-app.mjs` 在真实打包产物上覆盖重启恢复。）

---


## 一次架构违规的修复（记录在案）

第三阶段后曾发现 **`out/main/index.js` 内含完整 SQLite 实现**（`DatabaseSync` + 9 处 `PRAGMA`，产物 102KB）：
主进程为了取方言清单 `import '../drivers'`，顺着 `registerBuiltinDrivers → adapter.ts → node:sqlite`
把实现打进了主进程 bundle，**"驱动崩了不拖垮主进程"这个承诺当场失效**。

修法是**把方言元数据与实现分离**：

```
src/drivers/dialect-metadata.ts   ← 只 import 各驱动的 info.ts（纯数据）
                                   主进程 / 渲染进程 / 测试都安全
src/drivers/index.ts              ← 带实现，只给驱动宿主进程用
```

结果：主进程产物 **102KB → 56KB**，`DatabaseSync`/`PRAGMA`/`require("node:sqlite")` 归零。

**教训**：`DialectInfo` 本来就是纯数据，不该牵着实现走。
新增方言时两处都要加一行——这点重复正是隔离的代价，合并了隔离就悄悄没了。

---

## 功能清单

### 已具备

| 能力 | 说明 |
|---|---|
| **多方言** | SQL 数据源：SQLite（`node:sqlite`，零依赖）+ **PostgreSQL**（`pg`）+ **MySQL / MariaDB**（`mysql2`）；**只浏览数据源**：Redis（`ioredis`）、Kafka（`kafkajs`）——支持测试连接与树浏览，SQL 方法一律返回 `unsupported_method` |
| **结构与数据比较** | 两个已连接数据源之间比表结构（表/视图/例程，按 schema+表名对齐，输出确定性 diff 与同步 SQL）；两张表按主键或指定唯一列比数据（分批读取、长值取全文、给出 INSERT/UPDATE/DELETE 计数）；**删除类语句只生成不执行**，面板没有“执行”按钮 |
| 连接管理 | 配置落盘、密码经 OS 钥匙串加密；**连接颜色标记**（7 色，红=生产/绿=本地）；**连接分组**（真父节点，可重命名/删除，删组不删连接） |
| 元数据浏览 | 虚拟化懒加载树；搜索过滤（明确标注「仅搜索已展开节点」）；右键刷新/复制/连接断开/查看 ER 图 |
| **SQL 编辑器** | 语法高亮（textarea+pre 叠加，零依赖）、**自动补全**（关键字+表名列名）、**格式化**（Shift+Alt+F）、**多语句顺序执行与行号错误定位**（Ctrl+Enter 当前 / Ctrl+Shift+Enter 全部）、**参数面板与参数绑定**（SQLite `?`/`:name`、PostgreSQL `$1`/`$2`、MySQL/MariaDB `?`；参数值不拼接进 SQL）、**执行中状态与取消按钮**（PostgreSQL / MySQL 真取消；SQLite 明确提示同步查询不可中断并锁住重复提交）、**方言级执行计划**（SQLite `EXPLAIN QUERY PLAN` / PostgreSQL `EXPLAIN (FORMAT JSON)` / MySQL `EXPLAIN`；失败清除旧计划，断线后可重连再执行）、**按连接草稿自动持久化** |
| **数据写入与 SQL 工作台** | 表格视图与自由 SQL 工作台均支持 UPDATE / INSERT / DELETE / DDL；工作台区分三种执行形态（结果集展示网格、影响行数展示卡片、DDL 变更摘要）；写操作自动纳入连接级事务，同连接多标签与工具栏自动同步 |
| **SQL 历史与收藏** | 成功/失败执行自动入历史（最近 500 条），支持搜索、载入或重跑；收藏独立持久化、可命名/重命名/删除，清空历史不会误删收藏 |
| 结果集 | 游标分页 + 虚拟滚动；点列头排序（重新查询）；列宽拖拽/双击自适应；**排序与列宽持久化**（按表记忆） |
| **多结果标签页** | 每标签独立网格（各自游标/排序/列宽/脏数据），关闭即释放游标 |
| **事务归属** | 事务是**连接级**的：同连接的所有标签共享一份事务状态（增删改后互相同步），不同连接互相隔离；关闭标签 / 关闭应用前会明确询问「提交 / 回滚 / 取消」及影响范围 |
| 数据编辑 | UPDATE / INSERT / DELETE（参数化、按主键定位、显式事务、删除二次确认） |
| 数据查看 | 复制单元格/整行；截断值查看全文；统计行数 |
| **数据筛选** | 列名+操作符+值，拼 WHERE 重新查询（不在页缓存上过滤） |
| **导出** | CSV / JSON / INSERT 语句 / Markdown（导出已加载行，明确标注范围）+ 导出全部（带进度与 5 万行上限） |
| **DDL** | 建表（列编辑器/类型白名单/主键/自增/默认值）、删表、建视图、删视图、重命名表 |
| **ER 图** | SVG 手绘；真实外键关系线（含复合外键与跨 schema）；按表名/schema 筛选、选择子集、布局按连接与 schema 集合持久化、SVG 导出；单次最多绘制 100 张表 |
| **查询取消** | PostgreSQL（`pg_cancel_backend`）与 MySQL/MariaDB（`KILL QUERY`）支持真取消；**SQLite 如实不支持**（同步 API 无法中断） |
| **SSL/TLS** | PostgreSQL 的 libpq sslmode + CA 校验；MySQL/MariaDB 支持 disable / require / verify-ca / verify-full；证书校验失败不会静默降级 |
| **SSH 隧道** | PostgreSQL 与 MySQL/MariaDB 支持跳板机连接：私钥/口令认证、SHA256 主机指纹确认（不做 TOFU）、目标地址覆盖 |

### 还没做（与 DBeaver 的差距）

| 缺口 | 影响 |
|---|---|
| 只有 3 个 SQL 方言 | DBeaver 支持 100+；但**加驱动零架构改动**（驱动宿主进程隔离，只需增加适配器与契约测试）。Redis / Kafka 目前只做浏览，不是 SQL 工作台 |
| **导出完整性与一致性仍有边界** | 流式导出已支持任务进度、取消、原子落盘和长字段截断拒绝；当前仍是 `LIMIT/OFFSET` 的 live-paged 语义，不保证时间点快照，BOM/编码选项与深分页性能仍待补全 |
| **CSV 导入** | 已支持表节点右键导入、原生 CSV 文件选择器、分隔符/NULL 配置、主进程 `previewImport` 有界样例与错误定位、目标列映射、`requiredOnInsert`（含 identity/generated）实时校验、开始按钮禁用、参数化批量导入、取消与失败回滚、终态 task 跟踪及向导恢复；当前 `readFile` 仍将完整文件读入主进程内存，流式读取与超大 CSV 内存基准待补全；真 PostgreSQL 导入证据和完整项目验证清单仍待执行 |
| **结构编辑不完整** | 已支持建表、删表、建/删视图和重命名表；结构化 DDL 预览、ALTER 列/索引/约束/触发器编辑仍待补全 |
| SQL 方言覆盖仍有限 | DBeaver 支持 100+；当前 SQL 方言为 SQLite、PostgreSQL、MySQL/MariaDB，驱动宿主隔离和 SDK 已具备扩展边界，但仍需逐方言实现与验证。Redis / Kafka 是只浏览接入，未提供值查看、写入与消费 |
| SQLite 查询不可取消 | 同步 API 的硬限制 |

---

## 新增一个方言

1. 在 `src/drivers/<name>/` 实现 `DriverAdapter` 与 `SqlDialect`
2. 导出 `create<Name>Adapter: DriverFactory` 与 `<NAME>_INFO: DialectInfo`
3. 在 `src/drivers/index.ts` 里 `registry.register(...)` 一行

注册完，UI 的方言下拉框、宿主进程的加载、测试的遍历用例**自动全部生效**——
这是「驱动清单只有一个出口」这条规则带来的直接好处。

`DialectInfo` 里必须带 `quoting`（引号规则），因为主进程要用它拼
`SELECT * FROM <quoted table>`。这条规则是**纯数据**，主进程不需要认识任何具体驱动——
否则每加一个方言就要在主进程里加一条 import，进程隔离就开始漏。

---
