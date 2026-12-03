import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { z } from 'zod'
import { createHost } from '../src/host.ts'

const os = process.platform
assert.ok(os === 'darwin' || os === 'win32', 'Run the smoke check on macOS or Windows.')
const dir = await mkdtemp(join(tmpdir(), 'devhub-smoke-'))
const clientToken = randomUUID()
const workerToken = randomUUID()
const host = createHost({ db: join(dir, 'jobs.sqlite'), artifacts: join(dir, 'artifacts'), clientToken, workerToken })
const client = new Client({ name: 'devhub-smoke', version: '0.1.0' })
let worker: ChildProcess | undefined
let workerExited: Promise<unknown> | undefined

async function call(name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args })
  assert.ok(!result.isError, JSON.stringify(result.content))
  return z.record(z.string(), z.unknown()).parse(result.structuredContent)
}

try {
  host.listen(0, '127.0.0.1')
  await once(host, 'listening')
  const address = host.address()
  assert.ok(address && typeof address === 'object')
  const url = `http://127.0.0.1:${address.port}`
  const workerPath = fileURLToPath(new URL('../src/worker.ts', import.meta.url))
  worker = spawn(process.execPath, [workerPath], {
    env: {
      ...process.env, DEVHUB_DEVICE_ID: 'smoke-device', DEVHUB_CAPACITY: '1',
      DEVHUB_WORKER_TOKEN: workerToken, DEVHUB_HOST_URL: url,
      DEVHUB_SCENARIO_REGISTRY: fileURLToPath(new URL('../examples/qa/registry.json', import.meta.url)),
    },
    stdio: 'inherit',
  })
  workerExited = once(worker, 'close')
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../src/mcp.ts', import.meta.url))],
    env: { DEVHUB_HOST_URL: url, DEVHUB_CLIENT_TOKEN: clientToken },
  }))
  const { tools } = await client.listTools()
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['get_job', 'list_devices', 'run_job', 'run_scenario', 'wait_job'])

  const deadline = Date.now() + 30_000
  let hasDesktop: boolean
  while (true) {
    const { devices } = await call('list_devices')
    assert.ok(Array.isArray(devices))
    const device = devices.find(device => device.id === 'smoke-device' && device.os === os && device.available === 1)
    if (device) {
      const ids = z.array(z.object({ id: z.string() })).parse(device.scenarios).map(s => s.id).sort()
      assert.deepEqual(ids, ['desktop-counter', 'save-form', 'time-form', 'verify-fixture'])
      hasDesktop = z.boolean().parse(device.desktopSessionAvailable)
      break
    }
    assert.equal(worker.exitCode, null, 'Worker stopped before registering. Check that Playwright Chromium is installed.')
    assert.ok(Date.now() < deadline, 'Timed out waiting for a registered worker')
    await sleep(100)
  }

  // A discovered ID is the only caller-controlled selection on the worker.
  const override = { os, scenarioId: 'verify-fixture', script: 'another-file.mjs' }
  const rejected = await client.callTool({ name: 'run_scenario', arguments: override })
  assert.equal(rejected.isError, true, 'MCP must reject caller-supplied script overrides')
  const headers = { Authorization: `Bearer ${clientToken}`, 'Content-Type': 'application/json' }
  for (const fields of [{ script: 'other.sh' }, { steps: [] }, { targetPid: 1 }, { env: {} }]) {
    const response: Response = await fetch(url + '/jobs', {
      method: 'POST', headers, body: JSON.stringify({ os, scenarioId: 'verify-fixture', ...fields }),
    })
    assert.equal(response.status, 400)
  }

  for (const expectedStatus of ['passed', 'failed'] as const) {
    const job = await call('run_job', expectedStatus === 'passed' ? { os } : { os, expectedTitle: 'Unexpected title' })
    assert.equal(typeof job.id, 'string')
    const result = await call('wait_job', { jobId: job.id, timeoutMs: 30_000 })
    assert.equal(result.status, expectedStatus, JSON.stringify(result))
    assert.equal(result.deviceId, 'smoke-device')
    assert.deepEqual(await call('get_job', { jobId: job.id }), result)
    if (expectedStatus === 'passed') continue

    assert.deepEqual(result.artifacts, ['screenshot.png', 'trace.zip'])
    for (const [name, signature] of [['screenshot.png', '89504e47'], ['trace.zip', '504b0304']]) {
      const response = await fetch(`${url}/jobs/${job.id}/artifacts/${name}`, {
        headers: { Authorization: `Bearer ${clientToken}` },
      })
      assert.equal(response.status, 200)
      const data = Buffer.from(await response.arrayBuffer())
      assert.equal(data.subarray(0, 4).toString('hex'), signature)
    }
  }
  async function runScenario(scenarioId: string) {
    const job = await call('run_scenario', { os, scenarioId })
    const finished = await call('wait_job', { jobId: job.id, timeoutMs: 30_000 })
    assert.equal(finished.status, 'passed', JSON.stringify(finished))
    assert.equal(finished.scenarioId, scenarioId)
    assert.equal(finished.deviceId, 'smoke-device')
    assert.deepEqual(await call('get_job', { jobId: job.id }), finished)
    return z.record(z.string(), z.unknown()).parse(finished.result)
  }

  const e2e = await runScenario('save-form')
  assert.equal(e2e.stepsCompleted, 3)
  const perf = await runScenario('time-form')
  const samples = z.array(z.number().positive()).length(3).parse(perf.samplesMs)
  assert.equal(perf.medianMs, samples.toSorted((a, b) => a - b)[1])
  const script = await runScenario('verify-fixture')
  assert.equal(script.exitCode, 0)
  assert.equal(script.timedOut, false)
  assert.equal(script.outputTruncated, false)
  assert.equal(String(script.stdout).trim(), 'Verified profile form controls.')

  if (hasDesktop) {
    const desktop = await runScenario('desktop-counter')
    assert.equal(desktop.count, 2)
    console.log('Desktop smoke passed: the owned window observed both button clicks.')
  } else {
    const job = await call('run_scenario', { os, scenarioId: 'desktop-counter' })
    const waiting = await call('wait_job', { jobId: job.id, timeoutMs: 1000 })
    assert.equal(waiting.status, 'queued', JSON.stringify(waiting))
    console.log('No interactive desktop session. Verified that the desktop scenario stays queued.')
  }
  console.log('Smoke passed: discovery, legacy title checks and artifacts, browser interactions, repeated timings and fixed script results.')
} finally {
  worker?.kill()
  await workerExited
  await client.close()
  if (host.listening) await new Promise<void>((resolve) => host.close(() => resolve()))
  await rm(dir, { recursive: true, force: true })
}
