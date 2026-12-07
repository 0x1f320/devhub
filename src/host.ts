import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import { Artifacts } from './host-artifacts.ts';
import { descriptorsSchema, scenarioIdSchema } from './scenario-types.ts';
import { z } from 'zod';
import { JobStore, StoreError } from './store.ts';

const leaseMs = 30_000;
const scenarioRequest = z.strictObject({ os: z.enum(['win32', 'darwin']), scenarioId: scenarioIdSchema });
const registration = z.object({ scenarios: descriptorsSchema.optional(), desktopSessionAvailable: z.boolean().optional() });
const outcomeSchema = z.object({ passed: z.boolean(), result: z.record(z.string(), z.unknown()), error: z.string().max(4096).optional() });

function httpError(status: number, message: string) {
  return Object.assign(new Error(message), { status });
}

function matches(a: string, b: string) {
  const hash = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(hash(a), hash(b));
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw httpError(415, 'Expected application/json');
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw httpError(413, 'Request too large');
    chunks.push(chunk);
  }
  try {
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    return body as Record<string, unknown>;
  } catch {
    throw httpError(400, 'Expected a JSON object');
  }
}

function str(body: Record<string, unknown>, key: string) {
  if (typeof body[key] !== 'string') throw httpError(400, 'Invalid ' + key);
  return body[key];
}

function os(body: Record<string, unknown>) {
  if (body.os !== 'win32' && body.os !== 'darwin') throw httpError(400, 'Unsupported OS');
  return body.os;
}

function json(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

export function createHost(options: {
  db: string; artifacts: string; clientToken: string; workerToken: string;
  openStoreOnListen?: boolean;
}) {
  if (!options.clientToken.trim() || !options.workerToken.trim() || matches(options.workerToken, options.clientToken)) {
    throw new Error('Set distinct DEVHUB_CLIENT_TOKEN and DEVHUB_WORKER_TOKEN values');
  }
  let store: JobStore;
  if (!options.openStoreOnListen) store = new JobStore(options.db);
  const artifacts = new Artifacts(options.artifacts);
  const sessions = new Map<string, { token: string; expires: number }>();
  function expire() {
    for (const [device, session] of sessions) {
      if (session.expires <= Date.now()) {
        store.disconnectDevice(device);
        sessions.delete(device);
      }
    }
  }
  const sweep = setInterval(expire, 5000);
  sweep.unref();
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const path = req.url ?? '';
    const workerRoute = path.startsWith('/worker/');
    const credential = workerRoute ? options.workerToken : options.clientToken;
    if (!matches(req.headers.authorization ?? '', 'Bearer ' + credential)) {
      throw httpError(401, 'Invalid credentials');
    }
    expire();
    if (req.method === 'GET' && path === '/devices') return json(res, 200, store.listDevices());
    if (req.method === 'GET' && path === '/jobs') return json(res, 200, store.listJobs());
    if (req.method === 'POST' && path === '/jobs') {
      const body = await readBody(req, 8192);
      if (Object.hasOwn(body, 'scenarioId')) {
        const parsed = scenarioRequest.safeParse(body);
        if (!parsed.success) throw httpError(400, 'Scenario requests require only os and scenarioId');
        const job = store.submitScenario(parsed.data.os, parsed.data.scenarioId);
        return json(res, 201, { ...job, artifacts: [] });
      }
      const job = store.submit({ os: os(body), fixture: str(body, 'fixture'), expectedTitle: str(body, 'expectedTitle') });
      return json(res, 201, { ...job, artifacts: [] });
    }
    const jobRoute = /^\/jobs\/([a-f0-9-]{36})(?:\/artifacts\/(screenshot\.png|trace\.zip))?$/.exec(path);
    if (req.method === 'GET' && jobRoute) {
      const job = store.getJob(jobRoute[1]!);
      if (!job) throw httpError(404, 'Job not found');
      const filename = jobRoute[2];
      if (!filename) return json(res, 200, { ...job, artifacts: artifacts.list(job.id) });
      const data = artifacts.read(job.id, filename);
      if (!data) throw httpError(404, 'Artifact not found');
      res.writeHead(200, {
        'Content-Type': filename.endsWith('.zip') ? 'application/zip' : 'image/png',
        'Cache-Control': 'no-store', 'Content-Disposition': 'attachment; filename="' + filename + '"',
      });
      res.end(data);
      return;
    }
    if (!workerRoute || req.method !== 'POST') throw httpError(404, 'Unknown route');
    const body = await readBody(req, path === '/worker/complete' ? 6 * 1024 * 1024 : path === '/worker/register' ? 32 * 1024 : 8192);
    expire();
    const id = str(body, 'id');
    if (path === '/worker/register') {
      const { capacity } = body;
      if (typeof capacity !== 'number') throw httpError(400, 'Invalid capacity');
      const capabilities = registration.safeParse(body);
      if (!capabilities.success) throw httpError(400, 'Invalid scenario registration');
      store.registerDevice({ id, capacity, os: os(body), fixtures: ['welcome'], ...capabilities.data });
      const token = randomUUID();
      sessions.set(id, { token, expires: Date.now() + leaseMs });
      return json(res, 201, { session: token });
    }
    const session = sessions.get(id);
    if (!session || typeof body.session !== 'string' || !matches(body.session, session.token)) {
      throw httpError(409, 'Worker session expired');
    }
    if (path === '/worker/disconnect') {
      store.disconnectDevice(id);
      sessions.delete(id);
      return json(res, 200, {});
    }
    if (path === '/worker/heartbeat') {
      if (Object.hasOwn(body, 'desktopSessionAvailable')) {
        if (typeof body.desktopSessionAvailable !== 'boolean') throw httpError(400, 'Invalid desktop session availability');
        store.setDesktopSession(id, body.desktopSessionAvailable);
      }
      session.expires = Date.now() + leaseMs;
      return json(res, 200, {});
    }
    if (path === '/worker/claim') return json(res, 200, store.claim(id));
    if (path === '/worker/complete') {
      const jobId = str(body, 'jobId');
      if (Object.hasOwn(body, 'passed') || Object.hasOwn(body, 'result')) {
        const outcome = outcomeSchema.safeParse(body);
        if (!outcome.success) throw httpError(400, 'Invalid scenario outcome');
        const job = store.finishScenario(id, jobId, outcome.data);
        return json(res, 200, { ...job, artifacts: [] });
      }
      const outcome = Object.hasOwn(body, 'error') ? { error: str(body, 'error') } : { title: str(body, 'title') };
      const job = store.finish(id, jobId, outcome);
      if (job.status === 'failed') {
        try {
          artifacts.save(job.id, body.artifacts);
        } catch (error) {
          console.error('Could not store artifacts for job', job.id, error);
        }
      }
      return json(res, 200, { ...job, artifacts: artifacts.list(job.id) });
    }
    throw httpError(404, 'Unknown route');
  }
  const server = createServer({ requestTimeout: 15_000 }, (req, res) => {
    handle(req, res).catch((error: unknown) => {
      const status = error instanceof StoreError ? error.statusCode
        : error instanceof Error && 'status' in error && typeof error.status === 'number' ? error.status : 500;
      if (status === 500) console.error(error);
      if (status === 413) res.setHeader('Connection', 'close');
      json(res, status, status === 500 || !(error instanceof Error)
        ? { error: 'Internal server error' } : { error: error.message });
    });
  });
  if (options.openStoreOnListen) server.once('listening', () => { store = new JobStore(options.db); });
  server.on('close', () => {
    clearInterval(sweep);
    for (const device of sessions.keys()) store.disconnectDevice(device);
    store?.close();
  });
  return server;
}

export function startHost(openStoreOnListen = false, onReady?: () => void) {
  const db = process.env.DEVHUB_DB ?? 'devhub.sqlite';
  const host = process.env.DEVHUB_BIND ?? '127.0.0.1';
  const port = Number(process.env.DEVHUB_PORT ?? 4317);
  if (!['127.0.0.1', '::1'].includes(host)) throw new Error('Bind the host to loopback and use a TLS reverse proxy for remote workers');
  const server = createHost({
    db, artifacts: process.env.DEVHUB_ARTIFACTS ?? join(dirname(db), 'devhub-artifacts'),
    clientToken: process.env.DEVHUB_CLIENT_TOKEN ?? '', workerToken: process.env.DEVHUB_WORKER_TOKEN ?? '', openStoreOnListen,
  });
  server.listen(port, host, onReady ?? (() => console.log('DevHub listening on', server.address())));
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => server.close());
}

if (import.meta.main) startHost();
