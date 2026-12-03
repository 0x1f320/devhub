import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { browserScenarioSchema, runBrowserScenario, type BrowserScenario } from '../src/qa-browser.ts'

const scenario = {
  id: 'save-name',
  kind: 'chromium-e2e',
  file: 'app.html',
  steps: [
    { action: 'fill', target: 'name', value: 'Ada' },
    { action: 'click', target: 'save' },
    { action: 'assertText', target: 'status', text: 'Saved (Ada)' },
  ],
} satisfies BrowserScenario

test('browser registration accepts fixed steps and bounds repeat count', () => {
  assert.ok(browserScenarioSchema.safeParse(scenario).success)
  for (const change of [
    { script: 'return 1' },
    { steps: [{ action: 'evaluate', code: 'return 1' }] },
    { steps: [] },
    { kind: 'chromium-performance', repetitions: 11 },
  ]) {
    assert.equal(browserScenarioSchema.safeParse({ ...scenario, ...change }).success, false)
  }
})

test('Chromium exercises the registered fixture, reports failures and measures repeated isolated runs', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'devhub-browser-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, scenario.file), `<!doctype html>
    <input data-testid="name"><button data-testid="save">Save</button><p data-testid="status"></p>
    <script>
      document.querySelector('button').onclick = () => {
        if (localStorage.getItem('saved')) return
        localStorage.setItem('saved', 'true')
        const name = document.querySelector('input').value
        setTimeout(() => document.querySelector('p').textContent = 'Saved (' + name + ')', 50)
      }
    </script>`)

  const e2e = await runBrowserScenario(scenario, dir)
  assert.equal(e2e.passed, true, JSON.stringify(e2e))
  assert.equal(e2e.result.stepsCompleted, 3)

  const perf = await runBrowserScenario({ ...scenario, kind: 'chromium-performance', repetitions: 3 }, dir)
  assert.equal(perf.passed, true, JSON.stringify(perf))
  const samples = perf.result.samplesMs
  assert.ok(Array.isArray(samples) && samples.length === 3)
  assert.ok(samples.every(value => Number.isFinite(value) && value > 0))
  const sorted = samples.toSorted((a, b) => a - b)
  assert.deepEqual([perf.result.minMs, perf.result.medianMs, perf.result.maxMs], sorted)

  const failed = await runBrowserScenario({
    ...scenario,
    steps: [{ action: 'assertText', target: 'status', text: 'wrong' }],
  }, dir)
  assert.equal(failed.passed, false)
  assert.match(failed.error ?? '', /Step 1 \(assertText on status\) failed/)
})

test('preview registrations require one target and exact HTTP(S) origins', () => {
  const { file, ...steps } = scenario
  const url = 'http://localhost:4000/form'
  const preview = { ...steps, url, allowedOrigins: ['http://localhost:4000'] }
  assert.ok(browserScenarioSchema.safeParse(preview).success)
  for (const change of [
    { file }, { url: 'file:///form' }, { url: 'http://user@localhost:4000/form' },
    { allowedOrigins: [] }, { allowedOrigins: ['http://localhost'] },
    { allowedOrigins: ['http://*.localhost:4000'] }, { allowedOrigins: [url] },
    { allowedOrigins: ['<local>'] },
  ]) {
    assert.equal(browserScenarioSchema.safeParse({ ...preview, ...change }).success, false)
  }
})
