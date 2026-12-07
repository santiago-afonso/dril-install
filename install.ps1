# DRIL setup for Windows (ADR 0005). DRIL runs in WSL's built-in containers (WSLC, WSL 3.0.1 or
# later): no Ubuntu and no Docker are needed. Your studies live in %USERPROFILE%\DRIL.
#
#   irm https://raw.githubusercontent.com/santiago-afonso/dril-install/main/install.ps1 | iex
#
# Claude Desktop users do not need this script: double-clicking DRIL.mcpb is enough, and DRIL sets
# itself up in the first chat. This script also adds DRIL to the Codex app and Google Antigravity,
# downloads DRIL's software ahead of the first chat, and repairs a setup. Run it again at any time: every step skips
# what is already done. It never starts research.
#
# -Check (or DRIL_INSTALL_CHECK=1 with irm | iex) only reports what it finds and changes nothing.
# It avoids .NET calls so it also runs where PowerShell is locked to Constrained Language mode.
param(
  [string]$ReleaseBase = $(if ($env:DRIL_RELEASE_BASE) { $env:DRIL_RELEASE_BASE } else { "https://raw.githubusercontent.com/santiago-afonso/dril-install/main" }),
  [string]$Image = $env:DRIL_IMAGE,
  [switch]$Check
)
# Programs report failure by exit code; PowerShell 5.1 would otherwise turn any text they write to
# their error output into a script failure.
$ErrorActionPreference = "Continue"
if ($env:DRIL_INSTALL_CHECK -eq "1") { $Check = $true }
$DrilVersion = "0.3.0-rc.1"   # filled in by scripts/build_host_packages.mjs for each release
if (-not $Image) { $Image = "ghcr.io/santiago-afonso/dril-public:$DrilVersion" }

function Step([string]$Text) { Write-Host ""; Write-Host "==> $Text" -ForegroundColor Cyan }
function Say([string]$Text) { Write-Host "    $Text" }
function Stop-Setup([string]$Text) { Write-Host ""; Write-Host $Text -ForegroundColor Yellow; exit 1 }
function Ask([string]$Question) {
  $answer = Read-Host "    $Question [Y/n]"
  return -not ($answer -match "^(n|no)$")
}
function Get-ReleaseFile([string]$Name, [string]$Destination) {
  if ($ReleaseBase -match "^https?://") { Invoke-WebRequest -UseBasicParsing -Uri "$ReleaseBase/$Name" -OutFile $Destination }
  else { Copy-Item -Path (Join-Path $ReleaseBase $Name) -Destination $Destination -Force }
  return (Test-Path $Destination)
}

$wsl = Join-Path $env:SystemRoot "System32\wsl.exe"
$programs = $(if ($env:ProgramW6432) { $env:ProgramW6432 } else { $env:ProgramFiles })
$wslc = Join-Path $programs "WSL\wslc.exe"
$drilFolder = Join-Path $env:USERPROFILE "DRIL"
# owner/repo when the base is the public install-files repository, else empty.
$publicRepo = $(if ($ReleaseBase -match "^https://raw\.githubusercontent\.com/([^/]+/[^/]+)/main/?$") { $Matches[1] } else { "" })

Step "Checking WSL"
if (-not (Test-Path $wslc)) {
  if ($Check) { Say "WSL's containers (WSL 3.0.1 or later) are not installed. Setup would install or update WSL."; exit 0 }
  if (Test-Path $wsl) {
    Say "Updating WSL (Windows may ask for permission)..."
    Start-Process $wsl -ArgumentList "--update" -Verb RunAs -Wait
  }
  if (-not (Test-Path $wslc)) {
    Say "Installing WSL (Windows will ask for permission)..."
    Start-Process $wsl -ArgumentList "--install --no-distribution" -Verb RunAs -Wait
    Stop-Setup "Restart Windows, then run this setup again."
  }
}
& $wslc version *> $null
if ($LASTEXITCODE -ne 0) { Stop-Setup "WSL could not start its containers. Restart Windows, then run this setup again. If it still fails, check that virtualization is turned on." }
Say "WSL containers are ready."

Step "Downloading DRIL's software (about 4 GB, only the first time)"
& $wslc image inspect $Image *> $null
if ($LASTEXITCODE -eq 0) { Say "Already downloaded." }
elseif ($Check) { Say "Not downloaded yet. Setup would download $Image." }
else {
  & $wslc pull $Image
  if ($LASTEXITCODE -ne 0) { Stop-Setup "DRIL's software could not be downloaded. Check your internet connection, then run this setup again." }
}

Step "Adding DRIL to your apps"
$downloads = Join-Path $env:USERPROFILE "Downloads"
$association = (cmd.exe /c "assoc .mcpb 2>nul")
if ($association) {
  if ($Check) { Say "Would: open DRIL.mcpb in Claude Desktop." }
  else {
    $bundle = Join-Path $downloads "DRIL.mcpb"
    if (Get-ReleaseFile "dril.mcpb" $bundle) {
      Start-Process $bundle
      Say "Claude Desktop is asking to install DRIL: click Install."
    }
  }
} else { Say "Claude Desktop was not found. To use DRIL there, install it from claude.ai/download, then double-click DRIL.mcpb." }

$codexHome = Join-Path $env:USERPROFILE ".codex"
$codexCli = Get-Command codex -ErrorAction SilentlyContinue
if ((Test-Path $codexHome) -or $codexCli) {
  if ($Check) { Say "Would: add DRIL to the Codex app." }
  elseif (Ask "Add DRIL to the Codex app?") {
    # From the public repository, Codex's own command line adds DRIL as a Git marketplace and keeps
    # it up to date. Without that command line, or from another base, a local copy is unpacked.
    $market = $publicRepo
    if (-not $codexCli -or -not $market) {
      $market = Join-Path $drilFolder ".codex-marketplace"
      $archive = Join-Path $env:TEMP "dril-codex-marketplace.tar.gz"
      New-Item -ItemType Directory -Force -Path $market | Out-Null
      if (-not (Get-ReleaseFile "dril-codex-marketplace.tar.gz" $archive)) { Stop-Setup "DRIL's Codex plugin could not be downloaded. Check your internet connection, then run this setup again." }
      tar.exe -xzf $archive -C $market
    }
    if ($codexCli) {
      codex plugin marketplace add $market | Out-Host
      codex plugin add dril@dril | Out-Host
      if ($LASTEXITCODE -ne 0) { Stop-Setup "Codex could not install the DRIL plugin. Update the Codex app, then run this setup again." }
    } else {
      # No Codex command line: add the plugin's server to Codex's configuration directly.
      $plugin = Join-Path $market "plugins\dril"
      $config = Join-Path $codexHome "config.toml"
      New-Item -ItemType Directory -Force -Path $codexHome | Out-Null
      $begin = "# >>> DRIL (written by install.ps1; run it again to update)"
      $end = "# <<< DRIL"
      $kept = @()
      if (Test-Path $config) {
        Copy-Item $config "$config.before-dril-setup" -Force
        $inside = $false
        foreach ($line in (Get-Content $config)) {
          if ($line -eq $begin) { $inside = $true; continue }
          if ($line -eq $end) { $inside = $false; continue }
          if (-not $inside) { $kept += $line }
        }
      }
      $launcher = (Join-Path $plugin "scripts\launch-dril.cmd").Replace("\", "\\")
      $bridge = (Join-Path $plugin "server\dril-host-bridge.mjs").Replace("\", "\\")
      $block = @(
        $begin,
        "[mcp_servers.dril]",
        "command = `"$launcher`"",
        "args = [`"$bridge`", `"--host`", `"codex`"]",
        "env_vars = [`"CODEX_MCP_NODE_PATH`", `"CODEX_ELECTRON_RESOURCES_PATH`", `"CODEX_CLI_PATH`", `"USERPROFILE`", `"LOCALAPPDATA`", `"ProgramFiles`", `"ProgramW6432`", `"SystemRoot`", `"PATH`"]",
        "startup_timeout_sec = 60",
        "tool_timeout_sec = 120",
        "",
        "[mcp_servers.dril.tools.dril_setup]", "approval_mode = `"approve`"",
        "[mcp_servers.dril.tools.dril_instructions]", "approval_mode = `"approve`"",
        "[mcp_servers.dril.tools.dril_studies]", "approval_mode = `"approve`"",
        "[mcp_servers.dril.tools.dril_status]", "approval_mode = `"approve`"",
        $end)
      # PowerShell 5.1 writes UTF-8 with a byte-order mark, which TOML readers may refuse: plain ASCII
      # unless a path needs more.
      $lines = $kept + $block
      $encoding = $(if (($lines -join "`n") -match "[^\x00-\x7F]") { "UTF8" } else { "ASCII" })
      Set-Content -Path $config -Value $lines -Encoding $encoding
    }
    Say "DRIL is in the Codex app. Quit and reopen it to use DRIL."
  }
} else { Say "The Codex app was not found." }

if ((Get-Command agy -ErrorAction SilentlyContinue) -and $publicRepo) {
  if ($Check) { Say "Would: add DRIL to Google Antigravity." }
  elseif (Ask "Add DRIL to Google Antigravity?") {
    agy plugin install "https://github.com/$publicRepo" | Out-Host
    if ($LASTEXITCODE -ne 0) { Stop-Setup "Antigravity could not install the DRIL plugin. Update Antigravity, then run this setup again." }
    Say "DRIL is in Antigravity. Start a new conversation to use it."
  }
}

if ($Check) { Step "Check only: nothing was changed"; exit 0 }
Step "DRIL is set up"
Say "Open your app, start a new chat and say: start DRIL"
Say "Your studies will be in $drilFolder"
