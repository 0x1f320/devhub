import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { realpath, stat } from 'node:fs/promises'
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import { scenarioIdSchema } from './scenario-types.ts'

export const scriptScenarioSchema = z.strictObject({
  id: scenarioIdSchema,
  kind: z.literal('verification-script'),
  script: z.string().min(1).max(4096),
  timeoutMs: z.number().int().min(100).max(120_000).default(10_000),
  maxOutputBytes: z.number().int().min(1).max(16_384).default(8192),
})

type ScriptScenario = z.input<typeof scriptScenarioSchema>

function scriptCommand(script: string): [string, string[]] {
  const ext = extname(script).toLowerCase()
  if (['.js', '.cjs', '.mjs'].includes(ext)) return [process.execPath, [script]]
  if (process.platform === 'darwin' && ext === '.sh') return ['/bin/sh', [script]]
  if (process.platform === 'win32' && ext === '.ps1') {
    const powershell = join(windowsSystemDirectory(), 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    return [powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', script]]
  }
  throw new Error('Unsupported verification script extension for this OS')
}

function windowsSystemDirectory() {
  return join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
}

function scriptEnvironment() {
  const allowed = /^(path|home|userprofile|temp|tmp|tmpdir|lang|lc_\w+|systemroot|comspec|pathext|appdata|localappdata|programfiles(?:\(x86\))?)$/i
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.test(key)))
}

function stopProcessTree(child: ChildProcess): Promise<void> {
  const pid = child.pid
  if (pid === undefined) return Promise.resolve()
  if (process.platform === 'win32') {
    return new Promise(resolveStop => {
      execFile(join(windowsSystemDirectory(), 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'],
        { windowsHide: true, timeout: 3000 }, () => {
          child.kill('SIGKILL')
          resolveStop()
        })
    })
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    // The process group may already have exited as the deadline elapsed.
    child.kill('SIGKILL')
  }
  return Promise.resolve()
}

export async function runScriptScenario(input: ScriptScenario, registryDir: string) {
  const started = performance.now()
  let exitCode: number | null = null
  let signal: NodeJS.Signals | null = null
  let timedOut = false
  let outputTruncated = false
  const stdout: Buffer[] = []
  const stderr: Buffer[] = []
  let error: string | undefined
  try {
    const scenario = scriptScenarioSchema.parse(input)
    if (isAbsolute(scenario.script)) throw new Error('Verification script must be relative to its registry')
    const root = await realpath(registryDir)
    const script = await realpath(resolve(root, scenario.script))
    const inside = relative(root, script)
    if (isAbsolute(inside) || inside === '..' || inside.startsWith('..' + sep) || !(await stat(script)).isFile()) {
      throw new Error('Expected a regular verification script inside the registry directory')
    }

    const [command, args] = scriptCommand(script)
    const child = spawn(command, args, {
      cwd: dirname(script), env: scriptEnvironment(), shell: false, windowsHide: true,
      detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
    })
    let remaining = scenario.maxOutputBytes
    function collect(target: Buffer[], chunk: Buffer) {
      const keep = Math.min(remaining, chunk.length)
      if (keep) target.push(Buffer.from(chunk.subarray(0, keep)))
      remaining -= keep
      if (keep < chunk.length) outputTruncated = true
    }
    child.stdout.on('data', (chunk: Buffer) => collect(stdout, chunk))
    child.stderr.on('data', (chunk: Buffer) => collect(stderr, chunk))
    let stopping: Promise<void> | undefined
    const timer = setTimeout(() => {
      timedOut = true
      stopping = stopProcessTree(child).finally(() => {
        // A detached descendant could still have an inherited output pipe open.
        child.stdout.destroy()
        child.stderr.destroy()
      })
    }, scenario.timeoutMs)
    try {
      await new Promise<void>((resolveClose, reject) => {
        child.once('error', reject)
        child.once('close', (code, reason) => {
          exitCode = code
          signal = reason
          resolveClose()
        })
      })
    } finally {
      clearTimeout(timer)
      await stopping
    }
    if (timedOut) error = 'Verification script timed out'
    else if (exitCode !== 0) error = signal ? 'Verification script terminated by ' + signal : 'Verification script exited with code ' + exitCode
  } catch (cause) {
    error = cause instanceof Error ? cause.message.slice(0, 512) : 'Verification script could not run'
  }
  const result = {
    exitCode, signal, timedOut, outputTruncated, stdout: Buffer.concat(stdout).toString('utf8'),
    stderr: Buffer.concat(stderr).toString('utf8'), durationMs: Math.round(performance.now() - started),
  }
  return { passed: error === undefined, result, ...(error && { error }) }
}
