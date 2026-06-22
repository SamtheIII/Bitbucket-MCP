#Requires -Version 5.1
$ErrorActionPreference = 'Stop'

$ProjectRoot = $PSScriptRoot

function Write-Step([string]$msg) { Write-Host "`n>> $msg" -ForegroundColor Cyan }
function Write-Ok([string]$msg)   { Write-Host "   OK  $msg" -ForegroundColor Green }
function Write-Warn([string]$msg) { Write-Host "  WARN $msg" -ForegroundColor Yellow }
function Abort([string]$msg)      { Write-Host "`nERROR: $msg" -ForegroundColor Red; exit 1 }

# -- 1. Node.js check --
Write-Step "Checking Node.js"
try { $nodeVersion = node --version 2>$null } catch { Abort "Node.js not found. Install 18+ from https://nodejs.org" }
$nodeMajor = [int]($nodeVersion -replace 'v(\d+).*','$1')
if ($nodeMajor -lt 18) { Abort "Node.js 18+ required. Current: $nodeVersion" }
Write-Ok "Node.js $nodeVersion"

# -- 2. npm install --
Write-Step "Installing dependencies"
Push-Location $ProjectRoot
try {
    npm install --prefer-offline --no-fund --no-audit 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) { Abort "npm install failed" }
} finally { Pop-Location }
Write-Ok "Dependencies installed"

# -- 3. Build --
Write-Step "Building TypeScript"
Push-Location $ProjectRoot
try {
    npm run build 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) { Abort "Build failed. Run 'npm run build' manually to see errors." }
} finally { Pop-Location }
Write-Ok "Build succeeded -> dist/index.js"

# -- 4. Credentials --
Write-Step "Bitbucket credentials"
$envFile = Join-Path $ProjectRoot '.env.local'

$existingWorkspace = ''
$existingEmail     = ''
$existingToken     = ''
if (Test-Path $envFile) {
    foreach ($line in Get-Content $envFile) {
        if ($line -match '^BITBUCKET_WORKSPACE=(.+)$') { $existingWorkspace = $Matches[1] }
        if ($line -match '^BITBUCKET_EMAIL=(.+)$')     { $existingEmail     = $Matches[1] }
        if ($line -match '^BITBUCKET_API_TOKEN=(.+)$') { $existingToken     = $Matches[1] }
    }
}

Write-Host "  Workspace: full URL or slug (e.g. https://bitbucket.org/my-workspace/ or my-workspace)" -ForegroundColor DarkGray
$promptWs  = if ($existingWorkspace) { " (Enter to keep existing)" } else { "" }
$workspace = Read-Host "  BITBUCKET_WORKSPACE$promptWs"
if ($workspace -eq '' -and $existingWorkspace) { $workspace = $existingWorkspace }
if ($workspace -eq '') { Abort "BITBUCKET_WORKSPACE is required" }

$promptEmail = if ($existingEmail) { " (Enter to keep existing)" } else { "" }
$email       = Read-Host "  BITBUCKET_EMAIL$promptEmail"
if ($email -eq '' -and $existingEmail) { $email = $existingEmail }
if ($email -eq '') { Abort "BITBUCKET_EMAIL is required" }

Write-Host "  App Password from: https://bitbucket.org/account/settings/app-passwords/" -ForegroundColor DarkGray
Write-Host "  Required scopes: Repositories (Read), Pull requests (Read)" -ForegroundColor DarkGray
$promptToken = if ($existingToken) { " (Enter to keep existing)" } else { "" }
$token       = Read-Host "  BITBUCKET_API_TOKEN$promptToken"
if ($token -eq '' -and $existingToken) { $token = $existingToken }
if ($token -eq '') { Abort "BITBUCKET_API_TOKEN is required" }

# Write without BOM - dotenv is sensitive to the BOM marker
$envContent = "BITBUCKET_WORKSPACE=$workspace`nBITBUCKET_EMAIL=$email`nBITBUCKET_API_TOKEN=$token"
[System.IO.File]::WriteAllText($envFile, $envContent, [System.Text.UTF8Encoding]::new($false))
Write-Ok ".env.local written"

# -- 5. Claude Desktop config --
Write-Step "Registering MCP server in Claude Desktop"

$storeConfig = Get-ChildItem "$env:LOCALAPPDATA\Packages\Claude_*\LocalCache\Roaming\Claude\claude_desktop_config.json" -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty FullName
$claudeConfigLocal   = Join-Path $env:LOCALAPPDATA 'Claude\claude_desktop_config.json'
$claudeConfigRoaming = Join-Path $env:APPDATA      'Claude\claude_desktop_config.json'
if      ($storeConfig)                   { $claudeConfigPath = $storeConfig }
elseif  (Test-Path $claudeConfigLocal)   { $claudeConfigPath = $claudeConfigLocal }
elseif  (Test-Path $claudeConfigRoaming) { $claudeConfigPath = $claudeConfigRoaming }
else                                     { $claudeConfigPath = $claudeConfigRoaming }

$indexPath = Join-Path $ProjectRoot 'dist\index.js'

if (Test-Path $claudeConfigPath) {
    $raw    = [System.IO.File]::ReadAllText($claudeConfigPath).Trim()
    $config = if ($raw.Length -gt 0) { $raw | ConvertFrom-Json } else { $null }
    if ($null -eq $config) { $config = [PSCustomObject]@{} }
} else {
    $claudeDir = Split-Path $claudeConfigPath
    if (-not (Test-Path $claudeDir)) { New-Item -ItemType Directory -Force -Path $claudeDir | Out-Null }
    $config = [PSCustomObject]@{}
}

$hasMcp = Get-Member -InputObject $config -Name 'mcpServers' -MemberType NoteProperty -ErrorAction SilentlyContinue
if (-not $hasMcp -or $null -eq $config.mcpServers) {
    if ($hasMcp) { $config.PSObject.Properties.Remove('mcpServers') }
    $config | Add-Member -MemberType NoteProperty -Name 'mcpServers' -Value ([PSCustomObject]@{})
}

# Credentials are loaded from .env.local at startup - not stored in the config file
$bitbucketEntry = [PSCustomObject]@{
    command = 'node'
    args    = @($indexPath)
}

$hasEntry = Get-Member -InputObject $config.mcpServers -Name 'bitbucket' -MemberType NoteProperty -ErrorAction SilentlyContinue
if ($hasEntry) { Write-Warn "Existing 'bitbucket' entry replaced" }
$config.mcpServers | Add-Member -MemberType NoteProperty -Name 'bitbucket' -Value $bitbucketEntry -Force

$json = $config | ConvertTo-Json -Depth 10
[System.IO.File]::WriteAllText($claudeConfigPath, $json, [System.Text.UTF8Encoding]::new($false))
Write-Ok "Config updated: $claudeConfigPath"

# -- 6. Claude Code (CLI) --
Write-Step "Registering MCP server in Claude Code"
$claudeCmd = Get-Command claude -ErrorAction SilentlyContinue
if ($claudeCmd) {
    try { $null = & claude mcp remove bitbucket 2>&1 } catch {}
    $null = & claude mcp add bitbucket node $indexPath --scope user 2>&1
    if ($LASTEXITCODE -eq 0) {
        Write-Ok "Registered in Claude Code (user scope)"
    } else {
        Write-Warn "Could not register in Claude Code - run manually: claude mcp add bitbucket node `"$indexPath`" --scope user"
    }
} else {
    Write-Warn "Claude Code CLI not found - skipping. If you install it later, run: claude mcp add bitbucket node `"$indexPath`" --scope user"
}

# -- Done --
Write-Host ""
Write-Host "  Setup complete." -ForegroundColor Green
Write-Host "  - Restart Claude Desktop to load the Bitbucket tools there." -ForegroundColor Green
Write-Host "  - Start a new Claude Code session to use the Bitbucket tools there." -ForegroundColor Green
Write-Host ""
