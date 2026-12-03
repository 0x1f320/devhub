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
    env: { ...process.env, DEVHUB_DEVICE_ID: 'smoke-device', DEVHUB_CAPACITY: '1', DEVHUB_WORKER_TOKEN: workerToken, DEVHUB_HOST_URL: url },
    stdio: 'inherit',
  })
  workerExited = once(worker, 'close')
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../src/mcp.ts', import.meta.url))],
    env: { DEVHUB_HOST_URL: url, DEVHUB_CLIENT_TOKEN: clientToken },
  }))
  const { tools } = await client.listTools()
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['get_job', 'list_devices', 'run_job', 'wait_job'])

  const deadline = Date.now() + 30_000
  while (true) {
    const { devices } = await call('list_devices')
    assert.ok(Array.isArray(devices))
    if (devices.some(device => device.id === 'smoke-device' && device.os === os && device.available === 1)) break
    assert.equal(worker.exitCode, null, 'Worker stopped before registering. Check that Playwright Chromium is installed.')
    assert.ok(Date.now() < deadline, 'Timed out waiting for a registered worker')
    await sleep(100)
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
  console.log('Chromium smoke check passed: discovery, job routing, title checks and failure artifacts.')
} finally {
  worker?.kill()
  await workerExited
  await client.close()
  if (host.listening) await new Promise<void>((resolve) => host.close(() => resolve()))
  await rm(dir, { recursive: true, force: true })
}
