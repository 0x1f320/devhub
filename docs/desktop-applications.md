# Verify a button in a running desktop application

Register an owned QA application's executable, an accessible button, a status label and the expected state transition in the worker's registry. A caller submits the scenario ID and OS. The worker locates one running instance of the registered executable, checks the initial text, invokes the button once and reads the same label until the expected text appears or three seconds elapse.

## Run the review example

Install the project's dependencies and configure the host and worker credentials as described in the [setup guide](../README.md). Run the following commands from the repository root in the signed-in user's unlocked desktop session. The example app opens with a **Draft** label and an **Approve** button. Leave it open.

On macOS, install Xcode Command Line Tools and grant Accessibility access to the process responsible for launching the worker in System Settings → Privacy & Security → Accessibility. The helper checks trust without requesting a permission prompt.

```sh
swiftc examples/qa/desktop/Review.swift -o examples/qa/desktop/Review
./examples/qa/desktop/Review &
export DEVHUB_SCENARIO_REGISTRY="$PWD/examples/qa/desktop/registry.json"
npm run worker
```

On 64-bit Windows, use Windows PowerShell 5.1 and .NET Framework 4.x with WPF. Run the worker and app as the same signed-in user at the same integrity level.

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File examples/qa/desktop/build.ps1
Start-Process .\examples\qa\desktop\Review.exe
$env:DEVHUB_SCENARIO_REGISTRY = (Resolve-Path .\examples\qa\desktop\registry.json).Path
npm run worker
```

With the worker online, call `run_scenario` with `{"os":"darwin","scenarioId":"approve-review"}` or use `win32` for Windows. Call `wait_job` with the returned job ID. A passing result includes `"initialText":"Draft"`, `"expectedText":"Approved"` and `"observed":"Approved"`. Close and relaunch the example to restore **Draft** before repeating the job.

## Register another application

Copy the [example registry](../examples/qa/desktop/registry.json). Place the owned test build inside the registry directory and restrict write access to trusted operators. Set both paths under `application` to executable files relative to the registry. Use forward slashes and name the executable inside a macOS app bundle, for example `Review.app/Contents/MacOS/Review`. The worker resolves symlinks before checking directory containment. The operator starts and resets the app.

| Field | macOS | Windows |
| --- | --- | --- |
| Application identity | Exact resolved executable path of an app in the current workspace | Exact executable path in the worker's session (including case) |
| `buttonId` | AXIdentifier on an AXButton supporting AXPress | AutomationId on a Button supporting InvokePattern |
| `statusId` | AXIdentifier on AXStaticText with a string AXValue | AutomationId on a Text element exposing its current text through Name |
| Search scope | The application's AX tree, capped at 2,048 elements | Descendants of the process's main window |
| `initialText`, `expectedText` | Two distinct strings, each up to 256 UTF-16 code units | Same |

Each ID must identify one control in scope and the two controls must have the registered process ID. The label must remain accessible through the same element after invocation. Missing or ambiguous targets fail before a press. A wrong initial or final value yields a failed job with an observed text excerpt. If the helper times out after invoking the button, inspect the app before retrying.

The host queues desktop jobs while all matching workers report an unavailable session. A session lost before execution produces `Interactive desktop session unavailable`. An untrusted macOS helper reports `Accessibility permission required for the worker`. Explicit Windows access-denied exceptions produce a permission error. A UIA provider that hides controls can instead produce a missing-control error. Interaction is limited to this one button and one text assertion. Custom-drawn controls require accessibility providers that expose those roles and identifiers.

## Verification coverage

Run `node --test test/desktop-application.test.ts` on each platform. The integration test builds an independent app in a temporary registry directory, launches it, invokes its button through the worker's registry and closes it. It checks an absent app, a missing button, the observed transition, a wrong initial value and a final-value timeout. A skipped platform, unavailable desktop or untrusted macOS session is labeled in the test output. Only a completed native interaction emits the “invoked Approve” diagnostic.

Development verification exercised AppKit and AX on macOS 26.5.1 arm64 with Swift 6.3.3. A separate helper launched through launchd without Accessibility trust returned the permission error. The unavailable-session test supplies a negative session probe. The Windows WPF/UIA integration test requires a Windows runner with an interactive desktop. Windows execution, elevated applications, secure desktops, multi-process interfaces and replacement of controls during a press were outside the local test environment.
