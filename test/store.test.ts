import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { JobStore, type DeviceRegistration, type JobRequest } from '../src/store.ts'

const mac: DeviceRegistration = { id: 'mac', os: 'darwin', capacity: 2, fixtures: ['welcome'] }
const windows: DeviceRegistration = { ...mac, id: 'win', os: 'win32' }
const request: JobRequest = { os: 'darwin', fixture: 'welcome', expectedTitle: 'Welcome' }

test('claims matching work in order and enforces each device capacity', t => {
  const store = new JobStore(':memory:')
  t.after(() => store.close())
  store.registerDevice(mac)
  store.registerDevice(windows)
  const windowsJob = store.submit({ ...request, os: 'win32' })
  const macJobs = [store.submit(request), store.submit(request), store.submit(request)]

  assert.equal(store.claim(mac.id)?.id, macJobs[0]!.id)
  assert.equal(store.claim(mac.id)?.id, macJobs[1]!.id)
  assert.equal(store.claim(mac.id), null)
  assert.equal(store.claim(windows.id)?.id, windowsJob.id)
  assert.equal(store.listDevices().find(d => d.id === mac.id)?.available, 0)
  assert.throws(() => store.finish(windows.id, macJobs[0]!.id, { title: 'Welcome' }), /not assigned/)
  const done = store.finish(mac.id, macJobs[0]!.id, { title: 'Welcome' })
  assert.equal(done.status, 'passed')
  assert.deepEqual(store.finish(mac.id, done.id, { title: 'Welcome' }), done)
  assert.equal(store.claim(mac.id)?.id, macJobs[2]!.id)
  assert.equal(store.finish(mac.id, macJobs[1]!.id, { title: 'Another title' }).status, 'failed')
  assert.equal(store.finish(mac.id, macJobs[2]!.id, { error: 'Chromium unavailable' }).status, 'failed')
})

test('lost sessions preserve queued work and fence previous results', t => {
  const store = new JobStore(':memory:')
  t.after(() => store.close())
  store.registerDevice(mac)
  assert.throws(() => store.registerDevice(mac), /already connected/)
  const running = store.submit(request)
  const queued = store.submit(request)
  store.claim(mac.id)
  store.disconnectDevice(mac.id)
  assert.equal(store.getJob(running.id)?.status, 'unknown')
  assert.equal(store.getJob(queued.id)?.status, 'queued')
  assert.equal(store.listDevices()[0]?.available, 0)
  assert.throws(() => store.claim(mac.id), /offline/)
  assert.throws(() => store.finish(mac.id, running.id, { title: 'Welcome' }), /no longer running/)
  store.registerDevice({ ...mac, fixtures: ['other'] })
  assert.throws(() => store.submit(request), /No registered device/)
  assert.equal(store.claim(mac.id), null)
  store.registerDevice({ ...mac, id: 'second-mac' })
  assert.equal(store.claim('second-mac')?.id, queued.id)
})

test('restores queued jobs and completed results after a host restart without replaying running jobs', t => {
  const dir = mkdtempSync(join(tmpdir(), 'devhub-store-'))
  const path = join(dir, 'host.db')
  let store = new JobStore(path)
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  store.registerDevice(mac)
  const completed = store.submit(request)
  const interrupted = store.submit(request)
  store.claim(mac.id)
  store.claim(mac.id)
  store.finish(mac.id, completed.id, { title: 'Welcome' })
  const queued = store.submit(request)
  store.close()

  store = new JobStore(path)
  assert.equal(store.listDevices()[0]?.online, false)
  assert.equal(store.getJob(completed.id)?.status, 'passed')
  assert.equal(store.getJob(interrupted.id)?.status, 'unknown')
  store.registerDevice(mac)
  assert.equal(store.claim(mac.id)?.id, queued.id)
  assert.equal(store.claim(mac.id), null)
})
