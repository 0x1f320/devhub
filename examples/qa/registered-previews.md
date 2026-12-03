# Chromium checks against a running preview

Start the preview app before starting the check. Install Node.js 24.12 or later on the Windows or macOS worker, run `npm ci` in the DevHub checkout, then install its matching Chromium with `npx playwright install --only-shell chromium`. The worker must be able to resolve and connect to the app and its asset hosts directly. For HTTPS, Chromium must trust the certificate. A loopback address refers to the worker itself.

Set `DEVHUB_SCENARIO_REGISTRY` to the path of a local JSON file. For an app at `http://127.0.0.1:4173` that serves assets from port 4174, the following registry measures submitting its profile form. Adapt the URL, origins and test IDs to your own app.

```json
{
  "scenarios": [
    {
      "id": "preview-save-time",
      "kind": "chromium-performance",
      "url": "http://127.0.0.1:4173/profile",
      "allowedOrigins": ["http://127.0.0.1:4173", "http://127.0.0.1:4174"],
      "repetitions": 3,
      "steps": [
        { "action": "fill", "target": "name", "value": "Ada" },
        { "action": "click", "target": "save" },
        { "action": "assertText", "target": "status", "text": "Saved Ada" }
      ]
    }
  ]
}
```

For a single E2E run, use a distinct ID, set `kind` to `chromium-e2e` and omit `repetitions`. Both kinds accept 1–32 steps using the app’s `data-testid` attributes. Existing offline scenarios use `file` in place of both URL fields.

Register 1–32 exact HTTP(S) origins in canonical form, including any nondefault port. Include the starting origin and the origins needed for redirects, subframes, assets and API calls. Credentials, wildcards and path rules are unsupported. Chromium connects directly to permitted origins and drops other proxied traffic, including HTTP(S) redirects to a different loopback port. Service workers are disabled. Use a trusted preview app and test data suitable for repeated form submissions.

Restart each worker after editing its registry. Call `list_devices` to discover IDs, then call `run_scenario` with, for example, `{"os":"darwin","scenarioId":"preview-save-time"}`. The worker keeps target URLs, permitted origins, form values and steps in its local registry. Use `wait_job` or `get_job` to read the outcome.

## Reading the measurements

Each sample is elapsed wall-clock time in milliseconds, from immediately before navigation through completion of the final registered step. It includes redirects, the page load event, Playwright action waits and assertions. End with an assertion on the visible result when measuring an asynchronous action. The timer excludes browser launch, context and page creation, and cleanup.

A performance job runs 2–10 samples serially in one Chromium process with a fresh browser context per sample. Browser cookies and local storage start empty each time. Server-side data and caches may persist across samples. Results include the Chromium version, samples in execution order, repetition count, minimum, maximum and median (the mean of the middle two for an even count). E2E returns the duration and completed step count. A failed performance job returns any previously completed samples.
