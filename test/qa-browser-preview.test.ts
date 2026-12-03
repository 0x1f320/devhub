import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { createHost } from '../src/host.ts'

async function listen(t: TestContext, server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise<void>(resolve => {
    server.close(() => resolve())
    server.closeAllConnections()
  }))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return 'http://127.0.0.1:' + address.port
}

test('worker runs registered URL jobs with redirects, app assets and a form', {
  skip: !['darwin', 'win32'].includes(process.platform),
}, async t => {
  let deniedHits = 0
  const denied = await listen(t, createServer((_req, res) => {
    deniedHits++
    res.end()
  }))
  const assets = await listen(t, createServer((req, res) => {
    if (req.url === '/style.css') {
      res.writeHead(200, { 'Content-Type': 'text/css' }).end('button {display:block!important}')
    } else if (req.url === '/app.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript' }).end("document.querySelector('button').disabled = false")
    } else {
      res.writeHead(404).end()
    }
  }))
  const submissions: string[] = []
  const startingCookies: (string | undefined)[] = []
  const app = await listen(t, createServer(async (req, res) => {
    switch (req.url) {
      case '/start':
        startingCookies.push(req.headers.cookie)
        return res.writeHead(302, { Location: '/form' }).end()
      case '/form': return res.writeHead(200, { 'Content-Type': 'text/html' }).end(`
        <link rel="stylesheet" href="${assets}/style.css">
        <img src="/leave">
        <form method="post" action="/save"><input name="name" data-testid="name">
        <button disabled style="display:none" data-testid="save">Save</button></form>
        <script src="${assets}/app.js"></script>`)
      case '/save': {
        let body = ''
        for await (const chunk of req) body += chunk
        submissions.push(body)
        return res.writeHead(303, { Location: '/saved', 'Set-Cookie': 'saved=1' }).end()
      }
      case '/saved': return res.writeHead(200, { 'Content-Type': 'text/html' })
        .end(req.headers.cookie === 'saved=1' ? '<p data-testid="status">Saved</p>' : 'Cookie missing')
      case '/leave': return res.writeHead(302, { Location: '/hop' }).end()
      case '/hop': return res.writeHead(302, { Location: denied + '/outside' }).end()
      default: return res.writeHead(404).end()
    }
  }))
  const base = {
    url: app + '/start', allowedOrigins: [app, assets],
    steps: [
      { action: 'fill', target: 'name', value: 'Ada' },
      { action: 'click', target: 'save' },
      { action: 'assertText', target: 'status', text: 'Saved' },
    ],
  }
  const scenarios = [
    { ...base, id: 'form', kind: 'chromium-e2e' },
    { ...base, id: 'measure', kind: 'chromium-performance', repetitions: 2 },
    { ...base, id: 'leave', kind: 'chromium-e2e', url: app + '/leave' },
  ]
  const dir = await mkdtemp(join(tmpdir(), 'devhub-preview-'))
  const registry = join(dir, 'registry.json')
  await writeFile(registry, JSON.stringify({ scenarios }))
  const clientToken = randomUUID()
  const workerToken = randomUUID()
  const host = await listen(t, createHost({
    db: join(dir, 'test.sqlite'), artifacts: dir, clientToken, workerToken,
  }))
  const worker = spawn(process.execPath, [fileURLToPath(new URL('../src/worker.ts', import.meta.url))], {
    env: { ...process.env, DEVHUB_DEVICE_ID: 'preview-test', DEVHUB_HOST_URL: host,
      DEVHUB_WORKER_TOKEN: workerToken, DEVHUB_SCENARIO_REGISTRY: registry },
    stdio: 'ignore',
  })
  const exited = once(worker, 'close')
  t.after(async () => {
    worker.kill()
    await exited
    await rm(dir, { recursive: true, force: true })
  })
  const headers = { Authorization: 'Bearer ' + clientToken, 'Content-Type': 'application/json' }
  const deadline = Date.now() + 90_000
  async function poll() {
    assert.ok(Date.now() < deadline, 'Timed out waiting for worker')
    assert.equal(worker.exitCode, null, 'Worker exited')
    await delay(100)
  }
  const devices = async () => (await fetch(host + '/devices', { headers })).json()
  let registered = await devices()
  while (!registered.length) {
    await poll()
    registered = await devices()
  }
  const descriptors = scenarios.map(({ id, kind }) => ({ id, kind })).sort((a, b) => a.id.localeCompare(b.id))
  assert.deepEqual(registered[0].scenarios, descriptors)
  const submit = (params: object) => fetch(host + '/jobs', {
    method: 'POST', headers, body: JSON.stringify({ os: process.platform, ...params }),
  })
  for (const override of [{ url: denied }, { allowedOrigins: [denied] }]) {
    assert.equal((await submit({ scenarioId: 'form', ...override })).status, 400)
  }
  for (const { id: scenarioId } of scenarios) {
    const submitted = await submit({ scenarioId })
    assert.equal(submitted.status, 201)
    let job = await submitted.json()
    while (['queued', 'running'].includes(job.status)) {
      await poll()
      job = await (await fetch(host + '/jobs/' + job.id, { headers })).json()
    }
    if (scenarioId === 'leave') {
      assert.equal(job.status, 'failed')
      assert.equal(job.error, 'Preview navigation failed')
      continue
    }
    assert.equal(job.status, 'passed', JSON.stringify(job))
    if (scenarioId === 'form') {
      assert.equal(job.result.stepsCompleted, 3)
      assert.ok(job.result.durationMs > 0)
    } else {
      const { samplesMs, minMs, maxMs, medianMs } = job.result
      assert.equal(samplesMs.length, 2)
      assert.ok(samplesMs.every((ms: number) => Number.isFinite(ms) && ms > 0))
      assert.deepEqual([minMs, maxMs], samplesMs.toSorted((a: number, b: number) => a - b))
      assert.equal(medianMs, (minMs + maxMs) / 2)
    }
  }
  assert.deepEqual(submissions, Array(3).fill('name=Ada'))
  assert.deepEqual(startingCookies, Array(3).fill(undefined))
  assert.equal(deniedHits, 0)
})
