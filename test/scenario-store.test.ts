import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { JobStore, type DeviceRegistration, type JobRequest } from '../src/store.ts'

const script = { id: 'verify', kind: 'verification-script' } as const
const perf = { id: 'measure', kind: 'chromium-performance' } as const
const desktop = { id: 'click', kind: 'desktop-ui' } as const
const e2e = { id: 'checkout', kind: 'chromium-e2e' } as const
const mac: DeviceRegistration = { id: 'mac', os: 'darwin', capacity: 4, fixtures: ['welcome'], scenarios: [script, perf, desktop, e2e] }
const legacy: JobRequest = { os: 'darwin', fixture: 'welcome', expectedTitle: 'Hello' }
const verified = { passed: true, result: { exitCode: 0 } }

function memoryStore(t: TestContext) {
  const store = new JobStore(':memory:')
  t.after(() => store.close())
  return store
}

test('OS, registered ID and kind determine routing; conflicting registrations roll back', t => {
  const store = memoryStore(t)
  store.registerDevice(mac)
  const second = { ...mac, id: 'other', scenarios: [e2e] }
  store.registerDevice(second)
  const win: DeviceRegistration = { ...mac, os: 'win32', id: 'win', scenarios: [{ ...e2e, id: script.id }] }
  store.registerDevice(win)
  const macJob = store.submitScenario('darwin', script.id)
  const winJob = store.submitScenario('win32', script.id)
  assert.equal(store.claim(second.id), null)
  assert.equal(store.claim(win.id)?.id, winJob.id)
  assert.equal(store.claim(mac.id)?.id, macJob.id)
  assert.equal(macJob.kind, script.kind)
  assert.equal(winJob.kind, e2e.kind)
  assert.throws(() => store.submitScenario('darwin', 'absent'), /No registered device/)

  store.disconnectDevice(second.id)
  const snapshot = store.listDevices()
  assert.throws(() => store.registerDevice({
    ...second, capacity: 1, fixtures: ['other'], scenarios: [desktop, { ...script, kind: 'desktop-ui' }],
  }), /kind conflicts/)
  assert.deepEqual(store.listDevices(), snapshot)
  store.registerDevice(second)
  assert.throws(() => store.finishScenario(second.id, macJob.id, verified), /not assigned/)
  assert.throws(() => store.finish(mac.id, macJob.id, { title: 'Hello' }), /scenario result/)
  const done = store.finishScenario(mac.id, macJob.id, verified)
  assert.deepEqual(store.finishScenario(mac.id, macJob.id, verified), done)
  assert.throws(() => store.finishScenario(mac.id, macJob.id, { ...verified, passed: false }), /no longer running/)

  store.disconnectDevice(win.id)
  assert.equal(store.getJob(winJob.id)?.status, 'unknown')
  assert.throws(() => store.finishScenario(win.id, winJob.id, verified), /no longer running/)
})

test('desktop jobs wait for a session and serialize against other desktop scenarios on their device', t => {
  const store = memoryStore(t)
  store.registerDevice({ ...mac, scenarios: [desktop, script, { ...desktop, id: 'type' }] })
  const click = store.submitScenario('darwin', desktop.id)
  const type = store.submitScenario('darwin', 'type')
  const background = store.submitScenario('darwin', script.id)
  assert.equal(store.claim(mac.id)?.id, background.id)
  assert.equal(store.claim(mac.id), null)
  store.setDesktopSession(mac.id, true)
  assert.equal(store.claim(mac.id)?.id, click.id)
  assert.equal(store.claim(mac.id), null)
  store.setDesktopSession(mac.id, false)
  store.finishScenario(mac.id, click.id, { passed: true, result: { count: 1 } })
  assert.equal(store.claim(mac.id), null)
  store.setDesktopSession(mac.id, true)
  assert.equal(store.claim(mac.id)?.id, type.id)
})

test('the oldest eligible performance job drains the device and holds every slot until completion', t => {
  const store = memoryStore(t)
  store.registerDevice(mac)
  const activeTitle = store.submit(legacy)
  const activeBrowser = store.submitScenario('darwin', e2e.id)
  assert.equal(store.claim(mac.id)?.id, activeTitle.id)
  assert.equal(store.claim(mac.id)?.id, activeBrowser.id)
  const measurement = store.submitScenario('darwin', perf.id)
  const nextTitle = store.submit(legacy)
  const nextScript = store.submitScenario('darwin', script.id)
  assert.equal(store.claim(mac.id), null)
  store.finish(mac.id, activeTitle.id, { title: 'Hello' })
  assert.equal(store.claim(mac.id), null)
  store.finishScenario(mac.id, activeBrowser.id, { passed: true, result: {} })
  assert.equal(store.claim(mac.id)?.id, measurement.id)
  assert.equal(store.listDevices()[0].available, 0)
  assert.equal(store.claim(mac.id), null)
  store.finishScenario(mac.id, measurement.id, { passed: false, result: {}, error: 'Measurement failed' })
  assert.equal(store.claim(mac.id)?.id, nextTitle.id)
  assert.equal(store.claim(mac.id)?.id, nextScript.id)
})

test('migrates a pre-scenario database, maintains title API shape, and persists scenario outcomes', t => {
  const dir = mkdtempSync(join(tmpdir(), 'devhub-migration-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'host.db')
  const previous = new DatabaseSync(path)
  previous.exec(`
    CREATE TABLE devices (id TEXT PRIMARY KEY, os TEXT NOT NULL, capacity INTEGER NOT NULL, online INTEGER NOT NULL);
    CREATE TABLE device_fixtures (deviceId TEXT NOT NULL REFERENCES devices(id), fixture TEXT NOT NULL, PRIMARY KEY (deviceId,fixture));
    CREATE TABLE jobs (id TEXT PRIMARY KEY, os TEXT NOT NULL, fixture TEXT NOT NULL, expectedTitle TEXT NOT NULL,
      status TEXT NOT NULL, deviceId TEXT REFERENCES devices(id), title TEXT, error TEXT);
    INSERT INTO devices VALUES ('mac', 'darwin', 4, 1);
    INSERT INTO device_fixtures VALUES ('mac', 'welcome');
    INSERT INTO jobs VALUES
      ('old-done', 'darwin', 'welcome', 'Hello', 'passed', 'mac', 'Hello', NULL),
      ('old-active', 'darwin', 'welcome', 'Hello', 'running', 'mac', NULL, NULL),
      ('old-queued', 'darwin', 'welcome', 'Hello', 'queued', NULL, NULL, NULL);
  `)
  previous.close()
  let scenarioId: string
  const migrated = new JobStore(path)
  try {
    assert.deepEqual(migrated.getJob('old-done'), {
      id: 'old-done', ...legacy, title: 'Hello', error: null, status: 'passed', deviceId: mac.id,
    })
    assert.equal(migrated.getJob('old-active')?.status, 'unknown')
    assert.equal(migrated.listDevices()[0].online, false)
    migrated.registerDevice(mac)
    assert.equal(migrated.claim(mac.id)?.id, 'old-queued')
    scenarioId = migrated.submitScenario('darwin', script.id).id
    assert.equal(migrated.claim(mac.id)?.id, scenarioId)
    migrated.finishScenario(mac.id, scenarioId, verified)
  } finally {
    migrated.close()
  }
  const reopened = new JobStore(path)
  try {
    assert.deepEqual(reopened.getJob(scenarioId), {
      id: scenarioId, os: mac.os, kind: script.kind, scenarioId: script.id, result: verified.result,
      deviceId: mac.id, status: 'passed', title: null, error: null,
    })
    assert.equal(reopened.listDevices()[0].scenarios?.length, 4)
  } finally {
    reopened.close()
  }
})
