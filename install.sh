#!/bin/sh
# DRIL setup for macOS and Linux, and for apps installed inside WSL (ADR 0005). Windows apps use
# install.ps1, which runs DRIL in WSL's own containers instead.
#
#   curl -fsSL https://raw.githubusercontent.com/santiago-afonso/dril-install/main/install.sh | sh
#
# It runs before anything of DRIL exists, so it is POSIX sh and needs only curl and tar. It checks
# the container engine, creates the DRIL folder (default ~/DRIL), downloads DRIL's software, and adds
# DRIL to Claude Desktop, the Codex app and Google Antigravity when they are installed. Run it again at any time: every step
# skips what is already done. It never starts research.
set -eu

# The public install-files repository (scripts/build_host_packages.mjs builds its tree).
RELEASE_BASE=${DRIL_RELEASE_BASE:-https://raw.githubusercontent.com/santiago-afonso/dril-install/main}
WORKSPACE=${DRIL_WORKSPACE:-$HOME/DRIL}
IMAGE=""
HOSTS=1
APPS="claude codex antigravity"
CHECK=0

usage() {
  cat <<'EOF'
DRIL setup

  install.sh [--workspace <folder>] [--no-hosts] [--apps claude,codex,antigravity] [--check] [--engine <name>] [--release-base <url-or-folder>] [--image <ref>]

  --workspace     Folder for your studies (default ~/DRIL)
  --no-hosts      Do not add DRIL to Claude Desktop or the Codex app
  --apps <list>   Only these apps, comma-separated: claude, codex, antigravity (default: all)
  --check         Only report what is found and what setup would do; change nothing
  --release-base  Where DRIL's install files are (default: the public dril-install repository)
  --image         Use this container image instead of the release's (for development)
  --engine        Use docker or podman (default: the folder's choice, else the first that answers)
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --workspace) [ "$#" -ge 2 ] || { usage >&2; exit 2; }; WORKSPACE=$2; shift 2 ;;
    --release-base) [ "$#" -ge 2 ] || { usage >&2; exit 2; }; RELEASE_BASE=$2; shift 2 ;;
    --image) [ "$#" -ge 2 ] || { usage >&2; exit 2; }; IMAGE=$2; shift 2 ;;
    --engine) [ "$#" -ge 2 ] || { usage >&2; exit 2; }; DRIL_CONTAINER_TOOL=$2; export DRIL_CONTAINER_TOOL; shift 2 ;;
    --no-hosts) HOSTS=0; shift ;;
    --apps) [ "$#" -ge 2 ] || { usage >&2; exit 2; }; APPS=$(printf '%s' "$2" | tr ',' ' '); shift 2 ;;
    --check) CHECK=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
done

PATH="$PATH:/usr/local/bin:/opt/homebrew/bin:/Applications/Docker.app/Contents/Resources/bin:$HOME/.docker/bin"
export PATH
os=$(uname -s)
wsl=0
if grep -qi microsoft /proc/version 2>/dev/null; then wsl=1; fi

wants() { case " $APPS " in *" $1 "*) return 0 ;; esac; return 1; }
step() { printf '\n==> %s\n' "$*"; }
say() { printf '    %s\n' "$*"; }
stop() { printf '\n%s\n' "$*" >&2; exit 1; }
# Questions read the terminal, not stdin: with `curl ... | sh`, stdin is this script.
ask() {
  if [ -r /dev/tty ] && [ -w /dev/tty ]; then
    printf '    %s [Y/n] ' "$1" > /dev/tty
    answer=""
    read -r answer < /dev/tty || answer=""
    case "$answer" in n|N|no|No|NO) return 1 ;; esac
  fi
  return 0
}
fetch() {
  case "$RELEASE_BASE" in
    http://*|https://*) curl -fsSL "$RELEASE_BASE/$1" -o "$2" ;;
    *) cp "$RELEASE_BASE/$1" "$2" ;;
  esac
}
# Same engine choice as ./dril and the host bridge: the workspace's DRIL_CONTAINER_TOOL, otherwise
# the first of Docker and Podman that answers.
candidates() { printf '%s\n' "${DRIL_CONTAINER_TOOL:-docker podman}"; }
pick_engine() {
  for candidate in $(candidates); do
    command -v "$candidate" >/dev/null 2>&1 || continue
    if "$candidate" info >/dev/null 2>&1; then printf '%s\n' "$candidate"; return 0; fi
  done
  return 1
}
any_engine_installed() {
  for candidate in $(candidates); do command -v "$candidate" >/dev/null 2>&1 && return 0; done
  return 1
}

# An explicit --engine (or DRIL_CONTAINER_TOOL) wins over the folder's recorded choice.
if [ -z "${DRIL_CONTAINER_TOOL:-}" ] && [ -f "$WORKSPACE/.dril/workspace.env" ]; then
  DRIL_CONTAINER_TOOL=$(sed -n 's/^DRIL_CONTAINER_TOOL=//p' "$WORKSPACE/.dril/workspace.env" | tail -n 1)
  [ -n "$DRIL_CONTAINER_TOOL" ] || unset DRIL_CONTAINER_TOOL
fi

step "Checking Docker"
if ! any_engine_installed && [ "$CHECK" = 1 ]; then
  stop "Check: no Podman or Docker found. Setup would offer to install Podman."
fi
if ! any_engine_installed; then
  if [ "$os" = Darwin ]; then
    # Podman, not Docker Desktop: no licence for large organisations, and it brings its own Linux VM.
    if command -v brew >/dev/null 2>&1 && ask "DRIL needs Podman to run. Install it now with Homebrew?"; then
      brew install podman podman-compose
      podman machine init >/dev/null 2>&1 || true
    else
      open "https://podman-desktop.io/downloads" 2>/dev/null || true
      stop "DRIL needs Podman. Install Podman Desktop from the page that just opened, open it once, then run this setup again."
    fi
  elif [ "$wsl" = 1 ]; then
    stop "Docker is not available inside WSL. In Docker Desktop on Windows, open Settings > Resources > WSL integration, turn on this distribution, click Apply, then run this setup again."
  else
    stop "DRIL needs Docker Engine with the Compose plugin, or Podman. Install one, then run this setup again."
  fi
fi
engine=$(pick_engine || true)
if [ -z "$engine" ] && [ "$os" = Darwin ] && [ "$CHECK" = 0 ]; then
  say "Starting the container engine (this can take a minute)..."
  if command -v podman >/dev/null 2>&1; then podman machine start >/dev/null 2>&1 || true; else open -a Docker 2>/dev/null || true; fi
  tries=0
  while [ -z "$engine" ] && [ "$tries" -lt 90 ]; do sleep 2; engine=$(pick_engine || true); tries=$((tries + 1)); done
fi
[ -n "$engine" ] || stop "The container engine is installed but not running. Open Podman Desktop (or Docker Desktop), wait until it shows that it is running, then run this setup again."
if [ "$engine" = docker ]; then
  docker compose version >/dev/null 2>&1 || stop "This Docker has no Compose. Install Docker Desktop, which includes it, then run this setup again."
  compose_engine=docker
elif podman compose version >/dev/null 2>&1; then
  compose_engine=podman
elif command -v podman-compose >/dev/null 2>&1; then
  compose_engine=podman-compose
else
  stop "Podman needs Compose support (podman compose or podman-compose). Install it, then run this setup again."
fi
say "Using $engine."

if [ "$CHECK" = 1 ]; then
  step "Your DRIL folder: $WORKSPACE"
  if [ -f "$WORKSPACE/.dril/workspace.env" ]; then say "Exists (version $(cat "$WORKSPACE/VERSION" 2>/dev/null || echo unknown))."; else say "Not created yet. Setup would create it."; fi
else
  step "Preparing your DRIL folder: $WORKSPACE"
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT INT TERM
  fetch dril-workspace-template.tar.gz "$tmp/template.tar.gz" || stop "DRIL's files could not be downloaded. Check your internet connection, then run this setup again."
  tar -xzf "$tmp/template.tar.gz" -C "$tmp"
  if [ ! -f "$WORKSPACE/.dril/workspace.env" ] || [ "$(cat "$WORKSPACE/VERSION" 2>/dev/null || true)" != "$(cat "$tmp/VERSION")" ]; then
    # The launcher refreshes only forward: a folder set up by a newer DRIL is left as it is.
    "$tmp/dril" init "$WORKSPACE" >/dev/null
    if [ "$(cat "$WORKSPACE/VERSION" 2>/dev/null || true)" = "$(cat "$tmp/VERSION")" ]; then say "Done."
    else say "A newer DRIL is already set up in this folder. It was left as it is."
    fi
  else
    say "Already up to date."
  fi
  env_file="$WORKSPACE/.dril/workspace.env"
  # Record the engine that works here, so ./dril, the host bridge and later runs use the same one.
  if ! grep -q '^DRIL_CONTAINER_TOOL=' "$env_file"; then
    printf 'DRIL_CONTAINER_TOOL=%s\nDRIL_COMPOSE_ENGINE=%s\n' "$engine" "$compose_engine" >> "$env_file"
  fi
  if [ -n "$IMAGE" ]; then
    grep -v '^DRIL_IMAGE=' "$env_file" > "$env_file.tmp"
    printf 'DRIL_IMAGE=%s\n' "$IMAGE" >> "$env_file.tmp"
    mv "$env_file.tmp" "$env_file"
  fi
fi

# Remember the folder, so DRIL's Claude Desktop extension and Codex plugin find it without settings.
pointer="${XDG_CONFIG_HOME:-$HOME/.config}/dril/workspace"
if [ "$CHECK" = 0 ] && [ "$(cat "$pointer" 2>/dev/null || true)" != "$WORKSPACE" ]; then
  mkdir -p "$(dirname "$pointer")"
  printf '%s\n' "$WORKSPACE" > "$pointer"
fi

step "Downloading DRIL's software (about 4 GB, only the first time)"
image=$(sed -n 's/^DRIL_IMAGE=//p' "$WORKSPACE/.dril/workspace.env" 2>/dev/null | tail -n 1)
image=${image:-ghcr.io/santiago-afonso/dril-public:$(cat "$WORKSPACE/VERSION" 2>/dev/null || echo latest)}
if "$engine" image inspect "$image" >/dev/null 2>&1; then
  say "Already downloaded."
elif [ "$CHECK" = 1 ]; then
  say "Not downloaded yet. Setup would download $image."
else
  "$engine" pull "$image" || stop "DRIL's software could not be downloaded. Check your internet connection, then run this setup again."
fi

if [ "$HOSTS" = 1 ]; then
  step "Adding DRIL to your apps"
  found=0
  # owner/repo when the base is the public install-files repository, else empty.
  public_repo=$(printf '%s' "$RELEASE_BASE" | sed -n 's#^https://raw\.githubusercontent\.com/\([^/]*/[^/]*\)/main/*$#\1#p')
  # In --check mode, report the action instead of doing it.
  act() { if [ "$CHECK" = 1 ]; then say "Would: $*"; return 1; fi; return 0; }
  if ! wants claude; then :
  elif [ "$os" = Darwin ] && { [ -d /Applications/Claude.app ] || [ -d "$HOME/Applications/Claude.app" ]; }; then
    found=1
    if act "open DRIL.mcpb in Claude Desktop"; then
      mkdir -p "$HOME/Downloads"
      fetch dril.mcpb "$HOME/Downloads/DRIL.mcpb"
      open "$HOME/Downloads/DRIL.mcpb"
      say "Claude Desktop is asking to install DRIL: click Install."
    fi
  elif command -v claude-desktop >/dev/null 2>&1 || [ -x /usr/lib/claude-desktop/claude-desktop ]; then
    found=1
    if act "save DRIL.mcpb in ~/Downloads for Claude Desktop (Linux)"; then
      mkdir -p "$HOME/Downloads"
      fetch dril.mcpb "$HOME/Downloads/DRIL.mcpb"
      say "In Claude Desktop choose Developer > Extensions > Install Extension..., then pick ~/Downloads/DRIL.mcpb."
    fi
  fi
  where_codex=$([ "$wsl" = 1 ] && printf ' in WSL' || true)
  if ! wants codex; then :
  elif command -v codex >/dev/null 2>&1 && codex plugin --help >/dev/null 2>&1; then
    # The DRIL plugin. From the public repository Codex adds it as a Git marketplace and keeps it up
    # to date itself; any other base (a folder, for development) uses the marketplace archive.
    found=1
    if act "install the DRIL plugin in the Codex app$where_codex" && ask "Add DRIL to the Codex app$where_codex?"; then
      market=$public_repo
      if [ -z "$market" ]; then
        market="$WORKSPACE/.dril/codex-marketplace"
        fetch dril-codex-marketplace.tar.gz "$tmp/codex-marketplace.tar.gz" || stop "DRIL's Codex plugin could not be downloaded. Check your internet connection, then run this setup again."
        rm -rf "$market" && mkdir -p "$market" && tar -xzf "$tmp/codex-marketplace.tar.gz" -C "$market"
      fi
      codex plugin marketplace add "$market" >/dev/null && codex plugin add dril@dril >/dev/null || stop "Codex could not install the DRIL plugin. Update the Codex app, then run this setup again."
      say "DRIL is in the Codex app. Quit and reopen it to use DRIL."
    fi
  elif [ -f "$HOME/.codex/config.toml" ]; then
    found=1
    if act "add DRIL to the Codex app$where_codex (./dril connect codex)" && ask "Add DRIL to the Codex app$where_codex?"; then
      "$WORKSPACE/dril" connect codex --view-actions
    fi
  fi
  # Google Antigravity: the plugin is the root of the public repository (or of a local copy of it).
  agy_target=""
  if [ -n "$public_repo" ]; then agy_target="https://github.com/$public_repo"
  elif [ -f "$RELEASE_BASE/.antigravity-plugin/plugin.json" ]; then agy_target=$RELEASE_BASE
  fi
  if wants antigravity && command -v agy >/dev/null 2>&1 && [ -n "$agy_target" ]; then
    found=1
    if act "install the DRIL plugin in Google Antigravity" && ask "Add DRIL to Google Antigravity?"; then
      agy plugin install "$agy_target" >/dev/null || stop "Antigravity could not install the DRIL plugin. Update Antigravity, then run this setup again."
      say "DRIL is in Antigravity. Start a new conversation to use it."
    fi
  fi
  # Apps installed on Windows run DRIL in WSL's own containers (WSLC), set up by install.ps1 or by
  # the Claude Desktop bundle; this script serves apps installed inside WSL (ADR 0005 §1).
  if [ "$wsl" = 1 ]; then
    say "For Claude Desktop, the Codex app or Antigravity installed on Windows, run install.ps1 in PowerShell instead."
  fi
  if [ "$found" = 0 ]; then
    say "Claude Desktop, the Codex app and Antigravity were not found. Install one of them, then run this setup again."
  fi
fi

if [ "$CHECK" = 1 ]; then step "Check only: nothing was changed"; exit 0; fi
step "DRIL is set up"
if [ "$HOSTS" = 1 ]; then
  say "Open your app, start a new chat and say: start DRIL"
fi
