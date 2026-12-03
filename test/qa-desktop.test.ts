import assert from 'node:assert/strict';
import test from 'node:test';
import { desktopScenarioSchema, desktopSessionAvailable, runDesktopScenario } from '../src/qa-desktop.ts';

const scenario = { id: 'counter-test', kind: 'desktop-ui', fixture: 'counter', clicks: 2, expectedCount: 2 } as const;

test('desktop scenarios accept only bounded counter interactions', () => {
  for (const extra of [{ title: 'Other window' }, { targetPid: 1 }, { script: 'arbitrary' }, { clicks: 11 }, { fixture: 'other' }]) {
    assert.equal(desktopScenarioSchema.safeParse({ ...scenario, ...extra }).success, false);
  }
});

test('desktop helper exercises the owned native button in an available session', async (t) => {
  const supported = process.platform === 'win32' || process.platform === 'darwin';
  if (!supported || !await desktopSessionAvailable()) {
    const outcome = await runDesktopScenario(scenario, '.');
    assert.equal(outcome.passed, false);
    assert.deepEqual(outcome.result, { available: false });
    t.diagnostic('Worker has no interactive desktop. Verified the unavailable-session result.');
    return;
  }
  const success = await runDesktopScenario(scenario, '.');
  assert.equal(success.passed, true, JSON.stringify(success));
  assert.equal(success.result.count, 2);

  const mismatch = await runDesktopScenario({ ...scenario, expectedCount: 1 }, '.');
  assert.equal(mismatch.passed, false);
  assert.equal(mismatch.result.count, 2);
  assert.match(mismatch.error ?? '', /Expected counter to display 1, observed 2/);
});
