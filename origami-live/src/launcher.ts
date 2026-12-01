/* Start (and find) the detached Origami Live service. Used by the native-messaging launcher and
   the stdio shim, so an AI client can connect with no browser open. */
import { spawn } from 'node:child_process';
import * as path from 'node:path';
import { ensureLinkToken, fetchHealth, pidAlive, readServiceRecord } from './service.js';
import { HOST_VERSION } from './version.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export type EnsureResult =
  | { ok: true; port: number; token: string; version: string }
  | { ok: false; error: string };

/** Start the service detached (same exe, or node + host.cjs in development). */
export function spawnDetachedService(): void {
  const isSea = !/[\\/]node(\.exe)?$/i.test(process.execPath);
  const args = isSea ? ['service'] : [process.argv[1] ?? path.resolve('dist/host.cjs'), 'service'];
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: process.env,
  });
  child.unref();
}

/** Make sure a healthy service is running and return the port + link token. Polls /health for
    up to 10 s after spawning, as the ticket specifies. */
export async function ensureServiceRunning(): Promise<EnsureResult> {
  const existing = readServiceRecord();
  if (existing && pidAlive(existing.pid)) {
    const h = await fetchHealth(existing.port);
    if (h && h.name === 'origami-live') {
      return { ok: true, port: existing.port, token: ensureLinkToken(), version: String(h.version ?? HOST_VERSION) };
    }
  }
  spawnDetachedService();
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    await sleep(50);
    const rec = readServiceRecord();
    if (!rec || !pidAlive(rec.pid)) continue;
    const h = await fetchHealth(rec.port, 500);
    if (h && h.name === 'origami-live') {
      return { ok: true, port: rec.port, token: ensureLinkToken(), version: String(h.version ?? HOST_VERSION) };
    }
  }
  return { ok: false, error: 'Origami Live did not start — run OrigamiLive status for details' };
}
