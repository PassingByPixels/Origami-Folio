/* Origami Live service — one detached process per user that owns the loopback MCP port, the
   fixed workspace, the files open_deck opened, and the WebSocket link the extension uses.

   t-bspcjy (owner ruling 2026-11-30): with Origami Live on, a configured MCP client acts at
   once. Nothing asks the user; Origami Live off, Pause, the task scope and proposals stay.

   It survives the browser closing and the agent restarting; it exits only after 30 idle
   minutes with no link and no MCP request, or when `OrigamiLive stop` asks it to. */
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { ActivityLog, CLIENT_ACTIVE_MS, atomicWrite, describeScope, isMadeHere, isMadeHereNamed, loadIconLibrary, noteWrite, recentDecks, setSharpLoader, type LiveTransport, type StatusSource } from 'origami-mcp';
import { createAuthorSession } from './author.js';
import { HOST_VERSION } from './version.js';
import { resolveExtensionIds } from './manifest.js';
import { createLinkHub, LINK_PROTOCOL, type LinkHub } from './link.js';
import { GrantStore } from './grants.js';
import { loadConfig } from './workspace.js';
import { liveConfigPath, liveDir } from './paths.js';
import { seaSharpLoader } from './sea-sharp.js';
import { Updater, type UpdateStatus } from './update.js';

export interface ServiceRecord {
  pid: number;
  port: number;
  version: string;
  startedAt: string;
}

const recordPath = (): string => path.join(liveDir(), 'service.json');

/** M8: the tools that change the review queue. Each sends one `proposal-changed` frame so a
    linked desktop Review panel refreshes at once instead of on its next focus. */
const PROPOSAL_TOOLS = new Set([
  'propose_chunk',
  'propose_add',
  'propose_delete',
  'accept_proposal',
  'reject_proposal',
]);

export function readServiceRecord(): ServiceRecord | null {
  try {
    const raw = JSON.parse(readFileSync(recordPath(), 'utf8')) as Partial<ServiceRecord>;
    if (typeof raw.pid === 'number' && typeof raw.port === 'number') {
      return {
        pid: raw.pid,
        port: raw.port,
        version: typeof raw.version === 'string' ? raw.version : '',
        startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : '',
      };
    }
  } catch {
    /* absent or unreadable */
  }
  return null;
}

function writeServiceRecord(rec: ServiceRecord): void {
  const file = recordPath();
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(rec, null, 2)}\n`, 'utf8');
  renameSync(tmp, file);
}

interface ServiceLock {
  pid: number;
  startedAt: string;
}

const lockPath = (): string => path.join(liveDir(), 'service.lock');

function readLock(): ServiceLock | null {
  try {
    const raw = JSON.parse(readFileSync(lockPath(), 'utf8')) as Partial<ServiceLock>;
    if (typeof raw.pid === 'number') {
      return { pid: raw.pid, startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : '' };
    }
  } catch {
    /* absent or unreadable */
  }
  return null;
}

/** Exclusive create (O_CREAT|O_EXCL): the one atomic step that picks the service owner. */
function tryCreateLock(): boolean {
  mkdirSync(liveDir(), { recursive: true });
  try {
    writeFileSync(
      lockPath(),
      `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }, null, 2)}\n`,
      { encoding: 'utf8', mode: 0o600, flag: 'wx' }
    );
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw e;
  }
}

function removeLockIfOwned(): void {
  const lock = readLock();
  if (lock?.pid === process.pid) rmSync(lockPath(), { force: true });
}

/** Only remove the shared record when it still names this process. */
function removeRecordIfOwned(): void {
  const rec = readServiceRecord();
  if (rec?.pid === process.pid) rmSync(recordPath(), { force: true });
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Take the single-instance lock, or report the healthy owner. A stale lock (dead pid) is
    removed and retried; a live owner is waited on for its service record and /health. */
export async function acquireServiceLock(timeoutMs = 10_000): Promise<{ ok: true } | { ok: false; port: number }> {
  const deadline = Date.now() + timeoutMs;
  let unreadable = 0;
  while (Date.now() < deadline) {
    if (tryCreateLock()) return { ok: true };
    const lock = readLock();
    if (!lock) {
      // An empty or invalid lock is corrupt. Give a partial write a short grace (4 x 50 ms),
      // then remove it so this start can take over instead of waiting out the deadline.
      unreadable += 1;
      if (unreadable >= 4) {
        rmSync(lockPath(), { force: true });
        unreadable = 0;
        continue;
      }
      await sleep(50);
      continue;
    }
    unreadable = 0;
    if (!pidAlive(lock.pid)) {
      rmSync(lockPath(), { force: true });
      continue;
    }
    const rec = readServiceRecord();
    if (rec && rec.pid === lock.pid) {
      const h = await fetchHealth(rec.port, 500);
      if (h && h.name === 'origami-live') return { ok: false, port: rec.port };
    }
    await sleep(50);
  }
  const rec = readServiceRecord();
  return { ok: false, port: rec?.port ?? 0 };
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function fetchHealth(port: number, timeoutMs = 1500): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** The link token is created once and kept; it is the credential the extension's hello carries. */
export function ensureLinkToken(): string {
  const file = path.join(liveDir(), 'link-token');
  try {
    const token = readFileSync(file, 'utf8').trim();
    if (token.length > 0) return token;
  } catch {
    /* first run */
  }
  mkdirSync(liveDir(), { recursive: true });
  const token = randomBytes(32).toString('hex');
  writeFileSync(file, token, { encoding: 'utf8', mode: 0o600 });
  return token;
}

interface Logger {
  log(line: string): void;
  close(): void;
}

/** service.log, rotated at 1 MB keeping one older file. */
function createLogger(file: string): Logger {
  let closed = false;
  const rotate = (): void => {
    try {
      if (statSync(file).size > 1024 * 1024) renameSync(file, `${file}.1`);
    } catch {
      /* no file yet, or the rename raced another writer */
    }
  };
  return {
    log(line: string): void {
      if (closed) return;
      try {
        rotate();
        appendFileSync(file, `${new Date().toISOString()} ${line}\n`, 'utf8');
      } catch {
        /* logging must never take the service down */
      }
    },
    close(): void {
      closed = true;
    },
  };
}

export interface ServiceHandle {
  port: number;
  health(): Promise<Record<string, unknown> | null>;
  shutdown(reason?: string): Promise<void>;
}

export interface ServiceOptions {
  port?: number;
  idleMs?: number;
}

export async function startService(opts: ServiceOptions = {}): Promise<ServiceHandle> {
  const dir = liveDir();
  mkdirSync(dir, { recursive: true });
  const log = createLogger(path.join(dir, 'service.log'));
  const token = ensureLinkToken();
  const config = await loadConfig();
  const grants = new GrantStore(path.join(dir, 'grants.json'));
  // The exact files open_deck opened outside the workspace (persisted in grants.json). The MCP
  // store reads them as the deck sandbox's extra files; onFileWrite lets their tab save them.
  const fileGrants = grants.files();
  // M4: one activity ring for the process; linked Studios see the last 30 calls and who made them.
  const activity = new ActivityLog({ onChange: () => markActivity() });
  const samePath = (a: string, b: string): boolean => {
    const na = path.normalize(a);
    const nb = path.normalize(b);
    return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
  };
  const startedAt = new Date().toISOString();
  const startedAtMs = Date.now();
  const basePort = opts.port ?? Number(process.env.ORIGAMI_LIVE_PORT ?? 8765);
  const idleMs = opts.idleMs ?? Number(process.env.ORIGAMI_LIVE_IDLE_MS ?? 30 * 60_000);
  const silenceMs = Number(process.env.ORIGAMI_LIVE_LINK_SILENCE_MS ?? 60_000);

  const sharpLoader = seaSharpLoader();
  if (sharpLoader) setSharpLoader(sharpLoader);

  let portNote: string | undefined;
  let lastMcpAt = Date.now();
  /** MCP requests in flight right now; an update must wait for zero. */
  let mcpInFlight = 0;
  let lastLinkSeenAt = Date.now();
  let hub: LinkHub | null = null;
  let author: ReturnType<typeof createAuthorSession> | null = null;
  let stopping = false;
  let idleTimer: NodeJS.Timeout | undefined;
  let resumeTimer: NodeJS.Timeout | undefined;

  const live: LiveTransport = {
    connected: () => hub?.hasLink() ?? false,
    limited: () => hub?.limited() ?? false,
    format: () => hub?.format(),
    sessions: () => hub?.sessions() ?? [],
    sessionByPath: (absPath) => hub?.sessionByPath(absPath),
    request: (sessionId, frame, timeoutMs) =>
      hub ? hub.request(sessionId, frame, timeoutMs) : Promise.reject(new Error('Origami Live is not connected')),
    sendNewest: (frame) => hub?.sendNewest(frame) ?? false,
    waitForSession: async (absPath, timeoutMs) => hub?.waitForSessionPath(absPath, timeoutMs),
  };

  /** A live-opened tab saves through the service, because a browser tab has no FSA handle. */
  const onFileWrite = async (sessionId: string, absPath: string, text: string): Promise<{ ok: boolean; error?: string }> => {
    const session = hub?.session(sessionId);
    if (!session) return { ok: false, error: 'the Studio tab is no longer open' };
    const abs = path.resolve(absPath);
    if (session.path && !samePath(session.path, abs)) return { ok: false, error: 'the path is not this session\'s deck' };
    const inside = (() => {
      const rel = path.relative(path.resolve(config.workspace), abs);
      return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
    })();
    // outside the workspace, only a file open_deck opened may be written
    if (!inside && !fileGrants.has(path.normalize(abs))) {
      return { ok: false, error: `"${abs}" is outside the served folder and open_deck did not open it` };
    }
    const was = await readFile(abs, 'utf8').catch(() => null);
    await atomicWrite(abs, text);
    if (was !== null) await noteWrite(abs, was, text); // t-h7bd93: a deck made here stays one after the tab's save
    return { ok: true };
  };

  const health = async (): Promise<Record<string, unknown> | null> => {
    const rec = readServiceRecord();
    return rec ? fetchHealth(rec.port) : null;
  };

  async function shutdown(reason = 'stop'): Promise<void> {
    if (stopping) return;
    stopping = true;
    clearInterval(idleTimer);
    clearInterval(resumeTimer);
    updater?.stop();
    log.log(`stopping (${reason})`);
    hub?.close();
    await author?.disarm().catch(() => {});
    // another instance may have taken over while we were stopping: only clear our own names
    removeRecordIfOwned();
    removeLockIfOwned();
    log.close();
    process.exit(0);
  }

  const route = (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse): boolean => {
    const pathname = (req.url ?? '/').split('?')[0];
    const origin = req.headers.origin;
    const host = typeof req.headers.host === 'string' ? req.headers.host : '';
    if (pathname === '/health' || pathname === '/stop') {
      if (origin !== undefined) {
        res.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Origin is refused' }));
        return true;
      }
      if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host)) {
        res.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Host is not loopback' }));
        return true;
      }
    }
    if (pathname === '/health') {
      const testMode = process.env.ORIGAMI_LIVE_TEST_MODE === '1';
      // the soak measures a stable metric: collect first when the test spawns --expose-gc
      if (testMode) (global as { gc?: () => void }).gc?.();
      const mem = process.memoryUsage();
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(
          JSON.stringify({
            name: 'origami-live',
            version: HOST_VERSION,
            protocol: LINK_PROTOCOL,
            pid: process.pid,
            links: hub?.count ?? 0,
            startedAt,
            ...(portNote ? { portNote } : {}),
            ...(testMode ? { rss: mem.rss, heapUsed: mem.heapUsed, heapTotal: mem.heapTotal } : {}),
          })
        );
      return true;
    }
    if (pathname === '/stop') {
      if (req.method !== 'POST') {
        res.writeHead(405, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'POST only' }));
        return true;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }));
      void shutdown('stop');
      return true;
    }
    if (pathname === '/mcp' || pathname.startsWith('/mcp/')) {
      lastMcpAt = Date.now();
      mcpInFlight += 1;
      let counted = true;
      const done = (): void => {
        if (!counted) return;
        counted = false;
        mcpInFlight = Math.max(0, mcpInFlight - 1);
        lastMcpAt = Date.now();
      };
      res.once('finish', done);
      res.once('close', done);
    }
    return false;
  };

  const candidates = basePort === 0 ? [0] : Array.from({ length: 11 }, (_v, i) => basePort + i);
  let boundPort = 0;

  /** The status tool's live view. Every field is cheap; status must answer in under 200 ms. */
  const statusSource: StatusSource = {
    service: () => ({
      version: HOST_VERSION,
      port: boundPort,
      uptimeS: Math.floor((Date.now() - startedAtMs) / 1000),
      workspace: config.workspace,
    }),
    browser: () => ({
      linked: hub?.hasLink() ?? false,
      clients: hub?.clients() ?? [],
      ...(hub?.limited() && !hub.hasHealthyLink() ? { note: hub.limitedMessage() } : {}),
    }),
    access: () => {
      const scope = author?.scope;
      return {
        paused: activity.paused || (hub?.optedOut() ?? false),
        ...(scope ? { scope: describeScope(scope) } : {}),
      };
    },
    render: () => ({
      // a limited link cannot render: it carries only status/update messages. A healthy link beside it can.
      available: hub?.hasHealthyLink() ?? false,
      ...(hub?.clientLabel() ? { browser: hub.clientLabel()! } : {}),
    }),
    recentDecks: (limit) => recentDecks([config.workspace], limit),
    tellUser: () => {
      if (author?.workspaceNote) return author.workspaceNote;
      if (hub?.limited() && !hub.hasHealthyLink()) return hub.limitedMessage();
      if (activity.paused) return 'The user paused agent edits in Origami. Ask them to resume.';
      if (hub?.optedOut()) return 'Origami Live is paused: turn it back on in the Origami panel.';
      if (!(hub?.hasLink() ?? false)) return 'Open Origami Folio in your browser so I can show the deck live.';
      return undefined;
    },
  };

  for (const port of candidates) {
    const candidate = createAuthorSession({
      configPath: liveConfigPath(),
      port,
      workspace: config.workspace,
      grants: fileGrants,
      route,
      live,
      status: statusSource,
      onCall: (rec) => log.log(`call ${rec.tool} ${rec.ms}ms ${rec.code}`),
      activity,
      onTool: (tool) => {
        if (PROPOSAL_TOOLS.has(tool)) hub?.sendNewest({ t: 'proposal-changed' });
        // B10 (t-ency1j): an icon imported over MCP is stored in the MCP's own library file. The
        // Studio keeps custom icons in its host store, so the helper hands the new list to the
        // extension, which writes it there — otherwise an MCP import never reaches the browser.
        if (tool === 'board_icon_import') {
          void loadIconLibrary().then((icons) => hub?.sendNewest({ t: 'board-icons', icons })).catch(() => {});
        }
      },
      onInternal: (line) => log.log(line),
    });
    try {
      const info = await candidate.arm();
      author = candidate;
      boundPort = Number(new URL(info.url).port);
      if (basePort !== 0 && port !== basePort) {
        portNote = `port ${basePort} was in use by another program; listening on ${port}`;
      }
      break;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'EADDRINUSE') {
        await candidate.disarm().catch(() => {});
        throw e;
      }
      if (basePort !== 0 && port === basePort) portNote = `port ${port} was in use by another program`;
      await candidate.disarm().catch(() => {});
    }
  }
  if (!author || boundPort === 0) throw new Error('Origami Live could not bind a loopback port');

  const server = author.server;
  if (!server) throw new Error('Origami Live MCP port did not expose its HTTP server');

  /** Clients carry the active window, so the Studio and the SW age a client on the same clock. */
  const pushClients = (list: Array<{ name: string; firstSeen: number; lastSeen: number; calls: number; state: 'active' | 'idle' }>): void => {
    hub?.sendNewest({ t: 'clients', list, activeMs: CLIENT_ACTIVE_MS });
  };

  /** Activity and client pushes are batched: one burst of calls is one pair of frames. */
  let activityTimer: NodeJS.Timeout | undefined;
  let activityDirty = false;
  const flushActivity = (): void => {
    activityTimer = undefined;
    if (!activityDirty) return;
    activityDirty = false;
    if (!(hub?.hasLink() ?? false)) return;
    const snap = activity.snapshot();
    hub?.sendNewest({ t: 'activity', entries: snap.entries });
    pushClients(snap.list);
  };
  const markActivity = (): void => {
    activityDirty = true;
    if (activityTimer !== undefined) return;
    activityTimer = setTimeout(flushActivity, 250);
    if (typeof activityTimer.unref === 'function') activityTimer.unref();
  };

  let updater: Updater | null = null;
  hub = createLinkHub({
    server,
    token,
    extensionIds: resolveExtensionIds(path.dirname(process.execPath)),
    version: HOST_VERSION,
    silenceMs,
    onSetScope: (scope) => author?.setScope(scope) ?? { ok: false, error: 'not armed' },
    onOptOut: () => {},
    portNote: () => portNote,
    updateStatus: () => {
      const s = updater?.current();
      return s?.state === 'available' && s.version ? { version: s.version, ...(s.notesUrl ? { notesUrl: s.notesUrl } : {}) } : null;
    },
    onHelperUpdate: () => {
      void updater?.install();
    },
    onSessionOpen: (session) => log.log(`live session ${session.sessionId} opened: ${session.fileName}`),
    onSessionClose: (sessionId) => log.log(`live session ${sessionId} closed`),
    onFileWrite,
    onMadeHere: (q) => (q.path ? isMadeHere(q.path, q.sha256) : isMadeHereNamed(q.name, q.sha256)),
    // M4: pause and a fresh hello make the service speak to the panel.
    onPause: (on) => {
      activity.setPaused(on);
      hub?.sendNewest({ t: 'paused', on });
      log.log(`agent edits ${on ? 'paused' : 'resumed'} from the Studio`);
    },
    onHello: () => {
      const snap = activity.snapshot();
      hub?.sendNewest({ t: 'activity', entries: snap.entries });
      pushClients(snap.list);
      hub?.sendNewest({ t: 'paused', on: snap.paused });
      // B10 (t-ency1j): a reconnected Studio gets the MCP's custom icon list again
      void loadIconLibrary().then((icons) => hub?.sendNewest({ t: 'board-icons', icons })).catch(() => {});
    },
  });

  // An instance from older code may have no lock: after binding, re-read the record and yield
  // to a healthy owner rather than overwrite it.
  const existing = readServiceRecord();
  if (existing && existing.pid !== process.pid && pidAlive(existing.pid)) {
    const h = await fetchHealth(existing.port, 500);
    if (h && h.name === 'origami-live') {
      hub.close();
      await author.disarm().catch(() => {});
      removeLockIfOwned();
      process.stdout.write(`Origami Live is already running on port ${existing.port}.\n`);
      process.exit(0);
    }
  }

  writeServiceRecord({ pid: process.pid, port: boundPort, version: HOST_VERSION, startedAt });
  log.log(`started on 127.0.0.1:${boundPort} (pid ${process.pid})${portNote ? ` — ${portNote}` : ''}`);

  /* Self-update: only the packaged helper can replace itself; the dev host.cjs has no stable
     installed path. The check is at start and every 24 h, and it never runs during an MCP
     request or in the 10 s after one. */
  const hosted = !/[\\/]node(\.exe)?$/i.test(process.execPath);
  updater = new Updater({
    currentVersion: HOST_VERSION,
    installedExe: process.execPath,
    platform: process.platform === 'darwin' ? 'darwin' : process.platform === 'linux' ? 'linux' : 'win32',
    canUpdate: () => mcpInFlight === 0 && Date.now() - lastMcpAt >= 10_000,
    enabled: () => hosted && config.updateCheck !== false,
    onStatus: (s: UpdateStatus) => {
      if (s.state === 'available') {
        hub?.sendNewest({ t: 'update-available', version: s.version, notesUrl: s.notesUrl });
      } else if (s.state === 'downloading' || s.state === 'replacing') {
        hub?.sendNewest({ t: 'update-progress', percent: s.percent ?? 0, version: s.version });
      } else if (s.state === 'error' && s.error) {
        hub?.sendNewest({ t: 'update-error', error: s.error });
      }
    },
    shutdown: (reason) => void shutdown(reason),
  });
  updater.start();

  idleTimer = setInterval(() => {
    if (stopping) return;
    const links = hub?.count ?? 0;
    if (links > 0) {
      lastLinkSeenAt = Date.now();
      return;
    }
    if (Date.now() - Math.max(lastMcpAt, lastLinkSeenAt) >= idleMs) void shutdown('idle');
  }, Math.max(200, Math.min(idleMs, 1000)));
  if (typeof idleTimer.unref === 'function') idleTimer.unref();

  /* Resume from sleep: a timer that wakes more than 30 s late is the signal. A self-request to
     /health decides whether the listener survived; if it did not, close and reopen it. Links
     that miss their next ping are dropped by the hub's own silence timer, and a failed health
     check drops them here. */
  const resumeIntervalMs = Number(process.env.ORIGAMI_LIVE_RESUME_INTERVAL_MS ?? 5000);
  const resumeDriftMs = Number(process.env.ORIGAMI_LIVE_DRIFT_MS ?? 30_000);
  let lastResumeTick = Date.now();
  resumeTimer = setInterval(() => {
    if (stopping) return;
    const now = Date.now();
    const drift = now - lastResumeTick - resumeIntervalMs;
    lastResumeTick = now;
    if (drift <= resumeDriftMs) return;
    log.log(`resume detected (timer drift ${drift} ms)`);
    void (async () => {
      const h = await fetchHealth(boundPort, 1000);
      if (h) return;
      log.log('resume: /health failed, closing and reopening the listener');
      hub?.close();
      try {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen(boundPort, '127.0.0.1', () => resolve());
        });
        log.log(`resume: listener reopened on ${boundPort}`);
      } catch (e) {
        log.log(`resume: reopen failed: ${(e as Error).message}`);
      }
    })();
  }, Math.max(100, resumeIntervalMs));
  if (typeof resumeTimer.unref === 'function') resumeTimer.unref();

  const crash = (kind: string) => (e: unknown): void => {
    log.log(`${kind}: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
  };
  process.on('uncaughtException', crash('uncaughtException'));
  process.on('unhandledRejection', crash('unhandledRejection'));

  return {
    port: boundPort,
    health,
    shutdown: (reason?: string) => shutdown(reason),
  };
}

/** `OrigamiLive service` — take the atomic lock, or yield to the healthy owner. */
export async function runServiceCli(): Promise<void> {
  const rec = readServiceRecord();
  if (rec && pidAlive(rec.pid)) {
    const h = await fetchHealth(rec.port);
    if (h && h.name === 'origami-live') {
      process.stdout.write(`Origami Live is already running on port ${rec.port}.\n`);
      process.exit(0);
    }
  }
  const lock = await acquireServiceLock();
  if (!lock.ok) {
    process.stdout.write(`Origami Live is already running${lock.port ? ` on port ${lock.port}` : ''}.\n`);
    process.exit(0);
  }
  try {
    await startService();
  } catch (e) {
    // a failed start must leave no stray service.json or lock behind
    removeRecordIfOwned();
    removeLockIfOwned();
    throw e;
  }
}

/** `OrigamiLive stop` — ask the service to exit cleanly. */
export async function stopServiceCli(): Promise<void> {
  const rec = readServiceRecord();
  if (!rec) {
    process.stdout.write('Origami Live is not running.\n');
    return;
  }
  try {
    await fetch(`http://127.0.0.1:${rec.port}/stop`, { method: 'POST', signal: AbortSignal.timeout(2000) });
    process.stdout.write(`Origami Live stopped (port ${rec.port}).\n`);
  } catch {
    process.stdout.write('Origami Live did not answer.\n');
  }
}

/** `OrigamiLive status` — print /health. */
export async function statusServiceCli(): Promise<void> {
  const rec = readServiceRecord();
  if (!rec) {
    process.stdout.write('Origami Live is not running.\n');
    return;
  }
  const h = await fetchHealth(rec.port);
  process.stdout.write(`${JSON.stringify(h ?? { name: 'origami-live', running: false, port: rec.port })}\n`);
}
