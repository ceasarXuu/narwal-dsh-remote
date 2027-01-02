# Lightweight Windows AC-power sleep guard helper for Narwal Daemon.
# Holds ES_CONTINUOUS | ES_SYSTEM_REQUIRED strictly while on AC power so display
# sleep and lock screen continue working normally. Exits when ParentPid exits.

param(
    [int]$ParentPid = 0
)

$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

namespace Win32 {
    public static class NarwalPower {
        public const uint POWER_REQUEST_CONTEXT_VERSION = 0;
        public const uint POWER_REQUEST_CONTEXT_SIMPLE_STRING = 0x1;

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct REASON_CONTEXT {
            public uint Version;
            public uint Flags;
            [MarshalAs(UnmanagedType.LPWStr)]
            public string SimpleReasonString;
        }

        public enum POWER_REQUEST_TYPE : int {
            PowerRequestDisplayRequired = 0,
            PowerRequestSystemRequired = 1,
            PowerRequestAwayModeRequired = 2,
            PowerRequestExecutionRequired = 3
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)]
        public static extern uint SetThreadExecutionState(uint esFlags);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr PowerCreateRequest(ref REASON_CONTEXT Context);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool PowerSetRequest(IntPtr PowerRequest, POWER_REQUEST_TYPE RequestType);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool PowerClearRequest(IntPtr PowerRequest, POWER_REQUEST_TYPE RequestType);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool CloseHandle(IntPtr hObject);
    }
}
'@

[uint32]$ES_CONTINUOUS = [uint32]2147483648
[uint32]$ES_SYSTEM_REQUIRED = [uint32]1
[uint32]$ASSERT_AC_FLAGS = $ES_CONTINUOUS -bor $ES_SYSTEM_REQUIRED

$script:powerReqHandle = [IntPtr]::Zero
$script:execReqHeld = $false
$script:sysReqHeld = $false
try {
    $ctx = New-Object Win32.NarwalPower+REASON_CONTEXT
    $ctx.Version = [Win32.NarwalPower]::POWER_REQUEST_CONTEXT_VERSION
    $ctx.Flags = [Win32.NarwalPower]::POWER_REQUEST_CONTEXT_SIMPLE_STRING
    $ctx.SimpleReasonString = 'Keep DeepSeek Harness reachable on AC power'
    $created = [Win32.NarwalPower]::PowerCreateRequest([ref]$ctx)
    if ($created -ne [IntPtr]::Zero -and $created -ne (New-Object IntPtr -1)) {
        $script:powerReqHandle = $created
    }
} catch {}

function Update-SleepAssertion {
    try {
        $powerLine = [System.Windows.Forms.SystemInformation]::PowerStatus.PowerLineStatus
        if ($powerLine -eq [System.Windows.Forms.PowerLineStatus]::Online) {
            $null = [Win32.NarwalPower]::SetThreadExecutionState($ASSERT_AC_FLAGS)
            if ($script:powerReqHandle -ne [IntPtr]::Zero) {
                if (-not $script:execReqHeld) {
                    $script:execReqHeld = [Win32.NarwalPower]::PowerSetRequest($script:powerReqHandle, [Win32.NarwalPower+POWER_REQUEST_TYPE]::PowerRequestExecutionRequired)
                }
                if (-not $script:sysReqHeld) {
                    $script:sysReqHeld = [Win32.NarwalPower]::PowerSetRequest($script:powerReqHandle, [Win32.NarwalPower+POWER_REQUEST_TYPE]::PowerRequestSystemRequired)
                }
            }
        } else {
            $null = [Win32.NarwalPower]::SetThreadExecutionState($ES_CONTINUOUS)
            if ($script:powerReqHandle -ne [IntPtr]::Zero) {
                if ($script:execReqHeld) {
                    try { $null = [Win32.NarwalPower]::PowerClearRequest($script:powerReqHandle, [Win32.NarwalPower+POWER_REQUEST_TYPE]::PowerRequestExecutionRequired) } catch {}
                    $script:execReqHeld = $false
                }
                if ($script:sysReqHeld) {
                    try { $null = [Win32.NarwalPower]::PowerClearRequest($script:powerReqHandle, [Win32.NarwalPower+POWER_REQUEST_TYPE]::PowerRequestSystemRequired) } catch {}
                    $script:sysReqHeld = $false
                }
            }
        }
    } catch {
        [Console]::Error.WriteLine("narwal-sleep-guard: sleep assertion update failed: $($_.Exception.Message)")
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
    if ($script:powerReqHandle -ne [IntPtr]::Zero) {
        if ($script:execReqHeld) {
            try { $null = [Win32.NarwalPower]::PowerClearRequest($script:powerReqHandle, [Win32.NarwalPower+POWER_REQUEST_TYPE]::PowerRequestExecutionRequired) } catch {}
            $script:execReqHeld = $false
        }
        if ($script:sysReqHeld) {
            try { $null = [Win32.NarwalPower]::PowerClearRequest($script:powerReqHandle, [Win32.NarwalPower+POWER_REQUEST_TYPE]::PowerRequestSystemRequired) } catch {}
            $script:sysReqHeld = $false
        }
        try { $null = [Win32.NarwalPower]::CloseHandle($script:powerReqHandle) } catch {}
        $script:powerReqHandle = [IntPtr]::Zero
    }
    try { $null = [Win32.NarwalPower]::SetThreadExecutionState($ES_CONTINUOUS) } catch {}
}
