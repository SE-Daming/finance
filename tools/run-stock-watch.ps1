# 计划任务实际执行的就是这个：切到仓库根，把 node 的输出按字节追加进当天日志。
#
# 为什么要绕一层：Task Scheduler 直接调 node.exe 会弹一个黑窗口，而且 node 崩了没留下任何东西。
# 这里用 cmd 的 >> 做字节级重定向（不是 PowerShell 的 Out-File），node 吐的 UTF-8 原样落盘，
# 日志用记事本 / VS Code 打开就是正常中文，不会被转成 UTF-16。

param([Parameter(ValueFromRemainingArguments = $true)][string[]]$WatchArgs)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root

$logDir = Join-Path $root 'logs'
if (-not (Test-Path -LiteralPath $logDir)) {
  New-Item -ItemType Directory -Path $logDir | Out-Null
}
$log = Join-Path $logDir ('stock-watch-{0}.log' -f (Get-Date -Format 'yyyy-MM-dd'))
$script = Join-Path $PSScriptRoot 'stock-watch.mjs'

# node 不在 PATH 里（比如用 nvm 或便携版）时，这台机器上装过的位置再找一遍
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) {
  foreach ($p in @("$env:ProgramFiles\nodejs\node.exe", "${env:ProgramFiles(x86)}\nodejs\node.exe", "$env:LOCALAPPDATA\Programs\nodejs\node.exe")) {
    if (Test-Path -LiteralPath $p) { $node = $p; break }
  }
}
if (-not $node) {
  "node 找不到，盯盘没启动" | Out-File -FilePath $log -Append -Encoding utf8
  exit 1
}

$argLine = ''
if ($WatchArgs -and $WatchArgs.Count -gt 0) { $argLine = ' ' + ($WatchArgs -join ' ') }

cmd /c "`"$node`" `"$script`"$argLine >> `"$log`" 2>&1"
exit $LASTEXITCODE
