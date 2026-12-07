import { setTimeout as sleep } from 'node:timers/promises'
import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { z } from 'zod'
import { scenarioIdSchema } from './scenario-types.ts'

import { connectClient } from './client.ts'

const request = connectClient()

const jobSchema = z.looseObject({
  id: z.string(),
  status: z.enum(['queued', 'running', 'passed', 'failed', 'unknown']),
})
const jobId = z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/)

function toolResult(data: Record<string, unknown>) {
  return { structuredContent: data, content: [{ type: 'text' as const, text: JSON.stringify(data) }] }
}

async function readJob(id: string, signal: AbortSignal) {
  return jobSchema.parse(await request(`/jobs/${id}`, signal))
}

serveStdio(() => {
  const server = new McpServer({ name: 'devhub', version: '0.1.0' })
  server.registerTool('list_devices', {
    description: 'List registered devices, OS, available slots, desktop session availability and registered scenario IDs and kinds.',
    inputSchema: z.object({}),
  }, async (_args, ctx) => {
    const devices = z.array(z.record(z.string(), z.unknown())).parse(await request('/devices', ctx.mcpReq.signal))
    return toolResult({ devices })
  })

  server.registerTool('run_job', {
    description: 'Queue a Chromium title check on an available device with the requested OS. Use the returned id with wait_job.',
    inputSchema: z.object({
      os: z.enum(['win32', 'darwin']).describe('win32 for Windows, darwin for macOS'),
      fixture: z.literal('welcome').default('welcome').describe('Built-in local page'),
      expectedTitle: z.string().max(4096).default('DevHub Chromium Check'),
    }),
  }, async (args, ctx) => toolResult(jobSchema.parse(await request('/jobs', ctx.mcpReq.signal, args))))

  server.registerTool('run_scenario', {
    description: 'Queue an operator-registered QA scenario by ID on the requested OS. Discover IDs with list_devices and retrieve results with wait_job.',
    inputSchema: z.strictObject({ os: z.enum(['win32', 'darwin']), scenarioId: scenarioIdSchema }),
  }, async (args, ctx) => toolResult(jobSchema.parse(await request('/jobs', ctx.mcpReq.signal, args))))

  server.registerTool('get_job', {
    description: 'Read the current job status, result and available artifact names.',
    inputSchema: z.object({ jobId }),
  }, async (args, ctx) => toolResult(await readJob(args.jobId, ctx.mcpReq.signal)))

  server.registerTool('wait_job', {
    description: 'Wait for completion or return the latest status at the deadline. If queued or running, call wait_job again with the same id.',
    inputSchema: z.object({
      jobId,
      timeoutMs: z.number().int().min(100).max(30_000).default(20_000),
    }),
  }, async (args, ctx) => {
    const deadline = AbortSignal.timeout(args.timeoutMs)
    const signal = AbortSignal.any([deadline, ctx.mcpReq.signal])
    let job: z.infer<typeof jobSchema> | undefined
    try {
      do {
        job = await readJob(args.jobId, signal)
        if (job.status !== 'queued' && job.status !== 'running') break
        await sleep(500, undefined, { signal })
      } while (!signal.aborted)
    } catch (error) {
      if (!deadline.aborted || ctx.mcpReq.signal.aborted || !job) throw error
    }
    return toolResult(job)
  })
  return server
})
