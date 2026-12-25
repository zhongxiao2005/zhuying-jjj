# Windows PowerShell 5.1 需要用带 BOM 的 UTF-8 保存本文件。
param([switch]$StopOnly)
$ErrorActionPreference = 'Stop'
$root = (Get-Item -LiteralPath (Join-Path $PSScriptRoot '..')).FullName
$toolsDir = Join-Path $root '.tools'
[IO.Directory]::CreateDirectory($toolsDir) | Out-Null
$url = 'http://127.0.0.1:5173/'

# 每个工程目录一个窗口。重复双击仅通知该目录下已有的控制器。
$hasher = [Security.Cryptography.SHA256]::Create()
try {
    $digest = $hasher.ComputeHash([Text.Encoding]::UTF8.GetBytes($root.ToUpperInvariant()))
} finally { $hasher.Dispose() }
$key = 'Local\ZhuyingControl-' + [BitConverter]::ToString($digest, 0, 12)
$wake = [Threading.EventWaitHandle]::new($false, [Threading.EventResetMode]::AutoReset, "$key-Wake")
$stopRequest = [Threading.EventWaitHandle]::new($false, [Threading.EventResetMode]::AutoReset, "$key-Stop")
$created = $false
$mutex = [Threading.Mutex]::new($true, $key, [ref]$created)
if (-not $created) {
    if ($StopOnly) { [void]$stopRequest.Set() }
    else { [void]$wake.Set() }
    $stopRequest.Dispose()
    $wake.Dispose()
    $mutex.Dispose()
    exit 0
}

function Start-ControlProcess([ValidateSet('start','stop')]$action) {
    # Windows 后台子进程可能保留启动日志句柄。停止不能依赖重新打开同一个文件。
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = $env:ComSpec
    $info.WorkingDirectory = $root
    $info.Arguments = "/d /c scripts\system.cmd $action > .tools\system-$action.log 2>&1"
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardInput = $true
    $proc = [Diagnostics.Process]::Start($info)
    $proc.StandardInput.Close()
    return $proc
}

try {
    Add-Type -AssemblyName System.Windows.Forms
    if ($StopOnly) {
        try {
            $proc = Start-ControlProcess stop
            $proc.WaitForExit()
            $code = $proc.ExitCode
            $proc.Dispose()
        } catch { $code = 1 }
        if ($code -ne 0 -and $env:BROWSER -ne 'none') {
            [void][Windows.Forms.MessageBox]::Show('未能完全停止，请检查 .tools\system-stop.log 后重试。','逐影京津冀')
        }
        exit $code
    }
    Add-Type -AssemblyName System.Drawing
    [Windows.Forms.Application]::EnableVisualStyles()
    $form = [Windows.Forms.Form]::new()
    $form.Text = '逐影京津冀 · 系统管理'
    $form.StartPosition = 'CenterScreen'
    $form.FormBorderStyle = 'FixedSingle'
    $form.MaximizeBox = $false
    $form.AutoScaleMode = 'Dpi'
    $form.Font = [Drawing.Font]::new('Microsoft YaHei UI', 10)
    $form.ClientSize = [Drawing.Size]::new(638, 548)
    $form.BackColor = [Drawing.ColorTranslator]::FromHtml('#101E30')
    $form.ForeColor = [Drawing.Color]::White

    function New-ControlLabel($text, $y, $h) {
        $label = [Windows.Forms.Label]::new()
        $label.Text = $text
        $label.SetBounds(22, $y, 594, $h)
        $form.Controls.Add($label)
        return $label
    }
    function New-ControlButton($text, $x, $w) {
        $button = [Windows.Forms.Button]::new()
        $button.Text = $text
        $button.SetBounds($x, 84, $w, 39)
        $button.FlatStyle = 'Flat'
        $button.FlatAppearance.BorderColor = [Drawing.ColorTranslator]::FromHtml('#42586E')
        $button.BackColor = [Drawing.ColorTranslator]::FromHtml('#21374C')
        $button.Cursor = 'Hand'
        $form.Controls.Add($button)
        return $button
    }
    $heading = New-ControlLabel '逐影京津冀' 14 34
    $heading.Width = 165
    $heading.Font = [Drawing.Font]::new($form.Font.FontFamily, 15, [Drawing.FontStyle]::Bold)
    $stateLabel = New-ControlLabel '正在准备…' 21 25
    $stateLabel.SetBounds(190,21,424,25)
    $stateLabel.TextAlign = 'TopRight'
    $stateLabel.ForeColor = [Drawing.ColorTranslator]::FromHtml('#62DCD4')
    $detail = New-ControlLabel '' 51 29
    $detail.ForeColor = [Drawing.ColorTranslator]::FromHtml('#CEDDEC')
    $openButton = New-ControlButton '打开地图' 24 188
    $startButton = New-ControlButton '重新启动' 225 188
    $stopButton = New-ControlButton '一键停止系统' 426 188
    $stopButton.BackColor = [Drawing.ColorTranslator]::FromHtml('#D9A570')
    $stopButton.ForeColor = $form.BackColor
    $tip = New-ControlLabel '最小化可保持运行。关闭窗口会停止本项目的服务。' 133 24
    $tip.Font = [Drawing.Font]::new($form.Font.FontFamily, 9)
    $tip.ForeColor = [Drawing.ColorTranslator]::FromHtml('#9EB6D0')

    $state = @{ process = $null; phase = 'init'; closing = $false; restart = $false; stopping = $false }
    . (Join-Path $PSScriptRoot 'control-sources.ps1')
    function Show-ControlWindow {
        $form.WindowState = 'Normal'
        $form.Show()
        $form.Activate()
    }
    function Open-SystemMap {
        try { [Diagnostics.Process]::Start($url) | Out-Null }
        catch { $detail.Text = "请在浏览器中打开 $url" }
    }
    function Set-ControlError($label) {
        $detail.Text = "请检查 .tools\system-$($state.phase).log 后重试。"
        $state.phase = if ($state.phase -eq 'stop') { 'stopFailed' } else { 'failed' }
        $state.closing = $state.restart = $state.stopping = $false
        $stateLabel.Text = $label
        $startButton.Enabled = $stopButton.Enabled = $true
        $openButton.Enabled = $false
    }
    function Invoke-SystemAction([ValidateSet('start','stop')]$action) {
        if ($action -eq 'stop' -and $sources.action -in 'update','import') {
            $state.stopping = $true
            $startButton.Enabled = $stopButton.Enabled = $false
            $stateLabel.Text = '等待本次操作结束后停止'
            return
        }
        $state.phase = $action
        Reset-SourcePanel
        $openButton.Enabled = $startButton.Enabled = $false
        $stopButton.Enabled = ($action -eq 'start')
        if ($action -eq 'start') {
            $stateLabel.Text = '正在启动系统…'
            $detail.Text = '正在检查本地数据库、后端和地图服务。首次启动可能需要几分钟。'
        } else {
            $stateLabel.Text = '正在停止系统…'
            $detail.Text = '等待本地服务安全退出，请稍候。'
        }
        try {
            $state.process = Start-ControlProcess $action
        } catch { Set-ControlError '无法执行服务脚本' }
    }
    function Request-SystemStop {
        $state.restart = $false
        if ($state.phase -eq 'start') {
            $state.stopping = $true
            $stopButton.Enabled = $false
            $stateLabel.Text = '已收到停止请求'
            $detail.Text = '启动脚本结束后将自动停止，避免留下后台进程。'
        } elseif ($state.phase -ne 'stop') {
            Invoke-SystemAction stop
        }
    }
    $timer = [Windows.Forms.Timer]::new()
    $timer.Interval = 250
    $timer.Add_Tick({
        if ($wake.WaitOne(0)) {
            Show-ControlWindow
            if ($state.phase -eq 'stopped') { Invoke-SystemAction start }
        }
        if ($stopRequest.WaitOne(0)) {
            $state.closing = $true
            if ($state.phase -eq 'stopped') { $form.Close(); return }
            Request-SystemStop
        }
        if ($state.phase -eq 'running') {
            Update-SourcePanel
            if ($state.stopping -and !$sources.action) {
                $state.stopping = $false
                Invoke-SystemAction stop
            }
        }
        if (-not $state.process -or -not $state.process.HasExited) { return }
        $code = $state.process.ExitCode
        $state.process.Dispose()
        $state.process = $null
        if ($state.phase -eq 'stop') {
            if ($code -ne 0) {
                Set-ControlError '尚未完全停止，请重试停止'
                Show-ControlWindow
                return
            }
            $state.phase = 'stopped'
            if ($state.closing) { $form.Close(); return }
            if ($state.restart) { $state.restart = $false; Invoke-SystemAction start; return }
            $stateLabel.Text = '系统已停止'
            $detail.Text = '本地服务已退出，可重新启动或关闭此窗口。'
            $startButton.Enabled = $true
            $startButton.Text = '启动系统'
        } elseif ($state.stopping) {
            $state.stopping = $false
            Invoke-SystemAction stop
        } elseif ($code -in 0,2) {
            $state.phase = 'running'
            $stateLabel.Text = if ($code -eq 0) { '系统运行中' } else { '地图已启动 · 后端离线' }
            $detail.Text = $url
            $startButton.Text = '重新启动'
            $startButton.Enabled = $openButton.Enabled = $true
            Start-SourceRequest status
            if ($env:BROWSER -ne 'none') { Open-SystemMap }
        } else {
            Set-ControlError '启动未完成，请检查日志'
        }
    })
    $openButton.Add_Click({ Open-SystemMap })
    $stopButton.Add_Click({ Request-SystemStop })
    $startButton.Add_Click({
        if ($state.phase -eq 'stopped') { Invoke-SystemAction start }
        else { $state.restart = $true; Invoke-SystemAction stop }
    })
    $form.Add_FormClosing({
        param($sender,$eventArgs)
        if ($state.phase -eq 'stopFailed') {
            $answer = [Windows.Forms.MessageBox]::Show($form,
                '仍有服务可能在运行。仅关闭控制窗口？稍后可双击 stop.bat 重试停止。',
                '逐影京津冀','YesNo','Warning','Button2')
            $eventArgs.Cancel = ($answer -ne 'Yes')
            return
        }
        if ($state.phase -ne 'stopped') {
            $eventArgs.Cancel = $true
            $state.closing = $true
            Request-SystemStop
        }
    })
    $form.Add_Shown({ Invoke-SystemAction start; $timer.Start() })
    [Windows.Forms.Application]::Run($form)
} finally {
    if ($timer) { $timer.Dispose() }
    if ($sourceClient) { $sourceClient.Dispose() }
    if ($form) { $form.Dispose() }
    $mutex.ReleaseMutex()
    $mutex.Dispose()
    $stopRequest.Dispose()
    $wake.Dispose()
}
