import { z } from 'zod'

export const scenarioIdSchema = z.string().regex(/^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,127}$/)
export const scenarioKindSchema = z.enum(['chromium-e2e', 'chromium-performance', 'desktop-ui', 'verification-script'])
export const descriptorSchema = z.strictObject({ id: scenarioIdSchema, kind: scenarioKindSchema })
export const descriptorsSchema = z.array(descriptorSchema).max(128)
export type ScenarioDescriptor = z.infer<typeof descriptorSchema>
export type ScenarioOutcome = {
  passed: boolean
  result: Record<string, unknown>
  error?: string
}
