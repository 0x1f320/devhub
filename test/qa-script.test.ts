import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { runScriptScenario, scriptScenarioSchema } from '../src/qa-script.ts'

async function workspace(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'devhub scripts-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

const scenario = { kind: 'verification-script', id: 'check', script: 'check.mjs' } as const

test('registered verifier reports exit code and caps stdout + stderr while draining output', async t => {
  const dir = await workspace(t)
  await writeFile(join(dir, scenario.script), [
    "import { writeSync } from 'node:fs'",
    "writeSync(1, 'ready')",
    "writeSync(2, 'problem'.repeat(100000))",
    'process.exitCode = 7',
  ].join('\n'))
  const { result, passed, error } = await runScriptScenario({ ...scenario, maxOutputBytes: 64 }, dir)
  assert.equal(passed, false)
  assert.match(error ?? '', /code 7/)
  assert.equal(result.exitCode, 7)
  assert.equal(result.signal, null)
  assert.equal(result.timedOut, false)
  assert.equal(result.outputTruncated, true)
  assert.equal(Buffer.byteLength(result.stdout + result.stderr), 64)
})

test('verifier deadline releases the slot when the script keeps running', { timeout: 15_000 }, async t => {
  const dir = await workspace(t)
  await writeFile(join(dir, scenario.script), 'setInterval(() => {}, 60_000)')
  const { result, passed } = await runScriptScenario({ ...scenario, timeoutMs: 500 }, dir)
  assert.equal(passed, false)
  assert.equal(result.timedOut, true)
  assert.ok(result.durationMs >= 450 && result.durationMs < 10_000)
})

test('native shell runs the registered file by path with its directory as cwd', {
  skip: process.platform !== 'darwin' && process.platform !== 'win32',
}, async t => {
  const dir = await workspace(t)
  const windows = process.platform === 'win32'
  const script = windows ? 'registered check.ps1' : 'registered check.sh'
  await writeFile(join(dir, 'expected.txt'), 'passed')
  await writeFile(join(dir, script), windows
    ? "Get-Content -Raw -LiteralPath './expected.txt'\nexit 0\n"
    : "cat './expected.txt'\n")
  // This assertion checks file and working-directory semantics, including a cold PowerShell start.
  const { result, passed, error } = await runScriptScenario({ ...scenario, script, timeoutMs: 60_000 }, dir)
  assert.equal(passed, true, error ?? result.stderr)
  assert.equal(result.stdout.trim(), 'passed')
  assert.equal(result.exitCode, 0)
  assert.equal(result.timedOut, false)
})

test('missing scripts produce a structured failure and registry schema rejects command overrides', async t => {
  const dir = await workspace(t)
  assert.equal(scriptScenarioSchema.safeParse({ ...scenario, args: ['--eval', '1'] }).success, false)
  assert.equal(scriptScenarioSchema.safeParse({ ...scenario, maxOutputBytes: 10 ** 9 }).success, false)
  const outcome = await runScriptScenario(scenario, dir)
  assert.equal(outcome.passed, false)
  assert.equal(outcome.result.exitCode, null)
  assert.equal(outcome.result.timedOut, false)
})
