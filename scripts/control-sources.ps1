# 由 control.ps1 在同一个 WinForms 窗口加载。网络与文件解析均在界面线程之外运行。
Add-Type -AssemblyName System.Net.Http
$handler = [Net.Http.HttpClientHandler]::new()
$handler.UseProxy = $false
$handler.AllowAutoRedirect = $false
$sourceClient = [Net.Http.HttpClient]::new($handler)
$sourceClient.Timeout = [TimeSpan]::FromSeconds(35)
$sourceClient.MaxResponseContentBufferSize = 65536
$sources = @{
    action = ''; task = $null; request = $null; worker = $null
    next = [DateTime]::MaxValue; rows = @{}; selected = @(); watching = @(); dialog = $false
}
$sourceNames = [ordered]@{
    satellite = @('卫星红外云图','国家卫星气象中心')
    forecast  = @('分层云量预报','CMA-GFS · 48 小时')
    profiles  = @('立体云剖面','CMA-GFS · 含分层预报')
    weather   = @('公开机位天气','Open-Meteo')
    fy4b      = @('风云四号 B','云检测 + 云顶高度')
    library   = @('内置机位库','本地项目文件')
}
$sourceColors = @{ ok='#73DFD1'; busy='#6DD1FF'; warn='#FFBC76'; muted='#ABBFD3' }
$sourceChecks = @{}
$sourceLabels = @{}
$sourceTitle = New-ControlLabel '数据源' 171 30
$sourceTitle.Font = [Drawing.Font]::new($form.Font.FontFamily, 12, [Drawing.FontStyle]::Bold)
$sourceTitle.Width = 86
$sourceHint = New-ControlLabel '可多选  ·  时间均为北京时间' 175 26
$sourceHint.SetBounds(112,175,360,26)
$sourceHint.Font = $tip.Font
$sourceHint.ForeColor = $tip.ForeColor
$statusButton = New-ControlButton '刷新状态' 496 118
$statusButton.SetBounds(496,166,118,34)
$y = 212
foreach ($key in $sourceNames.Keys) {
    $row = [Windows.Forms.Panel]::new()
    $row.SetBounds(24,$y,590,35)
    $row.BackColor = [Drawing.ColorTranslator]::FromHtml('#182A3E')
    $form.Controls.Add($row)
    $check = [Windows.Forms.CheckBox]::new()
    $check.SetBounds(12,1,19,33)
    $check.AccessibleName = $sourceNames[$key][0]
    $check.Cursor = 'Hand'
    $row.Controls.Add($check)
    $sourceChecks[$key] = $check
    # 系统禁用复选框时会强制绘制深灰色文字。独立标签在深色底上也保持可读。
    $caption = [Windows.Forms.Label]::new()
    $caption.SetBounds(31,1,124,33)
    $caption.Text = $check.AccessibleName
    $caption.TextAlign = 'MiddleLeft'
    $caption.Tag = $check
    $caption.Add_Click({ if ($this.Tag.Enabled) { $this.Tag.Checked = !$this.Tag.Checked } })
    $row.Controls.Add($caption)
    $check.Tag = $caption
    $provider = [Windows.Forms.Label]::new()
    $provider.SetBounds(158,1,176,33)
    $provider.TextAlign = 'MiddleLeft'
    $provider.Text = $sourceNames[$key][1]
    $provider.Font = $tip.Font
    $provider.ForeColor = $tip.ForeColor
    $row.Controls.Add($provider)
    $result = [Windows.Forms.Label]::new()
    $result.SetBounds(334,1,244,33)
    $result.TextAlign = 'MiddleRight'
    $result.Font = $tip.Font
    $row.Controls.Add($result)
    $sourceLabels[$key] = $result
    $y += 37
}
$sourceNote = New-ControlLabel '' 444 43
$sourceNote.Font = $tip.Font
$sourceNote.ForeColor = $detail.ForeColor
$importButton = New-ControlButton '导入风云文件…' 24 188
$importButton.Top = 489
$updateButton = New-ControlButton '更新所选' 426 188
$updateButton.Top = 489
$updateButton.BackColor = [Drawing.ColorTranslator]::FromHtml('#38706F')

function Sync-SourceButtons {
    $idle = $state.phase -eq 'running' -and !$sources.action -and !$state.stopping
    $statusButton.Enabled = $idle
    $importButton.Enabled = $idle -and $sources.rows.fy4b.tone -ne 'busy'
    $count = 0
    foreach ($key in $sourceNames.Keys) {
        $check = $sourceChecks[$key]
        $check.Enabled = $sources.rows[$key].enabled -and $sources.action -notin 'update','import'
        $check.Tag.ForeColor = if ($check.Enabled) { $form.ForeColor } else { $tip.ForeColor }
        $check.Tag.Cursor = if ($check.Enabled) { 'Hand' } else { 'Default' }
        if ($check.Checked) { $count++ }
    }
    $updateButton.Text = "更新所选（$count）"
    $updateButton.Enabled = $idle -and $count -gt 0
    $updateButton.BackColor = [Drawing.ColorTranslator]::FromHtml($(if ($updateButton.Enabled) { '#216761' } else { '#79959E' }))
}

function Reset-SourcePanel {
    $sourceClient.CancelPendingRequests()
    if ($sources.request) { $sources.request.Dispose() }
    $sources.action = ''
    $sources.task = $sources.request = $null
    $sources.rows = @{}
    $sources.next = [DateTime]::MaxValue
    $sources.watching = @()
    foreach ($key in $sourceNames.Keys) {
        $sourceChecks[$key].Checked = $false
        $sourceLabels[$key].Text = '—'
        $sourceLabels[$key].ForeColor = $tip.ForeColor
    }
    $sourceNote.Text = '系统启动后可分项更新数据。刷新状态只查询本机。'
    Sync-SourceButtons
}

function Start-SourceRequest($action, $body = $null) {
    if ($sources.action -or $state.phase -ne 'running' -or $state.stopping) { return }
    $sources.next = [DateTime]::MaxValue
    try {
        $major = (Get-Content -LiteralPath (Join-Path $root 'api-version.json') -Raw | ConvertFrom-Json).major
        $guard = Get-Content -LiteralPath (Join-Path $toolsDir "backend\v$major.json") -Raw | ConvertFrom-Json
        if ($guard.port -notin 8000,8001,8002,8003 -or $guard.instance -cnotmatch '^[a-f0-9]{32}$') { throw 'instance' }
        $endpoint = "http://127.0.0.1:$([int]$guard.port)/api/control/sources"
        $method = if ($action -eq 'update') { [Net.Http.HttpMethod]::Post } else { [Net.Http.HttpMethod]::Get }
        $sources.request = [Net.Http.HttpRequestMessage]::new($method, $endpoint)
        $sources.request.Headers.Add('X-Zhuying-Instance', [string]$guard.instance)
        if ($action -eq 'update') {
            $json = ConvertTo-Json -InputObject $body -Depth 5 -Compress
            $sources.request.Content = [Net.Http.StringContent]::new($json,[Text.Encoding]::UTF8,'application/json')
            $sourceNote.Text = '正在提交所选数据源。可继续使用地图。'
        } elseif ($action -eq 'status') { $sourceNote.Text = '正在读取本地数据状态…' }
        $sources.task = $sourceClient.SendAsync($sources.request)
        $sources.action = $action
    } catch {
        Reset-SourcePanel
        $sourceNote.Text = '本机数据服务未连接。请先重新启动系统，再刷新状态。'
    }
    Sync-SourceButtons
}

function Confirm-SourceUpdate($text) {
    return [Windows.Forms.MessageBox]::Show($form,$text,'确认更新','YesNo','Question','Button2') -eq 'Yes'
}

function Submit-SourceSelection {
    $selected = @($sourceNames.Keys | Where-Object { $sourceChecks[$_].Checked })
    if (!$selected.Count -or $sources.action) { return }
    $body = @{ sources = $selected }
    $extra = @()
    if ($selected -contains 'fy4b') {
        $fy = $sources.rows.fy4b
        if (!$fy.enabled -or !$fy.revision) { Start-SourceRequest status; return }
        $body.fy = @{ day = $fy.day; revision = $fy.revision; confirm = $true }
        $extra += '风云四号 B 将检查最新配对。有新数据时约下载 17 MB，占用官网额度。无新配对不重复下载。'
    }
    if ($selected -contains 'library') {
        $extra += '从项目文件同步内置机位、拍摄目标、区域边界及暗夜分区，保留自建机位。'
    }
    if ($extra.Count) {
        $names = ($selected | ForEach-Object { $sourceNames[$_][0] }) -join '、'
        $prompt = (@("本次选择了$names。") + $extra + @('确认继续？')) -join [Environment]::NewLine
        $sources.dialog = $true
        try { if (!(Confirm-SourceUpdate $prompt)) { return } }
        finally { $sources.dialog = $false }
    }
    $sources.selected = $selected
    Start-SourceRequest update $body
}

function Start-PairImport([string[]]$paths) {
    if ($sources.action -or $state.phase -ne 'running') { return }
    if ($paths.Count -ne 2) { $sourceNote.Text = '请同时选择同一时次的 CLM 和 CTH 两份 .NC 文件。'; return }
    try {
        $info = [Diagnostics.ProcessStartInfo]::new()
        $info.FileName = Join-Path $root '.venv\Scripts\python.exe'
        $info.WorkingDirectory = $root
        $info.Arguments = 'scripts\import_fy_pair.py'
        $info.UseShellExecute = $false
        $info.CreateNoWindow = $true
        $info.RedirectStandardInput = $info.RedirectStandardOutput = $true
        $sources.worker = [Diagnostics.Process]::Start($info)
        $sources.task = $sources.worker.StandardOutput.ReadToEndAsync()
        $bytes = [Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $paths -Compress))
        try { $sources.worker.StandardInput.BaseStream.Write($bytes,0,$bytes.Length) }
        finally { $sources.worker.StandardInput.Close() }
        $sources.action = 'import'
        $sourceNote.Text = '正在校验两份风云文件。只导入本地数据，不联网。'
    } catch {
        if ($sources.worker) { $sources.worker.Dispose(); $sources.worker = $null }
        $sourceNote.Text = '无法启动本地导入，请检查项目 Python 环境。'
    }
    Sync-SourceButtons
}

function Show-SourceResults($rows, $action) {
    $pending = @()
    foreach ($key in $sourceNames.Keys) {
        $value = $rows.$key
        if (!$value) { continue }
        if ($action -eq 'poll' -and $key -notin $sources.watching) { continue }
        $sources.rows[$key] = $value
        $sourceLabels[$key].Text = $value.label
        $sourceLabels[$key].ForeColor = [Drawing.ColorTranslator]::FromHtml($sourceColors[$value.tone])
        # 勾选立体云时可复用正在下载的分层预报。轮询不应替用户取消这组选择。
        $linked = $key -eq 'forecast' -and $value.tone -eq 'busy' -and $sourceChecks.profiles.Checked
        if ((!$value.enabled -and !$linked) -or $action -eq 'update') { $sourceChecks[$key].Checked = $false }
        if ($value.tone -eq 'busy') { $pending += $key }
    }
    if ($action -eq 'update') {
        $pending += @($sources.watching | Where-Object { $_ -notin $sources.selected })
    }
    $sources.watching = $pending
    if ($pending.Count) {
        $sources.next = [DateTime]::UtcNow.AddSeconds(4)
        $sourceNote.Text = '正在更新，进度会自动刷新。选立体云时会同时检查分层预报。'
    } elseif ($action -eq 'status') {
        $sourceNote.Text = '状态仅反映本机已加载的数据。勾选立体云会同时选择分层预报。'
        if (!$rows.fy4b.enabled -and $rows.fy4b.label -match '登录|验证|未启用') {
            $sourceNote.Text += ' 风云联网需先运行 login-fy4b.bat。'
        }
    } else {
        $sourceNote.Text = '请查看各项结果。已打开的地图可刷新页面读取最新数据。'
    }
}

function Update-SourcePanel {
    if (!$sources.action) {
        if (!$sources.dialog -and [DateTime]::UtcNow -ge $sources.next) { Start-SourceRequest poll }
        return
    }
    if (!$sources.task.IsCompleted) { return }
    $action = $sources.action
    if ($action -eq 'import' -and !$sources.worker.HasExited) { return }
    $response = $null
    try {
        if ($action -eq 'import') {
            $result = $sources.task.GetAwaiter().GetResult() | ConvertFrom-Json
            if (!$result.message) { throw 'import' }
            $sourceNote.Text = $result.message
            if ($result.ok) {
                $sources.watching = @($sources.watching | Where-Object { $_ -ne 'fy4b' }) + @('fy4b')
                $sources.next = [DateTime]::UtcNow.AddSeconds(6)
            }
        } else {
            $response = $sources.task.GetAwaiter().GetResult()
            if (!$response.IsSuccessStatusCode) { throw 'response' }
            $result = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult() | ConvertFrom-Json
            if (!$result.rows) { throw 'rows' }
            Show-SourceResults $result.rows $action
        }
    } catch {
        if ($action -eq 'import') { $sourceNote.Text = '导入未完成，请检查原始文件和本地环境。' }
        elseif ($action -eq 'update') { $sourceNote.Text = '未收到更新结果，请先刷新状态再决定是否重试。' }
        else { $sourceNote.Text = '无法读取数据源状态。请刷新状态或重新启动系统。' }
    } finally {
        if ($response) { $response.Dispose() }
        if ($sources.request) { $sources.request.Dispose(); $sources.request = $null }
        if ($sources.worker) { $sources.worker.Dispose(); $sources.worker = $null }
        $sources.action = ''
        $sources.task = $null
        Sync-SourceButtons
    }
}

foreach ($check in $sourceChecks.Values) {
    $check.Add_CheckedChanged({
        if ($this -eq $sourceChecks.profiles -and $this.Checked) { $sourceChecks.forecast.Checked = $true }
        if ($this -eq $sourceChecks.forecast -and !$this.Checked) { $sourceChecks.profiles.Checked = $false }
        Sync-SourceButtons
    })
}
$updateButton.Add_Click({ Submit-SourceSelection })
$statusButton.Add_Click({ Start-SourceRequest status })
$importButton.Add_Click({
    $dialog = [Windows.Forms.OpenFileDialog]::new()
    $dialog.Title = '同时选择近 24 小时同一时次的风云四号 B 云检测 CLM 和云顶高度 CTH'
    $dialog.Filter = '风云四号 B 原始文件 (*.NC)|*.NC'
    $dialog.Multiselect = $dialog.RestoreDirectory = $true
    $sources.dialog = $true
    try {
        if ($dialog.ShowDialog($form) -eq 'OK') { Start-PairImport $dialog.FileNames }
    } finally { $sources.dialog = $false; $dialog.Dispose() }
})
