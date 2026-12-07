import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createHost } from '../src/host.ts';

test('host separates roles, protects worker sessions, and serves failed check evidence', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'devhub-host-'));
  const host = createHost({
    db: ':memory:', artifacts: dir, workerToken: 'worker-token', clientToken: 'client-token',
  });
  host.listen(0, '127.0.0.1');
  await once(host, 'listening');
  t.after(async () => {
    await new Promise<void>((resolve) => host.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  const origin = 'http://127.0.0.1:' + (host.address() as AddressInfo).port;
  function request(path: string, token: string, body?: object) {
    return fetch(origin + path, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    });
  }
  assert.equal((await request('/devices', 'worker-token')).status, 401);
  assert.equal((await request('/jobs', 'worker-token')).status, 401);
  assert.deepEqual(await (await request('/jobs', 'client-token')).json(), []);
  const device = { id: 'workstation', os: 'darwin', capacity: 1 };
  assert.equal((await request('/worker/register', 'client-token', device)).status, 401);
  const registration = await request('/worker/register', 'worker-token', device);
  assert.equal(registration.status, 201);
  const { session } = await registration.json();
  const auth = { id: device.id, session };
  assert.equal((await request('/worker/claim', 'worker-token', { ...auth, session: 'wrong' })).status, 409);
  const submit = await request('/jobs', 'client-token', { os: device.os, fixture: 'welcome', expectedTitle: 'Wrong' });
  assert.equal(submit.status, 201);
  const job = await submit.json();
  const claim = await request('/worker/claim', 'worker-token', auth);
  assert.equal((await claim.json()).id, job.id);
  const evidence = Buffer.from('example screenshot');
  const done = await request('/worker/complete', 'worker-token', {
    ...auth, title: 'DevHub Chromium Check', jobId: job.id,
    artifacts: { 'screenshot.png': evidence.toString('base64') },
  });
  assert.equal(done.status, 200);
  const result = await done.json();
  assert.equal(result.status, 'failed');
  assert.deepEqual(result.artifacts, ['screenshot.png']);
  const queued = await (await request('/jobs', 'client-token', {
    os: device.os, fixture: 'welcome', expectedTitle: 'DevHub Chromium Check',
  })).json();
  assert.deepEqual(await (await request('/jobs', 'client-token')).json(), [
    { id: queued.id, os: 'darwin', status: 'queued', deviceId: null, scenarioId: null, fixture: 'welcome' },
    { id: job.id, os: 'darwin', status: 'failed', deviceId: device.id, scenarioId: null, fixture: 'welcome' },
  ]);
  const path = '/jobs/' + job.id + '/artifacts/screenshot.png';
  assert.equal((await request(path, 'worker-token')).status, 401);
  const data = await request(path, 'client-token');
  assert.equal(data.status, 200);
  assert.deepEqual(Buffer.from(await data.arrayBuffer()), evidence);
  assert.equal((await request('/worker/disconnect', 'worker-token', auth)).status, 200);
  assert.equal((await request('/worker/heartbeat', 'worker-token', auth)).status, 409);
});

test('a desktop host that cannot bind leaves its database unopened', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'devhub-desktop-host-'));
  const occupied = createServer();
  occupied.listen(0, '127.0.0.1');
  await once(occupied, 'listening');
  t.after(async () => {
    await new Promise<void>(resolve => occupied.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  const db = join(dir, 'devhub.sqlite');
  const host = createHost({ db, artifacts: dir, clientToken: 'client', workerToken: 'worker', openStoreOnListen: true });
  host.listen((occupied.address() as AddressInfo).port, '127.0.0.1');
  const [error] = await once(host, 'error');
  assert.equal(error.code, 'EADDRINUSE');
  await assert.rejects(stat(db), { code: 'ENOENT' });
  await new Promise<void>(resolve => host.close(() => resolve()));
});
