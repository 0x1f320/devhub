import { execFile } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';
import { scenarioIdSchema, type ScenarioOutcome } from '../scenario-types.ts';

const executable = z.string().min(1).max(512).refine(path =>
  path.split('/').every(part => part !== '.' && part !== '..' && /^[\w .-]+$/.test(part))
);
const identifier = z.string().regex(/^[\w.-]{1,128}$/);
const label = z.string().max(256);
export const applicationScenarioSchema = z.strictObject({
  id: scenarioIdSchema,
  kind: z.literal('desktop-ui'),
  application: z.strictObject({ darwin: executable, win32: executable }),
  buttonId: identifier,
  statusId: identifier,
  initialText: label,
  expectedText: label,
}).refine(s => s.initialText !== s.expectedText && s.buttonId !== s.statusId,
  'Specify distinct controls and a change in status text');

const replySchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), observed: label }),
  z.strictObject({ ok: z.literal(false), error: z.string(), observed: z.string().optional() }),
]);
const exec = promisify(execFile);
const directory = fileURLToPath(new URL('.', import.meta.url));

export async function runApplicationScenario(
  scenario: z.infer<typeof applicationScenarioSchema>, registryDir: string,
  sessionAvailable: () => Promise<boolean>
): Promise<ScenarioOutcome> {
  const platform = process.platform;
  try {
    if ((platform !== 'darwin' && platform !== 'win32') || !await sessionAvailable()) {
      return { passed: false, result: { available: false }, error: 'Interactive desktop session unavailable' };
    }
  } catch {
    return { passed: false, result: {}, error: 'Desktop session probe failed or timed out' };
  }
  let target: string;
  try {
    const root = await realpath(registryDir);
    target = await realpath(join(root, scenario.application[platform]));
    const inside = relative(root, target);
    if (!inside || isAbsolute(inside) || inside.split(sep)[0] === '..' || !(await stat(target)).isFile()) {
      throw Error();
    }
  } catch {
    return { passed: false, result: {}, error: 'Registered application executable must be a file inside the registry directory' };
  }

  const { buttonId, statusId, initialText, expectedText } = scenario;
  const request = JSON.stringify({ target, buttonId, statusId, initialText, expectedText });
  const encoded = Buffer.from(request).toString('base64');
  const command = platform === 'darwin' ? '/usr/bin/swift'
    : join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const args = platform === 'darwin' ? [join(directory, 'verify.swift'), encoded]
    : ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', join(directory, 'verify.ps1'), encoded];
  try {
    const { stdout } = await exec(command, args, { timeout: 30000, maxBuffer: 32768, killSignal: 'SIGKILL', windowsHide: true });
    const reply = replySchema.parse(JSON.parse(stdout));
    const result = { buttonId, statusId, initialText, expectedText, observed: reply.observed };
    if (!reply.ok) return { passed: false, result, error: reply.error };
    return reply.observed === expectedText ? { passed: true, result }
      : { passed: false, result, error: 'Unexpected final status text' };
  } catch {
    return { passed: false, result: {}, error: 'Application accessibility helper failed or timed out' };
  }
}
