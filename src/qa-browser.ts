import { createServer } from 'node:net'
import { once } from 'node:events'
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
  steps: z.array(step).min(1).max(32),
}

// Limit hosts to literal DNS names or IP addresses. These origins also become
// exact Chromium proxy bypass rules, where wildcard and delimiter syntax matters.
function previewUrl(value: string) {
  const url = URL.parse(value)
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null
  if (!/^(?:[a-z0-9_-]+(?:\.[a-z0-9_-]+)*\.?|\[[0-9a-f:]+\])$/i.test(url.hostname)) return null
  return url
}

const origin = z.string().max(2048).refine(value => {
  const url = previewUrl(value)
  return url !== null && (value === url.origin || value === url.origin + '/')
}, 'Expected a canonical HTTP(S) origin')

const fixture = { file: z.string().min(1).max(512) }
const preview = {
  url: z.string().min(1).max(2048),
  allowedOrigins: z.array(origin).min(1).max(32),
}
const e2e = { ...fields, kind: z.literal('chromium-e2e') }
const perf = { ...fields, kind: z.literal('chromium-performance'), repetitions: z.number().int().min(2).max(10) }

export const browserScenarioSchema = z.union([
  z.strictObject({ ...e2e, ...fixture }),
  z.strictObject({ ...perf, ...fixture }),
  z.strictObject({ ...e2e, ...preview }),
  z.strictObject({ ...perf, ...preview }),
]).refine(scenario => {
  if ('file' in scenario) return true
  const url = previewUrl(scenario.url)
  return url !== null && scenario.allowedOrigins.some(value => previewUrl(value)?.origin === url.origin)
}, 'Preview URL must belong to a registered origin')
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

// Allowed origins go directly to the app. Chromium sends other HTTP(S)
// requests, including redirect hops, to a local socket that drops them.
async function previewNetwork(origins: string[]) {
  const sink = createServer(socket => socket.destroy())
  sink.listen(0, '127.0.0.1')
  await once(sink, 'listening')
  const address = sink.address()
  if (!address || typeof address === 'string') throw new Error('Cannot initialize preview network')
  const rules = origins.map(value => {
    const url = new URL(value)
    return url.origin + (url.port ? '' : url.protocol === 'https:' ? ':443' : ':80')
  })
  const proxy = { server: 'http://127.0.0.1:' + address.port, bypass: ['<-loopback>', ...rules].join(',') }
  return { proxy, close: () => sink.close() }
}

async function measure(browser: Browser, scenario: BrowserScenario, body?: Buffer) {
  const context = await browser.newContext({ offline: body !== undefined, serviceWorkers: 'block', acceptDownloads: false })
  try {
    context.setDefaultTimeout(3000)
    if (body !== undefined) {
      await context.route('**/*', route => {
        if (route.request().resourceType() === 'document' && route.request().url() === documentUrl) {
          return route.fulfill({ contentType: 'text/html; charset=utf-8', headers: { 'Content-Security-Policy': csp }, body })
        }
        return route.abort()
      })
    }
    const page = await context.newPage()
    const started = performance.now()
    if ('url' in scenario) {
      const response = await page.goto(scenario.url, { waitUntil: 'load', timeout: 5000 })
        .catch(() => { throw new Error('Preview navigation failed') })
      if (!response?.ok()) throw new Error('Preview returned an unsuccessful HTTP status')
    } else {
      await page.goto(documentUrl, { waitUntil: 'load', timeout: 5000 })
    }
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
  let network: Awaited<ReturnType<typeof previewNetwork>> | undefined
  let deadline: NodeJS.Timeout | undefined
  let timedOut = false
  const samplesMs: number[] = []
  try {
    const body = 'file' in scenario ? await loadFixture(registryDir, scenario.file) : undefined
    if ('url' in scenario) network = await previewNetwork(scenario.allowedOrigins)
    browser = await chromium.launch({
      timeout: 15000,
      proxy: network?.proxy,
      args: network ? ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp'] : [],
    })
    deadline = setTimeout(() => {
      timedOut = true
      void browser?.close().catch(() => {})
    }, 60000)
    const repetitions = scenario.kind === 'chromium-performance' ? scenario.repetitions : 1
    for (let i = 0; i < repetitions; i++) {
      samplesMs.push(await measure(browser, scenario, body))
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
    network?.close()
  }
}
