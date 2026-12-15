import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { assertManagementTestsExecuted, assertNativeTestsExecuted, createCargoOutputCapture } from './native-test-output.mjs'

const names = ['postgresql_native_factory_lifecycle', 'mysql_native_factory_lifecycle']
const summary = (passed, ignored = 0) => `test result: ok. ${passed} passed; 0 failed; ${ignored} ignored; 0 measured; 0 filtered out; finished in 0.01s\n`
const lines = names.map((name) => `test ${name} ... ok\n`).join('')

test('requires both named database lifecycles and a two-test summary', () => {
  assertNativeTestsExecuted(`running 2 tests\n${lines}${summary(2)}`, names)
  assertNativeTestsExecuted(`${lines}${summary(2)}`.replaceAll('\n', '\r\n'), names)
})
test('rejects successful Cargo runs with zero or missing tests', () => {
  assert.throws(() => assertNativeTestsExecuted(summary(0), names))
  assert.throws(() => assertNativeTestsExecuted(`test ${names[0]} ... ok\n${summary(1)}`, names))
})
test('rejects ignored tests, duplicate names, unrelated tests and inconsistent summaries', () => {
  for (const output of [
    `${lines}${summary(2, 1)}`,
    `test ${names[0]} ... ok\ntest ${names[0]} ... ok\n${summary(2)}`,
    `${lines}test unrelated ... ok\n${summary(3)}`,
    `${lines}${summary(0)}`,
    `${lines}${summary(2)}${summary(2)}`,
    lines,
  ]) assert.throws(() => assertNativeTestsExecuted(output, names))
})
test('rejects a passing MySQL suite if a test reported a missing fixture on stderr', () => {
  const capture = createCargoOutputCapture()
  capture.append('stdout', `test index_ddl_adds_replaces_and_drops_real_indexes ... ok\n${summary(1)}`)
  const check = () => assertManagementTestsExecuted({ code: 0, ...capture.snapshot() })
  check()
  capture.append('stderr', '跳')
  capture.append('stderr', '过：未设置 PARTITION_TEST_HOST\n')
  capture.append('stderr', 'x'.repeat(65536))
  assert.throws(check, /MySQL 管理测试被跳过/)
})

test('the live fixture gates its passing state on captured test output', () => {
  const source = readFileSync(new URL('./native-database-fixture.mjs', import.meta.url), 'utf8')
  const reportPassed = source.indexOf("publicStatus('network_live', 'passed', 2)")
  assert.ok(reportPassed >= 0, 'network_live 必须上报两项测试通过')
  const beforeReport = source.slice(0, reportPassed)
  assert.match(beforeReport, /child\.stdout\.on\('data'/)
  assert.match(beforeReport, /child\.stderr\.on\('data'/)
  assert.match(beforeReport, /capture\.append\('stderr',\s*chunk\)/)
  assert.match(beforeReport, /assertNativeTestsExecuted\(\s*result\.output,\s*\[\s*'postgresql_native_factory_lifecycle',\s*'mysql_native_factory_lifecycle'\s*,?\s*\]\s*\)/)
  assert.match(source, /assertManagementTestsExecuted\(collected\)/)
  assert.match(source, /privateEvidence\('network_live\.raw\.log',[\s\S]*?throwIfCancelled\(\)/)
  assert.ok(source.indexOf('passed = true') > reportPassed, '夹具整体通过前必须上报 network_live 结果')
})

test('the live database fixture preserves cleanup on cancellation', () => {
  const source = readFileSync(new URL('./native-database-fixture.mjs', import.meta.url), 'utf8')
  assert.match(source, /process\.on\(signal, handler\)/)
  assert.match(source, /const managedChildren = new Set\(\)/)
  assert.match(source, /child\.kill\('SIGTERM'\)/)
  assert.match(source, /setTimeout\(\(\) => child\.kill\('SIGKILL'\), 5000\)/)
  assert.match(source, /if \(!cleanupStarted\) \{\s*for \(const child of managedChildren\) stopChild\(child\)/)
  assert.match(source, /if \(child\.stopping\) child\.kill\('SIGKILL'\)/)
  assert.doesNotMatch(source, /activeKill/)
  const cleanupStart = source.indexOf('cleanupStarted = true')
  const cleanupDocker = source.indexOf("await docker(\['ps'")
  assert.ok(cleanupStart >= 0 && cleanupStart < cleanupDocker, '清理阶段必须先阻止信号处理器杀掉清理子进程')
  assert.match(source, /Promise\.allSettled\(readiness\)/)
  assert.match(source, /for \(const \[signal, handler\] of signalHandlers\) process\.removeListener\(signal, handler\)/)
  assert.match(source, /cancelled: cancelSignal !== null/)
  assert.match(source, /report\.passed = report\.testsPassed && report\.cleanupPassed && !report\.cancelled/)
})
