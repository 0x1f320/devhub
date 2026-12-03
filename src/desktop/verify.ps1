param([Parameter(Mandatory)][string]$EncodedRequest)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$request = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($EncodedRequest)) | ConvertFrom-Json

# Compare the resolved names returned by Windows, including for short TEMP paths.
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class RegisteredImage {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint GetFinalPathNameByHandle(SafeFileHandle handle, StringBuilder path, uint size, uint flags);

    public static string Resolve(string path) {
        using (var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete)) {
            var buffer = new StringBuilder(32768);
            uint length = GetFinalPathNameByHandle(stream.SafeFileHandle, buffer, (uint)buffer.Capacity, 0);
            if (length == 0) throw new Win32Exception(Marshal.GetLastWin32Error());
            if (length >= buffer.Capacity) throw new IOException("Executable path exceeds the Windows path limit");
            return buffer.ToString();
        }
    }
}
'@

function Find-Control($root, $processId, $identifier, $type) {
  $condition = [Windows.Automation.AndCondition]::new(
    [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ProcessIdProperty, [int]$processId),
    [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::AutomationIdProperty, [string]$identifier)
  )
  $matchesById = $root.FindAll([Windows.Automation.TreeScope]::Descendants, $condition)
  if ($matchesById.Count -ne 1 -or $matchesById[0].Current.ControlType -ne $type) {
    throw "Expected one identified $($type.ProgrammaticName) control"
  }
  return $matchesById[0]
}

function Verify {
  $name = [IO.Path]::GetFileNameWithoutExtension($request.target)
  $sessionId = [Diagnostics.Process]::GetCurrentProcess().SessionId
  $registeredPath = [RegisteredImage]::Resolve($request.target)
  $candidates = @([Diagnostics.Process]::GetProcessesByName($name))
  $inSession = 0
  $apps = @(foreach ($candidate in $candidates) {
    if ($candidate.SessionId -ne $sessionId) { continue }
    $inSession++
    # Call the getter explicitly so an access-denied exception reaches catch.
    $module = $candidate.get_MainModule()
    if ([string]::Equals([RegisteredImage]::Resolve($module.FileName), $registeredPath, [StringComparison]::Ordinal)) {
      $candidate
    }
  })
  if ($apps.Count -ne 1) { throw "Expected exactly one running registered application, found $($apps.Count) (named processes: $($candidates.Count), in session: $inSession)" }
  $app = $apps[0]
  if ($app.MainWindowHandle -eq [IntPtr]::Zero) { throw 'Registered application has no main window' }
  $root = [Windows.Automation.AutomationElement]::FromHandle($app.MainWindowHandle)
  if ($root.Current.ProcessId -ne $app.Id) { throw 'Registered application window changed' }
  $button = Find-Control $root $app.Id $request.buttonId ([Windows.Automation.ControlType]::Button)
  $status = Find-Control $root $app.Id $request.statusId ([Windows.Automation.ControlType]::Text)
  $observed = $status.Current.Name
  if (![string]::Equals($observed, $request.initialText, [StringComparison]::Ordinal)) {
    return @{ ok = $false; error = 'Unexpected initial status text'; observed = $observed.Substring(0, [Math]::Min(256, $observed.Length)) }
  }
  $button.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
  $timer = [Diagnostics.Stopwatch]::StartNew()
  do {
    $observed = $status.Current.Name
    if ([string]::Equals($observed, $request.expectedText, [StringComparison]::Ordinal)) {
      return @{ ok = $true; observed = $observed }
    }
    Start-Sleep -Milliseconds 50
  } while ($timer.ElapsedMilliseconds -lt 3000)
  return @{ ok = $false; error = 'Unexpected final status text'; observed = $observed.Substring(0, [Math]::Min(256, $observed.Length)) }
}

try {
  $reply = Verify
} catch {
  $message = $_.Exception.Message
  for ($cause = $_.Exception; $null -ne $cause; $cause = $cause.InnerException) {
    if ($cause -is [UnauthorizedAccessException] -or $cause.HResult -eq -2147024891 -or
        ($cause -is [ComponentModel.Win32Exception] -and $cause.NativeErrorCode -eq 5)) {
      $message = 'Accessibility permission denied. Run the worker and test application at the same integrity level.'
      break
    }
  }
  $reply = @{ ok = $false; error = $message }
}
ConvertTo-Json -InputObject $reply -Compress
