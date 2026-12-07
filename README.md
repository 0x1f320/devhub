<img src="assets/icon.svg" width="64" height="64" alt="">

# DevHub

DevHub runs QA checks on Windows and macOS devices through MCP. A host keeps the queue and results in SQLite. Workers advertise the scenarios their operator has installed, claim compatible jobs and return structured results. Every worker also supports the bundled Chromium page title check, `welcome`.

## Install the macOS app

Download `DevHub-macOS-arm64.zip` from [GitHub Releases](https://github.com/0x1f320/devhub/releases), unzip it and move `DevHub.app` to Applications before opening it. The release bundle targets Apple silicon with macOS 14 or later and includes Node.js, Chromium and the `devhub` command. The app is ad hoc signed. macOS may ask you to approve the first launch in Privacy & Security because the release is [not notarized](https://support.apple.com/en-us/102445).

1. Open DevHub to start its local host. Select **Start Worker** to register this Mac and the bundled example scenarios. To use your own trusted registry, choose it before starting the worker.
2. Select a check such as `save-form · macOS` and click **Run**. The run list shows recent jobs from the app, the CLI and MCP. Select a run to see its status, output and job ID.
3. Select **Install Terminal Command…** to link the bundled command into `~/.local/bin` or a directory you choose. The installer preserves any existing `devhub` file at that location and shows the PATH command for the selected directory if your shell needs it. If you move the app later, remove the old symlink you installed and link the command from the new location.

```sh
devhub devices
devhub jobs
devhub run save-form darwin
devhub job <job-id>
```

Use `devhub check darwin` to run the built-in title check. Both submission commands return the queued job ID. `devhub jobs` shows up to 100 recent jobs and `devhub job` retrieves an individual status, result and artifact names.

Configure an MCP client for the app with the bundled command and the `mcp` argument. For an app installed in Applications, use this configuration:

```json
{
  "mcpServers": {
    "devhub": {
      "command": "/Applications/DevHub.app/Contents/Resources/bin/devhub",
      "args": ["mcp"]
    }
  }
}
```

The bundled CLI and MCP server use the app's local profile when no connection environment is set. Keep the app open while these clients use its host. The default desktop host is `127.0.0.1:4318` and stores its database, results and logs under `~/Library/Application Support/DevHub`. Use **Open Data Folder** to locate the profile. It contains distinct client and worker credentials in `connection.json`. To attach an existing Windows or macOS worker, configure a TLS reverse proxy or encrypted tunnel as described below and give that worker the desktop host's worker credential. For an existing source host or a remote host, use `DEVHUB_HOST_URL` and `DEVHUB_CLIENT_TOKEN` explicitly with the bundled CLI or MCP server.

For local development, run `npm run package:macos` on a Mac with Swift command-line tools and a native Node.js distribution that meets the repository's version requirement. The archive is written under `dist/`. For an isolated desktop profile, launch the app executable with an absolute `DEVHUB_HOME` directory and a free `DEVHUB_DESKTOP_PORT`. Only a new profile uses that port setting. Set the same `DEVHUB_HOME` for the bundled CLI or MCP client.

## Run a local check from source

Install Node.js 24.12 or later and run `npm ci` in the checkout. On each worker, install the matching browser with `npx playwright install --only-shell chromium`. Run `npm run smoke` on Windows or macOS for a self-contained example that starts a temporary host, worker and MCP connection.

For a persistent setup, start the following processes from the checkout. The environment settings can be supplied by your service manager or shell. Generate each secret separately with `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`.

| Process | Command | Required environment |
| --- | --- | --- |
| Host | `npm run host` | `DEVHUB_CLIENT_TOKEN` and a distinct `DEVHUB_WORKER_TOKEN` |
| Worker | `npm run worker` | `DEVHUB_WORKER_TOKEN` and a unique `DEVHUB_DEVICE_ID` |
| MCP server | `node src/mcp.ts` | `DEVHUB_CLIENT_TOKEN` |

The host listens on `127.0.0.1:4317` by default. On a second machine, install the same checkout and browser, then set `DEVHUB_HOST_URL` on the worker to the host's HTTPS endpoint. Terminate TLS at a reverse proxy in front of the loopback listener, or use an encrypted tunnel and keep the URL on loopback. Workers initiate all connections to the host. Treat enrolled workers as trusted devices and distribute the worker credential only to those devices.

Set `DEVHUB_CAPACITY` on each worker to its maximum number of concurrent jobs (1–64, default 1). Keep one active host process per database. `DEVHUB_DB` selects the SQLite file and `DEVHUB_ARTIFACTS` selects the artifact directory. Keep both on local persistent storage.

## Register QA scenarios on a worker

Set `DEVHUB_SCENARIO_REGISTRY` to a local JSON file before starting the worker. To try all four families, set it to `examples/qa/registry.json` and run `npm run worker` from the checkout. Use an absolute registry path when running under a service manager. Leaving the variable unset enables the built-in title check alone.

The registry has one `scenarios` array with up to 128 entries. Give each entry a unique `id` and a `kind`. Browser fixtures and verification scripts resolve relative to the registry directory and must be files inside it. The worker reads the registry at startup and advertises each ID and kind to the host. Deploy the same scenario and assets to each worker that advertises its ID, then restart those workers. Use a new ID when old queued requests must keep their original meaning. For runnable definitions of all four families, see the [example registry](examples/qa/registry.json).

| Kind and example ID | Local definition and result |
| --- | --- |
| `chromium-e2e` · `save-form` | Supply a standalone HTML `file` up to 1 MiB or a [registered preview URL](examples/qa/registered-previews.md), and 1–32 ordered `steps`. A step can `fill` a target with a fixed `value`, `click` it or `assertText` against fixed `text`. Each `target` names a `data-testid` on the page. Chromium loads the fixture offline with inline scripts and styles. A pass returns `stepsCompleted` and `durationMs`. A failed step reports its number, action and target. |
| `chromium-performance` · `time-form` | Use the same fixture or preview URL and steps, plus `repetitions` from 2 to 10. Each measurement starts in a fresh context in the same browser. It times navigation through the last step, excluding browser startup and context creation. The result includes `browserVersion`, `samplesMs` in run order, `repetitions`, `medianMs`, `minMs` and `maxMs`. |
| `desktop-ui` · `desktop-counter` | Set `fixture` to `counter`, `clicks` to 1–10 and `expectedCount` to 0–10. A native helper opens its own window, clicks its Increment button and reads its label. The result contains the observed `count` and expectation. |
| `verification-script` · `verify-fixture` | Supply a fixed `script` path. Node handles `.js`, `.cjs` and `.mjs` on both platforms. macOS also supports `.sh` with `/bin/sh`, and Windows supports `.ps1` with Windows PowerShell under the worker’s execution policy. The script runs from its own directory. Exit code 0 passes. The result includes `exitCode`, `signal`, `timedOut`, `durationMs`, `stdout`, `stderr` and `outputTruncated`. |

Verification scripts run with the worker account’s OS permissions. Keep write access to the registry and its assets with trusted operators. Use `timeoutMs` to set a script deadline (100–120,000 ms, default 10,000) and `maxOutputBytes` for the combined stdout and stderr capture (1–16,384 bytes, default 8,192). The worker drains excess output and marks it truncated. At the deadline the worker terminates the running script and records a failed result.

## Scheduling and desktop access

Run one worker with a stable device ID per physical machine. The host matches the requested OS and scenario ID against registered workers. A performance job waits for the entire device to drain and holds it exclusively through all repetitions. Desktop jobs need an available interactive session and run one at a time per device. Other compatible work can use spare slots during a desktop check.

To run the desktop fixture, launch the worker in the signed-in user’s unlocked desktop session. The macOS helper uses AppKit through the system JavaScript for Automation runtime. It operates its own controls without Accessibility or Screen Recording privileges. The Windows helper uses Windows PowerShell, .NET Windows Forms and access to the active input desktop. A Windows service in session zero cannot drive the fixture. A desktop check waits in the queue while all matching sessions are unavailable. The helper checks the session again after claiming a job and reports a failure if the desktop is unavailable.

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

1. Call `list_devices` with `{}` to inspect each device’s OS, online status, available slots, supported fixtures, `scenarios` and `desktopSessionAvailable`.
2. Call `run_scenario` with `{"os":"win32","scenarioId":"save-form"}` to queue the registered form check on Windows. Use `darwin` for macOS. Scenario submissions accept only the OS and registered ID. The same body works with an authenticated `POST /jobs`.
3. To run the built-in title check, call `run_job` with `{"os":"darwin"}`. The default expectation is `DevHub Chromium Check`. Set `expectedTitle` to exercise a different assertion.
4. Pass the returned ID to `wait_job` as `{"jobId":"<id>","timeoutMs":20000}`. A bounded wait can return a queued or running job. Call again with the same ID, or use `get_job` after reconnecting.
5. Inspect the final status, device ID and error. Registered scenarios report their family-specific output in `result`. Title checks report the actual page title and can include a screenshot and Playwright trace on failure. Download a listed artifact with an authenticated GET to `/jobs/<id>/artifacts/<name>` using the client bearer token.

A compatible registered device can claim a queued job after reconnecting. Requests for an OS and fixture or scenario that no device has registered return an error. A running job whose worker session is lost receives the terminal status `unknown`; its result can no longer be confirmed. Submit a new job to run the check again.

## Upgrading an existing host

Start the updated host against its existing SQLite file and artifact directory. The host adds scenario tables and columns on startup, preserving device registrations, queued work and completed title-check results. As with earlier versions, a host restart marks in-flight jobs `unknown` and workers reconnect. Existing workers can register with their original payload and serve title checks. Existing clients can keep using `run_job`, `get_job`, `wait_job` and the artifact routes.

## Development and releases

Run `npm run typecheck`, `npm test` and `npm run smoke` before proposing changes. GitHub Actions runs these checks on both Windows and macOS. The default branch `dev` publishes prereleases. Stable releases come from `main`. See the [contribution and merge rules](CONTRIBUTING.md).
