param()

$ErrorActionPreference = 'Stop'
$repositoryPath = Split-Path -Parent $PSScriptRoot

Push-Location -LiteralPath $repositoryPath
try {
    $gitRoot = & git rev-parse --show-toplevel
    if ($LASTEXITCODE -ne 0) { throw 'Run this helper from a Git checkout of the harness.' }
    if ([System.IO.Path]::GetFullPath($gitRoot) -ne [System.IO.Path]::GetFullPath($repositoryPath)) {
        throw 'The harness directory must be the repository root.'
    }
    $branchName = & git symbolic-ref --short HEAD
    if ($LASTEXITCODE -ne 0) { throw 'Check out a branch before publishing.' }
    $changes = & git status --porcelain
    if ($LASTEXITCODE -ne 0) { throw 'Could not inspect the working tree.' }
    if ($changes) { throw 'Review and commit your changes before publishing.' }
    & git rev-parse --verify HEAD | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Create a commit before publishing.' }
    & node --test
    if ($LASTEXITCODE -ne 0) { throw 'Tests failed. Nothing was pushed.' }
    & git push -u origin $branchName
    if ($LASTEXITCODE -ne 0) { throw 'Push failed. Your local commit is preserved.' }
    Write-Output "Pushed branch $branchName to origin."
} finally {
    Pop-Location
}
