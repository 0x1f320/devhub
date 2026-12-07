// The app holds this pipe open while it owns the service. EOF also handles app crashes.
process.stdin.once('end', () => process.kill(process.pid, 'SIGTERM'))
process.stdin.resume()

try {
  switch (process.argv[2]) {
    case 'host': {
      const { startHost } = await import('./host.ts')
      startHost(true, () => console.log('ready'))
      break
    }
    case 'worker': {
      const { startWorker } = await import('./worker.ts')
      await startWorker()
      break
    }
    default:
      throw new Error('Expected host or worker')
  }
} catch (error) {
  console.error(error)
  process.stdin.pause()
  process.exitCode = 1
}
