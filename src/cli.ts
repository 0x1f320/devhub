const usage = `Usage: devhub devices
       devhub jobs
       devhub run <scenario-id> [darwin|win32]
       devhub check [darwin|win32]
       devhub job <job-id>
       devhub mcp

Commands print JSON. Start the local host in the DevHub app or configure
DEVHUB_HOST_URL and DEVHUB_CLIENT_TOKEN to connect to another host.`

async function main() {
  const [command = '--help', ...args] = process.argv.slice(2)
  if (['--help', '-h', 'help'].includes(command) && args.length === 0) {
    console.log(usage)
    return
  }
  if (command === 'mcp' && args.length === 0) {
    await import('./mcp.ts')
    return
  }
  const { connectClient } = await import('./client.ts')
  const { scenarioIdSchema } = await import('./scenario-types.ts')
  const signal = AbortSignal.timeout(11_000)
  let path: string
  let body: object | undefined
  if (['devices', 'jobs'].includes(command) && args.length === 0) {
    path = '/' + command
  } else if (command === 'job' && args.length === 1 && /^[a-f0-9-]{36}$/.test(args[0]!)) {
    path = '/jobs/' + args[0]
  } else if ((command === 'run' && args.length >= 1 && args.length <= 2) || (command === 'check' && args.length <= 1)) {
    const os = args[command === 'run' ? 1 : 0] ?? process.platform
    if (os !== 'darwin' && os !== 'win32') throw new Error('Select darwin or win32 as the target OS.')
    path = '/jobs'
    if (command === 'run') {
      const scenarioId = scenarioIdSchema.safeParse(args[0])
      if (!scenarioId.success) throw new Error('Invalid scenario ID.')
      body = { os, scenarioId: scenarioId.data }
    } else {
      body = { os, fixture: 'welcome', expectedTitle: 'DevHub Chromium Check' }
    }
  } else {
    throw new Error(usage)
  }
  console.log(JSON.stringify(await connectClient()(path, signal, body), null, 2))
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
