<#
.SYNOPSIS
  Copies or merges pi-sec-harness/pi-agent/models.json into ~/.pi/agent/models.json
  so you can also use the local-inkling provider directly with interactive `pi`.
#>
param(
  [string]$VllmBaseUrl = "http://127.0.0.1:8000/v1",
  [switch]$Force
)

$ErrorActionPreference = "Stop"

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$templatePath = Join-Path (Split-Path -Parent $scriptDir) "pi-agent\models.json"
$globalDir = Join-Path $HOME ".pi\agent"
$targetPath = Join-Path $globalDir "models.json"

New-Item -ItemType Directory -Force -Path $globalDir | Out-Null

$template = Get-Content -Raw -Path $templatePath | ConvertFrom-Json
$template.providers.'local-inkling'.baseUrl = $VllmBaseUrl.TrimEnd('/')

if ((Test-Path $targetPath) -and -not $Force) {
  $existing = Get-Content -Raw -Path $targetPath | ConvertFrom-Json
  if (-not $existing.providers) {
    $existing | Add-Member -NotePropertyName providers -NotePropertyValue ([pscustomobject]@{})
  }
  $existing.providers | Add-Member -Force -NotePropertyName 'local-inkling' -NotePropertyValue $template.providers.'local-inkling'
  $existing | ConvertTo-Json -Depth 12 | Set-Content -Path $targetPath -Encoding UTF8
  Write-Host "Merged 'local-inkling' provider into $targetPath"
} else {
  $template | ConvertTo-Json -Depth 12 | Set-Content -Path $targetPath -Encoding UTF8
  Write-Host "Wrote $targetPath"
}
