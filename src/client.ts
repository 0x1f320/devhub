import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'

const desktopProfile = z.object({ hostUrl: z.url(), clientToken: z.string().min(1) })

export function connectClient() {
  let { DEVHUB_HOST_URL: url, DEVHUB_CLIENT_TOKEN: token } = process.env
  if (url === undefined && token === undefined && process.platform === 'darwin') {
    const directory = process.env.DEVHUB_HOME ?? join(homedir(), 'Library', 'Application Support', 'DevHub')
    try {
      const profile = desktopProfile.parse(JSON.parse(readFileSync(join(directory, 'connection.json'), 'utf8')))
      const local = new URL(profile.hostUrl)
      if (local.protocol !== 'http:' || local.hostname !== '127.0.0.1' || !local.port) {
        throw new Error('The DevHub desktop profile must use a local loopback port.')
      }
      url = profile.hostUrl
      token = profile.clientToken
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
      throw new Error('Open the DevHub app to set up a local host, or set DEVHUB_CLIENT_TOKEN.')
    }
  }
  const hostUrl = new URL(url ?? 'http://127.0.0.1:4317')
  if (hostUrl.protocol !== 'https:' && !(hostUrl.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(hostUrl.hostname))) {
    throw new Error('Remote clients require an HTTPS host URL')
  }
  if (!token) throw new Error('Set DEVHUB_CLIENT_TOKEN to connect to the host.')

  return async (path: string, signal: AbortSignal, body?: object): Promise<unknown> => {
    const response = await fetch(new URL(path, hostUrl), {
      method: body ? 'POST' : 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body && { 'Content-Type': 'application/json' }),
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    }).catch(error => {
      if (signal.aborted) throw error
      throw new Error(`Could not reach the DevHub host at ${hostUrl.origin}. Check that the host is running.`, { cause: error })
    })
    if (!response.ok) {
      const problem = z.object({ error: z.string() }).safeParse(await response.json().catch(() => null))
      throw new Error(`DevHub host returned ${response.status}: ${problem.success ? problem.data.error : response.statusText}`)
    }
    return response.json()
  }
}
