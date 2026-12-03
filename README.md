<img src="assets/icon.svg" width="64" height="64" alt="">

# DevHub

DevHub lets an MCP client request a Chromium check on a Windows or macOS device. A host keeps the queue and results in SQLite. Each registered worker claims a compatible job when it has a free slot and returns the observed page title. This first release includes a bundled page named `welcome` so the entire path can be exercised offline after installation.

## Run a local check

Install Node.js 24.12 or later and run `npm ci` in the checkout. On each worker, install the matching browser with `npx playwright install --only-shell chromium`. Run `npm run smoke` on Windows or macOS for a self-contained example that starts a temporary host, worker and MCP connection.

For a persistent setup, start the following processes from the checkout. The environment settings can be supplied by your service manager or shell. Generate each secret separately with `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`.

| Process | Command | Required environment |
| --- | --- | --- |
| Host | `npm run host` | `DEVHUB_CLIENT_TOKEN` and a distinct `DEVHUB_WORKER_TOKEN` |
| Worker | `npm run worker` | `DEVHUB_WORKER_TOKEN` and a unique `DEVHUB_DEVICE_ID` |
| MCP server | `node src/mcp.ts` | `DEVHUB_CLIENT_TOKEN` |

The host listens on `127.0.0.1:4317` by default. On a second machine, install the same checkout and browser, then set `DEVHUB_HOST_URL` on the worker to the host's HTTPS endpoint. Terminate TLS at a reverse proxy in front of the loopback listener, or use an encrypted tunnel and keep the URL on loopback. Workers initiate all connections to the host. Treat enrolled workers as trusted devices and distribute the worker credential only to those devices.

Set `DEVHUB_CAPACITY` on each worker to its maximum number of concurrent jobs (1–64, default 1). Keep one active host process per database. `DEVHUB_DB` selects the SQLite file and `DEVHUB_ARTIFACTS` selects the artifact directory. Keep both on local persistent storage.

## Connect an MCP client

Configure your client to launch the stdio server directly. Replace the example path with the checkout's absolute path and supply the same client secret as the host. On Windows, a path such as `C:/dev/devhub/src/mcp.ts` works.

```json
{
  "mcpServers": {
    "devhub": {
      "command": "node",
      "args": ["/path/to/devhub/src/mcp.ts"],
      "env": {
        "DEVHUB_HOST_URL": "http://127.0.0.1:4317",
        "DEVHUB_CLIENT_TOKEN": "<client secret>"
      }
    }
  }
}
```

1. Call `list_devices` with `{}` to inspect registered operating systems, supported fixtures, online status and available slots.
2. Call `run_job` with `{"os":"win32"}` for Windows or `{"os":"darwin"}` for macOS. The default expectation is `DevHub Chromium Check`. Set `expectedTitle` to exercise a different assertion.
3. Pass the returned ID to `wait_job` as `{"jobId":"<id>","timeoutMs":20000}`. A bounded wait can return a queued or running job. Call again with the same ID, or use `get_job` after reconnecting.
4. Inspect the final status, device ID, actual title and error. A failed check can include a screenshot and Playwright trace. Download a listed artifact with an authenticated GET to `/jobs/<id>/artifacts/<name>` using the client bearer token.

A compatible registered device can claim a queued job after reconnecting. Requests for an OS and fixture combination that no device has registered return an error. A running job whose worker session is lost receives the terminal status `unknown`; its result can no longer be confirmed. Submit a new job to run the check again.

## Development and releases

Run `npm run typecheck`, `npm test` and `npm run smoke` before proposing changes. GitHub Actions runs these checks on both Windows and macOS. The default branch `dev` publishes prereleases. Stable releases come from `main`. See the [contribution and merge rules](CONTRIBUTING.md).
