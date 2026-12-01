/* Self-update for Origami Live.

   At start, and every 24 h, the service asks GitHub for the latest release with no personal
   data (a generic `User-Agent: origami-live`). When a newer version exists it tells the linked
   clients; the panel offers ONE Update button. The download is verified against the release's
   `.sha256` asset (and its advertised size) before anything is replaced.

   The new file cannot overwrite the one the running service holds open on Windows, so the
   downloaded exe is started as `self-replace <installed path> <old pid>`: it waits for the old
   process to exit, replaces the file, starts the service again and exits. Tests drive the whole
   path against a fake release server and a fake spawn.

   `canUpdate` is the safety rule from the ticket: never while an MCP request is in flight, and
   never in the 10 s after one. */
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const RELEASE_REPO = 'PassingByPixels/Origami-Folio';
export const RELEASE_API = 'https://api.github.com';
export const USER_AGENT = 'origami-live';
/** A check at start and every 24 h; config.json `{ "updateCheck": false }` turns it off. */
export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** The assets the release script writes (build-exe.mjs adds the .sha256). */
export const ASSET_NAMES = {
  win32: 'OrigamiLive.exe',
  darwin: 'OrigamiLive-mac',
  linux: 'OrigamiLive-linux',
} as const;

export type UpdatePlatform = keyof typeof ASSET_NAMES;

export interface ReleaseAsset {
  name: string;
  url: string;
  size?: number;
}

export interface ReleaseInfo {
  version: string;
  tag: string;
  notesUrl: string;
  asset: ReleaseAsset;
  sha256: ReleaseAsset;
}

export type UpdateState = 'idle' | 'available' | 'downloading' | 'replacing' | 'error' | 'disabled';

export interface UpdateStatus {
  state: UpdateState;
  version?: string;
  notesUrl?: string;
  /** 0–100 while downloading. */
  percent?: number;
  error?: string;
}

export interface FetchLike {
  (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal; redirect?: 'follow' }): Promise<{
    ok: boolean;
    status: number;
    text(): Promise<string>;
    json(): Promise<unknown>;
    body: unknown;
    headers: { get(name: string): string | null };
  }>;
}

const asString = (v: unknown): string => (typeof v === 'string' ? v : '');

/** `v0.3.1` → `0.3.1`. */
export function stripTag(tag: string): string {
  return tag.replace(/^v/i, '');
}

/** Dotted-numeric version compare — is `a` strictly older than `b`? */
export function versionOlder(a: string, b: string): boolean {
  const pa = a.split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d < 0;
  }
  return false;
}

/** Is a check due? Extracted so the 24 h rule is tested without a timer. */
export function checkDue(lastCheckMs: number, nowMs: number, intervalMs = CHECK_INTERVAL_MS): boolean {
  return lastCheckMs <= 0 || nowMs - lastCheckMs >= intervalMs;
}

/** The latest published release, or null when it has nothing for this platform. */
export async function fetchLatestRelease(opts: {
  currentVersion: string;
  platform?: UpdatePlatform;
  repo?: string;
  apiBase?: string;
  fetchImpl?: FetchLike;
  signal?: AbortSignal;
}): Promise<ReleaseInfo | null> {
  const fetchImpl = opts.fetchImpl ?? (fetch as unknown as FetchLike);
  const repo = opts.repo ?? RELEASE_REPO;
  const apiBase = opts.apiBase ?? RELEASE_API;
  const platform = opts.platform ?? (process.platform === 'darwin' ? 'darwin' : process.platform === 'linux' ? 'linux' : 'win32');
  const res = await fetchImpl(`${apiBase}/repos/${repo}/releases/latest`, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': USER_AGENT },
    signal: opts.signal,
    redirect: 'follow',
  });
  if (!res.ok) return null;
  const raw = (await res.json()) as Record<string, unknown>;
  const tag = asString(raw.tag_name);
  const version = stripTag(tag);
  if (!version || !versionOlder(opts.currentVersion, version)) return null;
  const assets = Array.isArray(raw.assets) ? (raw.assets as Array<Record<string, unknown>>) : [];
  const wanted = ASSET_NAMES[platform];
  const pick = (name: string): ReleaseAsset | null => {
    const found = assets.find((a) => asString(a.name) === name);
    if (!found) return null;
    return {
      name,
      url: asString(found.browser_download_url ?? found.url),
      ...(typeof found.size === 'number' ? { size: found.size } : {}),
    };
  };
  const asset = pick(wanted);
  const sha256 = pick(`${wanted}.sha256`);
  if (!asset || !sha256 || !asset.url || !sha256.url) return null;
  return {
    version,
    tag,
    notesUrl: asString(raw.html_url),
    asset,
    sha256,
  };
}

/** The 64-hex digest inside a `.sha256` asset (it may be `hash`, `hash  file` or `SHA256(file)= hash`). */
export function parseDigest(text: string): string | null {
  const match = /([0-9a-f]{64})/i.exec(text);
  return match ? match[1].toLowerCase() : null;
}

export async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

export interface DownloadResult {
  ok: boolean;
  file?: string;
  error?: string;
}

/** Download the release asset to `dir`, verifying size and SHA-256 before reporting success. */
export async function downloadVerified(opts: {
  release: ReleaseInfo;
  dir: string;
  fetchImpl?: FetchLike;
  onProgress?: (percent: number) => void;
}): Promise<DownloadResult> {
  const fetchImpl = opts.fetchImpl ?? (fetch as unknown as FetchLike);
  let expected: string;
  try {
    const res = await fetchImpl(opts.release.sha256.url, { headers: { 'user-agent': USER_AGENT } });
    if (!res.ok) return { ok: false, error: `The release digest could not be fetched (HTTP ${res.status}).` };
    expected = parseDigest(await res.text()) ?? '';
  } catch (e) {
    return { ok: false, error: `The release digest could not be fetched (${String((e as Error)?.message ?? e)}).` };
  }
  if (!expected) return { ok: false, error: 'The release digest is not a SHA-256 value.' };

  const file = path.join(opts.dir, opts.release.asset.name);
  let res: Awaited<ReturnType<FetchLike>>;
  try {
    res = await fetchImpl(opts.release.asset.url, { headers: { 'user-agent': USER_AGENT } });
  } catch (e) {
    return { ok: false, error: `The update could not be downloaded (${String((e as Error)?.message ?? e)}).` };
  }
  if (!res.ok) return { ok: false, error: `The update could not be downloaded (HTTP ${res.status}).` };
  const total = Number(res.headers.get('content-length')) || opts.release.asset.size || 0;
  let seen = 0;
  const hash = createHash('sha256');
  try {
    const body = res.body as ReadableStream<Uint8Array> | NodeJS.ReadableStream;
    const source: NodeJS.ReadableStream =
      typeof (body as ReadableStream<Uint8Array>).getReader === 'function'
        ? Readable.fromWeb(body as import('node:stream/web').ReadableStream<Uint8Array>)
        : (body as NodeJS.ReadableStream);
    const out = createWriteStream(file);
    await pipeline(source, async function* (chunks: AsyncIterable<Buffer | Uint8Array>) {
      for await (const chunk of chunks) {
        seen += chunk.length;
        hash.update(chunk);
        if (total > 0) opts.onProgress?.(Math.min(99, Math.round((seen / total) * 100)));
        yield chunk;
      }
    }, out);
  } catch (e) {
    await rm(file, { force: true }).catch(() => {});
    return { ok: false, error: `The update could not be saved (${String((e as Error)?.message ?? e)}).` };
  }
  const size = (await stat(file).catch(() => null))?.size ?? 0;
  if (opts.release.asset.size && size !== opts.release.asset.size) {
    await rm(file, { force: true }).catch(() => {});
    return { ok: false, error: `The update is ${size} bytes; the release says ${opts.release.asset.size}. Nothing was replaced.` };
  }
  const actual = hash.digest('hex');
  if (actual !== expected) {
    await rm(file, { force: true }).catch(() => {});
    return { ok: false, error: 'The update failed its SHA-256 check. Nothing was replaced.' };
  }
  opts.onProgress?.(100);
  return { ok: true, file };
}

export interface UpdaterDeps {
  currentVersion: string;
  installedExe: string;
  /** Where to download. Defaults to a temp directory. */
  downloadDir?: () => Promise<string>;
  platform?: UpdatePlatform;
  repo?: string;
  apiBase?: string;
  fetchImpl?: FetchLike;
  /** Start the downloaded exe with `self-replace`. */
  spawnReplace?: (exe: string, args: string[]) => void;
  /** False while an MCP request is in flight or within 10 s of one. */
  canUpdate: () => boolean;
  /** config.json has not turned the check off. */
  enabled: () => boolean;
  onStatus?: (status: UpdateStatus) => void;
  /** Stop this process so the self-replacer can take the file. */
  shutdown: (reason: string) => void;
  now?: () => number;
}

export class Updater {
  private status: UpdateStatus = { state: 'idle' };
  private release: ReleaseInfo | null = null;
  private lastCheck = 0;
  private timer: NodeJS.Timeout | undefined;
  private busy = false;

  constructor(private readonly deps: UpdaterDeps) {}

  current(): UpdateStatus {
    return this.status;
  }

  private set(status: UpdateStatus): UpdateStatus {
    this.status = status;
    this.deps.onStatus?.(status);
    return status;
  }

  /** Ask GitHub once. Returns the state it settled on. */
  async check(force = false): Promise<UpdateStatus> {
    if (!this.deps.enabled()) return this.set({ state: 'disabled' });
    if (this.busy) return this.status;
    const now = this.deps.now?.() ?? Date.now();
    if (!force && !checkDue(this.lastCheck, now)) return this.status;
    this.busy = true;
    this.lastCheck = now;
    try {
      const release = await fetchLatestRelease({
        currentVersion: this.deps.currentVersion,
        platform: this.deps.platform,
        repo: this.deps.repo,
        apiBase: this.deps.apiBase,
        fetchImpl: this.deps.fetchImpl,
      });
      this.release = release;
      return release
        ? this.set({ state: 'available', version: release.version, notesUrl: release.notesUrl })
        : this.set({ state: 'idle' });
    } catch {
      // A failed check is not a user-facing error: the helper keeps working, and tomorrow retries.
      return this.set({ state: 'idle' });
    } finally {
      this.busy = false;
    }
  }

  /** Download, verify and hand over to the self-replacer. */
  async install(): Promise<UpdateStatus> {
    if (!this.release) await this.check(true);
    const release = this.release;
    if (!release) return this.set({ state: 'idle' });
    if (!this.deps.canUpdate()) {
      return this.set({
        state: 'error',
        version: release.version,
        error: 'Origami Live is serving an AI request — try the update again in a few seconds.',
      });
    }
    this.set({ state: 'downloading', version: release.version, notesUrl: release.notesUrl, percent: 0 });
    const dir = this.deps.downloadDir ? await this.deps.downloadDir() : await mkdtemp(path.join(tmpdir(), 'origami-live-update-'));
    const result = await downloadVerified({
      release,
      dir,
      fetchImpl: this.deps.fetchImpl,
      onProgress: (percent) => this.set({ state: 'downloading', version: release.version, notesUrl: release.notesUrl, percent }),
    });
    if (!result.ok || !result.file) {
      return this.set({ state: 'error', version: release.version, notesUrl: release.notesUrl, error: result.error ?? 'The update failed.' });
    }
    // Re-check at the last moment: an MCP request may have started DURING the download, and the
    // replace kills the process that request is talking to.
    if (!this.deps.canUpdate()) {
      await rm(result.file, { force: true }).catch(() => {});
      return this.set({
        state: 'error',
        version: release.version,
        notesUrl: release.notesUrl,
        error: 'An AI request started while the update downloaded — try the update again in a few seconds.',
      });
    }
    this.set({ state: 'replacing', version: release.version, notesUrl: release.notesUrl, percent: 100 });
    const spawnReplace =
      this.deps.spawnReplace ??
      ((exe: string, args: string[]) => {
        spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      });
    spawnReplace(result.file, ['self-replace', this.deps.installedExe, String(process.pid)]);
    // The replace process waits for this pid, so this process must go now.
    this.deps.shutdown('update');
    return this.status;
  }

  /** Check now, then every 24 h (an unref'd timer: it never keeps the service alive). */
  start(): void {
    void this.check(true);
    this.timer = setInterval(() => void this.check(), CHECK_INTERVAL_MS);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** `OrigamiLive <downloaded> self-replace <installed> <old pid>` — wait for the old service to
    exit, replace the file, start the service from the installed path, then exit. */
export async function runSelfReplace(
  installedPath: string,
  oldPid: number | undefined,
  opts: { timeoutMs?: number; start?: (exe: string) => void; sleep?: (ms: number) => Promise<void> } = {}
): Promise<{ ok: boolean; error?: string }> {
  const wait = opts.sleep ?? sleep;
  const deadline = Date.now() + (opts.timeoutMs ?? 30_000);
  if (oldPid && oldPid !== process.pid) {
    while (pidAlive(oldPid) && Date.now() < deadline) await wait(200);
    if (pidAlive(oldPid)) return { ok: false, error: 'The running Origami Live did not exit.' };
  }
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      await copyFile(process.execPath, installedPath);
      const start =
        opts.start ??
        ((exe: string) => {
          // same detached service start as the installer
          spawn(exe, ['service'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
        });
      start(installedPath);
      return { ok: true };
    } catch (e) {
      if (!/EPERM|EBUSY|EACCES|being used by another process|Access is denied/i.test(String(e))) {
        return { ok: false, error: String((e as Error)?.message ?? e) };
      }
      await wait(100);
    }
  }
  return { ok: false, error: 'Origami Live could not replace its installed copy.' };
}
