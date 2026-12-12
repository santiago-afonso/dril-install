# DRIL install files

DRIL helps you design and run research studies that are too large for one chat: you settle the
design with an AI assistant, then DRIL's helpers search, record and check findings across many
units, and every source is kept.

This repository holds only what you need to add DRIL (version 0.3.0-rc.2, a release
candidate) to an app you already use. DRIL runs on your own computer, in a container, and the app's
own subscription pays for the conversation. Nothing here starts research by itself.

**Work in progress.** Start with a small pilot and check the answers against their sources. Collection and checking need their own configured AI access. Review the selected models and any charges before pressing Start.

## What you need

- **Windows:** WSL 3.0.1 or later (part of Windows; `wsl --update` brings it). No Docker and no
  Ubuntu are needed. Your studies are kept in `C:\Users\<you>\DRIL`.
- **macOS or Linux:** Podman (the setup command below installs it on a Mac with Homebrew), or
  Docker. Your studies are kept in `~/DRIL`.
- The first start downloads DRIL's software, about 4 GB.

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

## Use the browser interface

On Linux, macOS or inside a Linux distribution in WSL, run the shell setup above in that environment. Then run:

```bash
cd "$HOME/DRIL" && ./dril
```

In WSL, open the printed one-time link in your chosen browser. If it expires, run the command again. Open **AI services** to set up your own access. Use **Design** to review the fields and sources of one example record before starting collection. Each person has a local workspace. Never forward a pairing link or share credentials.

The Windows PowerShell installer is for the desktop plugins. For the browser workflow on Windows use a Linux distribution in WSL with Podman and Compose or Docker Desktop with WSL integration.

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
