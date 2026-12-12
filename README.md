# DRIL install files

DRIL helps you design and run research studies that are too large for one chat: you settle the
design with an AI assistant, then DRIL's helpers search, record and check findings across many
units, and every source is kept.

These are the setup files for DRIL 0.3.0-rc.2, a release candidate. DRIL runs on your computer in a container. Choose the browser or an optional desktop integration. Installation and sign-in never start research.

**Work in progress.** Start with a small pilot and check the answers against their sources. Collection and checking need their own configured AI access. Review the selected models and any charges before pressing Start.

## What you need

- **Windows desktop plugins:** WSL 3.0.1 or later (part of Windows; `wsl --update` brings it). No Docker and no
  Ubuntu are needed. Your studies are kept in `C:\Users\<you>\DRIL`.
- **macOS or Linux:** Podman (the setup command below installs it on a Mac with Homebrew), or
  Docker. Your studies are kept in `~/DRIL`.
- The first start downloads DRIL's software, about 4 GB.

## Start with the browser

For the browser on Windows, use a Linux distribution in WSL 2 with Docker Desktop's WSL integration or Podman and Compose. On a Mac or Linux, start Docker or Podman with Compose. Open Terminal or the Linux terminal in WSL.

**1. Install the browser workspace.** This downloads the [installer](https://github.com/santiago-afonso/dril-install/blob/main/install.sh) and runs it without adding any desktop plugins.

```sh
curl -fsSL https://raw.githubusercontent.com/santiago-afonso/dril-install/main/install.sh | sh -s -- --no-hosts
```

**2. On the first launch**, run these lines in the same terminal.

```sh
cd "$HOME/DRIL"
DRIL_OPEN_BROWSER=0 ./dril --browser --initialize-host
```

Open the printed one-time link in your preferred browser within 60 seconds. Select **AI services** to set up your own access. In **Design**, review the fields and sources for one example record. Try a small pilot before committing to full collection.

**3. On later visits**, or if your link expires, use:

```sh
cd "$HOME/DRIL" && ./dril
```

On WSL the command prints a fresh link. On a Linux or Mac desktop it opens your default browser when available. Each person has a separate local workspace. Share this installation page with colleagues. Keep pairing links and credentials private.

## Add DRIL to your app

| App | How |
|---|---|
| Claude Desktop | Download [`dril.mcpb`](https://github.com/santiago-afonso/dril-install/raw/main/dril.mcpb), double-click it and click **Install**. |
| Codex (in the ChatGPT desktop app) | Open **Plugins**, choose **Add marketplace** from the menu next to **+**, enter `santiago-afonso/dril-install`, then add **DRIL** from the **Personal** tab. |
| Google Antigravity | In a terminal: `agy plugin install https://github.com/santiago-afonso/dril-install` |

Then open a new chat and say **start DRIL**. The first chat gets DRIL ready and tells you, one step
at a time, if anything is missing.

### One setup command instead

It checks your computer, downloads DRIL's software ahead of the first chat and adds DRIL to the
apps it finds. Run it again at any time to repair a setup.

Windows, in PowerShell:

```powershell
irm https://raw.githubusercontent.com/santiago-afonso/dril-install/main/install.ps1 | iex
```

macOS or Linux, in a terminal:

```bash
curl -fsSL https://raw.githubusercontent.com/santiago-afonso/dril-install/main/install.sh | sh
```

## What has been tried so far

The browser workflow has been tested on Linux under WSL. The following desktop checks include previous builds.

| Route | Status |
|---|---|
| Claude Desktop on Linux, `dril.mcpb` | An earlier build worked; this build not yet re-tried |
| Codex command line on Linux, plugin from this marketplace | Worked in an earlier trial |
| Antigravity command line on Linux, plugin from this repository | Worked in an earlier trial (text only) |
| Claude Desktop, Codex and Antigravity on Windows (WSL containers) | Built, not yet tried on a real Windows PC |
| macOS | Not yet tried |
| Antigravity app (with DRIL's views) | Not yet tried |

If something stops, the chat says what to do next; run the setup command again if it keeps failing.

## What is in this repository

- `dril.mcpb`: the Claude Desktop extension.
- `plugins/dril/` and `.agents/plugins/marketplace.json`: the Codex plugin and its marketplace.
- `.antigravity-plugin/`, `mcp_config.json`, `skills/` and `server/`: the Antigravity plugin.
- `install.ps1`, `install.sh` and two archives they use.

Every package starts the same small program (`server/dril-host-bridge.mjs`), which gets DRIL ready
on your computer and then connects the chat to it. DRIL's container image is
`ghcr.io/santiago-afonso/dril-public`.
