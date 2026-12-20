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
$headers = @{ Authorization = "Bearer $ipcToken" }
$failures = 0

$notifyIcon = New-Object System.Windows.Forms.NotifyIcon
$notifyIcon.Text = 'Narwal Daemon'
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

function Invoke-NarwalAction {
    param([string]$Action)
    $actionOk = $false
    try {
        $body = (@{ action = $Action } | ConvertTo-Json -Compress)
        $resp = Invoke-RestMethod -Method Post -Uri "$ipcUrl/v1/action" -Headers $headers -ContentType 'application/json' -Body $body -TimeoutSec 5
        if ($resp -and $resp.ok -eq $true) {
            $actionOk = $true
        } else {
            $errText = if ($resp -and $resp.error) { [string]$resp.error } else { 'action-failed' }
            [Console]::Error.WriteLine("narwal-tray: action $Action failed: $errText")
        }
    } catch {
        [Console]::Error.WriteLine("narwal-tray: action $Action failed: $($_.Exception.Message)")
    }
    if ($Action -eq 'quit-daemon' -and $actionOk) {
        $script:timer.Stop()
        $notifyIcon.Visible = $false
        $notifyIcon.Dispose()
        [System.Windows.Forms.Application]::Exit()
    } else {
        $script:lastTrayJson = ''
        Update-NarwalMenu
    }
}

function Update-NarwalMenu {
    try {
        $resp = Invoke-RestMethod -Method Get -Uri "$ipcUrl/v1/status" -Headers $headers -TimeoutSec 2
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
            $menuItem = New-Object System.Windows.Forms.ToolStripMenuItem([string]$item.label)
            $menuItem.Enabled = [bool]$item.enabled
            $menuItem.Checked = [bool]$item.checked
            if ($item.action) {
                $actionName = [string]$item.action
                $menuItem.Tag = $actionName
                $menuItem.Add_Click({
                    param($sender, $e)
                    Invoke-NarwalAction -Action ([string]$sender.Tag)
                })
            }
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

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 30000
$timer.Add_Tick({ Update-NarwalMenu })
$timer.Start()

Update-NarwalMenu
[System.Windows.Forms.Application]::Run()

$timer.Stop()
$notifyIcon.Visible = $false
$notifyIcon.Dispose()
