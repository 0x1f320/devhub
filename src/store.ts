import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { descriptorsSchema, type ScenarioDescriptor, type ScenarioOutcome } from './scenario-types.ts'

export type DeviceOS = 'darwin' | 'win32'

export interface DeviceRegistration {
  id: string
  os: DeviceOS
  capacity: number
  fixtures: string[]
  scenarios?: ScenarioDescriptor[]
  desktopSessionAvailable?: boolean
}

export interface Device extends DeviceRegistration {
  available: number
  online: boolean
}

export interface JobRequest {
  os: DeviceOS
  fixture: string
  expectedTitle: string
}

export type JobStatus = 'queued' | 'running' | 'passed' | 'failed' | 'unknown'

export interface Job extends JobRequest {
  id: string
  status: JobStatus
  deviceId: string | null
  title: string | null
  error: string | null
}

export interface ScenarioJob extends Omit<Job, 'fixture' | 'expectedTitle'> {
  scenarioId: string
  kind: ScenarioDescriptor['kind']
  result: Record<string, unknown> | null
}

export type StoredJob = Job | ScenarioJob

function decodeJob(row: Record<string, unknown>): StoredJob {
  const { scenarioId, kind, result, fixture, expectedTitle, ...common } = row
  const job = {
    id: String(common.id),
    os: common.os as DeviceOS,
    status: common.status as JobStatus,
    deviceId: common.deviceId as string | null,
    title: common.title as string | null,
    error: common.error as string | null,
  }
  return scenarioId === null
    ? { ...job, fixture: String(fixture), expectedTitle: String(expectedTitle) }
    : { ...job, scenarioId: String(scenarioId), kind: kind as ScenarioDescriptor['kind'],
        result: result === null ? null : JSON.parse(String(result)) }
}

export type JobOutcome = { title: string } | { error: string }

export class StoreError extends Error {
  readonly statusCode: number

  constructor(statusCode: number, message: string) {
    super(message)
    this.name = 'StoreError'
    this.statusCode = statusCode
  }
}

function validateIdentifier(value: string, field: string): void {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,127}$/.test(value)) {
    throw new StoreError(400, `Invalid ${field} identifier`)
  }
}

function validateOS(os: DeviceOS): void {
  if (os !== 'darwin' && os !== 'win32') throw new StoreError(400, 'Unsupported operating system')
}

export class JobStore {
  private readonly db: DatabaseSync

  constructor(path: string) {
    this.db = new DatabaseSync(path)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY,
        os TEXT NOT NULL,
        capacity INTEGER NOT NULL,
        online INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS device_fixtures (
        deviceId TEXT NOT NULL REFERENCES devices(id),
        fixture TEXT NOT NULL,
        PRIMARY KEY (deviceId, fixture)
      );
      CREATE TABLE IF NOT EXISTS device_scenarios (
        deviceId TEXT NOT NULL REFERENCES devices(id),
        id TEXT NOT NULL,
        kind TEXT NOT NULL,
        PRIMARY KEY (deviceId, id)
      );
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        os TEXT NOT NULL,
        fixture TEXT NOT NULL,
        expectedTitle TEXT NOT NULL,
        status TEXT NOT NULL,
        deviceId TEXT REFERENCES devices(id),
        title TEXT,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS jobs_by_device ON jobs(deviceId, status);
      CREATE INDEX IF NOT EXISTS jobs_by_status ON jobs(status, os);
    `)
    // A restarted host has lost every live session, including acknowledgment of in-flight work.
    this.transaction(() => {
      // Additive migration for databases created by the title-check worker.
      const columns = this.db.prepare("PRAGMA table_info(jobs)").all()
      for (const name of ['scenarioId', 'kind', 'result']) {
        if (!columns.some(c => c.name === name)) this.db.exec(`ALTER TABLE jobs ADD COLUMN ${name} TEXT`)
      }
      if (!this.db.prepare("PRAGMA table_info(devices)").all().some(c => c.name === 'desktopSessionAvailable')) {
        this.db.exec('ALTER TABLE devices ADD COLUMN desktopSessionAvailable INTEGER NOT NULL DEFAULT 0')
      }
      this.db.exec(`
        UPDATE devices SET online = 0 WHERE online = 1;
        UPDATE jobs SET status = 'unknown', error = 'Host restarted before receiving the result'
        WHERE status = 'running';
      `)
    })
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = operation()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  registerDevice(device: DeviceRegistration): void {
    validateIdentifier(device.id, 'device')
    validateOS(device.os)
    if (!Number.isSafeInteger(device.capacity) || device.capacity < 1 || device.capacity > 64) {
      throw new StoreError(400, 'Device capacity must be an integer between 1 and 64')
    }
    if (!Array.isArray(device.fixtures) || device.fixtures.length < 1 || device.fixtures.length > 128) {
      throw new StoreError(400, 'Register between 1 and 128 fixtures')
    }
    for (const fixture of device.fixtures) validateIdentifier(fixture, 'fixture')

    const scenarios = descriptorsSchema.safeParse(device.scenarios ?? [])
    if (!scenarios.success || new Set(scenarios.data.map(s => s.id)).size !== scenarios.data.length) {
      throw new StoreError(400, 'Invalid or duplicate scenario descriptors')
    }
    if (device.desktopSessionAvailable !== undefined && typeof device.desktopSessionAvailable !== 'boolean') {
      throw new StoreError(400, 'Invalid desktop session availability')
    }
    this.transaction(() => {
      const previous = this.db.prepare('SELECT online FROM devices WHERE id = ?').get(device.id)
      if (previous?.online) throw new StoreError(409, 'Device is already connected')
      this.db.prepare(`
        INSERT INTO devices (id, os, capacity, online) VALUES (?, ?, ?, 1)
        ON CONFLICT(id) DO UPDATE SET os = excluded.os, capacity = excluded.capacity, online = 1
      `).run(device.id, device.os, device.capacity)
      this.db.prepare('DELETE FROM device_fixtures WHERE deviceId = ?').run(device.id)
      const addFixture = this.db.prepare('INSERT INTO device_fixtures (deviceId, fixture) VALUES (?, ?)')
      for (const fixture of new Set(device.fixtures)) addFixture.run(device.id, fixture)
      this.setDesktopSession(device.id, device.desktopSessionAvailable ?? false)
      this.db.prepare('DELETE FROM device_scenarios WHERE deviceId = ?').run(device.id)
      const conflict = this.db.prepare(`
        SELECT 1 FROM device_scenarios s JOIN devices d ON d.id = s.deviceId
        WHERE d.os = ? AND s.id = ? AND s.kind != ?
      `)
      const add = this.db.prepare('INSERT INTO device_scenarios (deviceId, id, kind) VALUES (?, ?, ?)')
      for (const scenario of scenarios.data) {
        if (conflict.get(device.os, scenario.id, scenario.kind)) throw new StoreError(409, 'Scenario kind conflicts with another device')
        add.run(device.id, scenario.id, scenario.kind)
      }
    })
  }

  setDesktopSession(id: string, available: boolean): void {
    this.db.prepare('UPDATE devices SET desktopSessionAvailable = ? WHERE id = ?').run(Number(available), id)
  }

  disconnectDevice(id: string): void {
    this.transaction(() => {
      this.db.prepare('UPDATE devices SET online = 0 WHERE id = ?').run(id)
      this.db.prepare(`
        UPDATE jobs SET status = 'unknown', error = 'Device disconnected before reporting the result'
        WHERE deviceId = ? AND status = 'running'
      `).run(id)
    })
  }

  listDevices(): Device[] {
    const rows = this.db.prepare(`
      SELECT id, os, capacity, online, desktopSessionAvailable,
        (SELECT json_group_array(json_object('id', id, 'kind', kind) ORDER BY id)
         FROM device_scenarios WHERE deviceId = devices.id) AS scenarios,
        CASE WHEN online = 1 AND NOT EXISTS (
          SELECT 1 FROM jobs WHERE deviceId = devices.id AND status = 'running' AND kind = 'chromium-performance'
        ) THEN capacity - (
          SELECT COUNT(*) FROM jobs WHERE deviceId = devices.id AND status = 'running'
        ) ELSE 0 END AS available,
        (SELECT json_group_array(fixture ORDER BY fixture) FROM device_fixtures WHERE deviceId = devices.id) AS fixtures
      FROM devices ORDER BY id
    `).all()
    return rows.map(row => ({
      id: String(row.id),
      os: row.os as DeviceOS,
      capacity: Number(row.capacity),
      available: Number(row.available),
      online: Boolean(row.online),
      scenarios: JSON.parse(String(row.scenarios)),
      desktopSessionAvailable: Boolean(row.online && row.desktopSessionAvailable),
      fixtures: JSON.parse(String(row.fixtures)) as string[],
    }))
  }

  submit(request: JobRequest): Job {
    validateOS(request.os)
    validateIdentifier(request.fixture, 'fixture')
    if (typeof request.expectedTitle !== 'string' || request.expectedTitle.length > 4096) {
      throw new StoreError(400, 'Expected title must be a string of at most 4096 characters')
    }
    const { os, fixture, expectedTitle } = request
    return this.transaction(() => {
      const compatible = this.db.prepare(`
        SELECT 1 FROM devices d JOIN device_fixtures f ON d.id = f.deviceId
        WHERE d.os = ? AND f.fixture = ? LIMIT 1
      `).get(os, fixture)
      if (!compatible) throw new StoreError(404, 'No registered device supports the requested OS and fixture')
      const id = randomUUID()
      this.db.prepare(`
        INSERT INTO jobs (id, os, fixture, expectedTitle, status) VALUES (?, ?, ?, ?, 'queued')
      `).run(id, os, fixture, expectedTitle)
      return { id, os, fixture, expectedTitle, status: 'queued', deviceId: null, title: null, error: null }
    })
  }

  submitScenario(os: DeviceOS, scenarioId: string): ScenarioJob {
    validateOS(os)
    validateIdentifier(scenarioId, 'scenario')
    return this.transaction(() => {
      const descriptor = this.db.prepare(`
        SELECT kind FROM device_scenarios s JOIN devices d ON d.id = s.deviceId
        WHERE d.os = ? AND s.id = ? LIMIT 1
      `).get(os, scenarioId)
      if (!descriptor) throw new StoreError(404, 'No registered device supports the requested OS and scenario')
      const id = randomUUID()
      const row = this.db.prepare(`
        INSERT INTO jobs (id, os, fixture, expectedTitle, scenarioId, kind, status)
        VALUES (?, ?, '', '', ?, ?, 'queued') RETURNING *
      `).get(id, os, scenarioId, descriptor.kind)!
      return decodeJob(row) as ScenarioJob
    })
  }

  claim(deviceId: string): StoredJob | null {
    return this.transaction(() => {
      const device = this.db.prepare('SELECT * FROM devices WHERE id = ?').get(deviceId)
      if (!device?.online) throw new StoreError(409, 'Device is offline or unregistered')
      const running = this.db.prepare("SELECT kind FROM jobs WHERE deviceId = ? AND status = 'running'").all(deviceId)
      if (running.length >= Number(device.capacity) || running.some(j => j.kind === 'chromium-performance')) return null
      const desktopReady = device.desktopSessionAvailable && !running.some(j => j.kind === 'desktop-ui')
      const next = this.db.prepare(`
        SELECT id, kind FROM jobs j WHERE status = 'queued' AND os = ?
        AND (kind IS NULL OR kind != 'desktop-ui' OR ? = 1)
        AND (
          (scenarioId IS NULL AND fixture IN (SELECT fixture FROM device_fixtures WHERE deviceId = ?))
          OR EXISTS (SELECT 1 FROM device_scenarios s WHERE s.deviceId = ? AND s.id = j.scenarioId AND s.kind = j.kind)
        )
        ORDER BY rowid LIMIT 1
      `).get(device.os, Number(desktopReady), deviceId, deviceId)
      // Drain the device once an exclusive measurement reaches the head of its queue.
      if (!next || (next.kind === 'chromium-performance' && running.length)) return null
      const row = this.db.prepare("UPDATE jobs SET status = 'running', deviceId = ? WHERE id = ? RETURNING *").get(deviceId, next.id)!
      return decodeJob(row)
    })
  }

  finish(deviceId: string, jobId: string, outcome: JobOutcome): Job {
    const title = 'title' in outcome ? outcome.title : null
    if (title !== null && (typeof title !== 'string' || title.length > 4096)) throw new StoreError(400, 'Invalid title')
    if ('error' in outcome && (typeof outcome.error !== 'string' || !outcome.error.length || outcome.error.length > 4096)) {
      throw new StoreError(400, 'Invalid error message')
    }
    if ((typeof title === 'string') === ('error' in outcome)) throw new StoreError(400, 'Provide either a title or an error')
    return this.transaction(() => {
      const job = this.getJob(jobId)
      if (!job || job.deviceId !== deviceId) throw new StoreError(404, 'Job is not assigned to this device')
      if ('scenarioId' in job) throw new StoreError(400, 'Expected a scenario result')
      const error = 'error' in outcome ? outcome.error : title === job.expectedTitle ? null : 'Page title did not match'
      const status = error === null ? 'passed' : 'failed'
      if (job.status === status && job.title === title && job.error === error) return job
      if (job.status !== 'running') throw new StoreError(409, 'Job is no longer running')
      this.db.prepare('UPDATE jobs SET title = ?, error = ?, status = ? WHERE id = ?').run(title, error, status, jobId)
      return { ...job, title, error, status }
    })
  }

  finishScenario(deviceId: string, jobId: string, outcome: ScenarioOutcome): ScenarioJob {
    const result = JSON.stringify(outcome.result)
    if (typeof outcome.passed !== 'boolean' || !outcome.result || typeof outcome.result !== 'object' ||
        Array.isArray(outcome.result) || Buffer.byteLength(result) > 512 * 1024 ||
        (outcome.error !== undefined && (typeof outcome.error !== 'string' || outcome.error.length > 4096 || outcome.passed))) {
      throw new StoreError(400, 'Invalid scenario outcome')
    }
    const status = outcome.passed ? 'passed' : 'failed'
    const error = outcome.passed ? null : outcome.error || 'Scenario failed'
    return this.transaction(() => {
      const job = this.getJob(jobId)
      if (!job || job.deviceId !== deviceId) throw new StoreError(404, 'Job is not assigned to this device')
      if (!('scenarioId' in job)) throw new StoreError(400, 'Expected a title check result')
      if (job.status === status && job.error === error && JSON.stringify(job.result) === result) return job
      if (job.status !== 'running') throw new StoreError(409, 'Job is no longer running')
      this.db.prepare('UPDATE jobs SET status = ?, error = ?, result = ? WHERE id = ?').run(status, error, result, jobId)
      return { ...job, status, error, result: outcome.result }
    })
  }

  getJob(id: string): StoredJob | null {
    const row = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id)
    return row ? decodeJob(row) : null
  }

  listJobs() {
    return this.db.prepare(`
      SELECT id, os, status, deviceId, scenarioId,
        CASE WHEN scenarioId IS NULL THEN fixture END AS fixture
      FROM jobs ORDER BY rowid DESC LIMIT 100
    `).all()
  }

  close(): void {
    this.db.close()
  }
}
