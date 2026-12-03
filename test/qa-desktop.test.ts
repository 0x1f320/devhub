import assert from 'node:assert/strict';
import test from 'node:test';
import { desktopScenarioSchema, runDesktopScenario } from '../src/qa-desktop.ts';

const scenario = { id: 'counter-test', kind: 'desktop-ui', fixture: 'counter', clicks: 2, expectedCount: 2 } as const;

test('desktop scenarios accept only bounded counter interactions', () => {
  for (const extra of [{ title: 'Other window' }, { targetPid: 1 }, { script: 'arbitrary' }, { clicks: 11 }, { fixture: 'other' }]) {
    assert.equal(desktopScenarioSchema.safeParse({ ...scenario, ...extra }).success, false);
  }
});

test('desktop helper exercises the owned native button in an available session', async (t) => {
  const success = await runDesktopScenario(scenario, '.');
  if (success.result.available === false) {
    assert.deepEqual(success, {
      passed: false, result: { available: false }, error: 'Interactive desktop session unavailable',
    });
    t.skip('Verified unavailable session. Native interaction requires an unlocked desktop.');
    return;
  }
  assert.equal(success.passed, true, JSON.stringify(success));
  assert.equal(success.result.count, 2);

  const mismatch = await runDesktopScenario({ ...scenario, expectedCount: 1 }, '.');
  assert.equal(mismatch.passed, false);
  assert.equal(mismatch.result.count, 2);
  assert.match(mismatch.error ?? '', /Expected counter to display 1, observed 2/);
});
