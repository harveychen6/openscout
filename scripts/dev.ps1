$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$localNode = Join-Path $projectRoot '.local-runtime\node.exe'
$nodeCommand = if (Test-Path -LiteralPath $localNode) { $localNode } else { (Get-Command node -ErrorAction Stop).Source }
& $nodeCommand (Join-Path $PSScriptRoot 'dev.mjs')
exit $LASTEXITCODE
