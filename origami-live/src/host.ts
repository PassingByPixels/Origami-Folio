/* Origami Live — the entry point. It picks one of five modes from how it was launched:

     OrigamiLive service   the detached local service (MCP port, workspace, link)
     OrigamiLive mcp       a stdio MCP shim that starts the service and forwards JSON-RPC
     OrigamiLive stop      ask the service to exit
     OrigamiLive status    print /health
     (Chrome launch)       a one-shot native-messaging launcher for {cmd:'ensure'}, or the
                           unchanged Go Live host for serve/update/shareLan/stop
     (double-click)        self-install

   Go Live keeps its native-messaging behaviour in this ticket: it still serves the handed-over
   deck bytes over loopback from its own process. */
import { mkdtemp, writeFile, rm, stat } from 'node:fs/promises';
import { existsSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import * as path from 'node:path';
import type { Server } from 'node:http';
import { setSharpLoader } from 'origami-mcp';
import { createDeckServer, listenLoopback, listenLan, lanAddress, type DeckServer } from './server.js';
import { WELCOME_HTML } from './welcome-html.js';
import { seaSharpLoader } from './sea-sharp.js';
import { HOST_VERSION } from './version.js';
import { HOST_NAME, nativeManifest, resolveExtensionIds } from './manifest.js';
import { createAuthorSession } from './author.js';
import { runServiceCli, stopServiceCli, statusServiceCli, readServiceRecord } from './service.js';
import { ensureServiceRunning } from './launcher.js';
import { runStdioShim } from './stdio-shim.js';
import { installLayout, installLive, uninstallLive, startInstalledService, type HostPlatform } from './install.js';
import { addClient, setupStatus, undoClient, type ClientContext, type ClientId } from './clients.js';
import { loadConfig, saveConfig } from './workspace.js';
import { runSelfReplace } from './update.js';

export { HOST_VERSION };
export { createAuthorSession };
export { HOST_NAME, nativeManifest, resolveExtensionIds };

interface LiveState {
  server: DeckServer;
  rootDir: string;
  ownedDir: string | null;
  url: string;
  deckName: string;
  indexHtml: string;
  lan?: { server: Server; url: string; token: string; dir: string };
}

function safeName(name: string): string {
  const base = path.basename(String(name || 'deck.origami.html')).replace(/[^A-Za-z0-9._-]/g, '_');
  return /\.html?$/i.test(base) ? base : base + '.origami.html';
}

/** The Go Live session: one server over the deck's real folder (or a temp dir). */
export function createLiveSession() {
  let state: LiveState | null = null;

  async function isDir(dir: string): Promise<boolean> {
    try {
      return (await stat(dir)).isDirectory();
    } catch {
      return false;
    }
  }

  async function applyUpdate(html: string): Promise<void> {
    if (!state) return;
    state.indexHtml = html;
    if (state.ownedDir) await writeFile(path.join(state.rootDir, state.deckName), html, 'utf8');
    else state.server.reload();
    if (state.lan) await writeFile(path.join(state.lan.dir, state.deckName), html, 'utf8');
  }

  return {
    get url() {
      return state?.url ?? null;
    },
    async serve(name: string, html: string, dir?: string): Promise<string> {
      if (state) {
        await applyUpdate(html);
        return state.url;
      }
      const deckName = safeName(name);
      const realDir = dir && (await isDir(dir)) ? dir : null;
      let rootDir: string;
      let ownedDir: string | null = null;
      if (realDir) {
        rootDir = realDir;
      } else {
        rootDir = await mkdtemp(path.join(tmpdir(), 'origami-live-'));
        ownedDir = rootDir;
        await writeFile(path.join(rootDir, deckName), html, 'utf8');
      }
      const server = createDeckServer({
        root: rootDir,
        indexFile: deckName,
        indexHtml: realDir ? () => state!.indexHtml : undefined,
        live: true,
      });
      state = { server, rootDir, ownedDir, url: '', deckName, indexHtml: html };
      try {
        const port = await listenLoopback(server, 8787);
        state.url = `http://127.0.0.1:${port}/`;
      } catch (e) {
        // a failed start must leave no stray temp folder behind
        state = null;
        if (ownedDir) await rm(ownedDir, { recursive: true, force: true }).catch(() => {});
        throw e;
      }
      return state.url;
    },
    update: applyUpdate,
    async shareLan(): Promise<{ url: string; token: string } | null> {
      if (!state) return null;
      if (state.lan) return { url: state.lan.url, token: state.lan.token };
      const addr = lanAddress();
      if (!addr) return null;
      const token = randomBytes(16).toString('base64url');
      const dir = await mkdtemp(path.join(tmpdir(), 'origami-lan-'));
      await writeFile(path.join(dir, state.deckName), state.indexHtml, 'utf8');
      const server = createDeckServer({ root: dir, indexFile: state.deckName, live: true, token });
      const port = await listenLan(server, 8788);
      const url = `http://${addr}:${port}/${token}/`;
      state.lan = { server, url, token, dir };
      return { url, token };
    },
    async stopLan(): Promise<void> {
      if (!state?.lan) return;
      const { server, dir } = state.lan;
      state.lan = undefined;
      await new Promise<void>((r) => server.close(() => r()));
      await rm(dir, { recursive: true, force: true });
    },
    async stop(): Promise<void> {
      if (!state) return;
      const { server, ownedDir, lan } = state;
      state = null;
      if (lan) {
        await new Promise<void>((r) => lan.server.close(() => r()));
        await rm(lan.dir, { recursive: true, force: true });
      }
      await new Promise<void>((r) => server.close(() => r()));
      if (ownedDir) await rm(ownedDir, { recursive: true, force: true });
    },
  };
}

type Msg = { cmd?: string; name?: string; html?: string; dir?: string; requestId?: string; approved?: boolean; scope?: unknown; client?: string; path?: string };

export async function handleMessage(
  session: ReturnType<typeof createLiveSession>,
  msg: Msg
): Promise<Record<string, unknown>> {
  switch (msg.cmd) {
    case 'ping':
      return { ok: true, version: HOST_VERSION };
    case 'serve':
      return { ok: true, url: await session.serve(msg.name ?? 'deck.origami.html', msg.html ?? '', msg.dir) };
    case 'update':
      await session.update(msg.html ?? '');
      return { ok: true };
    case 'shareLan': {
      const r = await session.shareLan();
      return r ? { ok: true, lanUrl: r.url, token: r.token } : { ok: false, error: 'no local network found' };
    }
    case 'stopLan':
      await session.stopLan();
      return { ok: true };
    case 'stop':
      await session.stop();
      return { ok: true };
    default:
      return { ok: false, error: `unknown cmd "${msg.cmd}"` };
  }
}

/* ---------- the native-messaging stdio framing ---------- */

function writeMessage(msg: unknown): void {
  const body = Buffer.from(JSON.stringify(msg), 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32LE(body.length, 0);
  process.stdout.write(len);
  process.stdout.write(body);
}

/** Read exactly one length-prefixed message, leaving any extra bytes for the Go Live loop. */
function readFirstFrame(): Promise<{ msg: Msg | null; rest: Buffer }> {
  return new Promise((resolve) => {
    let acc = Buffer.alloc(0);
    let settled = false;
    const finish = (msg: Msg | null, rest: Buffer): void => {
      if (settled) return;
      settled = true;
      process.stdin.off('data', onData);
      resolve({ msg, rest });
    };
    const onData = (chunk: Buffer): void => {
      acc = Buffer.concat([acc, chunk]);
      if (acc.length < 4) return;
      const len = acc.readUInt32LE(0);
      if (acc.length < 4 + len) return;
      let msg: Msg | null = null;
      try {
        msg = JSON.parse(acc.subarray(4, 4 + len).toString('utf8')) as Msg;
      } catch {
        msg = null;
      }
      finish(msg, acc.subarray(4 + len));
    };
    process.stdin.on('data', onData);
    process.stdin.on('end', () => finish(null, acc));
  });
}

/** The unchanged Go Live host: serves the Studio's handed-over bytes over loopback. */
function runGoLiveHost(first: { msg: Msg | null; rest: Buffer }): void {
  const session = createLiveSession();
  const sharpLoader = seaSharpLoader();
  if (sharpLoader) setSharpLoader(sharpLoader);
  let acc = first.rest;
  let draining = false;

  const drain = async (): Promise<void> => {
    if (draining) return;
    draining = true;
    try {
      while (acc.length >= 4) {
        const len = acc.readUInt32LE(0);
        if (acc.length < 4 + len) break;
        const json = acc.subarray(4, 4 + len).toString('utf8');
        acc = acc.subarray(4 + len);
        let reply: Record<string, unknown>;
        try {
          reply = await handleMessage(session, JSON.parse(json) as Msg);
        } catch (e) {
          reply = { ok: false, error: (e as Error).message };
        }
        writeMessage(reply);
      }
    } finally {
      draining = false;
    }
  };

  const start = async (): Promise<void> => {
    if (first.msg) {
      try {
        writeMessage(await handleMessage(session, first.msg));
      } catch (e) {
        writeMessage({ ok: false, error: (e as Error).message });
      }
    }
    await drain();
  };
  void start();

  process.stdin.on('data', (chunk: Buffer) => {
    acc = Buffer.concat([acc, chunk]);
    void drain();
  });
  // Chrome closed the port: tear the Go Live server down and exit.
  process.stdin.on('end', () => void session.stop().then(() => process.exit(0)));
}

/** Native messaging: a one-shot launcher for `ensure`/`arm`, otherwise the Go Live host. */
async function runNativeHost(): Promise<void> {
  const first = await readFirstFrame();
  const cmd = first.msg?.cmd;
  if (cmd && SETUP_COMMANDS.has(cmd)) {
    const reply = await handleSetup(first.msg ?? {}).catch((e: unknown) => ({ ok: false, error: String((e as Error)?.message ?? e) }));
    writeMessage(reply);
    process.exit(0);
  }
  if (cmd === 'ensure') {
    const r = await ensureServiceRunning();
    writeMessage(r.ok ? { ok: true, port: r.port, token: r.token, version: r.version } : { ok: false, error: r.error });
    process.exit(0);
  }
  if (cmd === 'arm') {
    // An old extension still asks for `arm`; name the fix rather than let it fail obscurely.
    writeMessage({ ok: false, error: 'update the Origami Folio extension' });
    process.exit(0);
  }
  runGoLiveHost(first);
}

/* ---------- setup: install, uninstall, client configs ---------- */

const hostPlatform = (): HostPlatform =>
  process.platform === 'win32' || process.platform === 'darwin' ? process.platform : 'linux';

const hostHome = (): string => process.env.HOME || process.env.USERPROFILE || homedir();

function openWelcome(file: string): void {
  try {
    if (process.platform === 'win32') execFileSync('cmd', ['/c', 'start', '', file], { stdio: 'ignore' });
    else if (process.platform === 'darwin') execFileSync('open', [file], { stdio: 'ignore' });
    else execFileSync('xdg-open', [file], { stdio: 'ignore' });
  } catch {
    /* no default browser — the stdout line below is the fallback */
  }
}

async function selfInstall(): Promise<void> {
  const layout = installLayout(hostPlatform(), process.env);
  const result = await installLive({
    platform: hostPlatform(),
    env: process.env,
    sourceExe: process.execPath,
    extensionIds: resolveExtensionIds(path.dirname(process.execPath)),
    startService: startInstalledService,
    // The old service locks the exe it runs from; ask it to stop so a replace can land.
    stopService: stopServiceCli,
    onInstalled: (installed) => {
      try {
        const welcomePath = path.join(installed.dir, 'welcome.html');
        writeFileSync(welcomePath, WELCOME_HTML, 'utf8');
        openWelcome(welcomePath);
      } catch {
        /* the stdout line below is the fallback */
      }
    },
  });
  if (!result.ok) {
    process.stdout.write(`Origami Live could not install: ${result.error ?? 'unknown error'}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`Origami Live is installed at ${result.exe}.\nReturn to your browser and connect an agent.\n`);
}

async function runUninstall(): Promise<void> {
  const result = await uninstallLive({ platform: hostPlatform(), env: process.env, stopService: stopServiceCli });
  process.stdout.write(
    `Origami Live is uninstalled.${result.removed.length > 0 ? ` Removed ${result.removed.length} item(s).` : ''} Your decks and settings in ~/.origami are kept.\n`
  );
}

async function runSelfReplaceMode(installed: string | undefined, oldPid: number): Promise<void> {
  if (!installed) {
    process.stderr.write('self-replace needs the installed path.\n');
    process.exitCode = 1;
    return;
  }
  const result = await runSelfReplace(installed, Number.isFinite(oldPid) && oldPid > 0 ? oldPid : undefined, {
    start: startInstalledService,
  });
  if (!result.ok) process.stderr.write(`Origami Live update failed: ${result.error ?? 'unknown error'}\n`);
}

const SETUP_COMMANDS = new Set(['setup-status', 'add-client', 'undo-client', 'pick-workspace', 'open-folder']);

/** Open a folder in the OS file manager (the panel's workspace path is clickable). */
function openFolderInOS(folder: string): void {
  if (process.platform === 'win32') execFileSync('explorer', [folder], { stdio: 'ignore' });
  else if (process.platform === 'darwin') execFileSync('open', [folder], { stdio: 'ignore' });
  else execFileSync('xdg-open', [folder], { stdio: 'ignore' });
}

/** A folder picker in the OS's own dialog. Returns null when the user cancels or none exists. */
function pickFolder(): string | null {
  try {
    if (process.platform === 'win32') {
      const script =
        'Add-Type -AssemblyName System.Windows.Forms; ' +
        '$d = New-Object System.Windows.Forms.FolderBrowserDialog; ' +
        '$d.Description = "Choose where Origami Folio saves agent-made decks"; ' +
        'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.SelectedPath) }';
      const out = execFileSync('powershell', ['-NoProfile', '-STA', '-Command', script], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      return out.trim() || null;
    }
    if (process.platform === 'darwin') {
      const out = execFileSync(
        'osascript',
        ['-e', 'POSIX path of (choose folder with prompt "Choose where Origami Folio saves agent-made decks")'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
      );
      return out.trim() || null;
    }
    const out = execFileSync(
      'zenity',
      ['--file-selection', '--directory', '--title=Choose where Origami Folio saves agent-made decks'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    );
    return out.trim() || null;
  } catch {
    return null;
  }
}

/** The one-shot messages the ⚡ panel sends: read setup state, write a client config, undo it,
    change the workspace. */
async function handleSetup(msg: Msg): Promise<Record<string, unknown>> {
  const platform = hostPlatform();
  const layout = installLayout(platform, process.env);
  const config = await loadConfig();
  const ctx: ClientContext = {
    home: hostHome(),
    platform,
    env: process.env,
    exe: layout.exe,
    url: `http://127.0.0.1:${readServiceRecord()?.port ?? 8765}/mcp`,
  };
  if (msg.cmd === 'setup-status') {
    return { ok: true, ...setupStatus({ ctx, installed: existsSync(layout.exe), workspace: config.workspace }) };
  }
  if (msg.cmd === 'add-client') {
    const r = addClient(String(msg.client ?? '') as ClientId, { ctx });
    return {
      ok: r.ok,
      ...(r.path ? { path: r.path } : {}),
      ...(r.unchanged ? { unchanged: true } : {}),
      ...(r.error ? { error: r.error } : {}),
    };
  }
  if (msg.cmd === 'undo-client') {
    const r = undoClient(String(msg.client ?? '') as ClientId);
    return { ok: r.ok, ...(r.path ? { path: r.path } : {}), ...(r.error ? { error: r.error } : {}) };
  }
  if (msg.cmd === 'pick-workspace') {
    const chosen = pickFolder();
    if (!chosen) return { ok: false, error: 'No folder was chosen.' };
    const next = await saveConfig({ workspace: chosen });
    return { ok: true, workspace: next.workspace };
  }
  if (msg.cmd === 'open-folder') {
    const folder = String(msg.path ?? '');
    if (!folder) return { ok: false, error: 'No folder.' };
    try {
      openFolderInOS(folder);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String((e as Error)?.message ?? e) };
    }
  }
  return { ok: false, error: `unknown cmd "${String(msg.cmd)}"` };
}

/* Entrypoint. A packaged exe double-clicked (no arg, not node) self-installs; Chrome's launch
   (a chrome-extension:// argument) is the native host; the dev host.cjs is the native host; an
   explicit service/mcp/stop/status/uninstall/self-replace argument picks that mode. */
// In a Node SEA the runtime puts the executable path in argv[1] as the "script"; drop that
// (and the dev host.cjs path) so `OrigamiLive.exe service|mcp|stop|status` is read correctly.
const rawArgs = process.argv.slice(1).filter((a) => a !== process.execPath && !/[\\/]host\.[cm]?js$/i.test(a));
const mode = rawArgs[0];
const calledByChrome = process.argv.some((a) => a.startsWith('chrome-extension://'));
const devHost = /host\.[cm]?js$/.test(process.argv[1] ?? '');
const isPackagedExe = !/[\\/]node(\.exe)?$/i.test(process.execPath);

if (mode === 'service') void runServiceCli();
else if (mode === 'mcp') void runStdioShim(rawArgs.slice(1));
else if (mode === 'stop') void stopServiceCli();
else if (mode === 'status') void statusServiceCli();
else if (mode === 'uninstall') void runUninstall();
else if (mode === 'self-replace') void runSelfReplaceMode(rawArgs[1], Number(rawArgs[2]));
else if (calledByChrome || devHost) void runNativeHost();
else if (isPackagedExe) void selfInstall();
