param([switch]$ReadSettings)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$profilePath = Join-Path $root 'data/profiles/jingjing.env'
$settingsPath = Join-Path $root 'data/profiles/jingjing-api.protected'
$backupPath = Join-Path $root 'data/profiles/jingjing-api.backup'
Add-Type -AssemblyName System.Security
function Read-Settings($path) {
    $bytes = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($path), $null, 'CurrentUser')
    return ([Text.Encoding]::UTF8.GetString($bytes) | ConvertFrom-Json)
}
function Write-Settings($path, $values) {
    $bytes = [Text.Encoding]::UTF8.GetBytes(($values | ConvertTo-Json -Compress))
    $encrypted = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, 'CurrentUser')
    $temp = "$path.$([guid]::NewGuid()).tmp"
    try {
        [IO.File]::WriteAllBytes($temp, $encrypted)
        if ([IO.File]::Exists($path)) { [IO.File]::Replace($temp, $path, "$temp.previous") }
        else { [IO.File]::Move($temp, $path) }
    } finally { Remove-Item -LiteralPath $temp,"$temp.previous" -ErrorAction SilentlyContinue }
}
if ($ReadSettings) {
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    Read-Settings $settingsPath | ConvertTo-Json -Compress
    exit
}
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$mutex = [Threading.Mutex]::new($false, 'Local\CharacterLifeJingjingApiManager')
try { $locked = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $locked = $true }
if (!$locked) { [Windows.Forms.MessageBox]::Show('管理窗口已经打开'); exit }
function Current-Settings {
    if (Test-Path -LiteralPath $settingsPath) { return Read-Settings $settingsPath }
    $profileValues = @{}
    foreach ($line in [IO.File]::ReadAllLines($profilePath)) {
        if ($line -match '^\s*(\w+)\s*=(.*)$') { $profileValues[$matches[1]] = $matches[2].Trim().Trim('"',"'") }
    }
    if ($profileValues.CHARACTERLIFE_MODEL_BASE_URL) {
        $key = $profileValues.CHARACTERLIFE_MODEL_API_KEY
        if (!$key) { $key = $env:CHARACTERLIFE_MODEL_API_KEY }
        return @{url=$profileValues.CHARACTERLIFE_MODEL_BASE_URL; model=$profileValues.CHARACTERLIFE_MODEL_NAME; key=$key}
    }
    $key = $profileValues.DEEPSEEK_API_KEY
    if ($profileValues.CTL_API_KEY_FROM) { $key = [Environment]::GetEnvironmentVariable($profileValues.CTL_API_KEY_FROM) }
    return @{url=$profileValues.DEEPSEEK_BASE_URL; model=$profileValues.DEEPSEEK_MODEL; key=$key}
}
$form = New-Object Windows.Forms.Form
$form.Text = '鲸鲸 QQ Bot 管理'
$form.Font = [Drawing.Font]::new('Microsoft YaHei', 10)
$form.ForeColor = [Drawing.ColorTranslator]::FromHtml('#2B2D42')
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$form.ClientSize = [Drawing.Size]::new(570,414)
$form.Add_Paint({ param($sender,$e)
    $dot = [Drawing.SolidBrush]::new([Drawing.ColorTranslator]::FromHtml('#E3D6B8'))
    $ink = [Drawing.SolidBrush]::new($form.ForeColor)
    $card = [Drawing.SolidBrush]::new([Drawing.ColorTranslator]::FromHtml('#FFFEF8'))
    try {
        for ($x=0; $x -lt 570; $x+=24) { for ($y=0; $y -lt 414; $y+=24) { $e.Graphics.FillEllipse($dot,$x,$y,2,2) } }
        $e.Graphics.FillRectangle($ink,18,58,537,167)
        $e.Graphics.FillRectangle($card,16,55,535,165)
        $e.Graphics.DrawRectangle([Drawing.Pens]::MidnightBlue,16,55,535,165)
    } finally { $dot.Dispose(); $ink.Dispose(); $card.Dispose() }
})
$form.BackColor = [Drawing.ColorTranslator]::FromHtml('#fbf4e4')
$form.StartPosition = 'CenterScreen'
function Add-Control($type, $caption, $x, $y, $width, $height) {
    $control = New-Object "Windows.Forms.$type"
    $control.Text = $caption
    $control.SetBounds(($x+10),($y+57),$width,$height)
    if ($type -eq 'Label') { $control.BackColor = [Drawing.Color]::Transparent }
    if ($type -eq 'Button') {
        $control.FlatStyle = 'Flat'
        $control.FlatAppearance.BorderSize = 2
        $control.BackColor = [Drawing.ColorTranslator]::FromHtml('#FFFEF8')
    }
    $form.Controls.Add($control)
    return $control
}
$title = Add-Control Label '鲸鲸 · 模型设置' 8 -45 205 32
$title.Font = [Drawing.Font]::new('KaiTi', 17, [Drawing.FontStyle]::Bold)
$title.BackColor = [Drawing.ColorTranslator]::FromHtml('#FFD23F')
$gemini = Add-Control Button '使用 Gemini' 366 -49 155 38
$gemini.BackColor = [Drawing.ColorTranslator]::FromHtml('#8CD3F5')
$gemini.Add_Click({
    $urlBox.Text = 'https://generativelanguage.googleapis.com/v1beta/openai'
    $modelBox.Text = 'gemini-flash-latest'
    $keyBox.Clear()
    $keyBox.Focus()
    $status.Text = '填写 Gemini API Key，或使用本机 GEMINI_API_KEY。'
})
$urlBox = Add-Control TextBox '' 125 20 385 25
$modelBox = Add-Control TextBox '' 125 60 385 25
$keyBox = Add-Control TextBox '' 125 100 385 25
$keyBox.UseSystemPasswordChar = $true
$null = Add-Control Label 'API 地址' 20 22 100 25
$null = Add-Control Label '模型名称' 20 62 100 25
$null = Add-Control Label '新 API Key' 20 102 100 25
$null = Add-Control Label '同一服务可留空沿用密钥。切换服务请填写新密钥。' 16 135 516 25
$status = Add-Control Label '' 20 258 490 65
function Refresh-Fields {
    $current = Current-Settings
    $urlBox.Text = $current.url
    $modelBox.Text = $current.model
    $keyBox.Clear()
}
function Save-Fields {
    $old = Current-Settings
    $key = $keyBox.Text.Trim()

    $uri = [uri]$urlBox.Text.Trim()
    if (!$uri.IsAbsoluteUri -or ($uri.Scheme -ne 'https' -and !($uri.Scheme -eq 'http' -and $uri.IsLoopback)) -or $uri.UserInfo -or $uri.Query -or $uri.Fragment) { throw '请输入 HTTPS API 地址或本机 HTTP 地址。' }
    if (!$key -and $old.url -and $uri.GetLeftPart('Authority') -eq ([uri]$old.url).GetLeftPart('Authority')) { $key = $old.key }
    if (!$key -and $uri.GetLeftPart('Authority') -eq 'https://generativelanguage.googleapis.com') { $key = $env:GEMINI_API_KEY }
    if (!$modelBox.Text.Trim() -or !$key) { throw '请填写模型名称和 API Key。' }
    $values = @{url=$uri.AbsoluteUri.TrimEnd('/'); model=$modelBox.Text.Trim(); key=$key}
    if ($old.url -cne $values.url -or $old.model -cne $values.model -or $old.key -cne $key -or !(Test-Path $settingsPath)) {
        Write-Settings $backupPath $old
        Write-Settings $settingsPath $values
    }
    $keyBox.Clear()
}
function Run-Cl($action) {
    & node (Join-Path $PSScriptRoot 'cl.ts') $action jingjing
    if ($LASTEXITCODE) { throw '操作失败，请查看启动窗口输出或鲸鲸日志。' }
}
function Add-Action($caption,$x,$y,$action) {
    $btn = Add-Control Button $caption $x $y 154 34
    if ($caption -eq '保存并启动 / 重启') { $btn.BackColor = [Drawing.ColorTranslator]::FromHtml('#F28C38') }
    $btn.Tag = $action
    $btn.Add_Click({ param($sender,$eventArgs)
        try { & $sender.Tag } catch { $status.Text = $_.Exception.Message }
    })
}
Add-Action '保存 API' 20 165 { Save-Fields; $status.Text = '已保存。启动或重启后生效。' }
Add-Action '备份当前 API' 184 165 { Write-Settings $backupPath (Current-Settings); $status.Text = '已备份当前已保存的 API。' }
Add-Action '恢复备份' 348 165 {
    if (!(Test-Path $backupPath)) { throw '尚无备份。' }
    $saved = Read-Settings $backupPath
    if (!$saved.key) { Remove-Item -LiteralPath $settingsPath -ErrorAction SilentlyContinue }
    else { Write-Settings $settingsPath $saved }
    Refresh-Fields
    $status.Text = '已恢复。启动或重启后生效。'
}
Add-Action '保存并启动 / 重启' 20 210 {
    Save-Fields
    $pidFile = Join-Path $root 'data/profiles/jingjing.pid'
    $service = if (Test-Path $pidFile) { Get-CimInstance Win32_Process -Filter ("ProcessId=" + [int]([IO.File]::ReadAllText($pidFile))) }
    if ($service) {
        if ($service.Name -ne 'node.exe' -or !$service.CommandLine.Contains((Join-Path $root 'examples\onebot\server.ts'))) { throw '进程归属不明，请先检查鲸鲸状态。' }
        Run-Cl restart
    } else { Run-Cl start }
    $status.Text = '鲸鲸已启动。'
}
Add-Action '打开主人后台' 184 210 { Run-Cl console }
Refresh-Fields
[void]$form.ShowDialog()
$mutex.ReleaseMutex()
