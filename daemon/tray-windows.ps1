# Windows 11 native Fluent rounded-corner WPF tray flyout helper for Narwal Daemon.
# Communicates strictly over authenticated loopback HTTP IPC (127.0.0.1) using
# non-blocking pooled HttpClient tasks so the UI thread never freezes.
# Zero native Node addons or external packages required.

$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Net.Http
Add-Type -AssemblyName PresentationFramework
Add-Type -AssemblyName PresentationCore
Add-Type -AssemblyName WindowsBase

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

# Pooled keep-alive loopback HttpClient (UseProxy=$false avoids WPAD stalls).
$httpHandler = New-Object System.Net.Http.HttpClientHandler
$httpHandler.UseProxy = $false
$script:httpClient = New-Object System.Net.Http.HttpClient($httpHandler)
$script:httpClient.Timeout = [TimeSpan]::FromSeconds(100)
$script:httpClient.DefaultRequestHeaders.Authorization = New-Object System.Net.Http.Headers.AuthenticationHeaderValue('Bearer', $ipcToken)
$script:httpClient.DefaultRequestHeaders.TryAddWithoutValidation('Accept-Language', $locale) | Out-Null

$script:failures = 0
$script:lastTray = $null
$script:lastClosedAt = [DateTime]::MinValue
$script:quitting = $false
$script:pendingTasks = New-Object System.Collections.ArrayList
$script:statusPollInFlight = $false
$script:switchSeq = 0
$script:inFlightSwitches = @{}
$script:switchControls = @{}
$script:headerSubtitleTb = $null
$script:renderedStructureKey = ''
$script:rebuildCount = 0

# Resource caches so theme brushes, fonts, and XAML templates are parsed once per theme.
$script:cachedThemeKey = ''
$script:cachedPalette = $null
$script:cachedBrushes = @{}
$script:cachedToggleStyle = $null
$script:cachedBtnTemplates = @{}
$script:cachedFont = New-Object System.Windows.Media.FontFamily('Segoe UI Variable Text, Segoe UI, Microsoft YaHei UI')
$script:brushConverter = New-Object System.Windows.Media.BrushConverter

# Ensure a single WPF Application context manages the Dispatcher and message loop.
$wpfApp = [System.Windows.Application]::Current
if ($null -eq $wpfApp) {
    $wpfApp = New-Object System.Windows.Application
}
$wpfApp.ShutdownMode = [System.Windows.ShutdownMode]::OnExplicitShutdown

# Transparent layered WPF window handles its own rounded border and soft shadow.
# Do NOT call DwmSetWindowAttribute(DWMWCP_ROUND) here — on Windows 11 it draws
# a second outer rounded frame around the transparent shadow margin.

function Get-Brush {
    param([string]$Hex)
    if ($script:cachedBrushes.ContainsKey($Hex)) {
        return $script:cachedBrushes[$Hex]
    }
    $b = $script:brushConverter.ConvertFromString($Hex)
    if ($b.CanFreeze) { $b.Freeze() }
    $script:cachedBrushes[$Hex] = $b
    return $b
}

function Get-IsLightTheme {
    try {
        $reg = Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize' -Name 'AppsUseLightTheme' -ErrorAction Stop
        return ([int]$reg.AppsUseLightTheme -eq 1)
    } catch {
        return $false
    }
}

function Get-ThemeContext {
    $isLight = Get-IsLightTheme
    $themeKey = if ($isLight) { 'light' } else { 'dark' }
    if ($themeKey -eq $script:cachedThemeKey -and $null -ne $script:cachedPalette) {
        return @{ Key = $themeKey; Pal = $script:cachedPalette; ToggleStyle = $script:cachedToggleStyle }
    }
    $script:cachedThemeKey = $themeKey
    $script:cachedBtnTemplates = @{}
    if ($isLight) {
        $pal = @{
            Bg = '#F9F9F9'
            Border = '#DEDEDE'
            Separator = '#E6E6E6'
            Text = '#1A1A1A'
            Secondary = '#6B6B6B'
            Hover = '#ECECEC'
            Accent = '#0067C0'
            AccentText = '#005A9E'
            TrackOff = '#DCDCDC'
            TrackOffBorder = '#9E9E9E'
            ThumbOff = '#5E5E5E'
            ThumbOn = '#FFFFFF'
            DotLan = '#107C10'
            DotRelay = '#0067C0'
            DotOffline = '#8A8886'
            QuitHover = '#FDECEC'
            QuitText = '#C42B1C'
            ShadowOpacity = 0.18
        }
    } else {
        $pal = @{
            Bg = '#2C2C2C'
            Border = '#444444'
            Separator = '#3E3E3E'
            Text = '#FFFFFF'
            Secondary = '#A8A8A8'
            Hover = '#383838'
            Accent = '#60CDFF'
            AccentText = '#60CDFF'
            TrackOff = '#3A3A3A'
            TrackOffBorder = '#8C8C8C'
            ThumbOff = '#D0D0D0'
            ThumbOn = '#0D1E2B'
            DotLan = '#34C759'
            DotRelay = '#60CDFF'
            DotOffline = '#8E8E93'
            QuitHover = '#422B2B'
            QuitText = '#FF7B72'
            ShadowOpacity = 0.35
        }
    }
    $toggleXaml = @"
<Style xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
       xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
       TargetType="CheckBox">
  <Setter Property="Cursor" Value="Hand"/>
  <Setter Property="VerticalAlignment" Value="Center"/>
  <Setter Property="Template">
    <Setter.Value>
      <ControlTemplate TargetType="CheckBox">
        <Border x:Name="Track" Width="36" Height="18" CornerRadius="9"
                Background="$($pal.TrackOff)" BorderBrush="$($pal.TrackOffBorder)" BorderThickness="1">
          <Ellipse x:Name="Thumb" Width="12" Height="12" Fill="$($pal.ThumbOff)"
                   HorizontalAlignment="Left" Margin="2,0,0,0" VerticalAlignment="Center"/>
        </Border>
        <ControlTemplate.Triggers>
          <Trigger Property="IsChecked" Value="True">
            <Setter TargetName="Track" Property="Background" Value="$($pal.Accent)"/>
            <Setter TargetName="Track" Property="BorderBrush" Value="$($pal.Accent)"/>
            <Setter TargetName="Thumb" Property="Fill" Value="$($pal.ThumbOn)"/>
            <Setter TargetName="Thumb" Property="HorizontalAlignment" Value="Right"/>
            <Setter TargetName="Thumb" Property="Margin" Value="0,0,2,0"/>
          </Trigger>
          <Trigger Property="IsEnabled" Value="False">
            <Setter Property="Opacity" Value="0.45"/>
          </Trigger>
        </ControlTemplate.Triggers>
      </ControlTemplate>
    </Setter.Value>
  </Setter>
</Style>
"@
    $script:cachedPalette = $pal
    $script:cachedToggleStyle = [System.Windows.Markup.XamlReader]::Parse($toggleXaml)
    return @{ Key = $themeKey; Pal = $pal; ToggleStyle = $script:cachedToggleStyle }
}

function Get-HoverButtonTemplate {
    param([string]$HoverHex)
    if ($script:cachedBtnTemplates.ContainsKey($HoverHex)) {
        return $script:cachedBtnTemplates[$HoverHex]
    }
    $xaml = @"
<ControlTemplate xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
                 xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
                 TargetType="Button">
  <Border x:Name="Bg" CornerRadius="6" Background="Transparent" Padding="10,7" Margin="0,1">
    <ContentPresenter HorizontalAlignment="Stretch" VerticalAlignment="Center"/>
  </Border>
  <ControlTemplate.Triggers>
    <Trigger Property="IsMouseOver" Value="True">
      <Setter TargetName="Bg" Property="Background" Value="$HoverHex"/>
    </Trigger>
    <Trigger Property="IsEnabled" Value="False">
      <Setter Property="Opacity" Value="0.5"/>
    </Trigger>
  </ControlTemplate.Triggers>
</ControlTemplate>
"@
    $tpl = [System.Windows.Markup.XamlReader]::Parse($xaml)
    $script:cachedBtnTemplates[$HoverHex] = $tpl
    return $tpl
}

function New-HoverRowButton {
    param(
        [string]$Label,
        [string]$TextHex,
        [string]$HoverHex,
        [bool]$IsEnabled = $true,
        [string]$FontWeight = 'Normal',
        [scriptblock]$OnClick = $null
    )
    $btn = New-Object System.Windows.Controls.Button
    $btn.Cursor = [System.Windows.Input.Cursors]::Hand
    $btn.IsEnabled = $IsEnabled
    $btn.HorizontalContentAlignment = [System.Windows.HorizontalAlignment]::Stretch
    $btn.Background = [System.Windows.Media.Brushes]::Transparent
    $btn.BorderThickness = New-Object System.Windows.Thickness(0)
    $btn.Padding = New-Object System.Windows.Thickness(0)
    $btn.Template = Get-HoverButtonTemplate -HoverHex $HoverHex

    $tb = New-Object System.Windows.Controls.TextBlock
    $tb.Text = $Label
    $tb.FontFamily = $script:cachedFont
    $tb.FontSize = 12.5
    $tb.FontWeight = [System.Windows.FontWeights]::$FontWeight
    $tb.Foreground = Get-Brush $TextHex
    $tb.TextTrimming = [System.Windows.TextTrimming]::CharacterEllipsis
    $btn.Content = $tb

    if ($OnClick -and $IsEnabled) {
        $btn.Add_Click($OnClick)
    }
    return $btn
}

function Load-HeaderIconSource {
    if (-not $iconPath -or -not (Test-Path -LiteralPath $iconPath)) {
        return $null
    }
    try {
        $ico = New-Object System.Drawing.Icon($iconPath, 32, 32)
        $bmpGdi = $ico.ToBitmap()
        $ms = New-Object System.IO.MemoryStream
        $bmpGdi.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
        $ms.Position = 0
        $bmp = New-Object System.Windows.Media.Imaging.BitmapImage
        $bmp.BeginInit()
        $bmp.StreamSource = $ms
        $bmp.CacheOption = [System.Windows.Media.BitmapCacheOption]::OnLoad
        $bmp.EndInit()
        $bmp.Freeze()
        $ms.Dispose()
        $bmpGdi.Dispose()
        $ico.Dispose()
        return $bmp
    } catch {
        return $null
    }
}

$script:headerIconSource = Load-HeaderIconSource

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

# Build persistent borderless WPF flyout window (268px logical width + 12px shadow pad each side).
$flyout = New-Object System.Windows.Window
$flyout.Width = 292
$flyout.SizeToContent = [System.Windows.SizeToContent]::Height
$flyout.WindowStyle = [System.Windows.WindowStyle]::None
$flyout.AllowsTransparency = $true
$flyout.Background = [System.Windows.Media.Brushes]::Transparent
$flyout.ShowInTaskbar = $false
$flyout.Topmost = $true
$flyout.ResizeMode = [System.Windows.ResizeMode]::NoResize
$flyout.ShowActivated = $true
$flyout.UseLayoutRounding = $true
$flyout.SnapsToDevicePixels = $true

$cardHost = New-Object System.Windows.Controls.Border
$cardHost.Margin = New-Object System.Windows.Thickness(12)
$cardHost.CornerRadius = New-Object System.Windows.CornerRadius(12)
$cardHost.BorderThickness = New-Object System.Windows.Thickness(1)
$cardHost.Padding = New-Object System.Windows.Thickness(8, 10, 8, 8)
$shadow = New-Object System.Windows.Media.Effects.DropShadowEffect
$shadow.BlurRadius = 20
$shadow.ShadowDepth = 4
$shadow.Direction = 270
$shadow.Color = [System.Windows.Media.Colors]::Black
$cardHost.Effect = $shadow

$contentStack = New-Object System.Windows.Controls.StackPanel
$cardHost.Child = $contentStack
$flyout.Content = $cardHost

function Hide-NarwalFlyout {
    if ($flyout.IsVisible) {
        $flyout.Hide()
        $script:lastClosedAt = [DateTime]::UtcNow
    }
}

# Non-blocking async HTTP task pump (runs only while HTTP tasks are in flight; 0% idle CPU).
$script:asyncTimer = New-Object System.Windows.Threading.DispatcherTimer
$script:asyncTimer.Interval = [TimeSpan]::FromMilliseconds(25)
$script:asyncTimer.Add_Tick({
    if ($script:quitting) {
        $script:asyncTimer.Stop()
        return
    }
    $i = 0
    while ($i -lt $script:pendingTasks.Count) {
        $entry = $script:pendingTasks[$i]
        $task = $entry.Task
        if (-not $task.IsCompleted) {
            $i++
            continue
        }
        $script:pendingTasks.RemoveAt($i)
        try {
            & $entry.OnDone $entry
        } catch {
            [Console]::Error.WriteLine("narwal-tray: async handler failed: $($_.Exception.Message)")
        } finally {
            if ($entry.Cts) { try { $entry.Cts.Dispose() } catch {} }
            if ($entry.Content) { try { $entry.Content.Dispose() } catch {} }
        }
    }
    if ($script:pendingTasks.Count -eq 0) {
        $script:asyncTimer.Stop()
    }
})

function Add-PendingTask {
    param($Entry)
    [void]$script:pendingTasks.Add($Entry)
    if (-not $script:asyncTimer.IsEnabled) {
        $script:asyncTimer.Start()
    }
}

function Exit-NarwalTray {
    if ($script:quitting) { return }
    $script:quitting = $true
    try { $pollTimer.Stop() } catch {}
    try { $script:asyncTimer.Stop() } catch {}
    try { Hide-NarwalFlyout } catch {}
    try { [Microsoft.Win32.SystemEvents]::remove_PowerModeChanged($powerModeHandler) } catch {}
    try {
        foreach ($entry in $script:pendingTasks) {
            if ($entry.Cts) { try { $entry.Cts.Cancel(); $entry.Cts.Dispose() } catch {} }
            if ($entry.Content) { try { $entry.Content.Dispose() } catch {} }
        }
        $script:pendingTasks.Clear()
    } catch {}
    try { if ($script:httpClient) { $script:httpClient.Dispose() } } catch {}
    try {
        $notifyIcon.Visible = $false
        $notifyIcon.Dispose()
    } catch {}
    try { $wpfApp.Shutdown() } catch {}
}

$flyout.Add_Deactivated({ Hide-NarwalFlyout })
$flyout.Add_PreviewKeyDown({
    param($sender, $e)
    if ($e.Key -eq [System.Windows.Input.Key]::Escape) {
        Hide-NarwalFlyout
        $e.Handled = $true
    }
})

function Start-AsyncAction {
    param(
        [string]$Action,
        [Nullable[bool]]$Enabled = $null,
        [int]$TimeoutSec = 15,
        $Context = $null,
        [scriptblock]$OnComplete = $null
    )
    $payload = @{ action = $Action }
    if ($null -ne $Enabled) {
        $payload.enabled = [bool]$Enabled
    }
    $body = ($payload | ConvertTo-Json -Compress)
    $content = New-Object System.Net.Http.StringContent($body, [System.Text.Encoding]::UTF8, 'application/json')
    $cts = New-Object System.Threading.CancellationTokenSource([TimeSpan]::FromSeconds($TimeoutSec))
    $task = $script:httpClient.PostAsync("$ipcUrl/v1/action", $content, $cts.Token)
    Add-PendingTask @{
        Task = $task
        Cts = $cts
        Content = $content
        Action = $Action
        Context = $Context
        OnComplete = $OnComplete
        OnDone = {
            param($e)
            $ok = $false
            try {
                if ($e.Task.IsCanceled) {
                    [Console]::Error.WriteLine("narwal-tray: action $($e.Action) timed out")
                } elseif ($e.Task.IsFaulted) {
                    $msg = if ($e.Task.Exception) { $e.Task.Exception.GetBaseException().Message } else { 'network-error' }
                    [Console]::Error.WriteLine("narwal-tray: action $($e.Action) failed: $msg")
                } else {
                    $respMsg = $e.Task.Result
                    try {
                        $txt = $respMsg.Content.ReadAsStringAsync().GetAwaiter().GetResult()
                        if ($respMsg.IsSuccessStatusCode -and $txt) {
                            $parsed = $txt | ConvertFrom-Json
                            $ok = [bool]($parsed -and $parsed.ok -eq $true)
                            if (-not $ok) {
                                $errText = if ($parsed -and $parsed.error) { [string]$parsed.error } else { 'action-failed' }
                                [Console]::Error.WriteLine("narwal-tray: action $($e.Action) failed: $errText")
                            }
                        } else {
                            [Console]::Error.WriteLine("narwal-tray: action $($e.Action) http $([int]$respMsg.StatusCode)")
                        }
                    } finally {
                        $respMsg.Dispose()
                    }
                }
            } catch {
                [Console]::Error.WriteLine("narwal-tray: action $($e.Action) error: $($_.Exception.Message)")
            }
            if ($e.OnComplete) {
                & $e.OnComplete $ok $e.Context
            }
        }
    }
}

function Add-Separator {
    param($Pal)
    $sep = New-Object System.Windows.Controls.Border
    $sep.Height = 1
    $sep.Margin = New-Object System.Windows.Thickness(6, 7, 6, 6)
    $sep.Background = Get-Brush $Pal.Separator
    [void]$contentStack.Children.Add($sep)
}

function Get-TrayStructureKey {
    param($Tray, [string]$ThemeKey)
    $sb = New-Object System.Text.StringBuilder
    [void]$sb.Append($ThemeKey).Append('|').Append([string]$Tray.title)
    foreach ($item in $Tray.items) {
        [void]$sb.Append('|').Append([string]$item.id).Append(':').Append([string]$item.kind)
        if ($item.kind -eq 'switch') {
            [void]$sb.Append(':').Append([string]$item.label)
        } else {
            [void]$sb.Append(':').Append([string]$item.label).Append(':').Append([string]$item.connectionMode).Append(':').Append([string]$item.statusText).Append(':').Append([string]$item.enabled)
        }
    }
    return $sb.ToString()
}

function Apply-NarwalTrayModel {
    param($Tray)
    if ($null -eq $Tray) { return }

    $theme = Get-ThemeContext
    $pal = $theme.Pal
    $structKey = Get-TrayStructureKey -Tray $Tray -ThemeKey $theme.Key

    # Fast in-place update path: never tear down WPF controls while structure & theme are unchanged.
    if ($structKey -eq $script:renderedStructureKey -and $contentStack.Children.Count -gt 0) {
        if ($null -ne $script:headerSubtitleTb) {
            $script:headerSubtitleTb.Text = if ($Tray.statusText) { [string]$Tray.statusText } else { '' }
        }
        foreach ($item in $Tray.items) {
            if ($item.kind -ne 'switch') { continue }
            $swId = [string]$item.id
            if ($script:inFlightSwitches.ContainsKey($swId)) { continue }
            if ($script:switchControls.ContainsKey($swId)) {
                $ctrl = $script:switchControls[$swId]
                $desired = [bool]$item.checked
                if ([bool]$ctrl.IsChecked -ne $desired) {
                    $ctrl.IsChecked = $desired
                }
                $desiredEnabled = [bool]$item.enabled
                if ([bool]$ctrl.IsEnabled -ne $desiredEnabled) {
                    $ctrl.IsEnabled = $desiredEnabled
                }
            }
        }
        return
    }

    $script:rebuildCount++
    $script:renderedStructureKey = $structKey
    $script:switchControls = @{}
    $script:headerSubtitleTb = $null
    $font = $script:cachedFont
    $toggleStyle = $theme.ToggleStyle

    $cardHost.Background = Get-Brush $pal.Bg
    $cardHost.BorderBrush = Get-Brush $pal.Border
    $shadow.Opacity = [double]$pal.ShadowOpacity

    $contentStack.Children.Clear()

    # Header: Rounded App color icon + Narwal + summary subtitle
    $headerGrid = New-Object System.Windows.Controls.Grid
    $headerGrid.Margin = New-Object System.Windows.Thickness(6, 2, 6, 6)
    $colIcon = New-Object System.Windows.Controls.ColumnDefinition
    $colIcon.Width = [System.Windows.GridLength]::Auto
    $colText = New-Object System.Windows.Controls.ColumnDefinition
    $colText.Width = New-Object System.Windows.GridLength(1, [System.Windows.GridUnitType]::Star)
    [void]$headerGrid.ColumnDefinitions.Add($colIcon)
    [void]$headerGrid.ColumnDefinitions.Add($colText)

    if ($null -ne $script:headerIconSource) {
        $iconBorder = New-Object System.Windows.Controls.Border
        $iconBorder.Width = 24
        $iconBorder.Height = 24
        $iconBorder.CornerRadius = New-Object System.Windows.CornerRadius(5)
        $iconBorder.Margin = New-Object System.Windows.Thickness(0, 0, 9, 0)
        $iconBorder.VerticalAlignment = [System.Windows.VerticalAlignment]::Center
        $iconBorder.ClipToBounds = $true
        $imgBrush = New-Object System.Windows.Media.ImageBrush($script:headerIconSource)
        $imgBrush.Stretch = [System.Windows.Media.Stretch]::UniformToFill
        $iconBorder.Background = $imgBrush
        [System.Windows.Controls.Grid]::SetColumn($iconBorder, 0)
        [void]$headerGrid.Children.Add($iconBorder)
    }

    $titleStack = New-Object System.Windows.Controls.StackPanel
    $titleStack.VerticalAlignment = [System.Windows.VerticalAlignment]::Center
    $titleTb = New-Object System.Windows.Controls.TextBlock
    $titleTb.Text = if ($Tray.title) { [string]$Tray.title } else { 'Narwal' }
    $titleTb.FontFamily = $font
    $titleTb.FontSize = 13.5
    $titleTb.FontWeight = [System.Windows.FontWeights]::SemiBold
    $titleTb.Foreground = Get-Brush $pal.Text
    [void]$titleStack.Children.Add($titleTb)

    $subTb = New-Object System.Windows.Controls.TextBlock
    $subTb.Text = if ($Tray.statusText) { [string]$Tray.statusText } else { '' }
    $subTb.FontFamily = $font
    $subTb.FontSize = 11
    $subTb.Foreground = Get-Brush $pal.Secondary
    $subTb.TextTrimming = [System.Windows.TextTrimming]::CharacterEllipsis
    $script:headerSubtitleTb = $subTb
    [void]$titleStack.Children.Add($subTb)

    [System.Windows.Controls.Grid]::SetColumn($titleStack, 1)
    [void]$headerGrid.Children.Add($titleStack)
    [void]$contentStack.Children.Add($headerGrid)

    foreach ($item in $Tray.items) {
        if ($item.separator -eq $true) {
            Add-Separator -Pal $pal
            continue
        }

        if ($item.kind -eq 'hint') {
            $hint = New-Object System.Windows.Controls.TextBlock
            $hint.Text = [string]$item.label
            $hint.FontFamily = $font
            $hint.FontSize = 11.5
            $hint.LineHeight = 16
            $hint.Foreground = Get-Brush $pal.Secondary
            $hint.TextWrapping = [System.Windows.TextWrapping]::Wrap
            $hint.Margin = New-Object System.Windows.Thickness(6, 0, 6, 2)
            [void]$contentStack.Children.Add($hint)
            continue
        }

        if ($item.kind -eq 'header') {
            $hdr = New-Object System.Windows.Controls.TextBlock
            $hdr.Text = [string]$item.label
            $hdr.FontFamily = $font
            $hdr.FontSize = 11
            $hdr.FontWeight = [System.Windows.FontWeights]::SemiBold
            $hdr.Foreground = Get-Brush $pal.Secondary
            $hdr.Margin = New-Object System.Windows.Thickness(6, 0, 6, 4)
            [void]$contentStack.Children.Add($hdr)
            continue
        }

        if ($item.kind -eq 'empty') {
            $emp = New-Object System.Windows.Controls.TextBlock
            $emp.Text = [string]$item.label
            $emp.FontFamily = $font
            $emp.FontSize = 12
            $emp.Foreground = Get-Brush $pal.Secondary
            $emp.Margin = New-Object System.Windows.Thickness(8, 3, 8, 3)
            [void]$contentStack.Children.Add($emp)
            continue
        }

        if ($item.kind -eq 'device') {
            $row = New-Object System.Windows.Controls.Grid
            $row.Margin = New-Object System.Windows.Thickness(8, 4, 8, 4)
            $cDot = New-Object System.Windows.Controls.ColumnDefinition
            $cDot.Width = [System.Windows.GridLength]::Auto
            $cName = New-Object System.Windows.Controls.ColumnDefinition
            $cName.Width = New-Object System.Windows.GridLength(1, [System.Windows.GridUnitType]::Star)
            $cBadge = New-Object System.Windows.Controls.ColumnDefinition
            $cBadge.Width = [System.Windows.GridLength]::Auto
            [void]$row.ColumnDefinitions.Add($cDot)
            [void]$row.ColumnDefinitions.Add($cName)
            [void]$row.ColumnDefinitions.Add($cBadge)

            $dotHex = switch ([string]$item.connectionMode) {
                'lan' { $pal.DotLan }
                'relay' { $pal.DotRelay }
                default { $pal.DotOffline }
            }
            $dot = New-Object System.Windows.Shapes.Ellipse
            $dot.Width = 7
            $dot.Height = 7
            $dot.Fill = Get-Brush $dotHex
            $dot.VerticalAlignment = [System.Windows.VerticalAlignment]::Center
            $dot.Margin = New-Object System.Windows.Thickness(0, 0, 8, 0)
            [System.Windows.Controls.Grid]::SetColumn($dot, 0)
            [void]$row.Children.Add($dot)

            $nameTb = New-Object System.Windows.Controls.TextBlock
            $nameTb.Text = [string]$item.label
            $nameTb.FontFamily = $font
            $nameTb.FontSize = 12.5
            $nameTb.Foreground = if ($item.connected -eq $true) { Get-Brush $pal.Text } else { Get-Brush $pal.Secondary }
            $nameTb.TextTrimming = [System.Windows.TextTrimming]::CharacterEllipsis
            $nameTb.VerticalAlignment = [System.Windows.VerticalAlignment]::Center
            [System.Windows.Controls.Grid]::SetColumn($nameTb, 1)
            [void]$row.Children.Add($nameTb)

            if ($item.statusText) {
                $badgeTb = New-Object System.Windows.Controls.TextBlock
                $badgeTb.Text = [string]$item.statusText
                $badgeTb.FontFamily = $font
                $badgeTb.FontSize = 11
                $badgeTb.FontWeight = [System.Windows.FontWeights]::Medium
                $badgeTb.Foreground = if ($item.connectionMode -eq 'lan' -or $item.connectionMode -eq 'relay') { Get-Brush $dotHex } else { Get-Brush $pal.Secondary }
                $badgeTb.Margin = New-Object System.Windows.Thickness(8, 0, 0, 0)
                $badgeTb.VerticalAlignment = [System.Windows.VerticalAlignment]::Center
                [System.Windows.Controls.Grid]::SetColumn($badgeTb, 2)
                [void]$row.Children.Add($badgeTb)
            }
            [void]$contentStack.Children.Add($row)
            continue
        }

        if ($item.kind -eq 'switch') {
            $row = New-Object System.Windows.Controls.Grid
            $row.Margin = New-Object System.Windows.Thickness(8, 4, 6, 4)
            $cLbl = New-Object System.Windows.Controls.ColumnDefinition
            $cLbl.Width = New-Object System.Windows.GridLength(1, [System.Windows.GridUnitType]::Star)
            $cSw = New-Object System.Windows.Controls.ColumnDefinition
            $cSw.Width = [System.Windows.GridLength]::Auto
            [void]$row.ColumnDefinitions.Add($cLbl)
            [void]$row.ColumnDefinitions.Add($cSw)

            $lbl = New-Object System.Windows.Controls.TextBlock
            $lbl.Text = [string]$item.label
            $lbl.FontFamily = $font
            $lbl.FontSize = 12.5
            $lbl.Foreground = Get-Brush $pal.Text
            $lbl.TextTrimming = [System.Windows.TextTrimming]::CharacterEllipsis
            $lbl.VerticalAlignment = [System.Windows.VerticalAlignment]::Center
            $lbl.Margin = New-Object System.Windows.Thickness(0, 0, 10, 0)
            [System.Windows.Controls.Grid]::SetColumn($lbl, 0)
            [void]$row.Children.Add($lbl)

            $sw = New-Object System.Windows.Controls.CheckBox
            $sw.Style = $toggleStyle
            $swId = [string]$item.id
            $sw.IsChecked = if ($script:inFlightSwitches.ContainsKey($swId)) { [bool]$script:inFlightSwitches[$swId].Target } else { [bool]$item.checked }
            $sw.IsEnabled = [bool]$item.enabled
            $sw.Tag = @{ Id = $swId; Action = [string]$item.action }
            $sw.Add_Click({
                param($sender, $e)
                $meta = $sender.Tag
                $id = [string]$meta.Id
                $act = [string]$meta.Action
                $target = [bool]$sender.IsChecked
                $prev = (-not $target)

                # Instant optimistic update on UI thread — zero synchronous IPC, zero rebuild.
                $script:switchSeq++
                $seq = $script:switchSeq
                $script:inFlightSwitches[$id] = @{ Seq = $seq; Target = $target }
                if ($null -ne $script:lastTray -and $null -ne $script:lastTray.items) {
                    foreach ($it in $script:lastTray.items) {
                        if ([string]$it.id -eq $id) { $it.checked = $target; break }
                    }
                }

                $ctx = @{ Id = $id; Seq = $seq; Prev = $prev }
                Start-AsyncAction -Action $act -Enabled $target -TimeoutSec 15 -Context $ctx -OnComplete {
                    param($ok, $c)
                    $cid = [string]$c.Id
                    $cseq = [int]$c.Seq
                    $cprev = [bool]$c.Prev
                    if (-not $script:inFlightSwitches.ContainsKey($cid) -or $script:inFlightSwitches[$cid].Seq -ne $cseq) {
                        return
                    }
                    $script:inFlightSwitches.Remove($cid)
                    if (-not $ok) {
                        if ($null -ne $script:lastTray -and $null -ne $script:lastTray.items) {
                            foreach ($it in $script:lastTray.items) {
                                if ([string]$it.id -eq $cid) { $it.checked = $cprev; break }
                            }
                        }
                        if ($script:switchControls.ContainsKey($cid)) {
                            $script:switchControls[$cid].IsChecked = $cprev
                        }
                    }
                    Start-AsyncStatusPoll
                }
            })
            $script:switchControls[$swId] = $sw
            [System.Windows.Controls.Grid]::SetColumn($sw, 1)
            [void]$row.Children.Add($sw)
            [void]$contentStack.Children.Add($row)
            continue
        }

        if ($item.kind -eq 'action') {
            $actionName = if ($item.action) { [string]$item.action } else { '' }
            $enabled = ([bool]$item.enabled) -and (-not [string]::IsNullOrWhiteSpace($actionName))
            $isQuit = ($actionName -eq 'quit-daemon')
            $textHex = if ($isQuit) { $pal.QuitText } else { $pal.AccentText }
            $hoverHex = if ($isQuit) { $pal.QuitHover } else { $pal.Hover }
            $weight = if ($isQuit) { 'Normal' } else { 'SemiBold' }

            $btn = New-HoverRowButton -Label ([string]$item.label) -TextHex $textHex -HoverHex $hoverHex -IsEnabled $enabled -FontWeight $weight -OnClick {
                param($sender, $e)
                $sender.IsEnabled = $false
                $act = [string]$sender.Tag
                if ($act -eq 'quit-daemon') {
                    Hide-NarwalFlyout
                    Start-AsyncAction -Action 'quit-daemon' -TimeoutSec 3 -OnComplete {
                        param($ok)
                        Exit-NarwalTray
                    }
                    return
                }
                $timeout = if ($act -eq 'apply-plugin-update') { 90 } else { 15 }
                Start-AsyncAction -Action $act -TimeoutSec $timeout -OnComplete {
                    param($ok)
                    Start-AsyncStatusPoll
                }
            }
            $btn.Tag = $actionName
            [void]$contentStack.Children.Add($btn)
            continue
        }
    }
}

function Start-AsyncStatusPoll {
    if ($script:quitting -or $script:statusPollInFlight) { return }
    $script:statusPollInFlight = $true
    $cts = New-Object System.Threading.CancellationTokenSource([TimeSpan]::FromSeconds(3))
    $task = $script:httpClient.GetAsync("$ipcUrl/v1/status?locale=$encodedLocale", $cts.Token)
    Add-PendingTask @{
        Task = $task
        Cts = $cts
        Content = $null
        Action = 'status-poll'
        OnComplete = $null
        OnDone = {
            param($e)
            $script:statusPollInFlight = $false
            try {
                if ($e.Task.IsCanceled -or $e.Task.IsFaulted) {
                    $script:failures++
                    if ($script:failures -ge 5) { Exit-NarwalTray }
                    return
                }
                $respMsg = $e.Task.Result
                try {
                    if (-not $respMsg.IsSuccessStatusCode) {
                        $script:failures++
                        if ($script:failures -ge 5) { Exit-NarwalTray }
                        return
                    }
                    $txt = $respMsg.Content.ReadAsStringAsync().GetAwaiter().GetResult()
                    $resp = $txt | ConvertFrom-Json
                } finally {
                    $respMsg.Dispose()
                }
                if (-not $resp -or -not $resp.ok -or -not $resp.status.tray) {
                    return
                }
                $script:failures = 0
                $tray = $resp.status.tray
                $script:lastTray = $tray
                $tip = [string]$tray.tooltip
                if ($tip.Length -gt 63) { $tip = $tip.Substring(0, 63) }
                $notifyIcon.Text = $tip
                if ($flyout.IsVisible) {
                    $prevH = $flyout.ActualHeight
                    Apply-NarwalTrayModel -Tray $tray
                    if ($flyout.ActualHeight -ne $prevH) {
                        Position-NarwalFlyout
                    }
                } elseif ($script:renderedStructureKey -eq '') {
                    # Pre-warm WPF visual tree once in background so the first tray click opens instantly.
                    Apply-NarwalTrayModel -Tray $tray
                }
            } catch {
                $script:failures++
                if ($script:failures -ge 5) { Exit-NarwalTray }
            }
        }
    }
}

function Get-DpiScale {
    try {
        $src = [System.Windows.PresentationSource]::FromVisual($flyout)
        if ($null -ne $src -and $null -ne $src.CompositionTarget) {
            return @{
                X = [double]$src.CompositionTarget.TransformFromDevice.M11
                Y = [double]$src.CompositionTarget.TransformFromDevice.M22
            }
        }
    } catch {}
    try {
        $g = [System.Drawing.Graphics]::FromHwnd([IntPtr]::Zero)
        $sx = 96.0 / [double]$g.DpiX
        $sy = 96.0 / [double]$g.DpiY
        $g.Dispose()
        return @{ X = $sx; Y = $sy }
    } catch {
        return @{ X = 1.0; Y = 1.0 }
    }
}

function Position-NarwalFlyout {
    $dpi = Get-DpiScale
    $cursor = [System.Windows.Forms.Cursor]::Position
    $cursorX = [double]$cursor.X * $dpi.X
    $work = [System.Windows.SystemParameters]::WorkArea

    $flyout.UpdateLayout()
    $h = $flyout.ActualHeight
    if ($h -le 40) {
        $cardHost.Measure((New-Object System.Windows.Size($flyout.Width, [double]::PositiveInfinity)))
        $h = $cardHost.DesiredSize.Height + 24
    }

    $left = $cursorX - ($flyout.Width / 2.0)
    $minLeft = $work.Left + 4
    $maxLeft = $work.Right - $flyout.Width + 4
    if ($left -lt $minLeft) { $left = $minLeft }
    if ($left -gt $maxLeft) { $left = $maxLeft }

    # Align bottom of the visible card (~12px inside the transparent margin) cleanly above the taskbar.
    $top = $work.Bottom - $h + 4
    if ($top -lt $work.Top) { $top = $work.Top }

    $flyout.Left = $left
    $flyout.Top = $top
}

function Show-NarwalFlyout {
    if ($flyout.IsVisible) {
        Hide-NarwalFlyout
        return
    }
    if (([DateTime]::UtcNow - $script:lastClosedAt).TotalMilliseconds -lt 220) {
        return
    }
    if ($null -ne $script:lastTray) {
        Apply-NarwalTrayModel -Tray $script:lastTray
    }
    $flyout.Opacity = 0
    $flyout.Left = -10000
    $flyout.Top = -10000
    $flyout.Show()
    Position-NarwalFlyout
    $flyout.Opacity = 1
    $flyout.Activate() | Out-Null
    # Refresh live state asynchronously without blocking the flyout open.
    Start-AsyncStatusPoll
}

$notifyIcon.Add_MouseUp({
    param($sender, $e)
    if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left -or $e.Button -eq [System.Windows.Forms.MouseButtons]::Right) {
        Show-NarwalFlyout
    }
})

$powerModeHandler = [Microsoft.Win32.PowerModeChangedEventHandler]{
    param($sender, $e)
    if ($e.Mode -eq [Microsoft.Win32.PowerModes]::Resume) {
        try {
            $flyout.Dispatcher.BeginInvoke([Action]{
                Start-AsyncAction -Action 'system-wake' -TimeoutSec 15
            }) | Out-Null
        } catch {}
    }
}
[Microsoft.Win32.SystemEvents]::add_PowerModeChanged($powerModeHandler)

$pollTimer = New-Object System.Windows.Threading.DispatcherTimer
$pollTimer.Interval = [TimeSpan]::FromSeconds(30)
$pollTimer.Add_Tick({ Start-AsyncStatusPoll })
$pollTimer.Start()

Start-AsyncStatusPoll
try {
    $wpfApp.Run() | Out-Null
} finally {
    Exit-NarwalTray
}
