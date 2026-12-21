# 康伴網站 → Turnkey 電子發票同步程式
#
# 放在裝了 Turnkey 的電腦上。每 5 分鐘：
#   1. 到網站拿新開立／作廢的發票 XML，放進 Turnkey 的上傳資料夾（SRC）
#   2. 看 Turnkey 處理完沒有（檔案被移到 BAK = 成功、ERR = 失敗），回報給網站
# 電腦主動連網站，不用開任何連入的網路設定。
#
# 安裝：在同一個資料夾按兩下「安裝.cmd」（或執行 powershell -ExecutionPolicy Bypass -File kangban-turnkey.ps1 -Install）
# 移除：powershell -ExecutionPolicy Bypass -File kangban-turnkey.ps1 -Uninstall
param(
  [switch]$Install,
  [switch]$Uninstall,
  # Turnkey 安裝資料夾；裝在別的地方時改這裡
  [string]$TurnkeyDir = 'C:\EINVTurnkey'
)
$ErrorActionPreference = 'Stop'
$Site = '__SITE__'
$Token = '__TOKEN__'
$Version = '1.0'
$TaskName = 'KangbanTurnkeySync'
if ($env:KANGBAN_TURNKEY_DIR) { $TurnkeyDir = $env:KANGBAN_TURNKEY_DIR }
if ($env:KANGBAN_SITE) { $Site = $env:KANGBAN_SITE }
$Here = Split-Path -Parent $PSCommandPath
$StateFile = Join-Path $Here 'kangban-turnkey-state.json'
$LogFile = Join-Path $Here 'kangban-turnkey.log'

function Write-Log([string]$msg) {
  $line = '{0} {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg
  Add-Content -Path $LogFile -Value $line -Encoding UTF8
  Write-Host $line
}
# Turnkey 存證發票的資料夾：UpCast\B2SSTORAGE\<F0401|F0501>\<SRC|BAK|ERR>
function Get-TkDir([string]$kind, [string]$sub) {
  [IO.Path]::Combine($TurnkeyDir, 'UpCast', 'B2SSTORAGE', $kind, $sub)
}
function Find-TkFile([string]$dir, [string]$name) {
  if (-not (Test-Path -LiteralPath $dir)) { return $null }
  Get-ChildItem -LiteralPath $dir -Recurse -File -Filter $name -ErrorAction SilentlyContinue | Select-Object -First 1
}

if ($Uninstall) {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
  Write-Host '已移除排程。'
  exit 0
}
if ($Install) {
  if (-not (Test-Path -LiteralPath $TurnkeyDir)) {
    Write-Host "找不到 Turnkey 資料夾：$TurnkeyDir"
    Write-Host 'Turnkey 還沒裝或裝在別的地方：裝好後再執行一次；裝在別處請用記事本打開這個檔案，改上面的 TurnkeyDir。'
  }
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$PSCommandPath`""
  $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)
  $set = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 10)
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $set -Description '康伴網站電子發票 → Turnkey 同步（每 5 分鐘）' -Force | Out-Null
  Write-Host '已設定每 5 分鐘自動同步。現在先試跑一次：'
}

[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$headers = @{ Authorization = "Bearer $Token"; 'X-Agent' = "kangban-turnkey/$Version $env:COMPUTERNAME" }
$utf8 = New-Object System.Text.UTF8Encoding $false

# 已經放進 Turnkey、還在等結果的檔案：{ id: { kind, file } }
$state = @{}
if (Test-Path -LiteralPath $StateFile) {
  $raw = Get-Content -LiteralPath $StateFile -Raw -Encoding UTF8
  if ($raw) { ($raw | ConvertFrom-Json).PSObject.Properties | ForEach-Object { $state[$_.Name] = $_.Value } }
}
function Save-State { ConvertTo-Json -InputObject $state -Depth 4 | Set-Content -LiteralPath $StateFile -Encoding UTF8 }

try {
  $acks = New-Object System.Collections.ArrayList
  $finished = New-Object System.Collections.ArrayList

  # 1. 檢查之前放進去的檔案：BAK = Turnkey 處理成功，ERR = 失敗
  foreach ($id in @($state.Keys)) {
    $e = $state[$id]
    if (Find-TkFile (Get-TkDir $e.kind 'BAK') $e.file) {
      [void]$acks.Add(@{ id = [int]$id; status = 'done' }); [void]$finished.Add($id)
    } else {
      $bad = Find-TkFile (Get-TkDir $e.kind 'ERR') $e.file
      if ($bad) {
        $why = "Turnkey 把 $($e.file) 移到 ERR 資料夾，請打開 Turnkey 查看錯誤訊息"
        [void]$acks.Add(@{ id = [int]$id; status = 'error'; error = $why }); [void]$finished.Add($id)
      }
    }
  }

  # 2. 拿新的發票，放進 Turnkey 的 SRC 資料夾
  $r = Invoke-RestMethod -Uri "$Site/api/turnkey/pending" -Headers $headers -TimeoutSec 60
  foreach ($it in @($r.items)) {
    if ($null -eq $it) { continue }
    $key = [string]$it.id
    $done = Find-TkFile (Get-TkDir $it.kind 'BAK') $it.filename
    if (-not $state.ContainsKey($key) -and -not $done) {
      $src = Get-TkDir $it.kind 'SRC'
      New-Item -ItemType Directory -Force -Path $src | Out-Null
      # 先寫到暫存檔再搬進去，避免 Turnkey 讀到寫一半的檔案
      $tmp = Join-Path $Here ($it.filename + '.tmp')
      [IO.File]::WriteAllText($tmp, [string]$it.xml, $utf8)
      Move-Item -LiteralPath $tmp -Destination (Join-Path $src $it.filename) -Force
      Write-Log "放進 Turnkey：$($it.filename)"
    }
    $state[$key] = @{ kind = $it.kind; file = $it.filename }
    [void]$acks.Add(@{ id = [int]$it.id; status = 'sent' })
  }
  Save-State

  # 3. 回報網站
  if ($acks.Count -gt 0) {
    $body = ConvertTo-Json -InputObject @{ items = @($acks) } -Depth 4 -Compress
    Invoke-RestMethod -Method Post -Uri "$Site/api/turnkey/ack" -Headers $headers -ContentType 'application/json; charset=utf-8' -Body $utf8.GetBytes($body) -TimeoutSec 60 | Out-Null
    foreach ($id in $finished) { $state.Remove($id) }
    Save-State
    foreach ($a in $acks) { if ($a.status -ne 'sent') { Write-Log "回報 $($a.id)：$($a.status) $($a.error)" } }
  }
  if ($Install) { Write-Host "連線成功。等待中的發票 $(@($r.items).Count) 張。" }
} catch {
  Write-Log "同步失敗：$($_.Exception.Message)"
  if ($Install) { Write-Host '請確認網路正常；如果說金鑰不正確，請到網站後台重新下載同步程式。' }
  exit 1
}
