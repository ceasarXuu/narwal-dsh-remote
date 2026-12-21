# Lightweight Windows AC-power sleep guard helper for Narwal Daemon.
# Holds ES_CONTINUOUS | ES_SYSTEM_REQUIRED strictly while on AC power so display
# sleep and lock screen continue working normally. Exits when ParentPid exits.

param(
    [int]$ParentPid = 0
)

$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Windows.Forms
Add-Type -MemberDefinition @'
[DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)]
public static extern uint SetThreadExecutionState(uint esFlags);
'@ -Name 'NarwalPower' -Namespace 'Win32'

[uint32]$ES_CONTINUOUS = [uint32]2147483648
[uint32]$ES_SYSTEM_REQUIRED = [uint32]1
[uint32]$ASSERT_AC_FLAGS = $ES_CONTINUOUS -bor $ES_SYSTEM_REQUIRED

function Update-SleepAssertion {
    try {
        $powerLine = [System.Windows.Forms.SystemInformation]::PowerStatus.PowerLineStatus
        if ($powerLine -eq [System.Windows.Forms.PowerLineStatus]::Online) {
            $null = [Win32.NarwalPower]::SetThreadExecutionState($ASSERT_AC_FLAGS)
        } else {
            $null = [Win32.NarwalPower]::SetThreadExecutionState($ES_CONTINUOUS)
        }
    } catch {
        [Console]::Error.WriteLine("narwal-sleep-guard: SetThreadExecutionState failed: $($_.Exception.Message)")
    }
}

$powerModeHandler = [Microsoft.Win32.PowerModeChangedEventHandler]{
    param($sender, $e)
    if ($e.Mode -eq [Microsoft.Win32.PowerModes]::StatusChange -or $e.Mode -eq [Microsoft.Win32.PowerModes]::Resume) {
        Update-SleepAssertion
    }
}

$watchdogTimer = New-Object System.Windows.Forms.Timer
$watchdogTimer.Interval = 10000
$watchdogTimer.Add_Tick({
    if ($ParentPid -gt 0) {
        $parent = Get-Process -Id $ParentPid -ErrorAction SilentlyContinue
        if (-not $parent) {
            $watchdogTimer.Stop()
            [System.Windows.Forms.Application]::Exit()
        }
    }
})

[Microsoft.Win32.SystemEvents]::add_PowerModeChanged($powerModeHandler)

try {
    Update-SleepAssertion
    if ($ParentPid -gt 0) {
        $parent = Get-Process -Id $ParentPid -ErrorAction SilentlyContinue
        if (-not $parent) {
            exit 0
        }
        $watchdogTimer.Start()
    }
    [System.Windows.Forms.Application]::Run()
} finally {
    try { $watchdogTimer.Stop() } catch {}
    try { $watchdogTimer.Dispose() } catch {}
    try { [Microsoft.Win32.SystemEvents]::remove_PowerModeChanged($powerModeHandler) } catch {}
    try { $null = [Win32.NarwalPower]::SetThreadExecutionState($ES_CONTINUOUS) } catch {}
}
