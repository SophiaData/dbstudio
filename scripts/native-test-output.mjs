import assert from 'node:assert/strict'

// Keep each pipe's diagnostic tail, but remember skips for the entire run.
export function createCargoOutputCapture() {
  const tails = { stdout: '', stderr: '' }
  const marker = '跳过'
  let sawSkip = false
  return {
    append(stream, chunk) {
      const tail = tails[stream]
      if (!sawSkip) sawSkip = (tail.slice(1 - marker.length) + chunk).includes(marker)
      tails[stream] = (tail + chunk).slice(-65536)
    },
    snapshot() {
      return { output: tails.stdout, diagnostics: tails.stderr, sawSkip }
    }
  }
}

export function assertManagementTestsExecuted({ code, output, sawSkip }) {
  assert.equal(code, 0, 'MySQL 管理测试失败')
  assert.ok(/^test [A-Za-z0-9_:]+ \.\.\. ok$/m.test(output), 'MySQL 管理测试缺少成功用例')
  assert.ok(/^test result: ok\. \d+ passed; 0 failed; 0 ignored;/m.test(output), 'MySQL 管理测试缺少成功汇总')
  assert.equal(sawSkip, false, 'MySQL 管理测试被跳过')
}

// Cargo exits successfully when a filter matches zero tests. A live fixture gate
// requires both the expected named tests and the matching non-ignored summary.
export function assertNativeTestsExecuted(output, expectedNames) {
  assert.ok(expectedNames.length > 0 && new Set(expectedNames).size === expectedNames.length, 'Expected native tests must be unique and nonempty')
  const text = output.replace(/\u001b\[[0-9;]*m/g, '').replaceAll('\r\n', '\n')
  const executed = [...text.matchAll(/^test ([A-Za-z0-9_:]+) \.\.\. ok\s*$/gm)].map((match) => match[1])
  assert.deepEqual(executed.sort(), [...expectedNames].sort(), 'Expected native database tests were not all executed successfully')
  const summaries = [...text.matchAll(/^test result: ok\. (\d+) passed; (\d+) failed; (\d+) ignored;[^\n]*$/gm)]
  assert.equal(summaries.length, 1, 'Require exactly one native integration test summary')
  assert.deepEqual(summaries[0].slice(1, 4).map(Number), [expectedNames.length, 0, 0], 'Native database tests must execute without ignored or failed cases')
}
