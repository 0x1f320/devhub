param(
  [ValidateSet('probe', 'counter')][string]$Action,
  [ValidateRange(1, 10)][int]$Clicks = 1
)

$ErrorActionPreference = 'Stop'
# Open the input desktop for inspection only. A locked workstation switches to
# the secure desktop; session zero and disconnected desktops cannot run this job.
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class DevHubDesktop {
    [DllImport("user32.dll")]
    static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder name, int length, out int needed);
    [DllImport("user32.dll")]
    static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("wtsapi32.dll", CharSet = CharSet.Unicode)]
    static extern bool WTSQuerySessionInformation(IntPtr server, int session, int infoClass, out IntPtr buffer, out int bytes);
    [DllImport("wtsapi32.dll")]
    static extern void WTSFreeMemory(IntPtr buffer);

    public static bool Available(int session) {
        if (!Environment.UserInteractive || session == 0) return false;
        IntPtr state;
        int bytes;
        // WTSConnectState (8), WTSActive (0).
        if (!WTSQuerySessionInformation(IntPtr.Zero, session, 8, out state, out bytes)) return false;
        try {
            if (bytes < sizeof(int) || Marshal.ReadInt32(state) != 0) return false;
        } finally {
            WTSFreeMemory(state);
        }
        IntPtr desktop = OpenInputDesktop(0, false, 0x0001); // DESKTOP_READOBJECTS
        if (desktop == IntPtr.Zero) return false;
        try {
            var name = new StringBuilder(256);
            int needed;
            return GetUserObjectInformation(desktop, 2, name, name.Capacity * 2, out needed)
                && String.Equals(name.ToString(), "Default", StringComparison.OrdinalIgnoreCase);
        } finally {
            CloseDesktop(desktop);
        }
    }
}
'@

$available = [DevHubDesktop]::Available([System.Diagnostics.Process]::GetCurrentProcess().SessionId)
if ($Action -eq 'probe' -or !$available) {
  ConvertTo-Json -InputObject @{ available = $available } -Compress
  exit 0
}

Add-Type -AssemblyName System.Windows.Forms
$form = [System.Windows.Forms.Form]::new()
try {
  $form.Text = 'DevHub QA counter'
  $form.ClientSize = [System.Drawing.Size]::new(220, 95)
  $form.ShowInTaskbar = $false
  $label = [System.Windows.Forms.Label]::new()
  $label.Text = '0'
  $label.Location = [System.Drawing.Point]::new(16, 12)
  $button = [System.Windows.Forms.Button]::new()
  $button.Text = 'Increment'
  $button.Location = [System.Drawing.Point]::new(16, 48)
  $button.Add_Click({ $label.Text = ([int]$label.Text + 1).ToString() })
  $form.Controls.Add($label)
  $form.Controls.Add($button)
  $form.Show()
  [System.Windows.Forms.Application]::DoEvents()
  for ($i = 0; $i -lt $Clicks; $i++) { $button.PerformClick() }
  ConvertTo-Json -InputObject @{ available = $true; count = [int]$label.Text } -Compress
} finally {
  $form.Dispose()
}
