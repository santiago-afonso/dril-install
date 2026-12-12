# DRIL 0.3.0-rc.3

## Start with the browser

Use Terminal on macOS or Linux. On Windows, open Ubuntu in WSL 2.

**1. Install DRIL**

```sh
curl -fsSL https://raw.githubusercontent.com/santiago-afonso/dril-install/main/install.sh | sh -s -- --no-hosts
```

**2. Run DRIL for the first time**

```sh
cd "$HOME/DRIL"
DRIL_OPEN_BROWSER=0 ./dril --browser --initialize-host
```

Open the private link printed in your terminal within 60 seconds. For a fresh link, run `./dril` in the same folder.

## What gets installed

The [installer](https://github.com/santiago-afonso/dril-install/blob/main/install.sh) sets up `~/DRIL` for your studies and downloads a container (911 MB on Intel/AMD or 923 MB on ARM, about 2.5 GB installed). It includes Linux, headless Chromium, PDF tools, Python and JavaScript libraries, and the Claude and Codex command-line tools.

DRIL needs Docker or Podman with Compose. On macOS, setup can offer to install Podman and Compose via Homebrew.

The first run starts DRIL and downloads SearXNG for local web search (about 290 MB installed). Research starts only when you choose **Start**. AI services may charge for use.
