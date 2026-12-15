# Native desktop CI

新增 native-verify workflow 验证 Tauri＋Vue＋Rust 入口，可由 main push、pull request、手动或其他 workflow 调用。它不发布应用、不需要仓库密码或签名密钥，既有 verify workflow 保留旧版参照，release workflow 复用本流程构建原生候选包。desktop/WebView/production-build 检查保留完整门禁；pull request 通过 reusable-workflow input 使用 `macos-15-intel`，避开当前容量受限的 macOS arm64 runner pool；main push、手动 full native 和 release 默认使用 `macos-15` arm64。release workflow 仍显式在 `macos-15` 上构建 `aarch64-apple-darwin` 候选包，因此 arm64 产物目标不变；PR 的无目标 production smoke 在 Intel runner 上构建 x86_64。标准 runner 不增加 Larger Runner 费用。

| Job | 实际门禁 | 不覆盖的范围 |
| --- | --- | --- |
| macOS desktop（PR: macOS 15 Intel；main/manual/release: macOS 15 arm64） | Rust stable、Node 24、pnpm 11 frozen install；架构边界；portable workspace 单元/集成测试；MySQL acceptance host 契约按 `--list` 匹配数校验实际执行数；带显式 Vue test controller 与 Rust test-hooks 的 Tauri debug 构建；真正 WebView invoke/SQLite smoke；全新 production 前端与无 hooks 的 release smoke 二进制 | PR smoke 验证 x86_64；release candidate 的 arm64 DMG 仍由 release workflow 在 `macos-15` 上构建；所有路径均不覆盖应用签名、公证、安装包发布、生产 OS keyring 交互 |
| Ubuntu 24.04 databases | Docker 专用随机凭据 PostgreSQL/MySQL，随后 Redis TLS/Kafka TLS SASL，最后 SQL verify-full/固定指纹 SSH 与独立取消 | 未配置的模式不计通过；MySQL SSH+verify-full 是显式 unsupported 限制断言 |

macOS smoke 构建只在对应前端步骤设置 `VITE_DBSTUDIO_TEST_HOOKS=1`，再执行：

```sh
pnpm exec tauri build --debug --features test-hooks --no-bundle --ci
pnpm test:native-desktop
pnpm build --no-bundle
```

测试二进制位于 `target/debug/dbstudio-desktop`。生产 wrapper 为前端创建全新输出目录、强制关闭测试环境标志并拒绝 test-hooks，最后要求 `target/release/dbstudio-desktop` 可执行。生产二进制只检查产物，不启动它访问真实用户目录或系统 keyring。CI smoke 使用测试注入的临时 SecretStore，不把测试凭据存入系统 keyring。

test-hooks 二进制在没有 `DBSTUDIO_NATIVE_SMOKE_ROOT` 时于 `tauri::generate_context!()` 之前以退出码 2 拒绝启动，setup 只绑定 fixture 目录与内存 SecretStore，不回退到生产 app-data 目录或系统 keyring。

macOS job 的 MySQL acceptance host 契约测试由 `scripts/native-host-test-gate.mjs`（`pnpm test:native-host`）执行：先 `cargo test ... -- --list` 统计 `mysql_host_` 匹配数，再运行测试并要求 passed 与匹配数一致、failed 与 ignored 为 0、至少 100 项，且输出包含 `mysql_acceptance::tests::mysql_host_`。cargo 退出码 0 不构成执行证据；`node --test scripts/native-host-test-gate.test.mjs` 用合成输出覆盖零匹配、忽略、失败与计数不一致的假绿。该命令的 filter 是 cargo 位置参数子串匹配，模块路径片段（如 `mysql_host::`）会零匹配。

发布范围仅为 macOS arm64 DMG 和 Windows x64 EXE。Linux 桌面编译作业已从当前质量门移除；Ubuntu 专用数据库作业只安装原生驱动和 Docker 夹具所需依赖，不构建 Linux 桌面或安装包。清单聚合也只要求 macOS、Windows 两个候选目标。下文保留范围收敛前的 CI 故障与修复记录，便于追溯。

数据库 job 不安装 JavaScript backend 依赖，Node 只编排专用 Docker fixture，数据库协议由 Rust 测试执行。先运行 `cargo test --locked -p dbstudio-drivers --tests --no-run`，随后：

```sh
node scripts/native-database-fixture.mjs
node scripts/native-secure-fixture.mjs
node scripts/native-sql-secure-fixture.mjs
```

完整验收按顺序执行这三个脚本，以限制同时运行的数据库数量。该 job 设置 `CARGO_BUILD_JOBS=2` 和 `RUST_TEST_THREADS=1`；Cargo 编译提高到两路，fixture 脚本仍保持数据库测试串行。

`native-database-fixture.mjs` 只有在 Cargo 输出中核实 `postgresql_native_factory_lifecycle` 和 `mysql_native_factory_lifecycle` 均已执行，且唯一一条汇总为 2 passed、0 failed、0 ignored 后，才上报 `network_live` 通过。

同一 MySQL 夹具还会执行 11 个管理与诊断测试套件（分区、索引、会话、事件、用户权限、对象源码、搜索、血缘、脚本执行）。缺少 `PARTITION_TEST_*` 时，测试可能向 stderr 打印「跳过」后直接返回；Cargo 仍把它计为 passed。夹具用 `--nocapture` 收集 stdout 和 stderr，除了要求退出码为 0、出现 `test ... ok` 和无失败或忽略的成功汇总，也会拒绝任何一路曾出现过「跳过」的运行，即使该行已不在诊断末尾。`--prepare-only` 和零匹配结果都不能代替真实验收。fixture 自行生成随机凭据和短期测试证书，只停止并保留经过本次运行 label/不可变 ID 校验的容器；workflow 不执行容器删除、磁盘清理或日志导出。

私有 fixture 文件、证书、环境文件、完整 backups 目录和 container inspect/log 内容不上传为 CI artifact。失败通过命令退出码使对应 job 失败，不能因为没有上传诊断而把失败标记为成功。生产 OS keyring、真实外部账号及远程部署另行验收，不能从该 workflow 的 synthetic fixture 结果推导。

本地可先运行不依赖 keyring 的架构检查与 Vue 类型检查：

```sh
pnpm test:native-architecture
pnpm typecheck:desktop
```

Live secure fixtures are fail-closed outside GitHub Actions (`GITHUB_ACTIONS=true`); local invocation may use `--prepare-only` to inspect synthetic private templates without Docker or Cargo. This prevents a developer shell from accidentally creating containers or claiming native evidence.
`native-verify` uploads `native-secure-status-<run>-<attempt>` with only a public status summary. The summary records the commit, workflow run/attempt and each fixture as `passed`, `failed`, `blocked`, or `not-run`; private certificates, credentials, environment files, container IDs/logs and backup directories are never uploaded. Redis/Kafka live Cargo invocations include `cargo test --locked` and the private fixture report records the exact argument vector.

The SQL fixture's SSH image build is a prerequisite. If Docker rejects that build, the public summary records `blocked` with `reason: SSH_IMAGE_BUILD_FAILED` and `testsRun: false`; it is not reported as a driver pass.

### macOS candidate boundary

`.github/workflows/macos-installed-candidate.yml` accepts only a successful `native-release-candidates` run, downloads its exact `verified-native-candidates-<run>-<attempt>` artifact, verifies source/version/SHA-256 identity, then on `macos-15` mounts the arm64 DMG read-only, copies the `.app` into a new temporary directory, and checks bundle completeness and the arm64 executable. Its artifact is static installation evidence only: first launch, signing, notarization, keyring behavior and interactive GUI acceptance remain `not-run` until a human performs platform acceptance.

## 首轮 tag CI 记录

2026-11-06 推送的 `v0.8.0` 固定引用迁移提交 `30ea604b04bbcb5bc09bb9441be78141b90f0e1e`；[首次候选包运行](https://github.com/SophiaData/dbstudio/actions/runs/42221460748)中，macOS 原生 WebView/生产构建和 Linux 单测/桌面编译均通过。真实 PostgreSQL/MySQL 与 Redis TLS/Kafka TLS SASL 已通过；SQL TLS/SSH 四个用例中三个通过，MySQL 的错误主机名可达性对照失败，因而安装包构建被门禁阻止。

该对照保留 `localhost` 原主机名和完整证书拒绝断言。锁定的 MySQL 客户端默认 TCP 路径在第一个 DNS 地址连接失败时提前返回；IPv6 优先的 runner 无法回退到夹具发布的 IPv4 地址。修复须覆盖正常建连和独立取消通道，保留 TLS 的原始主机名，不用放宽校验、跳过用例或覆盖已有 tag 来取得通过。后续验证以新的提交及对应运行 SHA 为准。

MySQL 修复保持原始 `ip_or_hostname`、端口、TLS 配置和超时，通过库的 bind-address 路径逐地址族尝试；只有 TCP 连接建立失败或连接超时可进入下一地址族，TLS/认证/协议错误立即返回。正常连接和独立取消通道共用该 helper。修复后本地 88 项原生回归及四项真实 SQL TLS/SSH 均通过。原 tag 不移动，修复提交使用 `workflow_dispatch` 验证完整候选包流水线，清单中的 SHA 为实际构建提交。

[修复提交的候选包运行](https://github.com/SophiaData/dbstudio/actions/runs/42224817633)在 `8150129f3ee3b8ef3169cd628cedec3886cf599f` 上通过全部三个质量门，包含真正 Linux 上的四项 SQL TLS/SSH。Windows MSI/NSIS 和 macOS DMG 已构建、生成清单并上传；Linux DEB/AppImage 已构建，但收集器误入 Tauri 保留的 `.AppDir` 中间目录，因其中合法的应用链接而拒绝生成清单。

收集器按已有 `.app` 规则排除普通 `.AppDir` 内部内容，仅最终 DMG/AppImage/DEB/MSI/EXE 进入清单；目录入口或安装包自身的符号链接仍被拒绝，来源、完整版本、文件大小、SHA-256、缺平台和不覆盖检查保持有效。新增真实 AppDir 布局先复现旧故障，修复后 15 项门禁正反例通过。后续产物须在同一新提交及 workflow attempt 完整重建，不拼接不同运行的包。

[清单修复后的运行](https://github.com/SophiaData/dbstudio/actions/runs/42229035779)通过 macOS 和 Linux 质量门，但普通 MySQL 用例在首次建连失败。普通夹具原先用 Unix socket ping 判定健康，不能证明发布的 TCP 服务、测试用户和数据库已可用。健康检查改为 PostgreSQL/MySQL 均使用合成凭据在 `127.0.0.1` 执行 `SELECT 1`；凭据只在容器环境传递。MySQL plain TCP CLI 还需 `--get-server-public-key` 完成 caching_sha2 认证。修复后本地两个真实 SQL 生命周期用例通过，容器继续按归属检查停止保留。

[认证 TCP 健康检查后的运行](https://github.com/SophiaData/dbstudio/actions/runs/42230837380)在 `6cdde384acbfcbce1773dc6324e01f49a6bae081` 上通过全部三个质量门。Linux 清单仍失败：除 AppDir 外，Tauri DEB 打包还保留深层图标安装树，旧递归收集器触发八层深度限制。真实 DEB 目录回归先复现该错误后，收集器改为只读取 bundle 根及目标已知输出目录（`dmg`、`msi`、`nsis`、`deb`、`appimage`）的直接普通文件，不递归任何中间安装树。Windows 和 macOS 日志中的实际输出路径已与此规则核对。17 项门禁正反例通过，包含深目录、临时树伪包、安装包链接、来源与哈希篡改；独立复核通过。
