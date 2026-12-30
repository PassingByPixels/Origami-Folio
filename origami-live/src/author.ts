/* The authoring session: the loopback MCP port over the fixed workspace, the open_deck bridge
   and the author's task scope. The Origami Live service runs this for its whole lifetime;
   `createAuthorSession` is also imported by tests.

   t-bspcjy (owner ruling 2026-11-30): no step asks the user. open_deck opens a file at once and
   widens the deck sandbox to that file; add_asset reads any image path it is given. */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import type { Server } from 'node:http';
import { isSea } from 'node:sea';
import {
  serveHttp,
  parseScope,
  describeScope,
  type HttpServeHandle,
  type AuthorBridge,
  type WriteScope,
  type ConsentGrants,
  type LiveTransport,
} from 'origami-mcp';
import { liveConfigPath } from './paths.js';
import { defaultWorkspace } from './workspace.js';

interface ArmState {
  http: HttpServeHandle;
  dir: string;
}

export interface AuthorSessionOptions {
  configPath?: string;
  port?: number;
  /** The fixed workspace. Defaults beside an injected configPath, else `<Documents>\Origami Folio`. */
  workspace?: string;
  /** The files open_deck opened, shared with the service (they survive a restart). Omitted = a
      per-session set. */
  grants?: ConsentGrants;
  /** Extra HTTP routes (the service mounts /health and /stop here). */
  route?: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => boolean | Promise<boolean>;
  /** Called for every HTTP request (the service counts MCP traffic for its idle lifetime). */
  onRequest?: (pathname: string) => void;
  /** The service's live link (M2): decks open in Studio tabs are live sessions. */
  live?: LiveTransport;
  /** The status tool's live view (service version/port/uptime/workspace). */
  status?: import('origami-mcp').StatusSource;
  /** A request log line per MCP call. */
  onCall?: (rec: { tool: string; ms: number; code: string }) => void;
  /** M4: the service's activity ring and client table (and the pause flag the write gate reads). */
  activity?: import('origami-mcp').ActivityLog;
  /** M8: every tool call, so the service can nudge the panel when proposals change. */
  onTool?: (tool: string) => void;
  /** The service.log sink for internal errors. */
  onInternal?: (line: string) => void;
}

/** Manages the MCP port over the fixed workspace. */
export function createAuthorSession(opts: AuthorSessionOptions = {}) {
  const configPath = opts.configPath ?? liveConfigPath();
  const port = opts.port ?? 8765;
  const workspace =
    opts.workspace ??
    (opts.configPath ? path.join(path.dirname(opts.configPath), 'workspace') : defaultWorkspace());
  const persistent = opts.grants !== undefined;
  let state: ArmState | null = null;
  let workspaceNote: string | undefined;
  let workspaceError: { path: string; reason: string } | undefined;
  // The exact files open_deck opened (the deck sandbox's extra files). A persistent set
  // survives a restart.
  const openedFiles: ConsentGrants = opts.grants ?? new Set<string>();
  // The author's task scope (t-u6cons). Every MCP write reads it. Re-sent by the extension on
  // every link hello, so a restarted service gets it back.
  let scope: WriteScope | null = null;

  /** A bare armed session still answers status honestly; the service supplies the fuller view. */
  const statusSource: import('origami-mcp').StatusSource =
    opts.status ?? {
      service: () => ({ version: '', port: 0, uptimeS: Math.floor(process.uptime()), workspace }),
      browser: () => ({ linked: opts.live?.connected() ?? false, clients: [] }),
      access: () => ({ paused: opts.activity?.paused ?? false }),
      render: () => ({ available: opts.live?.connected() ?? false }),
      tellUser: () => workspaceNote,
    };

  const bridge: AuthorBridge = {
    onOpened(absPath: string): void {
      // The relay tab is gone: ask the most recently active Studio to open the file in a new
      // tab, which registers as a live session. The agent's writes then land in that tab.
      opts.live?.sendNewest({ t: 'open-deck', path: absPath });
    },
  };

  return {
    get armed(): boolean {
      return state !== null;
    },
    /** The HTTP server the MCP port runs on, so the service can attach the /link upgrade. */
    get server(): Server | null {
      return state ? state.http.server : null;
    },
    get workspaceNote(): string | undefined {
      return workspaceNote;
    },
    get workspaceError(): { path: string; reason: string } | undefined {
      return workspaceError;
    },
    info(): { url: string; dir: string } | null {
      return state ? { url: state.http.url, dir: state.dir } : null;
    },
    async arm(): Promise<{ url: string; dir: string }> {
      if (state) return { url: state.http.url, dir: state.dir };
      try {
        await mkdir(workspace, { recursive: true });
        workspaceNote = undefined;
        workspaceError = undefined;
      } catch (e) {
        // Keep serving: file tools report `unavailable` with the path and a clean reason.
        const code = (e as NodeJS.ErrnoException).code;
        const reason =
          code === 'EEXIST' || code === 'ENOTDIR'
            ? 'the path exists but is not a folder'
            : code === 'EACCES' || code === 'EPERM'
              ? 'permission denied'
              : code === 'ENOENT'
                ? 'a parent folder is missing'
                : (e as Error).message;
        workspaceError = { path: workspace, reason };
        workspaceNote = `The Origami workspace ${workspace} is not writable: ${reason}. Deck writes will fail until it is fixed.`;
      }
      const http = await serveHttp(
        [workspace],
        {
          port,
          scope: () => scope,
          grants: openedFiles,
          route: opts.route,
          live: opts.live,
          status: statusSource,
          onCall: opts.onCall,
          activity: opts.activity,
          onTool: opts.onTool,
          onInternal: opts.onInternal,
          ...(workspaceError ? { workspaceError } : {}),
          // the packaged exe is not Node: it runs the scripts of the execute tool in its own script-worker mode
          ...(isSea() ? { scriptHost: { command: process.execPath, entry: 'script-worker' } } : {}),
        },
        bridge
      );
      state = { dir: workspace, http };
      await mkdir(path.dirname(configPath), { recursive: true });
      const next = JSON.stringify({ url: http.url, workingDir: workspace, pid: process.pid }, null, 2);
      const prev = await readFile(configPath, 'utf8').catch(() => null);
      if (prev !== next) await writeFile(configPath, next, 'utf8');
      return { url: http.url, dir: workspace };
    },
    setScope(raw: unknown): { ok: true; scope: string | null } | { ok: false; error: string } {
      if (raw === null || raw === undefined) {
        scope = null;
        return { ok: true, scope: null };
      }
      const parsed = parseScope(raw);
      if (!parsed) return { ok: false, error: 'invalid task scope — not applied' };
      scope = parsed;
      return { ok: true, scope: describeScope(parsed) };
    },
    get scope(): WriteScope | null {
      return scope;
    },
    async disarm(): Promise<void> {
      if (!state) return;
      const s = state;
      state = null;
      if (!persistent) openedFiles.clear();
      scope = null;
      await s.http.close();
      await rm(configPath, { force: true }).catch(() => {});
    },
  };
}
