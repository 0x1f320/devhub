import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';
import { scenarioIdSchema, type ScenarioOutcome } from './scenario-types.ts';
import { applicationScenarioSchema, runApplicationScenario } from './desktop/application.ts';

const counterScenarioSchema = z.strictObject({
  id: scenarioIdSchema,
  kind: z.literal('desktop-ui'),
  fixture: z.literal('counter'),
  clicks: z.number().int().min(1).max(10),
  expectedCount: z.number().int().min(0).max(10),
});

export const desktopScenarioSchema = z.union([counterScenarioSchema, applicationScenarioSchema]);

const responseSchema = z.strictObject({ available: z.boolean(), count: z.number().int().min(0).max(10).optional() });
const exec = promisify(execFile);

async function nativeCounter(args: string[]) {
  const helpers = fileURLToPath(new URL('./fixtures/desktop/', import.meta.url));
  let executable: string;
  let argv: string[];
  if (process.platform === 'darwin') {
    executable = '/usr/bin/osascript';
    argv = ['-l', 'JavaScript', join(helpers, 'counter.js'), ...args];
  } else if (process.platform === 'win32') {
    executable = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    argv = ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', join(helpers, 'counter.ps1'), ...args];
  } else {
    return { available: false };
  }
  // Keep availability probes short; a cold Windows Forms launch can take longer.
  const timeout = process.platform === 'win32' && args[0] === 'counter' ? 45_000 : 8000;
  const { stdout } = await exec(executable, argv, { timeout, maxBuffer: 8192, killSignal: 'SIGKILL', windowsHide: true });
  return responseSchema.parse(JSON.parse(stdout));
}

async function probeDesktopSession(): Promise<boolean> {
  return (await nativeCounter(['probe'])).available;
}

export function desktopSessionAvailable(): Promise<boolean> {
  return probeDesktopSession().catch(() => false);
}

export async function runDesktopScenario(
  scenario: z.infer<typeof desktopScenarioSchema>, registryDir: string
): Promise<ScenarioOutcome> {
  const parsed = desktopScenarioSchema.parse(scenario);
  if ('application' in parsed) return runApplicationScenario(parsed, registryDir, probeDesktopSession);
  const { fixture, clicks, expectedCount } = parsed;
  try {
    // The helper probes again in the same process that will own the native form.
    const reply = await nativeCounter(['counter', String(clicks)]);
    if (!reply.available) return { passed: false, result: { available: false }, error: 'Interactive desktop session unavailable' };
    if (reply.count === undefined) throw Error('Counter missing from desktop helper response');
    const result = { fixture, clicks, count: reply.count, expectedCount };
    if (reply.count !== expectedCount) {
      return { passed: false, result, error: `Expected counter to display ${expectedCount}, observed ${reply.count}` };
    }
    return { passed: true, result };
  } catch {
    return { passed: false, result: { fixture }, error: 'Desktop counter helper failed or timed out' };
  }
}
