import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

export type DeviceOS = 'darwin' | 'win32'

export interface DeviceRegistration {
  id: string
  os: DeviceOS
  capacity: number
  fixtures: string[]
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
    })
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
      SELECT id, os, capacity, online,
        CASE WHEN online = 1 THEN capacity - (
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

  claim(deviceId: string): Job | null {
    return this.transaction(() => {
      const device = this.db.prepare('SELECT os, capacity, online FROM devices WHERE id = ?').get(deviceId)
      if (!device?.online) throw new StoreError(409, 'Device is offline or unregistered')
      const running = this.db.prepare("SELECT COUNT(*) AS count FROM jobs WHERE deviceId = ? AND status = 'running'").get(deviceId)
      if (Number(running?.count) >= Number(device.capacity)) return null

      const row = this.db.prepare(`
        UPDATE jobs SET status = 'running', deviceId = ?
        WHERE id = (
          SELECT id FROM jobs WHERE status = 'queued' AND os = ?
          AND fixture IN (SELECT fixture FROM device_fixtures WHERE deviceId = ?)
          ORDER BY rowid LIMIT 1
        ) RETURNING *
      `).get(deviceId, device.os, deviceId)
      return row ? { ...row } as unknown as Job : null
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
      const error = 'error' in outcome ? outcome.error : title === job.expectedTitle ? null : 'Page title did not match'
      const status = error === null ? 'passed' : 'failed'
      if (job.status === status && job.title === title && job.error === error) return job
      if (job.status !== 'running') throw new StoreError(409, 'Job is no longer running')
      this.db.prepare('UPDATE jobs SET title = ?, error = ?, status = ? WHERE id = ?').run(title, error, status, jobId)
      return { ...job, title, error, status }
    })
  }

  getJob(id: string): Job | null {
    const row = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id)
    return row ? { ...row } as unknown as Job : null
  }

  close(): void {
    this.db.close()
  }
}
