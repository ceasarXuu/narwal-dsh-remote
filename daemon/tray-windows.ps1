# Lightweight Windows taskbar NotifyIcon helper for Narwal Daemon.
# Communicates strictly over authenticated loopback HTTP IPC (127.0.0.1).
# Zero native Node addons required.

$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$ipcUrl = $env:NARWAL_IPC_URL
$ipcToken = $env:NARWAL_IPC_TOKEN
$iconPath = $env:NARWAL_TRAY_ICON

if ([string]::IsNullOrWhiteSpace($ipcUrl) -or [string]::IsNullOrWhiteSpace($ipcToken)) {
    [Console]::Error.WriteLine('narwal-tray: missing NARWAL_IPC_URL or NARWAL_IPC_TOKEN')
    exit 2
}

$ipcUrl = $ipcUrl.TrimEnd('/')
$locale = [System.Globalization.CultureInfo]::CurrentUICulture.Name
if ([string]::IsNullOrWhiteSpace($locale)) {
    $locale = if ($env:NARWAL_TRAY_LOCALE) { $env:NARWAL_TRAY_LOCALE } else { 'en' }
}
$encodedLocale = [System.Uri]::EscapeDataString($locale)
$headers = @{
    Authorization = "Bearer $ipcToken"
    'Accept-Language' = $locale
}
$failures = 0

$notifyIcon = New-Object System.Windows.Forms.NotifyIcon
$notifyIcon.Text = 'Narwal'
$notifyIcon.Visible = $true

if ($iconPath -and (Test-Path -LiteralPath $iconPath)) {
    try {
        $notifyIcon.Icon = New-Object System.Drawing.Icon($iconPath)
    } catch {
        $notifyIcon.Icon = [System.Drawing.SystemIcons]::Application
    }
} else {
    $notifyIcon.Icon = [System.Drawing.SystemIcons]::Application
}

$contextMenu = New-Object System.Windows.Forms.ContextMenuStrip
$script:lastTrayJson = ''
$contextMenu.add_Opening({ Update-NarwalMenu })
$notifyIcon.ContextMenuStrip = $contextMenu
$notifyIcon.Add_MouseUp({
    param($sender, $e)
    if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
        try {
            $mi = [System.Windows.Forms.NotifyIcon].GetMethod(
                'ShowContextMenu',
                [System.Reflection.BindingFlags]'Instance,NonPublic'
            )
            if ($mi) { $mi.Invoke($notifyIcon, $null) }
        } catch {}
    }
})

function Invoke-NarwalAction {
    param(
        [string]$Action,
        [Nullable[bool]]$Enabled = $null
    )
    try {
        $payload = @{ action = $Action }
        if ($null -ne $Enabled) {
            $payload.enabled = [bool]$Enabled
        }
        $timeout = if ($Action -eq 'apply-plugin-update') { 90 } else { 15 }
        $body = ($payload | ConvertTo-Json -Compress)
        $resp = Invoke-RestMethod -Method Post -Uri "$ipcUrl/v1/action" -Headers $headers -ContentType 'application/json' -Body $body -TimeoutSec $timeout
        if (-not $resp -or $resp.ok -ne $true) {
            $errText = if ($resp -and $resp.error) { [string]$resp.error } else { 'action-failed' }
            [Console]::Error.WriteLine("narwal-tray: action $Action failed: $errText")
        }
    } catch {
        [Console]::Error.WriteLine("narwal-tray: action $Action failed: $($_.Exception.Message)")
    }
    $script:lastTrayJson = ''
    Update-NarwalMenu
}

function Update-NarwalMenu {
    try {
        $resp = Invoke-RestMethod -Method Get -Uri "$ipcUrl/v1/status?locale=$encodedLocale" -Headers $headers -TimeoutSec 2
        if (-not $resp -or -not $resp.ok -or -not $resp.status.tray) {
            return
        }
        $script:failures = 0
        $tray = $resp.status.tray
        $trayJson = ($tray | ConvertTo-Json -Depth 6 -Compress)
        if ($trayJson -eq $script:lastTrayJson) {
            return
        }
        $script:lastTrayJson = $trayJson
        $tip = [string]$tray.tooltip
        if ($tip.Length -gt 63) { $tip = $tip.Substring(0, 63) }
        $notifyIcon.Text = $tip

        $contextMenu.Items.Clear()
        foreach ($item in $tray.items) {
            if ($item.separator -eq $true) {
                $null = $contextMenu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
                continue
            }
            if ($item.kind -eq 'hint') {
                $menuItem = New-Object System.Windows.Forms.ToolStripMenuItem([string]$item.label)
                $menuItem.Enabled = $false
                $menuItem.ForeColor = [System.Drawing.SystemColors]::GrayText
                $null = $contextMenu.Items.Add($menuItem)
                continue
            }
            if ($item.kind -eq 'device') {
                $dot = switch ([string]$item.connectionMode) {
                    'lan' { [char]0x25CF }
                    'relay' { [char]0x25D0 }
                    default { [char]0x25CB }
                }
                $statusSuffix = if ($item.statusText) { "  ($($item.statusText))" } else { '' }
                $menuItem = New-Object System.Windows.Forms.ToolStripMenuItem("$dot $($item.label)$statusSuffix")
                $menuItem.Enabled = $false
                $null = $contextMenu.Items.Add($menuItem)
                continue
            }
            if ($item.kind -eq 'action') {
                $menuItem = New-Object System.Windows.Forms.ToolStripMenuItem([string]$item.label)
                $actionName = if ($item.action) { [string]$item.action } else { '' }
                $menuItem.Checked = $false
                $menuItem.Enabled = ([bool]$item.enabled) -and (-not [string]::IsNullOrWhiteSpace($actionName))
                if ($menuItem.Enabled) {
                    $menuItem.Tag = $actionName
                    $menuItem.Add_Click({
                        param($sender, $e)
                        $sender.Enabled = $false
                        Invoke-NarwalAction -Action ([string]$sender.Tag)
                    })
                }
                $null = $contextMenu.Items.Add($menuItem)
                continue
            }
            if ($item.kind -eq 'switch') {
                $menuItem = New-Object System.Windows.Forms.ToolStripMenuItem([string]$item.label)
                $menuItem.Enabled = [bool]$item.enabled
                $menuItem.Checked = [bool]$item.checked
                $menuItem.Tag = @{ action = [string]$item.action; checked = [bool]$item.checked }
                $menuItem.Add_Click({
                    param($sender, $e)
                    $meta = $sender.Tag
                    Invoke-NarwalAction -Action ([string]$meta.action) -Enabled (-not [bool]$meta.checked)
                })
                $null = $contextMenu.Items.Add($menuItem)
                continue
            }
            $menuItem = New-Object System.Windows.Forms.ToolStripMenuItem([string]$item.label)
            $menuItem.Enabled = $false
            $null = $contextMenu.Items.Add($menuItem)
        }
    } catch {
        $script:failures++
        if ($script:failures -ge 5) {
            $script:timer.Stop()
            $notifyIcon.Visible = $false
            $notifyIcon.Dispose()
            [System.Windows.Forms.Application]::Exit()
        }
    }
}

$powerModeHandler = [Microsoft.Win32.PowerModeChangedEventHandler]{
    param($sender, $e)
    if ($e.Mode -eq [Microsoft.Win32.PowerModes]::Resume) {
        try {
            Invoke-NarwalAction -Action 'system-wake'
        } catch {}
    }
}
[Microsoft.Win32.SystemEvents]::add_PowerModeChanged($powerModeHandler)

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 30000
$timer.Add_Tick({ Update-NarwalMenu })
$timer.Start()

Update-NarwalMenu
try {
    [System.Windows.Forms.Application]::Run()
} finally {
    try { [Microsoft.Win32.SystemEvents]::remove_PowerModeChanged($powerModeHandler) } catch {}
    $timer.Stop()
    $notifyIcon.Visible = $false
    $notifyIcon.Dispose()
}
