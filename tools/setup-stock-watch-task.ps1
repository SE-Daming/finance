# 注册 / 卸载「盘中盯盘」的 Windows 计划任务。
#
#   powershell -ExecutionPolicy Bypass -File tools\setup-stock-watch-task.ps1
#   powershell -ExecutionPolicy Bypass -File tools\setup-stock-watch-task.ps1 -Remove
#
# 定在工作日 14:29 拉起（脚本自己要等到 14:30 才开始查，提前一分钟是给开机/唤醒留余量）。
# 用了 StartWhenAvailable：14:29 电脑在关机或休眠也不会直接作废，开机后会补跑一次；
# 补跑时如果已经过了 15:00，脚本自己判断窗口过了就退出，不会拿收盘价瞎报。

param(
  [switch]$Remove,
  [string]$TaskName = 'FinanceStockWatch',
  [string]$At = '14:29'
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot

if ($Remove) {
  $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if (-not $t) { Write-Host "没有找到任务 $TaskName，不用删"; exit 0 }
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  Write-Host "已删除计划任务 $TaskName"
  exit 0
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Warning '这台机器上找不到 node，任务能建起来但跑不了'
}

$ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$runner = Join-Path $PSScriptRoot 'run-stock-watch.ps1'
if (-not (Test-Path -LiteralPath $runner)) { throw "缺 $runner" }

$action = New-ScheduledTaskAction -Execute $ps `
  -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$runner`"" `
  -WorkingDirectory $root

$when = Get-Date -Hour ([int]($At.Split(':')[0])) -Minute ([int]($At.Split(':')[1])) -Second 0
$trigger = New-ScheduledTaskTrigger -Weekly -DaysOfWeek Monday, Tuesday, Wednesday, Thursday, Friday -At $when

$settings = New-ScheduledTaskSettingsSet `
  -StartWhenAvailable `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit (New-TimeSpan -Hours 2) `
  -MultipleInstances IgnoreNew

$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger `
  -Settings $settings -Principal $principal -Force `
  -Description '理财看板·盘中盯盘：工作日 14:29 拉起 tools/stock-watch.mjs，盯到收盘自动退出' | Out-Null

$t = Get-ScheduledTask -TaskName $TaskName
Write-Host "已注册计划任务：$TaskName"
Write-Host ("  触发器：" + ($t.Triggers | ForEach-Object { "$($_.StartBoundary)" }))
Write-Host ("  状态：" + $t.State)
Write-Host ''
Write-Host '马上试跑一次（会在后台跑，日志在 logs\stock-watch-YYYY-MM-DD.log）：'
Write-Host "  Start-ScheduledTask -TaskName $TaskName"
Write-Host ''
Write-Host '不想要了：'
Write-Host "  powershell -ExecutionPolicy Bypass -File tools\setup-stock-watch-task.ps1 -Remove"
