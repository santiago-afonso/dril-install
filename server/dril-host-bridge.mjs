#!/usr/bin/env node
// DRIL host bridge (ADR 0005 §2-3, ticket dd-arlh): the MCP server that DRIL's host-app packages
// start. It runs on the host app's own Node with no dependencies, on macOS, Linux and Windows; it stays
// on Node because the host apps ship Node, not bun. DRIL itself runs on bun inside the container.
//
// - macOS and Linux: DRIL's POSIX launcher runs directly; first use creates the workspace (default
//   ~/DRIL) from the bundled launcher template, as `./dril init` does, and downloads the image.
// - Windows: WSL's built-in containers (WSLC, `wslc.exe`, WSL 3.0.1 or later) run DRIL, driven from
//   here; no Ubuntu, Docker or POSIX launcher is involved. Studies live in a Windows folder (default
//   %USERPROFILE%\DRIL\projects); DRIL's own state lives in WSLC volumes (ADR 0005 §1-3).
//   With --distro the older route applies: the POSIX launcher inside that WSL distribution.
// - A request before `initialize` (a 2026-07-28 client's `server/discover` probe) is refused at once,
//   so the client falls back to `initialize` without waiting; DRIL speaks the initialize handshake.
// - The host is answered at once. While DRIL is getting ready the only tool is `dril_setup`, which
//   reports progress or the next fix in plain words. When DRIL is ready the bridge relays every
//   frame to `./dril mcp --rd` unchanged, so tools, views and authority are exactly DRIL's own.
//
// - If DRIL restarts or stops, its server behind the bridge ends. The bridge keeps the host's
//   connection and puts a fresh one behind it, holding the host's requests meanwhile, so chats
//   recover without reloading anything in the host app. It reconnects at once when DRIL's server
//   says DRIL restarted (exit code 75), and otherwise at the host's next request, so stopping
//   DRIL is not undone until someone uses it.
//
// The bridge holds no DRIL credential and makes no DRIL decision.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
// What `./dril init` copies from its own folder into a new workspace.
export const TEMPLATE_FILES = ["dril", "VERSION", "compose.yaml", "compose.search.yaml", ".env.example", "projects/README.md",
  "containers/searxng/settings.yml", "containers/searxng/dril-entrypoint.py", "containers/searxng/python-sitecustomize/sitecustomize.py"];
const PROTOCOL_VERSIONS = ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"]; // adapters/mcp/stdio.ts
const UI_EXTENSION = "io.modelcontextprotocol/ui", UI_MIME = "text/html;profile=mcp-app";
const SETUP_TOOL = "dril_setup", INNER_INIT_ID = "dril-bridge-initialize";
// DRIL's server exits with this code when DRIL restarted or stopped under it (scripts/dril-rd-model-mcp-server.mts).
const RECONNECT_EXIT = 75;
// How long the host's initialize waits for DRIL before the bridge answers it (tests shorten it).
const HOLD_MS = Number(process.env.DRIL_BRIDGE_HOLD_MS) > 0 ? Number(process.env.DRIL_BRIDGE_HOLD_MS) : 20000;
const LINE_BYTES = 16 * 1024 * 1024;
const RECHECK_MS = 15000; // a dril_setup call after a failure checks again and waits this long for the answer
const FAILED = new Set(["wsl_missing", "wslc_missing", "wslc_unavailable", "no_engine", "engine_stopped", "no_compose", "init_failed", "download_failed", "container_failed", "package_outdated", "inner_failed"]);
const IMAGE_REPOSITORY = "ghcr.io/santiago-afonso/dril-public";
const DOCKER_PATHS = "/usr/local/bin:/opt/homebrew/bin:/Applications/Docker.app/Contents/Resources/bin:$HOME/.docker/bin";

export function parseArgs(argv, env = process.env) {
  // An empty workspace means the folder DRIL's setup recorded (WORKSPACE_POINTER), else ~/DRIL.
  const options = { host: "mcp-host", workspace: env.DRIL_WORKSPACE || "", viewActions: true, distro: env.DRIL_WSL_DISTRO || "",
    image: env.DRIL_IMAGE || "", source: env.DRIL_SOURCE_ROOT || "", check: false, pack: null,
    // Tests run the Windows (WSLC) path on Linux with a stand-in wslc; nothing else sets these.
    platform: env.DRIL_BRIDGE_PLATFORM || process.platform, wslc: env.DRIL_WSLC || "" };
  for (let index = 0; index < argv.length; index++) {
    const key = argv[index], value = argv[index + 1];
    if (key === "--check") options.check = true;
    else if (key === "--no-view-actions") options.viewActions = false;
    else if (key === "--pack-template" && value && argv[index + 2]) { options.pack = { source: value, out: argv[index + 2] }; index += 2; }
    else if (["--host", "--workspace", "--distro", "--image", "--source"].includes(key) && value !== undefined) {
      // A package setting left empty may arrive as "" or as its unfilled ${user_config.x} placeholder: keep the default.
      if (value.trim() && !value.startsWith("${user_config.")) options[key.slice(2)] = value.trim(); index++;
    }
    else throw new Error(`dril host bridge: unknown option ${key}`);
  }
  if (!/^[a-z][a-z0-9_-]{0,39}$/u.test(options.host)) throw new Error("dril host bridge: invalid --host");
  const wslc = usesWslc(options);
  if (options.workspace.includes("\0")) throw new Error("dril host bridge: invalid workspace folder");
  if (options.workspace && !wslc && !/^(~\/|\/)[^\n'"`$\\]*$/u.test(options.workspace)) throw new Error("dril host bridge: the workspace must be an absolute POSIX path or start with ~/");
  if (options.workspace && wslc && /[\n"]/u.test(options.workspace)) throw new Error("dril host bridge: invalid workspace folder");
  if (options.image && !/^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,255}$/u.test(options.image)) throw new Error("dril host bridge: invalid --image");
  if (options.distro && !/^[A-Za-z0-9._-]{1,64}$/u.test(options.distro)) throw new Error("dril host bridge: invalid --distro");
  return options;
}

// Refresh only forward (ADR 0005 §3). Apps update on their own schedules, so several DRIL packages
// of different versions can share one folder; an older one must never put older files or an older
// container back. Semver order: 0.9.9 < 0.10.0, rc.9 < rc.10, and a release is newer than its own
// -rc builds. The launcher has the same rule in sh (version_newer); tests run one table against both.
const VERSION_PATTERN = /^[0-9]+[.][0-9]+[.][0-9]+(-[0-9A-Za-z.-]+)?$/u;
export function compareVersions(a, b) {
  const part = (x, y) => {
    const xn = /^[0-9]+$/u.test(x), yn = /^[0-9]+$/u.test(y);
    if (xn && yn) return Math.sign(Number(x) - Number(y));
    if (xn !== yn) return xn ? -1 : 1;
    return x > y ? 1 : x < y ? -1 : 0;
  };
  const split = value => { const dash = value.indexOf("-"); return dash < 0 ? [value.split("."), []] : [value.slice(0, dash).split("."), value.slice(dash + 1).split(".")]; };
  const [coreA, preA] = split(a), [coreB, preB] = split(b);
  for (let i = 0; i < 3; i++) { const r = part(coreA[i] ?? "0", coreB[i] ?? "0"); if (r) return r; }
  if (!preA.length || !preB.length) return Number(!preA.length) - Number(!preB.length);
  for (let i = 0; i < Math.min(preA.length, preB.length); i++) { const r = part(preA[i], preB[i]); if (r) return r; }
  return Math.sign(preA.length - preB.length);
}
/** True when version a is newer than b. A malformed a is never newer; a malformed b is older. */
export function versionNewer(a, b) {
  if (!VERSION_PATTERN.test(String(a))) return false;
  return !VERSION_PATTERN.test(String(b)) || compareVersions(a, b) > 0;
}

/** Windows without --distro runs DRIL in WSLC; everything else uses the POSIX launcher. */
export const usesWslc = options => options.platform === "win32" && !options.distro;

/** Template from template.json next to this file (packages), or from a DRIL checkout (development). */
export function loadTemplate(source) {
  if (!source && existsSync(path.join(HERE, "template.json"))) return JSON.parse(readFileSync(path.join(HERE, "template.json"), "utf8"));
  const root = source || path.resolve(HERE, "../../..");
  return { files: Object.fromEntries(TEMPLATE_FILES.map(file => [file, readFileSync(path.join(root, file), "utf8")])) };
}

const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`;
// Written by install.sh on the POSIX side (inside WSL on Windows), read there by the bridge's scripts.
export const WORKSPACE_POINTER = '"${XDG_CONFIG_HOME:-$HOME/.config}/dril/workspace"';
// "~/x" becomes "$HOME"/'x' so the home folder of the POSIX side (the WSL user on Windows) is used.
export const workspaceExpression = workspace => !workspace ? `"$(cat ${WORKSPACE_POINTER} 2>/dev/null || printf '%s' "$HOME/DRIL")"`
  : workspace.startsWith("~/") ? `"$HOME"/${quote(workspace.slice(2))}` : quote(workspace);

/** POSIX script: create or refresh the workspace, find the engine, download the image. */
export function setupScript(options, template) {
  const version = (template.files.VERSION ?? "").trim();
  const lines = ["set -u", `PATH="$PATH:${DOCKER_PATHS}"; export PATH`, `ws=${workspaceExpression(options.workspace)}`,
    "say() { printf 'dril-setup: %s\\n' \"$*\"; }",
    "fresh=0; [ -f \"$ws/.dril/workspace.env\" ] || fresh=1",
    // The launcher's init refreshes only forward: a folder set up by a newer DRIL is left as it is.
    `if [ "$fresh" = 1 ] || [ "$(cat "$ws/VERSION" 2>/dev/null)" != ${quote(version)} ]; then`,
    "  [ \"$fresh\" = 1 ] && say step=creating_workspace",
    "  tmp=$(mktemp -d) || { say state=init_failed; exit 0; }"];
  for (const [file, content] of Object.entries(template.files)) {
    let marker = "DRIL_TEMPLATE_END"; while (content.includes(marker)) marker += "_X";
    lines.push(`  mkdir -p "$tmp"/${quote(path.posix.dirname(file))}`, `  cat > "$tmp"/${quote(file)} <<'${marker}'`, content.endsWith("\n") ? content.slice(0, -1) : content, marker);
  }
  lines.push("  chmod +x \"$tmp/dril\"",
    "  \"$tmp/dril\" init \"$ws\" >/dev/null 2>&1 || { rm -rf \"$tmp\"; say state=init_failed; exit 0; }",
    "  rm -rf \"$tmp\"",
    `  [ "$(cat "$ws/VERSION" 2>/dev/null)" = ${quote(version)} ] || say step=older_package`,
    "fi");
  if (options.image) lines.push(`grep -v '^DRIL_IMAGE=' "$ws/.dril/workspace.env" > "$ws/.dril/workspace.env.tmp" && printf 'DRIL_IMAGE=%s\\n' ${quote(options.image)} >> "$ws/.dril/workspace.env.tmp" && mv "$ws/.dril/workspace.env.tmp" "$ws/.dril/workspace.env"`);
  // The engine choice follows the workspace (DRIL_CONTAINER_TOOL), as ./dril does; otherwise the
  // first installed engine that answers.
  lines.push(". \"$ws/.dril/workspace.env\"",
    "engine='' installed=''",
    "for candidate in ${DRIL_CONTAINER_TOOL:-docker podman}; do",
    "  command -v \"$candidate\" >/dev/null 2>&1 || continue; installed=1",
    "  if \"$candidate\" info >/dev/null 2>&1; then engine=$candidate; break; fi",
    "done",
    "[ -n \"$installed\" ] || { say state=no_engine; exit 0; }",
    "[ -n \"$engine\" ] || { say state=engine_stopped; exit 0; }",
    "if [ \"$engine\" = docker ]; then docker compose version >/dev/null 2>&1 || { say state=no_compose; exit 0; }",
    "else podman compose version >/dev/null 2>&1 || command -v podman-compose >/dev/null 2>&1 || { say state=no_compose; exit 0; }; fi",
    `image=\${DRIL_IMAGE:-${IMAGE_REPOSITORY}:${quote(version)}}`,
    "if ! $engine image inspect \"$image\" >/dev/null 2>&1; then",
    "  say step=downloading",
    "  $engine pull \"$image\" 2>&1 | while IFS= read -r line; do say pull=\"$line\"; done",
    "  $engine image inspect \"$image\" >/dev/null 2>&1 || { say state=download_failed; exit 0; }",
    "fi",
    "say state=ready");
  return `${lines.join("\n")}\n`;
}

export function relayCommand(options) {
  return `PATH="$PATH:${DOCKER_PATHS}"; export PATH; cd ${workspaceExpression(options.workspace)} && exec ./dril mcp --rd --host ${options.host}${options.viewActions ? " --view-actions" : ""}`;
}

/** argv for a POSIX shell: directly, or inside WSL on Windows. */
export function posixShell(options, args, platform = process.platform, env = process.env) {
  if (platform !== "win32") return { command: "sh", args };
  const wsl = path.win32.join(env.SystemRoot || "C:\\Windows", "System32", "wsl.exe");
  return { command: wsl, args: [...(options.distro ? ["-d", options.distro] : []), "--", "sh", ...args] };
}

const windows = process.platform === "win32";
// Plain words for the Windows (WSLC) route; the rest of MESSAGES is shared.
export const WSLC_MESSAGES = {
  wsl_missing: "DRIL needs WSL, which is part of Windows. Open PowerShell as administrator, run: wsl --install --no-distribution, restart Windows, then say continue.",
  wslc_missing: "DRIL needs WSL's built-in containers, which come with WSL 3.0.1 or later. Open PowerShell and run: wsl --update, then say continue.",
  wslc_unavailable: "WSL could not start its containers. Restart Windows, then say continue. If it still fails, check that virtualization is turned on.",
  init_failed: "DRIL couldn't create its folder in your user folder. Check that the disk has free space, then say continue.",
  container_failed: "DRIL's container couldn't start. Say continue to try again; if it keeps failing, restart Windows first.",
  package_outdated: "A newer DRIL was set up on this computer, and this app's DRIL is older. Install the latest DRIL in this app, then say continue.",
  inner_failed: "DRIL couldn't start. Say continue to try again; if it keeps failing, restart Windows first.",
};
export const MESSAGES = {
  wsl_missing: "DRIL runs inside WSL on Windows, and WSL isn't ready yet. Open PowerShell as administrator, run: wsl --install, restart Windows, open Ubuntu once to create your user, then say continue.",
  no_engine: "DRIL needs Podman to run. Install Podman Desktop from podman-desktop.io (or run DRIL's setup again), open it once, then say continue.",
  engine_stopped: "The container engine isn't running. Open Podman Desktop (or Docker Desktop), wait until it shows that it is running, then say continue.",
  no_compose: "The container engine has no Compose support. Run DRIL's setup again, which installs it, then say continue.",
  init_failed: "DRIL couldn't create its folder. Check that your home folder has free space, then say continue.",
  download_failed: "DRIL couldn't download its software. Check your internet connection, then say continue.",
  inner_failed: "DRIL couldn't start. Say continue to try again; if it keeps failing, restart the container engine first.",
  checking: "DRIL is checking this computer.",
  older_package: "A newer DRIL is already set up on this computer. This app's DRIL is older and uses the newer one as it is.",
  creating_workspace: "DRIL is creating its folder for your studies.",
  downloading: "DRIL is downloading its software. This happens once and takes a few minutes.",
  starting: "DRIL is starting.",
  stopped: "DRIL was stopped or restarted. It starts again at the next DRIL call.",
  ready: "DRIL is ready.",
};

/** Run the setup; resolves with the final state, reporting steps through onStep. */
export function runSetup(options, template, onStep, env = process.env) {
  return usesWslc(options) ? runWslcSetup(options, template, onStep, env) : runPosixSetup(options, template, onStep);
}

function runPosixSetup(options, template, onStep) {
  return new Promise(resolve => {
    const shell = posixShell(options, ["-s"]);
    let child;
    try { child = spawn(shell.command, shell.args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true }); } catch { resolve(windows ? "wsl_missing" : "no_engine"); return; }
    let state = null, layers = 0, done = 0;
    createInterface({ input: child.stdout }).on("line", line => {
      const match = /^dril-setup: (state|step|pull)=(.*)$/u.exec(line); if (!match) return;
      if (match[1] === "state") state = match[2];
      else if (match[1] === "step") onStep(match[2]);
      else { if (/Pulling fs layer|Copying blob/u.test(match[2])) layers++; if (/Pull complete|Already exists|done/iu.test(match[2])) done++; onStep("downloading", layers ? ` ${Math.min(done, layers)} of ${layers} parts done.` : ""); }
    });
    child.stderr.resume();
    child.once("error", () => resolve(windows ? "wsl_missing" : "no_engine"));
    child.once("exit", code => resolve(state ?? (windows && code !== 0 ? "wsl_missing" : "inner_failed")));
    child.stdin.on("error", () => {});
    child.stdin.end(setupScript(options, template));
  });
}

// ---- Windows: WSLC -------------------------------------------------------------------------------
export function wslcPaths(options, env = process.env) {
  const programs = env.ProgramW6432 || env.ProgramFiles || "C:\\Program Files";
  return { wslc: options.wslc || path.win32.join(programs, "WSL", "wslc.exe"), wsl: env.DRIL_WSL_EXE || path.win32.join(env.SystemRoot || "C:\\Windows", "System32", "wsl.exe") };
}
/** The studies folder on the host: the setting, else %USERPROFILE%\DRIL. */
export function hostWorkspace(options, env = process.env) {
  const home = env.USERPROFILE || os.homedir();
  if (!options.workspace) return path.join(home, "DRIL");
  return options.workspace.startsWith("~/") || options.workspace.startsWith("~\\") ? path.join(home, options.workspace.slice(2)) : options.workspace;
}
/** Identity of this workspace's container and volumes, kept next to the studies. */
function workspaceIdentity(workspace) {
  const file = path.join(workspace, ".dril-workspace.json");
  try { const value = JSON.parse(readFileSync(file, "utf8")); if (/^dril_[0-9a-f]{16,64}$/u.test(value.id)) return value; } catch { /* created below */ }
  const value = { id: `dril_${randomBytes(16).toString("hex")}` };
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
  return value;
}
/** The label goes with the container; the folder also remembers the newest DRIL that set it up. */
function recordVersion(workspace, identity, version) {
  if (!versionNewer(version, identity.version ?? "")) return;
  identity.version = version;
  writeFileSync(path.join(workspace, ".dril-workspace.json"), `${JSON.stringify(identity, null, 2)}\n`);
}
export function wslcNames(id) { return { container: `dril-native-${id}`, state: `${id}-state`, providers: `${id}-providers` }; }
export function wslcImage(options, template) { return options.image || `${IMAGE_REPOSITORY}:${(template.files.VERSION ?? "").trim()}`; }

/** `wslc run` arguments for the long-lived container (the settings compose.yaml holds elsewhere). */
export function wslcRunArgs({ names, image, workspace, env = process.env }) {
  const port = /^[0-9]{1,5}$/u.test(env.DRIL_BROWSER_PORT ?? "") ? env.DRIL_BROWSER_PORT : "3211";
  const settings = { DRIL_CONTAINER_MODE: "1", DRIL_USE_BWRAP: "0", DRIL_APP_ROOT: "/opt/dril/app", DRIL_WORKSPACE_ROOT: "/workspace", DRIL_REPO_ROOT: "/workspace",
    DRIL_ROLE_HOME_ROOT: "/home/dril", DRIL_BROWSER_PORT: port, DRIL_RI_RV_RUN_MODE: "normalized", DRIL_NATIVE_ANCHOR_EXEC: "1" };
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"]) if (env[name]) settings[name] = settings[name.toLowerCase()] = env[name];
  const envFile = path.join(workspace, ".env");
  return ["run", "--detach", "--name", names.container, "--label", `dril.image=${image}`, "--workdir", "/workspace",
    "--publish", `127.0.0.1:${port}:3211`,
    ...Object.entries(settings).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
    ...(existsSync(envFile) ? ["--env-file", envFile] : []),
    "--volume", `${path.join(workspace, "projects")}:/workspace/projects`,
    "--volume", `${names.state}:/workspace/.dril`, "--volume", `${names.providers}:/var/lib/dril/providers`,
    image, "tail", "-f", "/dev/null"];
}
// New volumes are owned by root; DRIL runs as 1000 and keeps its connection files private.
const WSLC_PREPARE = "mkdir -p /workspace/.dril/pi-durable /workspace/.dril/native-attachment /workspace/.dril/container-runs /workspace/.dril/host-browser-downloads"
  + " && chown 1000:1000 /workspace/.dril /workspace/.dril/pi-durable /workspace/.dril/native-attachment /workspace/.dril/container-runs /workspace/.dril/host-browser-downloads /var/lib/dril/providers"
  + " && chmod 700 /workspace/.dril/native-attachment /var/lib/dril/providers";

function wslcRun(wslc, args, onLine) {
  return new Promise(resolve => {
    let child, out = "";
    try { child = spawn(wslc, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }); } catch { resolve({ code: -1, out: "" }); return; }
    const collect = chunk => { out = (out + chunk).slice(-65536); };
    createInterface({ input: child.stdout }).on("line", line => { collect(`${line}\n`); onLine?.(line); });
    child.stderr.on("data", collect);
    child.once("error", () => resolve({ code: -1, out }));
    child.once("close", code => resolve({ code: code ?? -1, out }));
  });
}

async function runWslcSetup(options, template, onStep, env) {
  const { wslc, wsl } = wslcPaths(options, env);
  if (!existsSync(wslc)) return existsSync(wsl) ? "wslc_missing" : "wsl_missing";
  if ((await wslcRun(wslc, ["version"])).code !== 0) return "wslc_unavailable";
  const workspace = hostWorkspace(options, env);
  let identity;
  try {
    if (!existsSync(path.join(workspace, "projects"))) onStep("creating_workspace");
    mkdirSync(path.join(workspace, "projects"), { recursive: true });
    for (const [from, to] of [[".env.example", ".env"], ["projects/README.md", "projects/README.md"]]) {
      if (template.files[from] && !existsSync(path.join(workspace, to))) writeFileSync(path.join(workspace, to), template.files[from]);
    }
    identity = workspaceIdentity(workspace);
  } catch { return "init_failed"; }
  const image = wslcImage(options, template), names = wslcNames(identity.id);
  const version = (template.files.VERSION ?? "").trim();
  // Look at the container before downloading anything. An explicit image (development) must match
  // exactly. Otherwise only move forward: a container from a newer DRIL, or one whose image cannot
  // be compared, is used as it is.
  const existing = await wslcRun(wslc, ["inspect", names.container]);
  const labelled = existing.code === 0 ? /"dril\.image"\s*:\s*"([^"]*)"/u.exec(existing.out)?.[1] : undefined;
  const theirs = labelled?.startsWith(`${IMAGE_REPOSITORY}:`) ? labelled.slice(IMAGE_REPOSITORY.length + 1) : undefined;
  const keepNewer = !options.image && labelled !== undefined && labelled !== image && !(theirs !== undefined && versionNewer(version, theirs));
  if (labelled === image || keepNewer) {
    if (keepNewer) onStep("older_package");
    else if (!options.image) { try { recordVersion(workspace, identity, version); } catch { /* the label still says it */ } }
    if (!/"Running"\s*:\s*true|"Status"\s*:\s*"running"/u.test(existing.out) && (await wslcRun(wslc, ["start", names.container])).code !== 0) return "container_failed";
  } else {
    // No container, or an older one. Without a container the label is gone, so the folder's own
    // record decides: an older package never starts an older DRIL on a newer DRIL's state.
    if (!options.image && existing.code !== 0 && versionNewer(identity.version ?? "", version)) return "package_outdated";
    if ((await wslcRun(wslc, ["image", "inspect", image])).code !== 0) {
      // Progress as "N of M parts done", from the layer lines the pull prints ("<id>: Pull complete").
      onStep("downloading"); const seen = new Set(), finished = new Set();
      const pulled = await wslcRun(wslc, ["pull", image], line => {
        const layer = /^([0-9a-f]{12}): (.*)$/u.exec(line.trim()); if (!layer) return;
        seen.add(layer[1]); if (/Pull complete|Already exists/u.test(layer[2])) finished.add(layer[1]);
        onStep("downloading", ` ${finished.size} of ${seen.size} parts done.`);
      });
      if (pulled.code !== 0 || (await wslcRun(wslc, ["image", "inspect", image])).code !== 0) return "download_failed";
    }
    if (existing.code === 0) {
      // A newer DRIL replaces the container; studies and DRIL's state stay in the folder and volumes.
      await wslcRun(wslc, ["stop", names.container]); await wslcRun(wslc, ["remove", names.container]);
    }
    for (const volume of [names.state, names.providers]) await wslcRun(wslc, ["volume", "create", volume]);
    if ((await wslcRun(wslc, wslcRunArgs({ names, image, workspace, env }))).code !== 0) return "container_failed";
    if (!options.image) { try { recordVersion(workspace, identity, version); } catch { /* the label still says it */ } }
  }
  if ((await wslcRun(wslc, ["exec", "--user", "0:0", names.container, "sh", "-c", WSLC_PREPARE])).code !== 0) return "container_failed";
  return "ready";
}

/** How the bridge reaches DRIL's own MCP server once setup is done. */
export function relayLaunch(options, template, env = process.env) {
  if (!usesWslc(options)) return posixShell(options, ["-c", relayCommand(options)]);
  const { wslc } = wslcPaths(options, env);
  const names = wslcNames(workspaceIdentity(hostWorkspace(options, env)).id);
  return { command: wslc, args: ["exec", "--interactive", "--user", "1000:1000", "--env", "HOME=/home/dril", "--env", "DRIL_ROLE_HOME_ROOT=/home/dril", "--env", "DRIL_NATIVE_ANCHOR_EXEC=1",
    names.container, "bun", "/opt/dril/app/scripts/dril-internal.cjs", "mcp", "--rd", "--host", options.host, ...(options.viewActions ? ["--view-actions"] : [])] };
}

const declaresViews = capabilities => {
  const ui = capabilities?.extensions?.[UI_EXTENSION];
  return Array.isArray(ui?.mimeTypes) && ui.mimeTypes.length <= 16 && ui.mimeTypes.includes(UI_MIME);
};
const setupTool = { name: SETUP_TOOL, description: "Shows whether DRIL is ready on this computer and what the researcher should do if it is not. Call it when it is the only DRIL tool listed, and tell the researcher exactly what it says. Calling it again checks again.", inputSchema: { type: "object", properties: {}, additionalProperties: false } };
const toolResult = value => ({ content: [{ type: "text", text: value.message }], structuredContent: value, isError: value.ok === false });
// DRIL's own "Start DRIL" prompt (apps/native/rd-model-contract.ts); while DRIL is getting ready the
// bridge serves this version under the same name, so the host's + menu shows it from the start.
const START_PROMPT = { name: "start-dril", title: "Start DRIL", description: "Get DRIL ready on this computer, then open one of your studies or start a new one.", arguments: [] };
// It shows in the chat as the researcher's own words, so it is one plain sentence; the steps are in
// the server instructions below, where only the assistant reads them.
const START_PROMPT_TEXT = "Start DRIL.";

/** The MCP side: answer the host at once, set DRIL up, then relay to DRIL's own server. */
export function runBridge(options, template, io = { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr }) {
  let mode = "local", state = "checking", detail = "", hostInit = null, hostAnswered = false, hostInitialized = false;
  let inner = null, innerInitSent = false, setupRunning = false, holdTimer = null;
  // DRIL's server ended before it was up (not the three-restarts limit): the next DRIL call tries again.
  let startFailed = false;
  // Reconnecting (modes "dormant": DRIL's server is gone and nothing asked for it yet, and
  // "restarting": a fresh one is being started). closing: the host closed its side. restarts: recent
  // reconnections, at most 3 a minute. pending: requests DRIL's server has not answered yet, by id.
  let closing = false, restartTimer = null; const restarts = [], pending = new Map();
  const RESPONSE_ID = /^\{"jsonrpc":"2\.0","id":(-?\d+|"(?:[^"\\]|\\.)*"),"(?:result|error)":/u;
  const tellListsChanged = () => { for (const method of ["notifications/tools/list_changed", "notifications/resources/list_changed", "notifications/prompts/list_changed"]) send({ jsonrpc: "2.0", method }); };
  // A reconnection that fails or takes too long falls back to the setup tool, and the host is told
  // to list again. Setup may still be running: its relay takes over when it is up.
  const fallBackToLocal = () => {
    if (mode !== "restarting") return; mode = "local"; clearTimeout(restartTimer);
    tellListsChanged(); flushEarly();
  };
  const reconnect = () => {
    const now = Date.now(); while (restarts.length && now - restarts[0] > 60000) restarts.shift();
    mode = "restarting";
    if (restarts.length >= 3) { step("inner_failed", " (it stopped three times in a minute)"); fallBackToLocal(); return; }
    restarts.push(now); restartTimer = setTimeout(fallBackToLocal, HOLD_MS); log("reconnecting to DRIL."); void setup();
  };
  const early = []; // frames that arrived before the host's initialize was answered, replayed after
  const flushEarly = () => { for (const line of early.splice(0)) onHostLine(line); };
  const send = frame => io.stdout.write(`${JSON.stringify(frame)}\n`);
  const log = text => io.stderr.write(`dril host bridge: ${text}\n`);
  const messages = usesWslc(options) ? { ...MESSAGES, ...WSLC_MESSAGES } : MESSAGES;
  const status = () => ({ ok: state === "ready" && mode === "relay", state, message: `${messages[state] ?? messages.inner_failed}${detail}` });
  const step = (next, more = "") => { if (state !== next || detail !== more) { state = next; detail = more; log(status().message); } };

  const answerHostLocally = () => {
    if (!hostInit || hostAnswered) return; hostAnswered = true; clearTimeout(holdTimer);
    const params = hostInit.params ?? {};
    send({ jsonrpc: "2.0", id: hostInit.id, result: {
      protocolVersion: PROTOCOL_VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOL_VERSIONS[0],
      capabilities: { tools: { listChanged: true }, resources: { subscribe: false, listChanged: true }, prompts: { listChanged: true }, ...(declaresViews(params.capabilities) ? { extensions: { [UI_EXTENSION]: {} } } : {}) },
      serverInfo: { name: "dril-rd", version: (template.files.VERSION ?? "0").trim() },
      instructions: "DRIL research workspace. If dril_setup is the only DRIL tool listed, DRIL is still getting ready on this computer: call dril_setup and tell the researcher only what it asks them to do, in its own words, one step at a time; call it again after they say continue. When the researcher says \"Start DRIL\" (or uses the Start DRIL prompt), do that first. When it says DRIL is ready and DRIL's tools appear, call dril_studies without announcing it, list their studies by title only and ask one question, \"Open a study or start a new one?\"; then open the chosen study with dril_instructions and follow what it says. Never archive, move, rename or delete a study or its folder yourself, with a shell or any other tool: the researcher does that in DRIL.",
    } });
    flushEarly();
  };
  const initializeInner = () => {
    if (!inner || !hostInit || innerInitSent) return; innerInitSent = true;
    inner.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: INNER_INIT_ID, method: "initialize", params: hostInit.params ?? {} })}\n`);
  };
  const startInner = () => {
    step("starting");
    const shell = relayLaunch(options, template);
    const child = spawn(shell.command, shell.args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    inner = child; innerInitSent = false; let tail = "";
    child.stderr.on("data", chunk => { tail = (tail + chunk).slice(-2000); io.stderr.write(chunk); });
    child.stdin.on("error", () => {});
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", line => {
      if (inner !== child) return;
      if (mode === "relay") {
        const answered = RESPONSE_ID.exec(line); if (answered) { try { pending.delete(JSON.parse(answered[1])); } catch { /* not a reply id */ } }
        io.stdout.write(`${line}\n`); return;
      }
      let frame; try { frame = JSON.parse(line); } catch { return; }
      if (frame?.id !== INNER_INIT_ID) return;
      if (frame.error) { step("inner_failed"); fallBackToLocal(); return; }
      mode = "relay"; clearTimeout(restartTimer); step("ready");
      if (!hostAnswered) { hostAnswered = true; clearTimeout(holdTimer); send({ jsonrpc: "2.0", id: hostInit.id, result: frame.result }); }
      else tellListsChanged();
      if (hostInitialized) child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      flushEarly();
    });
    child.once("error", () => { if (inner === child) { inner = null; step(windows && !usesWslc(options) ? "wsl_missing" : "inner_failed"); fallBackToLocal(); } });
    const ended = code => {
      if (inner !== child) return; inner = null;
      if (closing) process.exit(code ?? 1);
      if (mode === "relay") {
        // DRIL's server ends when DRIL restarted or stopped: its connection is dead. Keep the
        // host's connection. After code 75 the server answered the call that found out and read
        // nothing after it (it handles one request at a time), so requests still waiting never ran
        // and go to the fresh server. After any other end they may have run: they get an error.
        if (code === RECONNECT_EXIT) { early.push(...pending.values()); pending.clear(); reconnect(); return; }
        for (const id of pending.keys()) send({ jsonrpc: "2.0", id, error: { code: -32000, message: "DRIL stopped or restarted while this call was running. Nothing was retried; read dril_status before trying again." } });
        pending.clear(); mode = "dormant"; step("stopped");
        return;
      }
      const last = tail.trim().split("\n").pop() ?? "";
      startFailed = true;
      step("inner_failed", last ? ` (${last.replace(/^dril[^:]*: /u, "").slice(0, 300)})` : "");
      answerHostLocally(); fallBackToLocal();
    };
    // "close" comes after the server's last line was read; "exit" alone could come before it.
    child.once("close", ended);
    child.once("exit", code => setTimeout(ended, 2000, code).unref());
    initializeInner();
  };
  const setup = async () => {
    if (setupRunning || mode === "relay" || inner) return; setupRunning = true; startFailed = false;
    step("checking");
    const result = await runSetup(options, template, step);
    setupRunning = false;
    // A failure is final until the person fixes it: answer the waiting host now, not after the hold.
    if (result === "ready") startInner(); else { step(result); answerHostLocally(); fallBackToLocal(); }
  };

  const handleLocal = frame => {
    const reply = result => { if (frame.id !== undefined) send({ jsonrpc: "2.0", id: frame.id, result }); };
    switch (frame.method) {
      case "notifications/initialized": hostInitialized = true; return;
      case "ping": return reply({});
      case "tools/list": return reply({ tools: [setupTool] });
      case "resources/list": return reply({ resources: [] });
      case "resources/templates/list": return reply({ resourceTemplates: [] });
      case "prompts/list": return reply({ prompts: [START_PROMPT] });
      case "prompts/get":
        if (frame.params?.name !== START_PROMPT.name) { if (frame.id !== undefined) send({ jsonrpc: "2.0", id: frame.id, error: { code: -32602, message: "Unknown prompt." } }); return; }
        return reply({ description: START_PROMPT.description, messages: [{ role: "user", content: { type: "text", text: START_PROMPT_TEXT } }] });
      case "tools/call":
        if (frame.params?.name === SETUP_TOOL) {
          if (!FAILED.has(state)) return reply(toolResult(status()));
          // "Say continue": check again, and answer with the new result (or the progress so far).
          void setup(); const until = Date.now() + RECHECK_MS;
          const answer = () => { if (Date.now() >= until || mode === "relay" || FAILED.has(state) && !setupRunning && !inner) reply(toolResult(status())); else setTimeout(answer, 100); };
          return void setTimeout(answer, 100);
        }
        // A start that failed is tried again by any DRIL call, not only by dril_setup: the model is told "say
        // continue to try again" and may call any tool (dd-yvrh). This call is answered with the progress.
        // These tries count with the reconnections: at most 3 a minute.
        if (startFailed && state === "inner_failed" && !setupRunning && !inner) {
          const now = Date.now(); while (restarts.length && now - restarts[0] > 60000) restarts.shift();
          if (restarts.length < 3) { restarts.push(now); void setup(); }
        }
        return reply(toolResult({ ok: false, state, message: `${status().message} DRIL's other tools appear once it is ready.` }));
      default:
        if (frame.id !== undefined) send({ jsonrpc: "2.0", id: frame.id, error: { code: -32601, message: "DRIL is still getting ready on this computer; call dril_setup." } });
    }
  };

  function onHostLine(line) {
    if (Buffer.byteLength(line) > LINE_BYTES) return;
    let frame; try { frame = JSON.parse(line); } catch { if (mode === "relay") inner?.stdin.write(`${line}\n`); return; }
    if (frame?.method === "initialize" && !hostInit) {
      hostInit = { id: frame.id, params: frame.params };
      // Claude Desktop first starts a second copy of the server only to test the handshake (its
      // client is named "<server>-era-probe") and then closes it: answer at once, set nothing up.
      if (String(frame.params?.clientInfo?.name ?? "").endsWith("-era-probe")) { answerHostLocally(); return; }
      holdTimer = setTimeout(answerHostLocally, HOLD_MS); void setup(); initializeInner(); return;
    }
    if (!hostInit) {
      // Before initialize. A 2026-07-28 client probes with server/discover and falls back to
      // initialize on any error (spec: stdio transport), so answer at once instead of leaving it to
      // time out. DRIL speaks the initialize handshake; nothing else is valid before it.
      if (frame?.id !== undefined) send({ jsonrpc: "2.0", id: frame.id, error: frame.method === "server/discover" ? { code: -32601, message: "Method not found" } : { code: -32002, message: "DRIL has not been initialized." } });
      return;
    }
    const request = frame?.id !== undefined && frame.id !== null && typeof frame.method === "string";
    if (mode === "dormant") {
      // DRIL's server is gone. A ping is answered here; the next real request starts a fresh one.
      if (!request) return;
      if (frame.method === "ping") { send({ jsonrpc: "2.0", id: frame.id, result: {} }); return; }
      reconnect();
    }
    if (mode === "restarting") {
      if (!request) return; // notifications and replies have nowhere to go
      if (frame.method === "ping") send({ jsonrpc: "2.0", id: frame.id, result: {} });
      else if (frame.method === "tools/call" && frame.params?.name === SETUP_TOOL) send({ jsonrpc: "2.0", id: frame.id, result: toolResult(status()) });
      else if (early.length >= 256) send({ jsonrpc: "2.0", id: frame.id, error: { code: -32000, message: "DRIL is reconnecting. Try again in a moment." } });
      else early.push(line); // held until the fresh connection is up
      return;
    }
    if (mode === "relay") {
      if (frame?.method === "tools/call" && frame.params?.name === SETUP_TOOL) { send({ jsonrpc: "2.0", id: frame.id, result: toolResult(status()) }); return; }
      if (frame?.method === "notifications/initialized") hostInitialized = true; // replayed to a fresh connection
      if (request) pending.set(frame.id, line);
      inner.stdin.write(`${line}\n`); return;
    }
    if (!hostAnswered) { if (frame?.method === "notifications/initialized") hostInitialized = true; else early.push(line); return; }
    handleLocal(frame);
  }
  // Setup starts with the host's initialize, not at process start: a probe copy must not set DRIL up.
  createInterface({ input: io.stdin, crlfDelay: Infinity }).on("line", onHostLine).on("close", () => { closing = true; if (inner) inner.stdin.end(); else process.exit(0); });
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.pack) {
    writeFileSync(options.pack.out, `${JSON.stringify(loadTemplate(options.pack.source))}\n`);
    return;
  }
  const template = loadTemplate(options.source);
  if (options.check) {
    const messages = usesWslc(options) ? { ...MESSAGES, ...WSLC_MESSAGES } : MESSAGES;
    const state = await runSetup(options, template, (next, more = "") => process.stderr.write(`${messages[next] ?? next}${more}\n`));
    process.stdout.write(`${messages[state] ?? state}\n`); process.exitCode = state === "ready" ? 0 : 1; return;
  }
  runBridge(options, template);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { process.stderr.write(`${error.message}\n`); process.exit(2); });
}
