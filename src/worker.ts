import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { loadRegistry } from './scenario-registry.ts';
import { desktopSessionAvailable } from './qa-desktop.ts';
import type { Job, StoredJob } from './store.ts';

const fixture = new URL('./fixtures/welcome.html', import.meta.url);
const maxArtifactBytes = 2 * 1024 * 1024;

async function capture(context: BrowserContext, page?: Page) {
  const files: Record<string, string> = {};
  const dir = await mkdtemp(join(tmpdir(), 'devhub-trace-'));
  try {
    const screenshot = await page?.screenshot({ timeout: 3000 }).catch(() => undefined);
    if (screenshot && screenshot.length <= maxArtifactBytes) {
      files['screenshot.png'] = screenshot.toString('base64');
    }
    const path = join(dir, 'trace.zip');
    await context.tracing.stop({ path });
    if ((await stat(path)).size <= maxArtifactBytes) files['trace.zip'] = (await readFile(path)).toString('base64');
  } catch (error) {
    console.error('Failed to capture Chromium trace', error);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  return files;
}

export async function runCheck(job: Pick<Job, 'fixture' | 'expectedTitle'>) {
  if (job.fixture !== 'welcome') return { error: 'Unknown fixture' };
  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let page: Page | undefined;
  try {
    browser = await chromium.launch({ timeout: 15_000 });
    context = await browser.newContext();
    await context.tracing.start({ screenshots: true, snapshots: true });
    page = await context.newPage();
    await page.goto(fixture.href, { waitUntil: 'load', timeout: 10_000 });
    const title = await page.title();
    const artifacts = title !== job.expectedTitle ? await capture(context, page) : undefined;
    return { title, artifacts };
  } catch (error) {
    const artifacts = context ? await capture(context, page).catch(() => ({})) : undefined;
    return { error: String(error).slice(0, 512), artifacts };
  } finally {
    await browser?.close().catch(() => {});
  }
}

export async function startWorker() {
  const id = process.env.DEVHUB_DEVICE_ID;
  const token = process.env.DEVHUB_WORKER_TOKEN;
  const capacity = Number(process.env.DEVHUB_CAPACITY ?? 1);
  const os = process.platform;
  const url = new URL(process.env.DEVHUB_HOST_URL ?? 'http://127.0.0.1:4317');
  if (!id || !token) throw new Error('Set DEVHUB_DEVICE_ID and DEVHUB_WORKER_TOKEN');
  if (os !== 'darwin' && os !== 'win32') throw new Error('This worker requires Windows or macOS');
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 64) throw new Error('DEVHUB_CAPACITY must be an integer from 1 to 64');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) {
    throw new Error('Remote workers require an HTTPS host URL');
  }
  const registry = await loadRegistry(process.env.DEVHUB_SCENARIO_REGISTRY);
  const hasDesktop = registry.descriptors.some(scenario => scenario.kind === 'desktop-ui');
  const probeDesktop = async () => hasDesktop && await desktopSessionAvailable();
  const probe = await chromium.launch({ timeout: 15_000 });
  await probe.close();
  await stat(fixture);
  const stop = new AbortController();
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => stop.abort());
  async function post<T>(action: string, body: object): Promise<T> {
    const response = await fetch(new URL('/worker/' + action, url), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, id }),
    });
    const value = await response.json();
    if (!response.ok) throw new Error('Worker ' + action + ' failed (' + response.status + '): ' + value.error);
    return value as T;
  }
  async function pause(ms: number) {
    await delay(ms, undefined, { signal: stop.signal }).catch(() => {});
  }
  while (!stop.signal.aborted) {
    let session: string | undefined;
    const active = new Set<Promise<void>>();
    let submissionError: unknown;
    let measuring = false;
    try {
      const capabilities = { scenarios: registry.descriptors, desktopSessionAvailable: await probeDesktop() };
      ({ session } = await post<{ session: string }>('register', { os, capacity, ...capabilities }));
      console.log('Registered', id, 'with capacity', capacity);
      let nextHeartbeat = Date.now() + 5000;
      while (!stop.signal.aborted || active.size) {
        if (submissionError) throw submissionError;
        if (Date.now() >= nextHeartbeat) {
          const capabilities = measuring || stop.signal.aborted ? {} : { desktopSessionAvailable: await probeDesktop() };
          await post('heartbeat', { session, ...capabilities });
          nextHeartbeat = Date.now() + 5000;
        }
        if (!stop.signal.aborted && !measuring && active.size < capacity) {
          const job = await post<StoredJob | null>('claim', { session });
          if (job) {
            const exclusive = 'kind' in job && job.kind === 'chromium-performance';
            if (exclusive) measuring = true;
            const execution = 'scenarioId' in job ? registry.run(job.scenarioId, job.kind) : runCheck(job);
            const task = execution
              .then((outcome) => post<void>('complete', { session, jobId: job.id, ...outcome }))
              .catch((error: unknown) => { submissionError = error; })
              .finally(() => {
                active.delete(task);
                if (exclusive) measuring = false;
              });
            active.add(task);
            continue;
          }
        }
        if (stop.signal.aborted) await delay(500);
        else await pause(500);
      }
    } catch (error) {
      console.error(String(error));
    } finally {
      await Promise.all(active);
      if (session) await post('disconnect', { session }).catch(() => {});
    }
    if (!stop.signal.aborted) await pause(3000);
  }
}

if (import.meta.main) {
  startWorker().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
