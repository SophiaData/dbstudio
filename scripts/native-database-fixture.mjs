// Dedicated local database fixtures for native Rust tests. No application/Node backend.
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertNativeTestsExecuted } from './native-test-output.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
assert.ok(args.length === 0 || (args.length === 1 && args[0] === '--prepare-only'),
  '仅支持可选的 --prepare-only')
const prepareOnly = args[0] === '--prepare-only'
const runId = randomUUID().replaceAll('-', '').slice(0, 16)
const digest = (value) => createHash('sha256').update(value).digest('hex').slice(0, 16)
const runEvidence = Object.freeze({
  fixtureId: digest(runId),
  githubRun: digest(/^\d{1,32}$/.test(process.env.GITHUB_RUN_ID ?? '') ? process.env.GITHUB_RUN_ID : 'absent'),
  githubAttempt: digest(/^\d{1,32}$/.test(process.env.GITHUB_RUN_ATTEMPT ?? '') ? process.env.GITHUB_RUN_ATTEMPT : 'absent')
})
const evidence = join(process.env.RUNNER_TEMP ?? join(root, 'backups'), `native-database-${runId}`)
if (!prepareOnly && process.env.GITHUB_ACTIONS !== 'true') {
  console.error(JSON.stringify({ suite: 'native-database-fixture', status: 'blocked', count: 0, errorCode: 'CI_ONLY_LIVE_FIXTURE' }))
  process.exit(1)
}
if (prepareOnly) {
  console.log(JSON.stringify({ suite: 'native-database-fixture', status: 'prepared', count: 0, errorCode: null }))
  process.exit(0)
}
mkdirSync(evidence, { recursive: true, mode: 0o700 })
const privateEvidence = (name, content) => writeFileSync(join(evidence, name), content, { flag: 'wx', mode: 0o600 })
const dbPassword = () => randomBytes(32).toString('hex')
const fixtures = [
  { kind: 'pg', name: `dbstudio-native-pg-${runId}`, image: 'postgres:17', port: 5432,
    password: dbPassword(), user: 'fixture', database: 'fixture', created: false, attempted: false },
  { kind: 'mysql', name: `dbstudio-native-mysql-${runId}`, image: 'mysql:8.0', port: 3306,
    password: dbPassword(), rootPassword: dbPassword(), user: 'fixture', database: 'fixture', created: false, attempted: false },
]
function docker(args, timeout = 30000, environment = {}) {
  try { return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout,
    env: { ...process.env, ...environment } }).trim() }
  catch { throw new Error(`专用数据库夹具操作失败：${args[0]}`) }
}
const pause = (ms) => new Promise((done) => setTimeout(done, ms))
function publicStatus(suite, status, count, errorCode = null) {
  console.log(JSON.stringify({ suite, status, count, errorCode }))
}
function safeLiveDiagnostics(text, expectedNames) {
  const clean = text.replace(/\u001b\[[0-9;]*m/g, '').replaceAll('\r\n', '\n')
  const compilerCodes = [...new Set([...clean.matchAll(/^error(?:\[(E\d{4})\])?:/gm)]
    .map(match => match[1] ?? 'rust-or-cargo-error'))]
  const tests = expectedNames.map(name => ({ name,
    executed: clean.includes(`test ${name} ... ok`) }))
  return { compilerCodes, tests }
}
function runCargoCapture(args, env, timeoutMs) {
  return new Promise((done) => {
    const child = spawn('cargo', args, {
      cwd: root,
      env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let output = '', diagnostics = '', timedOut = false, settled = false, forceTimer
    const kill = (signal) => {
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal)
        else child.kill(signal)
      } catch (error) {
        if (error.code !== 'ESRCH') child.kill(signal)
      }
    }
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(forceTimer)
      done({ ...result, output, diagnostics, timedOut })
    }
    const timer = setTimeout(() => {
      timedOut = true
      kill('SIGTERM')
      forceTimer = setTimeout(() => kill('SIGKILL'), 5000)
    }, timeoutMs)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { output = (output + chunk).slice(-65536) })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => { diagnostics = (diagnostics + chunk).slice(-65536) })
    child.once('error', () => finish({ code: null, signal: null, launchFailed: true }))
    child.once('close', (code, signal) => finish({ code, signal, launchFailed: false }))
  })
}
async function requiredLiveTests(crate, test, expectedNames, env, timeoutMs, features = []) {
  // Bound each new suite including compilation. Capture private failure output rather
  // than forwarding a panic/connection diagnostic into public logs or artifacts.
  const started = Date.now()
  const collected = await runCargoCapture(['test', '--locked', '-p', crate, ...features, '--test', test,
    '--', '--ignored', '--test-threads=1'], env, timeoutMs)
  const buffer = collected.output
  let evidencePassed = false
  try { assertNativeTestsExecuted(buffer, expectedNames); evidencePassed = true } catch { /* Public state below retains the failure. */ }
  const passed = !collected.launchFailed && !collected.timedOut && collected.code === 0 && evidencePassed
  const summary = { suite: test, status: passed ? 'passed' : 'failed', exitCode: collected.code,
    signal: ['SIGTERM', 'SIGKILL', 'SIGABRT', 'SIGSEGV'].includes(collected.signal) ? collected.signal : null,
    failure: passed ? null : collected.launchFailed ? 'launch-failed' : collected.timedOut ? 'timeout' :
      collected.code !== 0 ? 'cargo-or-test-failed' : 'required-tests-not-executed',
    wallMs: Date.now() - started, ...safeLiveDiagnostics(`${collected.diagnostics}\n${buffer}`, expectedNames) }
  const publicDir = resolve(env.DBSTUDIO_PAGE_PERF_DIR ?? join(root, 'out', 'page-performance'))
  assert.equal(publicDir, resolve(root, 'out', 'page-performance'))
  mkdirSync(publicDir, { recursive: true })
  const publicSummary = { suite: test, status: passed ? 'passed' : 'failed', count: expectedNames.length,
    errorCode: passed ? null : summary.failure }
  privateEvidence(`${test}.raw.log`, `${collected.diagnostics}\n${buffer}`)
  writeFileSync(join(publicDir, `${test}.suite.json`), `${JSON.stringify(publicSummary, null, 2)}\n`, { flag: 'wx' })
  publicStatus(test, publicSummary.status, publicSummary.count, publicSummary.errorCode)
  assert.ok(passed, `${test} 失败；见公开 suite JSON 中的失败码与测试计数`)
}
async function ready(fixture) {
  const deadline = Date.now() + 120000
  while (Date.now() < deadline) {
    const status = docker(['inspect', '--format', '{{if .State.Health}}{{.State.Health.Status}}{{end}}', fixture.name])
    if (status === 'healthy') return
    if (status === 'unhealthy') throw new Error(`${fixture.kind} 专用数据库健康检查失败`)
    await pause(1000)
  }
  throw new Error(`${fixture.kind} 专用数据库未在时限内就绪`)
}
let passed = false
try {
  docker(['info', '--format', '{{.ServerVersion}}'])
  for (const fixture of fixtures) {
    const values = fixture.kind === 'pg'
      ? { POSTGRES_USER: fixture.user, POSTGRES_DB: fixture.database, POSTGRES_PASSWORD: fixture.password }
      : { MYSQL_USER: fixture.user, MYSQL_DATABASE: fixture.database, MYSQL_PASSWORD: fixture.password, MYSQL_ROOT_PASSWORD: fixture.rootPassword }
    // Init-only Unix sockets can answer ping before the published TCP service is ready.
    // Authenticate over TCP and run SQL; credentials stay in container environment, never argv.
    const health = fixture.kind === 'pg'
      ? 'PGPASSWORD="$POSTGRES_PASSWORD" psql --host=127.0.0.1 --username=fixture --dbname=fixture --no-password --tuples-only --no-align --command="SELECT 1"'
      : 'MYSQL_PWD="$MYSQL_PASSWORD" mysql --protocol=TCP --host=127.0.0.1 --user=fixture --database=fixture --ssl-mode=DISABLED --get-server-public-key --connect-timeout=2 --batch --skip-column-names --execute="SELECT 1"'
    fixture.attempted = true
    docker(['run', '--detach', '--name', fixture.name, '--label', `io.dbstudio.native-fixture=${runId}`,
      '--memory', fixture.kind === 'pg' ? '512m' : '1g', '--publish', `127.0.0.1::${fixture.port}`,
      ...Object.keys(values).flatMap(name => ['--env', name]), '--health-cmd', health, '--health-interval', '2s', '--health-timeout', '2s',
      '--health-start-period', '15s', '--health-retries', '50', fixture.image], 180000, values)
    fixture.created = true
    fixture.hostPort = docker(['inspect', '--format', `{{(index (index .NetworkSettings.Ports "${fixture.port}/tcp") 0).HostPort}}`, fixture.name])
    assert.match(fixture.hostPort, /^\d+$/)
  }
  await Promise.all(fixtures.map(ready))
  const env = { ...process.env }
  for (const fixture of fixtures) {
    const prefix = fixture.kind === 'pg' ? 'DBSTUDIO_NATIVE_PG' : 'DBSTUDIO_NATIVE_MYSQL'
    env[`${prefix}_PORT`] = fixture.hostPort
    env[`${prefix}_PASSWORD`] = fixture.password
  }
  const result = await runCargoCapture(
    ['test', '--locked', '-p', 'dbstudio-drivers', '--test', 'network_live', '--', '--ignored', '--test-threads=1'],
    env,
    20 * 60 * 1000
  )
  privateEvidence('network_live.raw.log', `${result.diagnostics}\n${result.output}`)
  if (result.code !== 0) publicStatus('network_live', 'failed', 0, 'cargo-or-test-failed')
  assert.equal(result.code, 0, '原生真实数据库验收失败')
  try {
    assertNativeTestsExecuted(result.output, ['postgresql_native_factory_lifecycle', 'mysql_native_factory_lifecycle'])
  } catch (error) {
    publicStatus('network_live', 'failed', 0, 'required-tests-not-executed')
    throw error
  }
  publicStatus('network_live', 'passed', 2)
  const pagePerformanceDir = resolve(process.env.DBSTUDIO_PAGE_PERF_DIR ?? join(root, 'out', 'page-performance'))
  assert.equal(pagePerformanceDir, resolve(root, 'out', 'page-performance'), '分页性能产物只能写入指定公开目录')
  const performanceEnv = { ...env, CARGO_BUILD_JOBS: '1', RUST_TEST_THREADS: '1',
    DBSTUDIO_PAGE_PERF_DIR: pagePerformanceDir, DBSTUDIO_PAGE_PERF_FIXTURE_ID: runId }
  await requiredLiveTests('dbstudio-drivers', 'pagination_performance_live',
    ['postgresql_pagination_performance_live', 'mysql_pagination_performance_live'], performanceEnv, 20 * 60 * 1000)
  // The same checked fixtures are still running. Missing/ignored COUNT tests fail the gate.
  await requiredLiveTests('dbstudio-core', 'count_cancel_live',
    ['postgresql_count_cancel_live', 'mysql_count_cancel_live'], env, 15 * 60 * 1000,
    ['--features', 'fixture-memory-secrets'])
  // MySQL 管理与诊断能力必须有真库证据：这些测试在缺少 PARTITION_TEST_* 时
  // 会显式跳过，cargo 退出码 0 不能作为"已执行"的证据，所以要逐名核对并
  // 要求 ignored 为 0。
  const mysqlFixture = fixtures.find((item) => item.kind === 'mysql')
  assert.ok(mysqlFixture?.hostPort, 'MySQL 夹具备用端口缺失')
  const managementEnv = {
    ...env,
    PARTITION_TEST_HOST: '127.0.0.1',
    PARTITION_TEST_PORT: mysqlFixture.hostPort,
    PARTITION_TEST_DATABASE: mysqlFixture.database,
    PARTITION_TEST_USER: mysqlFixture.user,
    PARTITION_TEST_PASSWORD: mysqlFixture.password
  }
  // 用户管理类测试要读 mysql.user 与 USER_PRIVILEGES，还要能建号授权；
  // 夹具默认只给库级权限，这里显式补上所需的全局权限。
  // 口令不走命令行：它会出现在进程列表里。用环境变量传入。
  docker(['exec', '--env', 'MYSQL_PWD', mysqlFixture.name,
    'mysql', '--user=root', '--protocol=TCP', '--host=127.0.0.1', '--execute',
    `GRANT SELECT ON mysql.* TO '${mysqlFixture.user}'@'%';
     GRANT CREATE USER, GRANT OPTION, RELOAD, PROCESS, SUPER, CREATE, DROP ON *.* TO '${mysqlFixture.user}'@'%';
     -- 创建事件与触发器需要 SUPER（测试库由 log_bin 控制），
     -- 新建库需要全局 CREATE。
     FLUSH PRIVILEGES;`], 60000, { MYSQL_PWD: mysqlFixture.rootPassword })
  const managementTests = [
    'events_users_live', 'index_admin_live', 'lineage_evidence_live', 'object_source_live',
    'partition_admin_live', 'partition_metadata_live', 'partition_tree_live',
    'script_execution_live', 'search_objects_live', 'session_admin_live', 'user_admin_live'
  ]
  for (const name of managementTests) {
    const collected = await runCargoCapture(
      ['test', '--locked', '-p', 'dbstudio-drivers', '--test', name, '--', '--nocapture', '--test-threads=1'],
      managementEnv,
      10 * 60 * 1000
    )
    const buffer = collected.output
    privateEvidence(`${name}.raw.log`, `${collected.diagnostics}\n${buffer}`)
    assert.equal(collected.code, 0, `MySQL 管理测试失败：${name}`)
    // 必须有真实执行：至少一条 "test ... ok"，且不得出现 ignored 计数。
    assert.match(buffer, /^test [A-Za-z0-9_:]+ \.\.\. ok$/m,
      `MySQL 管理测试未真正执行（可能因缺少环境变量被跳过）：${name}`)
    assert.match(buffer, /^test result: ok\. \d+ passed; 0 failed; 0 ignored;/m,
      `MySQL 管理测试存在跳过或失败：${name}`)
    // 跳过路径是在测试体内 eprintln 后 return，
    // 统计里仍然是 passed，所以必须另外排查跳过标记。
    assert.ok(!buffer.includes('\u8df3\u8fc7'),
      `MySQL 管理测试被跳过而不是真实执行：${name}`)
    publicStatus(name, 'passed', 1)
  }
  passed = true
} finally {
  const report = { runId, ...runEvidence, testsPassed: passed, cleanupPassed: true, passed: false, fixtures: [] }
  for (const fixture of fixtures.filter((item) => item.attempted)) {
    let stopped = false
    let found = false
    // A timed-out Docker CLI may already have created its container. Inspect every attempt.
    try {
      const id = docker(['ps', '--all', '--quiet', '--no-trunc', '--filter', `name=^/${fixture.name}$`,
        '--filter', `label=io.dbstudio.native-fixture=${runId}`])
      if (id) {
        assert.match(id, /^[a-f0-9]{64}$/)
        const label = docker(['inspect', '--format', '{{index .Config.Labels "io.dbstudio.native-fixture"}}', id])
        assert.equal(label, runId)
        found = true
        // Stop the immutable, verified ID; never a name that could be replaced after inspection.
        docker(['stop', '--time', '15', id], 30000)
        assert.equal(docker(['inspect', '--format', '{{.State.Running}}', id]), 'false')
      } else {
        assert.equal(fixture.created, false, 'a confirmed fixture must remain inspectable')
      }
      stopped = true
    } catch {
      report.cleanupPassed = false
      console.error(`Native fixture ${fixture.kind}: stop failed; dedicated container retained`)
    }
    report.fixtures.push({ kind: fixture.kind, image: fixture.image, container: fixture.name, found, stopped })
  }
  report.passed = report.testsPassed && report.cleanupPassed
  try {
    writeFileSync(join(evidence, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
  } catch {
    report.passed = false
    report.cleanupPassed = false
    process.exitCode = 1
    console.error('Native fixture report write failed; private evidence is incomplete')
  }
  if (!report.cleanupPassed) process.exitCode = 1
  // Keep the fixture report and stopped containers; user rules forbid deletion.
}
