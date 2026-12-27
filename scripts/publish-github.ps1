param()

$ErrorActionPreference = 'Stop'
$preparedPath = Split-Path -Parent $PSScriptRoot
$publishStamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$checkoutPath = Join-Path (Split-Path -Parent $preparedPath) "pi-sec-harness-publish-$publishStamp"
$branchName = "update-harness-$publishStamp"
$remoteUrl = 'https://github.com/zachmga/pi-sec-harness.git'

function Invoke-HarnessGit {
    param([string[]]$GitArguments)
    & git @GitArguments
    if ($LASTEXITCODE -ne 0) {
        throw "Git failed with exit code $LASTEXITCODE. The checkout, if created, remains at $checkoutPath."
    }
}

if (Test-Path -LiteralPath $checkoutPath) {
    throw "Destination already exists at $checkoutPath. Run again to use a new timestamp."
}

# Start from GitHub's default branch to preserve existing history.
Invoke-HarnessGit -GitArguments @('clone', '--', $remoteUrl, $checkoutPath)
Invoke-HarnessGit -GitArguments @('-C', $checkoutPath, 'switch', '-c', $branchName)

$includedPaths = @(
    '.gitignore', '.gitattributes', 'AGENTS.md', 'package.json', 'README.md',
    '.codex/config.toml', 'pi-agent/models.json',
    'pi-agent/extensions/audit-guard.ts', 'pi-agent/prompts/lookup.md',
    'pi-agent/prompts/source-audit.md',
    'scripts/download-inkling-adapter.sh', 'scripts/install-global-pi-models.ps1',
    'scripts/serve-inkling-llamacpp.sh', 'scripts/serve-inkling-vllm.sh',
    'scripts/publish-github.ps1',
    'src/mcp-server.mjs', 'src/pi-worker.mjs', 'tests/harness.test.mjs'
)
foreach ($relativePath in $includedPaths) {
    $destinationPath = Join-Path $checkoutPath $relativePath
    New-Item -ItemType Directory -Path (Split-Path -Parent $destinationPath) -Force | Out-Null
    Copy-Item -LiteralPath (Join-Path $preparedPath $relativePath) -Destination $destinationPath -Force
}

& node --test (Join-Path $checkoutPath 'tests/harness.test.mjs')
if ($LASTEXITCODE -ne 0) {
    throw "Tests failed. No commit or push was made. Inspect $checkoutPath."
}

Invoke-HarnessGit -GitArguments (@('-C', $checkoutPath, 'add', '--') + $includedPaths)
& git -C $checkoutPath diff --cached --quiet
$diffExitCode = $LASTEXITCODE
if ($diffExitCode -eq 0) {
    Write-Output 'The prepared files already match GitHub. No commit or push is needed.'
    return
}
if ($diffExitCode -ne 1) {
    throw "Could not inspect staged changes in $checkoutPath."
}
Invoke-HarnessGit -GitArguments @('-C', $checkoutPath, 'diff', '--cached', '--stat')
Invoke-HarnessGit -GitArguments @('-C', $checkoutPath, 'commit', '-m', 'Update defensive Pi harness and publication ignores')
Invoke-HarnessGit -GitArguments @('-C', $checkoutPath, 'push', '-u', 'origin', $branchName)
Write-Output "Pushed branch $branchName from $checkoutPath"
Write-Output "Open a pull request at https://github.com/zachmga/pi-sec-harness/compare/$($branchName)?expand=1"
