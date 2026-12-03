import { open, realpath } from 'node:fs/promises'
import { extname, isAbsolute, relative, resolve, sep } from 'node:path'
import { chromium, type Browser, type Page } from 'playwright'
import { z } from 'zod'
import { scenarioIdSchema, type ScenarioOutcome } from './scenario-types.ts'

const target = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/)
const step = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('click'), target }),
  z.strictObject({ action: z.literal('fill'), target, value: z.string().max(1024) }),
  z.strictObject({ action: z.literal('assertText'), target, text: z.string().min(1).max(1024) }),
])

const fields = {
  id: scenarioIdSchema,
  file: z.string().min(1).max(512),
  steps: z.array(step).min(1).max(32),
}

export const browserScenarioSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...fields, kind: z.literal('chromium-e2e') }),
  z.strictObject({ ...fields, kind: z.literal('chromium-performance'), repetitions: z.number().int().min(2).max(10) }),
])
export type BrowserScenario = z.infer<typeof browserScenarioSchema>

async function loadFixture(registryDir: string, file: string) {
  if (isAbsolute(file) || extname(file).toLowerCase() !== '.html') {
    throw new Error('Browser fixture must be a relative HTML file')
  }
  const root = await realpath(registryDir)
  const path = await realpath(resolve(root, file))
  const inside = relative(root, path)
  if (inside === '..' || inside.startsWith('..' + sep) || isAbsolute(inside)) {
    throw new Error('Browser fixture must be inside the registry directory')
  }
  const handle = await open(path, 'r')
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('Browser fixture must be a file of at most 1 MiB')
    return await handle.readFile()
  } finally {
    await handle.close()
  }
}

async function runStep(page: Page, instruction: z.infer<typeof step>) {
  const element = page.getByTestId(instruction.target)
  switch (instruction.action) {
    case 'click':
      await element.click()
      break
    case 'fill':
      await element.fill(instruction.value)
      break
    case 'assertText': {
      const escaped = instruction.text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      await element.filter({ hasText: new RegExp('^' + escaped + '$') }).waitFor({ state: 'visible' })
      break
    }
  }
}

const documentUrl = 'https://scenario.invalid/fixture.html'
const csp = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'"

async function measure(browser: Browser, body: Buffer, scenario: BrowserScenario) {
  const context = await browser.newContext({ offline: true, serviceWorkers: 'block', acceptDownloads: false })
  try {
    context.setDefaultTimeout(3000)
    await context.route('**/*', route => {
      if (route.request().resourceType() === 'document' && route.request().url() === documentUrl) {
        return route.fulfill({ contentType: 'text/html; charset=utf-8', headers: { 'Content-Security-Policy': csp }, body })
      }
      return route.abort()
    })
    const page = await context.newPage()
    const started = performance.now()
    await page.goto(documentUrl, { waitUntil: 'load', timeout: 5000 })
    for (const [index, instruction] of scenario.steps.entries()) {
      try {
        await runStep(page, instruction)
      } catch {
        throw new Error(`Step ${index + 1} (${instruction.action} on ${instruction.target}) failed`)
      }
    }
    return Math.round((performance.now() - started) * 100) / 100
  } finally {
    await context.close()
  }
}

export async function runBrowserScenario(scenario: BrowserScenario, registryDir: string): Promise<ScenarioOutcome> {
  let browser: Browser | undefined
  let deadline: NodeJS.Timeout | undefined
  let timedOut = false
  const samplesMs: number[] = []
  try {
    const body = await loadFixture(registryDir, scenario.file)
    browser = await chromium.launch({ timeout: 15000 })
    deadline = setTimeout(() => {
      timedOut = true
      void browser?.close().catch(() => {})
    }, 60000)
    const repetitions = scenario.kind === 'chromium-performance' ? scenario.repetitions : 1
    for (let i = 0; i < repetitions; i++) {
      samplesMs.push(await measure(browser, body, scenario))
    }
    if (scenario.kind === 'chromium-e2e') {
      return { passed: true, result: { stepsCompleted: scenario.steps.length, durationMs: samplesMs[0] } }
    }
    const sorted = samplesMs.toSorted((a, b) => a - b)
    const middle = Math.floor(sorted.length / 2)
    const medianMs = sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
    return { passed: true, result: { browserVersion: browser.version(), samplesMs, repetitions, medianMs, minMs: sorted[0], maxMs: sorted.at(-1) } }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { passed: false, result: { samplesMs }, error: timedOut ? 'Browser scenario timed out' : message.slice(0, 512) }
  } finally {
    clearTimeout(deadline)
    await browser?.close().catch(() => {})
  }
}
