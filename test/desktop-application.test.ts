import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { applicationScenarioSchema, runApplicationScenario } from '../src/desktop/application.ts';
import { runDesktopScenario } from '../src/qa-desktop.ts';
import { loadRegistry } from '../src/scenario-registry.ts';

const examples = fileURLToPath(new URL('../examples/qa/desktop/', import.meta.url));
const registryFile = join(examples, 'registry.json');
const scenario = applicationScenarioSchema.parse(JSON.parse(await readFile(registryFile, 'utf8')).scenarios[0]);
const exec = promisify(execFile);

test('application registry accepts only executable paths, control IDs and a state transition', () => {
  for (const changed of [
    { application: { darwin: '../Review', win32: 'Review.exe' } },
    { application: { darwin: '/Applications/Review', win32: 'Review.exe' } },
    { command: 'run' }, { pid: 100 }, { x: 10, y: 10 }, { keys: 'enter' },
    { expectedText: scenario.initialText }, { statusId: scenario.buttonId },
  ]) {
    assert.equal(applicationScenarioSchema.safeParse({ ...scenario, ...changed }).success, false);
  }
});

test('a lost desktop session reports unavailability before accessing the application', async () => {
  const outcome = await runApplicationScenario(scenario, '.', async () => false);
  assert.deepEqual(outcome, { passed: false, result: { available: false }, error: 'Interactive desktop session unavailable' });
});

test('probe errors fail an application check distinctly from a locked desktop', {
  skip: process.platform !== 'darwin' && process.platform !== 'win32',
}, async () => {
  const outcome = await runApplicationScenario(scenario, '.', async () => { throw Error('probe timeout'); });
  assert.deepEqual(outcome, { passed: false, result: {}, error: 'Desktop session probe failed or timed out' });
});

test('registry containment follows executable symlinks', { skip: process.platform !== 'darwin' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'devhub-path-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await symlink(process.execPath, join(root, scenario.application.darwin));
  const outcome = await runApplicationScenario(scenario, root, async () => true);
  assert.equal(outcome.passed, false);
  assert.match(outcome.error ?? '', /inside the registry directory/);
});

for (const platform of ['win32', 'darwin'] as const) {
  const api = platform === 'darwin' ? 'macOS Accessibility' : 'Windows UI Automation';
  test(api + ' presses the registered application button and observes its status', {
    skip: process.platform !== platform, timeout: 120_000,
  }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'devhub-review-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const target = join(root, scenario.application[platform]);
    const registryPath = join(root, 'registry.json');
    await copyFile(registryFile, registryPath);
    if (platform === 'darwin') {
      await exec('/usr/bin/swiftc', [join(examples, 'Review.swift'), '-o', target]);
    } else {
      await exec('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(examples, 'build.ps1'), root]);
    }
    const registry = await loadRegistry(registryPath);
    const run = () => registry.run(scenario.id, scenario.kind);
    // A registered executable on disk must also be running at that path.
    const unopened = await run();
    assert.equal(unopened.passed, false);
    if (unopened.result.available === false) {
      assert.equal(unopened.error, 'Interactive desktop session unavailable');
      t.skip('Verified unavailable session. Native interaction requires an unlocked desktop.');
      return;
    }
    if (platform === 'darwin' && unopened.error === 'Accessibility permission required for the worker') {
      t.skip('Verified missing macOS Accessibility permission. Native interaction requires a trusted worker.');
      return;
    }
    assert.match(unopened.error ?? '', /found 0/);

    const app = spawn(target, [], { stdio: 'ignore' });
    const stopped = once(app, 'exit');
    try {
      // A probe with an impossible starting value can never press the button.
      let ready;
      const deadline = Date.now() + 15000;
      do {
        assert.equal(app.exitCode, null, 'Review application exited before exposing its controls');
        assert.equal(app.signalCode, null, 'Review application was terminated during startup');
        ready = await runDesktopScenario({ ...scenario, initialText: 'probe-only' }, root);
        if (ready.result.observed === scenario.initialText) break;
        await delay(100);
      } while (Date.now() < deadline);
      assert.equal(ready.result.observed, scenario.initialText, JSON.stringify(ready));

      const missing = await runDesktopScenario({ ...scenario, buttonId: 'absent' }, root);
      assert.equal(missing.passed, false);
      assert.match(missing.error ?? '', /identified/);
      const passed = await run();
      assert.equal(passed.passed, true, JSON.stringify(passed));
      assert.equal(passed.result.observed, scenario.expectedText);

      const repeated = await run();
      assert.equal(repeated.passed, false);
      assert.match(repeated.error ?? '', /Unexpected initial status/);
      assert.equal(repeated.result.observed, scenario.expectedText);

      const mismatch = await runDesktopScenario({
        ...scenario, initialText: scenario.expectedText, expectedText: 'Rejected',
      }, root);
      assert.equal(mismatch.passed, false);
      assert.match(mismatch.error ?? '', /Unexpected final status/);
      assert.equal(mismatch.result.observed, scenario.expectedText);
      t.diagnostic(api + ' invoked Approve in the external Review process and read Approved.');
    } finally {
      app.kill();
      await stopped;
    }
  });
}
