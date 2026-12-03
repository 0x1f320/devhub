import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { z } from 'zod'
import { browserScenarioSchema, runBrowserScenario } from './qa-browser.ts'
import { desktopScenarioSchema, runDesktopScenario } from './qa-desktop.ts'
import { scriptScenarioSchema, runScriptScenario } from './qa-script.ts'
import { type ScenarioDescriptor, type ScenarioOutcome } from './scenario-types.ts'

const registrySchema = z.strictObject({
  scenarios: z.array(z.union([browserScenarioSchema, desktopScenarioSchema, scriptScenarioSchema])).max(128),
})

export async function loadRegistry(path?: string) {
  const registry = path ? registrySchema.parse(JSON.parse(await readFile(path, 'utf8'))) : { scenarios: [] }
  const directory = path ? dirname(resolve(path)) : ''
  const byId = new Map(registry.scenarios.map(scenario => [scenario.id, scenario]))
  if (byId.size !== registry.scenarios.length) throw new Error('Duplicate scenario ID in registry')
  const descriptors = registry.scenarios.map(({ id, kind }) => ({ id, kind }))

  async function run(scenarioId: string, kind: ScenarioDescriptor['kind']): Promise<ScenarioOutcome> {
    const scenario = byId.get(scenarioId)
    if (!scenario || scenario.kind !== kind) return { passed: false, result: {}, error: 'Scenario unavailable on this worker' }
    switch (scenario.kind) {
      case 'desktop-ui': return runDesktopScenario(scenario, directory)
      case 'chromium-e2e':
      case 'chromium-performance': return runBrowserScenario(scenario, directory)
      case 'verification-script': return runScriptScenario(scenario, directory)
    }
  }

  return { descriptors, run }
}
