/* Self-update against a fake release server. Nothing here reaches GitHub; the "installed exe"
   and the download directory live in a temp folder. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { Updater, checkDue, fetchLatestRelease, parseDigest, type UpdateStatus } from '../src/update.js';

const NEW_BYTES = Buffer.from('origami-live-0.3.1-binary');
const OLD_BYTES = Buffer.from('origami-live-0.3.0-binary');
const GOOD_SHA = createHash('sha256').update(NEW_BYTES).digest('hex');
const BAD_SHA = createHash('sha256').update('something else').digest('hex');

const servers: Server[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function releaseServer(opts: { sha?: string; tag?: string } = {}): Promise<{ base: string; assetUrl: string }> {
  const sha = opts.sha ?? GOOD_SHA;
  const tag = opts.tag ?? 'v0.3.1';
  const server = createServer((req, res) => {
    const url = req.url ?? '';
    if (url === '/repos/PassingByPixels/Origami-Folio/releases/latest') {
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          tag_name: tag,
          html_url: 'https://example.test/releases/v0.3.1',
          assets: [
            { name: 'OrigamiLive.exe', browser_download_url: `${base}/dl/OrigamiLive.exe`, size: NEW_BYTES.length },
            {
              name: 'OrigamiLive.exe.sha256',
              browser_download_url: `${base}/dl/OrigamiLive.exe.sha256`,
              size: 64 + 2 + 15,
            },
          ],
        })
      );
      return;
    }
    if (url === '/dl/OrigamiLive.exe') {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(NEW_BYTES.length) }).end(NEW_BYTES);
      return;
    }
    if (url === '/dl/OrigamiLive.exe.sha256') {
      res.writeHead(200, { 'content-type': 'text/plain' }).end(`${sha}  OrigamiLive.exe\n`);
      return;
    }
    res.writeHead(404).end();
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  return { base: `http://127.0.0.1:${port}`, assetUrl: `http://127.0.0.1:${port}/dl/OrigamiLive.exe` };
}

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'origami-update-'));
  dirs.push(dir);
  return dir;
}

describe('release lookup', () => {
  it('finds a newer release, its notes and both assets', async () => {
    const { base, assetUrl } = await releaseServer();
    const release = await fetchLatestRelease({ currentVersion: '0.3.0', repo: 'PassingByPixels/Origami-Folio', apiBase: base });
    expect(release).toMatchObject({
      version: '0.3.1',
      tag: 'v0.3.1',
      notesUrl: 'https://example.test/releases/v0.3.1',
    });
    expect(release?.asset.url).toBe(assetUrl);
    expect(release?.asset.size).toBe(NEW_BYTES.length);
    expect(release?.sha256.url).toMatch(/\.sha256$/);
  });

  it('reports nothing for the same or an older version', async () => {
    const { base } = await releaseServer({ tag: 'v0.3.0' });
    expect(await fetchLatestRelease({ currentVersion: '0.3.0', repo: 'PassingByPixels/Origami-Folio', apiBase: base })).toBeNull();
  });

  it('checks at start and then once per 24 h', () => {
    const day = 24 * 60 * 60 * 1000;
    expect(checkDue(0, Date.now())).toBe(true);
    expect(checkDue(1000, 1000 + day - 1)).toBe(false);
    expect(checkDue(1000, 1000 + day)).toBe(true);
  });

  it('reads a digest from every common .sha256 shape', () => {
    expect(parseDigest(GOOD_SHA)).toBe(GOOD_SHA);
    expect(parseDigest(`${GOOD_SHA}  OrigamiLive.exe`)).toBe(GOOD_SHA);
    expect(parseDigest(`SHA256(OrigamiLive.exe)= ${GOOD_SHA.toUpperCase()}`)).toBe(GOOD_SHA);
    expect(parseDigest('not a digest')).toBeNull();
  });
});

describe('Updater', () => {
  function updater(
    base: string,
    opts: { canUpdate?: boolean; onStatus?: (s: UpdateStatus) => void; installed: string; downloads: string }
  ) {
    const spawnReplace = vi.fn();
    const shutdown = vi.fn();
    const up = new Updater({
      currentVersion: '0.3.0',
      installedExe: opts.installed,
      platform: 'win32',
      repo: 'PassingByPixels/Origami-Folio',
      apiBase: base,
      downloadDir: async () => opts.downloads,
      canUpdate: () => opts.canUpdate ?? true,
      enabled: () => true,
      onStatus: opts.onStatus,
      spawnReplace,
      shutdown,
      now: () => Date.now(),
    });
    return { up, spawnReplace, shutdown };
  }

  it('downloads, verifies the SHA-256 and hands over to self-replace', async () => {
    const { base } = await releaseServer();
    const dir = tempDir();
    const installed = path.join(dir, 'OrigamiLive.exe');
    writeFileSync(installed, OLD_BYTES);
    const { up, spawnReplace, shutdown } = updater(base, { installed, downloads: tempDir() });

    const found = await up.check(true);
    expect(found).toMatchObject({ state: 'available', version: '0.3.1' });

    const result = await up.install();
    expect(result).toMatchObject({ state: 'replacing', version: '0.3.1', percent: 100 });
    expect(spawnReplace).toHaveBeenCalledTimes(1);
    const [downloaded, args] = spawnReplace.mock.calls[0] as [string, string[]];
    expect(readFileSync(downloaded)).toEqual(NEW_BYTES);
    // the update process is told to wait for THIS pid, then take the installed path
    expect(args).toEqual(['self-replace', installed, String(process.pid)]);
    expect(shutdown).toHaveBeenCalledWith('update');
  });

  it('refuses a bad SHA-256, replaces nothing and never starts the replacer', async () => {
    const { base } = await releaseServer({ sha: BAD_SHA });
    const dir = tempDir();
    const installed = path.join(dir, 'OrigamiLive.exe');
    writeFileSync(installed, OLD_BYTES);
    const states: UpdateStatus[] = [];
    const { up, spawnReplace, shutdown } = updater(base, {
      installed,
      downloads: tempDir(),
      onStatus: (s) => states.push(s),
    });

    await up.check(true);
    const result = await up.install();
    expect(result.state).toBe('error');
    expect(result.error).toMatch(/SHA-256/);
    expect(spawnReplace).not.toHaveBeenCalled();
    expect(shutdown).not.toHaveBeenCalled();
    expect(readFileSync(installed)).toEqual(OLD_BYTES);
    expect(states.some((s) => s.state === 'downloading')).toBe(true);
  });

  it('never updates while an MCP request is in flight or in the 10 s after one', async () => {
    const { base } = await releaseServer();
    const installed = path.join(tempDir(), 'OrigamiLive.exe');
    writeFileSync(installed, OLD_BYTES);
    const downloads = tempDir();
    const { up, spawnReplace } = updater(base, { installed, downloads, canUpdate: false });

    await up.check(true);
    const result = await up.install();
    expect(result.state).toBe('error');
    expect(result.error).toMatch(/AI request/i);
    expect(spawnReplace).not.toHaveBeenCalled();
  });

  it('re-checks the guard after the download: a request that starts meanwhile aborts the replace', async () => {
    const { base } = await releaseServer();
    const dir = tempDir();
    const installed = path.join(dir, 'OrigamiLive.exe');
    writeFileSync(installed, OLD_BYTES);
    // true before the download, false at the last moment — the review's race
    let checks = 0;
    const downloads = tempDir();
    const spawnReplace = vi.fn();
    const shutdown = vi.fn();
    const up = new Updater({
      currentVersion: '0.3.0',
      installedExe: installed,
      platform: 'win32',
      repo: 'PassingByPixels/Origami-Folio',
      apiBase: base,
      downloadDir: async () => downloads,
      canUpdate: () => ++checks === 1,
      enabled: () => true,
      spawnReplace,
      shutdown,
    });

    await up.check(true);
    const result = await up.install();
    expect(checks).toBe(2); // the guard is checked again before the replace
    expect(result.state).toBe('error');
    expect(result.error).toMatch(/started while the update downloaded/i);
    expect(spawnReplace).not.toHaveBeenCalled();
    expect(shutdown).not.toHaveBeenCalled();
    expect(readFileSync(installed)).toEqual(OLD_BYTES);
    expect(readdirSync(downloads)).toEqual([]); // the aborted download is removed
  });

  it('honours { updateCheck: false } by not checking at all', async () => {
    const { base } = await releaseServer();
    const up = new Updater({
      currentVersion: '0.3.0',
      installedExe: 'x',
      platform: 'win32',
      repo: 'PassingByPixels/Origami-Folio',
      apiBase: base,
      canUpdate: () => true,
      enabled: () => false,
      shutdown: () => {},
    });
    expect(await up.check(true)).toEqual({ state: 'disabled' });
  });
});
