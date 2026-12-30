/* The Origami Live service: one detached process, a fixed workspace, the files open_deck opened and the
   WebSocket link. Every test uses a temp ORIGAMI_HOME and a free port; never the real ~/.origami
   and never 8765. */
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer as createNetServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, writeFile, rm, copyFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION } from 'origami-mcp';
import { wsConnect } from './ws-client.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const HOST = path.resolve(here, '..', 'dist', 'host.cjs');
const DEV_ID = 'oghflmdefaljpkmdeeijbjbhofadhkli';
const ORIGIN = `chrome-extension://${DEV_ID}`;

const children: ChildProcess[] = [];
const services = new Set<number>();
const homes: string[] = [];

afterEach(async () => {
  for (const port of services) await fetch(`http://127.0.0.1:${port}/stop`, { method: 'POST' }).catch(() => {});
  services.clear();
  for (const child of children) child.kill();
  children.length = 0;
  await new Promise((r) => setTimeout(r, 200));
  for (const home of homes) await rm(home, { recursive: true, force: true }).catch(() => {});
  homes.length = 0;
});

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createNetServer().listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

/** A run of consecutive free ports, so the service's fall-forward has room. Probing closes the
    sockets before returning; the test binds its squatter immediately afterwards. */
async function freeRange(count: number): Promise<number> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const base = 20_000 + Math.floor(Math.random() * 8_000);
    const servers: Array<ReturnType<typeof createNetServer>> = [];
    let ok = true;
    for (let i = 0; i < count; i++) {
      const s = createNetServer();
      try {
        await new Promise<void>((resolve, reject) => {
          s.once('error', reject);
          s.listen(base + i, '127.0.0.1', () => resolve());
        });
        servers.push(s);
      } catch {
        ok = false;
        break;
      }
    }
    for (const s of servers) s.close();
    if (ok) return base;
  }
  throw new Error('could not find a free run of ports');
}

async function makeHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), 'origami-svc-'));
  homes.push(home);
  return home;
}

interface Running {
  child: ChildProcess;
  port: number;
  home: string;
  env: NodeJS.ProcessEnv;
}

async function health(port: number): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) });
    if (!res.ok) return null;
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Wait for a LIVE service in this home: a service.json whose pid answers /health. A stale
    record from a killed service is skipped because its port no longer answers. */
async function waitServiceLive(home: string, timeoutMs = 15_000): Promise<{ record: Record<string, unknown>; port: number }> {
  const file = path.join(home, 'live', 'service.json');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const rec = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
      const port = Number(rec.port);
      const h = await health(port);
      if (h && h.name === 'origami-live' && h.pid === rec.pid) return { record: rec, port };
    } catch {
      /* not written yet */
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('service did not become healthy');
}


async function startService(home: string, requestedPort: number, extra: Record<string, string> = {}): Promise<Running> {
  const env = {
    ...process.env,
    ORIGAMI_HOME: home,
    ORIGAMI_LIVE_PORT: String(requestedPort),
    ...extra,
  };
  const child = spawn(process.execPath, [HOST, 'service'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  const { port } = await waitServiceLive(home);
  services.add(port);
  return { child, port, home, env };
}


function toolCall(port: number, name: string, args: Record<string, unknown> = {}): Promise<any> {
  return fetch(`http://127.0.0.1:${port}/mcp/all`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'mcp-protocol-version': PROTOCOL_VERSION,
      'mcp-method': 'tools/call',
      'mcp-name': name,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args, _meta: { 'io.modelcontextprotocol/client': { name: 'svc-test', version: '0.0.0' } } },
    }),
  }).then(async (res) => {
    const body = (await res.json()) as { result?: any };
    if (res.status !== 200) throw new Error(`MCP ${res.status}: ${JSON.stringify(body)}`);
    return body.result;
  });
}

const callJson = async (port: number, name: string, args: Record<string, unknown> = {}): Promise<any> =>
  JSON.parse((await toolCall(port, name, args)).content[0].text);

async function tokenOf(home: string): Promise<string> {
  return (await readFile(path.join(home, 'live', 'link-token'), 'utf8')).trim();
}

interface LinkClient {
  frames: Array<Record<string, unknown>>;
  send: (frame: Record<string, unknown>) => void;
  waitFrame: (pred: (f: Record<string, unknown>) => boolean, timeoutMs?: number) => Promise<Record<string, unknown>>;
  closed: Promise<number>;
  close: () => void;
  /** A clean WebSocket close (close frame first), as the extension's WebSocket.close() sends. */
  sendClose: (code: number) => void;
}

async function connectLink(
  port: number,
  token: string,
  opts: { origin?: string | null; protocol?: number; hello?: boolean; format?: number } = {}
): Promise<LinkClient> {
  const client = await wsConnect(port, { origin: opts.origin === undefined ? ORIGIN : opts.origin });
  if (opts.hello !== false) {
    client.sendText(
      JSON.stringify({
        t: 'hello',
        token,
        client: 'extension',
        appVersion: '0.6.2',
        linkProtocol: opts.protocol ?? 1,
        ...(opts.format ? { format: opts.format } : {}),
        instance: Math.random().toString(36).slice(2),
      })
    );
  }
  return {
    frames: client.messages,
    send: (frame) => client.sendText(JSON.stringify(frame)),
    closed: client.closed,
    waitFrame: async (pred, timeoutMs = 5000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const hit = client.messages.find(pred);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`no frame matched within ${timeoutMs} ms; saw ${JSON.stringify(client.messages)}`);
    },
    close: () => client.destroy(),
    sendClose: (code) => client.sendClose(code),
  };
}

describe('Origami Live service', () => {
  it('starts, answers /health, and refuses an Origin on it', async () => {
    const home = await makeHome();
    let port = await freePort();
    const svc = await startService(home, port);
    port = svc.port;
    const h = await health(port);
    expect(h).toMatchObject({ name: 'origami-live', protocol: 1, pid: svc.child.pid, links: 0 });
    expect(typeof h?.version).toBe('string');
    expect(typeof h?.startedAt).toBe('string');
    const withOrigin = await fetch(`http://127.0.0.1:${port}/health`, { headers: { origin: 'https://evil.example' } });
    expect(withOrigin.status).toBe(403);
  });

  it('a second start exits "already running"', async () => {
    const home = await makeHome();
    const port = await freePort();
    await startService(home, port);
    const second = spawn(process.execPath, [HOST, 'service'], {
      env: { ...process.env, ORIGAMI_HOME: home, ORIGAMI_LIVE_PORT: String(port) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(second);
    let out = '';
    second.stdout?.on('data', (c: Buffer) => (out += c.toString('utf8')));
    const code = await new Promise<number>((resolve) => second.on('exit', (c) => resolve(c ?? -1)));
    expect(code).toBe(0);
    expect(out).toMatch(/already running/i);
  });

  it('two simultaneous starts: exactly one owns the record, the other exits 0', async () => {
    const home = await makeHome();
    const port = await freePort();
    const env = { ...process.env, ORIGAMI_HOME: home, ORIGAMI_LIVE_PORT: String(port) };
    const launch = () => {
      const child = spawn(process.execPath, [HOST, 'service'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      children.push(child);
      let out = '';
      child.stdout?.on('data', (c: Buffer) => (out += c.toString('utf8')));
      return { child, out: () => out };
    };
    const a = launch();
    const b = launch();
    const loser = await new Promise<{ child: ChildProcess; code: number; out: string }>((resolve) => {
      a.child.on('exit', (c) => resolve({ child: a.child, code: c ?? -1, out: a.out() }));
      b.child.on('exit', (c) => resolve({ child: b.child, code: c ?? -1, out: b.out() }));
    });
    expect(loser.code).toBe(0);
    expect(loser.out).toMatch(/already running/i);
    const winner = loser.child === a.child ? b : a;
    expect(winner.child.exitCode).toBeNull();
    const record = JSON.parse(await readFile(path.join(home, 'live', 'service.json'), 'utf8'));
    expect(record.pid).toBe(winner.child.pid);
    services.add(record.port);
    const h = await health(record.port);
    expect(h?.name).toBe('origami-live');
    expect(h?.pid).toBe(winner.child.pid);
  });

  it('a corrupt lock is removed after a short grace and the next start takes over', async () => {
    const home = await makeHome();
    const port = await freePort();
    await mkdir(path.join(home, 'live'), { recursive: true });
    await writeFile(path.join(home, 'live', 'service.lock'), '{not json', 'utf8');
    const svc = await startService(home, port);
    const lock = JSON.parse(await readFile(path.join(home, 'live', 'service.lock'), 'utf8'));
    expect(lock.pid).toBe(svc.child.pid);
    const h = await health(svc.port);
    expect(h?.name).toBe('origami-live');
  });

  it('a failed start leaves no service.json or lock behind', async () => {
    const home = await makeHome();
    const base = await freeRange(11);
    const squatters: Array<ReturnType<typeof createNetServer>> = [];
    for (let i = 0; i < 11; i++) {
      const s = createNetServer();
      await new Promise<void>((resolve) => {
        s.once('error', () => resolve());
        s.listen(base + i, '127.0.0.1', () => resolve());
      });
      squatters.push(s);
    }
    const child = spawn(process.execPath, [HOST, 'service'], {
      env: { ...process.env, ORIGAMI_HOME: home, ORIGAMI_LIVE_PORT: String(base) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    const code = await new Promise<number>((resolve) => child.on('exit', (c) => resolve(c ?? -1)));
    expect(code).not.toBe(0);
    await expect(readFile(path.join(home, 'live', 'service.json'), 'utf8')).rejects.toThrow();
    await expect(readFile(path.join(home, 'live', 'service.lock'), 'utf8')).rejects.toThrow();
    for (const s of squatters) await new Promise<void>((r) => s.close(() => r()));
  });

  it('detects a simulated sleep and logs the resume', async () => {
    const home = await makeHome();
    const port = await freePort();
    const svc = await startService(home, port, { ORIGAMI_LIVE_RESUME_INTERVAL_MS: '100', ORIGAMI_LIVE_DRIFT_MS: '-1' });
    await new Promise((r) => setTimeout(r, 400));
    const log = await readFile(path.join(home, 'live', 'service.log'), 'utf8');
    expect(log).toMatch(/resume detected/i);
    const h = await health(svc.port);
    expect(h?.name).toBe('origami-live');
  });

  it('a foreign process on the port gets the next port and a portNote', async () => {
    const home = await makeHome();
    const port = await freeRange(12);
    const squatter = createHttpServer((_req, res) => res.writeHead(200).end('other'));
    await new Promise<void>((r) => squatter.listen(port, '127.0.0.1', () => r()));
    try {
      // requested port is taken, so the service must fall forward to a later port
      const svc = await startService(home, port);
      expect(svc.port).toBe(port + 1); // the reserved run leaves exactly the next port free
      const h = await health(svc.port);
      expect(h?.portNote).toMatch(new RegExp(`port ${port} was in use`, 'i'));
    } finally {
      await new Promise<void>((r) => squatter.close(() => r()));
    }
  });

  it('exits after the idle window with no link', async () => {
    const home = await makeHome();
    const port = await freePort();
    const svc = await startService(home, port, { ORIGAMI_LIVE_IDLE_MS: '2000' });
    services.delete(svc.port);
    const code = await new Promise<number>((resolve) => svc.child.on('exit', (c) => resolve(c ?? -1)));
    expect(code).toBe(0);
    await expect(readFile(path.join(home, 'live', 'service.json'), 'utf8')).rejects.toThrow();
  });

  it('restart continuity: the same deck path still works after the service restarts', async () => {
    const home = await makeHome();
    let port = await freePort();
    const svc = await startService(home, port);
    port = svc.port;
    const made = await callJson(port, 'create_deck', { title: 'Restart Deck' });
    expect(made.created).toMatch(/restart-deck(-\d+)?\.origami\.html$/i);
    const exited = new Promise<void>((resolve) => svc.child.once('exit', () => resolve()));
    svc.child.kill();
    await exited;
    services.delete(port);
    const again = await startService(home, port);
    port = again.port;
    const chunks = await callJson(port, 'list_chunks', { deck: made.created });
    expect(chunks.chunks.length).toBeGreaterThan(0);
    // the workspace is the fixed folder, not a per-start temp folder
    const config = JSON.parse(await readFile(path.join(home, 'live', 'config.json'), 'utf8'));
    expect(path.resolve(made.created)).toBe(path.join(path.resolve(config.workspace), path.basename(made.created)));
  });

  it('a file open_deck opened is still editable after a restart (grants.json files)', async () => {
    const home = await makeHome();
    let port = await freePort();
    const svc = await startService(home, port);
    port = svc.port;
    const made = await callJson(port, 'create_deck', { title: 'Opened Deck' });
    const outsideDir = await mkdtemp(path.join(tmpdir(), 'origami-outside-'));
    homes.push(outsideDir);
    const outside = path.join(outsideDir, 'opened.origami.html');
    await copyFile(made.created, outside);

    const opened = await callJson(port, 'open_deck', { path: outside });
    expect(opened.opened).toBe(path.resolve(outside));

    const exited = new Promise<void>((resolve) => svc.child.once('exit', () => resolve()));
    svc.child.kill();
    await exited;
    services.delete(port);
    const again = await startService(home, port);
    port = again.port;
    const chunks = await callJson(port, 'list_chunks', { deck: outside });
    expect(chunks.chunks.length).toBeGreaterThan(0);
    const grants = JSON.parse(await readFile(path.join(home, 'live', 'grants.json'), 'utf8'));
    expect(Object.keys(grants.files)).toContain(path.resolve(outside));
  }, 30_000);
});

describe('Origami Live link', () => {
  it('hello with a good token is accepted; a bad token closes 4401; ping gets pong', async () => {
    const home = await makeHome();
    let port = await freePort();
    const svc = await startService(home, port);
    port = svc.port;
    const token = await tokenOf(home);

    const good = await connectLink(port, token);
    good.send({ t: 'ping' });
    expect(await good.waitFrame((f) => f.t === 'pong')).toEqual({ t: 'pong' });
    await new Promise((r) => setTimeout(r, 150));
    good.close();

    const bad = await connectLink(port, 'not-the-token');
    expect(await bad.closed).toBe(4401);
  });

  it('accepts only an allow-listed Origin or tauri://localhost, with a loopback Host', async () => {
    const home = await makeHome();
    let port = await freePort();
    const svc = await startService(home, port);
    port = svc.port;
    const token = await tokenOf(home);

    const ok = await connectLink(port, token);
    ok.close();

    await expect(connectLink(port, token, { origin: 'https://evil.example' })).rejects.toThrow(/403|unexpected/i);
    await expect(connectLink(port, token, { origin: null })).rejects.toThrow(/403|unexpected/i);
  });

  it('a 5 MB live deck round-trips over the link', async () => {
    const home = await makeHome();
    const port = await freePort();
    const svc = await startService(home, port);
    const link = await connectLink(svc.port, await tokenOf(home));
    const created = await callJson(svc.port, 'create_deck', { title: 'Big', open: false });
    const deckPath = String(created.created);
    let text = await readFile(deckPath, 'utf8');
    text = text.replace(
      '<h2 data-oedit="title">New fold</h2>',
      `<h2 data-oedit="title">New fold</h2><p>${'y'.repeat(5 * 1024 * 1024)}</p>`
    );
    const state: TabState = { deckText: text, rev: 0, staleOnRead: false };
    const stop = serveTab(link, state);
    await openSession(link, { sessionId: 'live-big', path: deckPath, manifestId: 'd-big', title: 'Big' });
    const res = await callJson(svc.port, 'set_title', { deck: deckPath, title: 'Bigger' });
    expect(res.error).toBeUndefined();
    expect(state.deckText.length).toBeGreaterThan(5 * 1024 * 1024);
    stop();
  }, 20_000);

  it('drops a link silent for the configured window', async () => {
    const home = await makeHome();
    let port = await freePort();
    const svc = await startService(home, port, { ORIGAMI_LIVE_LINK_SILENCE_MS: '300' });
    port = svc.port;
    const token = await tokenOf(home);
    const link = await connectLink(port, token);
    const code = await Promise.race([link.closed, new Promise<number>((r) => setTimeout(() => r(-1), 3000))]);
    expect(code).toBe(1001);
  });

  it('two links: a service request goes to the most recently active one', async () => {
    const home = await makeHome();
    const port = await freePort();
    const svc = await startService(home, port);
    const token = await tokenOf(home);
    const a = await connectLink(svc.port, token);
    await new Promise((r) => setTimeout(r, 100));
    const b = await connectLink(svc.port, token);

    const made = await callJson(svc.port, 'create_deck', { title: 'Two links' });
    expect(made.opened).toBe(true);
    const frame = await b.waitFrame((f) => f.t === 'open-deck', 8000);
    expect(frame.path).toBe(made.created);
    await new Promise((r) => setTimeout(r, 300));
    expect(a.frames.filter((f) => f.t === 'open-deck')).toHaveLength(0);
    a.close();
    b.close();
  }, 20_000);

  it('a link-protocol mismatch replies with the side to update and keeps a limited link', async () => {
    const home = await makeHome();
    let port = await freePort();
    const svc = await startService(home, port);
    port = svc.port;
    const token = await tokenOf(home);
    const link = await connectLink(port, token, { protocol: 2 });
    const reply = await link.waitFrame((f) => f.t === 'limited', 3000);
    expect(reply.ok).toBe(false);
    expect(reply.need).toBe('helper');
    expect(String(reply.message)).toMatch(/update origami live/i);
    // the link stays up in limited mode: status/update frames still flow
    link.send({ t: 'ping' });
    expect(await link.waitFrame((f) => f.t === 'pong')).toEqual({ t: 'pong' });
    link.close();
  });

  it('status reflects a limited link: render unavailable and the update sentence', async () => {
    const home = await makeHome();
    const port = await freePort();
    const svc = await startService(home, port);
    const token = await tokenOf(home);
    const link = await connectLink(svc.port, token, { protocol: 2 });
    await link.waitFrame((f) => f.t === 'limited', 3000);
    const status = await callJson(svc.port, 'status');
    expect(status.browser.linked).toBe(true);
    expect(status.render.available).toBe(false);
    expect(status.browser.note).toMatch(/update origami live/i);
    expect(status.tellUser).toMatch(/update origami live/i);
    link.close();
  });

  it('t-qgzwxb: with one limited link and one healthy link, status says render is available and gives no update sentence', async () => {
    const home = await makeHome();
    const port = await freePort();
    const svc = await startService(home, port);
    const token = await tokenOf(home);
    const old = await connectLink(svc.port, token, { protocol: 2 });
    await old.waitFrame((f) => f.t === 'limited', 3000);
    // only the old link: render unavailable and the update sentence (the existing rule)
    const alone = await callJson(svc.port, 'status');
    expect(alone.render.available).toBe(false);
    expect(alone.tellUser).toMatch(/update origami live/i);
    const healthy = await connectLink(svc.port, token);
    await healthy.waitFrame((f) => f.t === 'hello-reply', 3000);
    const both = await callJson(svc.port, 'status');
    expect(both.render.available).toBe(true);
    expect(both.browser.note).toBeUndefined();
    expect(both.tellUser ?? '').not.toMatch(/update/i);
    // the healthy link goes away: the old link alone is limited again
    healthy.close();
    await new Promise((r) => setTimeout(r, 400));
    const after = await callJson(svc.port, 'status');
    expect(after.render.available).toBe(false);
    expect(after.tellUser).toMatch(/update origami live/i);
    old.close();
  }, 30_000);

  it('fragmentation: a split hello is reassembled and accepted', async () => {
    const home = await makeHome();
    let port = await freePort();
    const svc = await startService(home, port);
    port = svc.port;
    const token = await tokenOf(home);
    const client = await wsConnect(port, { origin: ORIGIN });
    const hello = JSON.stringify({ t: 'hello', token, client: 'extension', appVersion: '0.6.2', linkProtocol: 1, instance: 'frag' });
    const cut = Math.floor(hello.length / 2);
    client.sendFrame(0x1, Buffer.from(hello.slice(0, cut), 'utf8'), { fin: false });
    client.sendFrame(0x0, Buffer.from(hello.slice(cut), 'utf8'), { fin: true });
    client.sendText(JSON.stringify({ t: 'ping' }));
    await expect.poll(() => client.messages.some((m) => m.t === 'pong'), { timeout: 3000 }).toBe(true);
    client.destroy();
  });

  it('a 16-bit length frame is accepted in both directions', async () => {
    const home = await makeHome();
    const port = await freePort();
    const svc = await startService(home, port);
    const link = await connectLink(svc.port, await tokenOf(home));
    const created = await callJson(svc.port, 'create_deck', { title: 'Sixteen', open: false });
    const deckPath = String(created.created);
    // a minimal valid deck: small enough that every link frame for it uses the 16-bit length
    const text = `<!DOCTYPE html>
<html data-origami="1"><head><meta charset="UTF-8">
<script type="application/json" id="origami-manifest">{"v":"1","id":"d-sixteen","title":"Sixteen","created":"2026-01-01T00:00:00Z","modified":"2026-01-01T00:00:00Z","theme":{"name":"origami-default","tokens":{}},"order":["s1"],"hidden":[],"slides":{"s1":{"kind":"free","label":"Sixteen","notes":""}},"kinds":["free"],"customKinds":[],"capabilities":[]}</script>
</head><body>
<template data-origami-slide="s1" data-kind="free">
  <div class="slide-inner"><h2 data-oedit="title">Sixteen</h2></div>
</template>
</body></html>`;
    await writeFile(deckPath, text, 'utf8');
    expect(text.length).toBeLessThan(64 * 1024);
    const state: TabState = { deckText: text, rev: 0, staleOnRead: false };
    const stop = serveTab(link, state);
    await openSession(link, { sessionId: 'live-16', path: deckPath, manifestId: 'd-16', title: 'Sixteen' });
    const res = await callJson(svc.port, 'set_title', { deck: deckPath, title: 'Sixteen edited' });
    expect(res.error).toBeUndefined();
    expect(state.deckText).toContain('Sixteen edited');
    stop();
  }, 20_000);

  it('an unmasked client frame closes 1002', async () => {
    const home = await makeHome();
    let port = await freePort();
    const svc = await startService(home, port);
    port = svc.port;
    const token = await tokenOf(home);
    const client = await wsConnect(port, { origin: ORIGIN });
    client.sendText(JSON.stringify({ t: 'hello', token, client: 'extension', appVersion: '0.6.2', linkProtocol: 1, instance: 'mask' }));
    client.sendFrame(0x1, Buffer.from('{"t":"ping"}', 'utf8'), { mask: false });
    expect(await client.closed).toBe(1002);
  });

  it('reserved bits close 1002', async () => {
    const home = await makeHome();
    let port = await freePort();
    const svc = await startService(home, port);
    port = svc.port;
    const token = await tokenOf(home);
    const client = await wsConnect(port, { origin: ORIGIN });
    client.sendText(JSON.stringify({ t: 'hello', token, client: 'extension', appVersion: '0.6.2', linkProtocol: 1, instance: 'rsv' }));
    client.sendFrame(0x1, Buffer.from('{"t":"ping"}', 'utf8'), { rsv: 0x40 });
    expect(await client.closed).toBe(1002);
  });

  it('a frame over 64 MB closes 1009 without buffering it', async () => {
    const home = await makeHome();
    let port = await freePort();
    const svc = await startService(home, port);
    port = svc.port;
    const client = await wsConnect(port, { origin: ORIGIN });
    client.sendHeader(0x1, 64 * 1024 * 1024 + 1);
    expect(await client.closed).toBe(1009);
  });

  it('a fragmented message over 64 MB closes 1009', async () => {
    const home = await makeHome();
    let port = await freePort();
    const svc = await startService(home, port);
    port = svc.port;
    const token = await tokenOf(home);
    const client = await wsConnect(port, { origin: ORIGIN });
    client.sendText(JSON.stringify({ t: 'hello', token, client: 'extension', appVersion: '0.6.2', linkProtocol: 1, instance: 'big' }));
    client.sendFrame(0x1, Buffer.alloc(40 * 1024 * 1024, 0x61), { fin: false });
    client.sendFrame(0x0, Buffer.alloc(30 * 1024 * 1024, 0x62), { fin: true });
    expect(await client.closed).toBe(1009);
  }, 30_000);

  it('the 5 s hello timeout closes 4408', async () => {
    const home = await makeHome();
    let port = await freePort();
    const svc = await startService(home, port);
    port = svc.port;
    const client = await wsConnect(port, { origin: ORIGIN });
    expect(await client.closed).toBe(4408);
  }, 15_000);

  it('an older client is told to update the extension and keeps a limited link', async () => {
    const home = await makeHome();
    let port = await freePort();
    const svc = await startService(home, port);
    port = svc.port;
    const token = await tokenOf(home);
    const client = await wsConnect(port, { origin: ORIGIN });
    client.sendText(JSON.stringify({ t: 'hello', token, client: 'extension', appVersion: '0.5.0', linkProtocol: 0, instance: 'old' }));
    const deadline = Date.now() + 3000;
    let reply: Record<string, unknown> | undefined;
    while (Date.now() < deadline && !reply) {
      reply = client.messages.find((m) => m.t === 'limited');
      if (!reply) await new Promise((r) => setTimeout(r, 20));
    }
    expect(reply).toBeTruthy();
    expect(reply!.ok).toBe(false);
    expect(reply!.need).toBe('extension');
    expect(String(reply!.message)).toMatch(/update the origami folio extension/i);
    // limited mode keeps the socket: a ping still gets its pong
    client.sendText(JSON.stringify({ t: 'ping' }));
    await expect.poll(() => client.messages.some((m) => m.t === 'pong'), { timeout: 3000 }).toBe(true);
    client.destroy();
  });

  it('a non-loopback Host is refused', async () => {
    const home = await makeHome();
    let port = await freePort();
    const svc = await startService(home, port);
    port = svc.port;
    await expect(wsConnect(port, { origin: ORIGIN, host: 'evil.example.com' })).rejects.toThrow(/HTTP 403/);
  });
});

describe('Origami Live stdio shim', () => {
  it('initialize and tools/list through `OrigamiLive mcp` start the service', async () => {
    const home = await makeHome();
    const port = await freePort();
    const shim = spawn(process.execPath, [HOST, 'mcp'], {
      env: { ...process.env, ORIGAMI_HOME: home, ORIGAMI_LIVE_PORT: String(port) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    children.push(shim);
    const lines: string[] = [];
    let stdoutBuf = '';
    let stderr = '';
    // a tools/list reply is one huge line: buffer it, split only on newline, never on chunk
    shim.stdout?.on('data', (c: Buffer) => {
      stdoutBuf += c.toString('utf8');
      while (stdoutBuf.includes('\n')) {
        const i = stdoutBuf.indexOf('\n');
        const line = stdoutBuf.slice(0, i);
        stdoutBuf = stdoutBuf.slice(i + 1);
        if (line.trim()) lines.push(line);
      }
    });
    shim.stderr?.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
    const waitLine = async (pred: (m: any) => boolean, timeoutMs = 12_000): Promise<any> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        for (const line of lines) {
          try {
            const m = JSON.parse(line);
            if (pred(m)) return m;
          } catch {
            /* partial */
          }
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`no matching stdout line within ${timeoutMs} ms; saw ${lines.join(' | ')}; stderr ${stderr}`);
    };

    shim.stdin?.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'shim-test', version: '0.0.0' } },
      })}\n`
    );
    const init = await waitLine((m) => m.id === 1);
    expect(init.result.serverInfo.name).toBe('origami');
    shim.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);
    shim.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
    const list = await waitLine((m) => m.id === 2);
    expect(Array.isArray(list.result.tools)).toBe(true);
    expect(list.result.tools.map((t: { name: string }) => t.name)).toEqual(['search', 'execute', 'look']);
    // a host that knows a tool of the full set calls it by name
    shim.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_decks', arguments: {} } })}\n`);
    expect((await waitLine((m) => m.id === 3)).result.isError).toBeFalsy();

    const live = await waitServiceLive(home);
    const h = await health(live.port);
    expect(h?.name).toBe('origami-live');
    services.add(live.port);
    shim.kill();
  }, 30_000);
});

/* ================= M2: live sessions — the user's open Studio tab ================= */

interface TabState {
  deckText: string;
  rev: number;
  /** Simulate a user edit landing between the tab's read reply and the agent's write. */
  staleOnRead: boolean;
}

/** Answer the service's live-session requests as a Studio tab would. */
function serveTab(link: LinkClient, state: TabState): () => void {
  let seen = 0;
  const timer = setInterval(() => {
    while (seen < link.frames.length) {
      const f = link.frames[seen++];
      if (f.t === 'deck-read') {
        const rev = state.rev;
        link.send({ t: 'reply', id: f.id, sessionId: f.sessionId, ok: true, html: state.deckText, rev });
        if (state.staleOnRead) state.rev += 1;
      } else if (f.t === 'deck-write') {
        if (Number(f.baseRev) !== state.rev) {
          link.send({
            t: 'reply',
            id: f.id,
            sessionId: f.sessionId,
            ok: false,
            conflict: true,
            error: 'deck changed while this edit was being applied — re-read the chunk and redo the edit',
          });
        } else {
          state.deckText = String(f.html ?? '');
          state.rev += 1;
          link.send({ t: 'reply', id: f.id, sessionId: f.sessionId, ok: true, rev: state.rev });
        }
      } else if (f.t === 'file-write') {
        link.send({ t: 'reply', id: f.id, sessionId: f.sessionId, ok: true });
      }
    }
  }, 15);
  return () => clearInterval(timer);
}

async function openSession(
  link: LinkClient,
  opts: { sessionId: string; path: string; manifestId: string; title: string }
): Promise<void> {
  link.send({
    t: 'session-open',
    sessionId: opts.sessionId,
    title: opts.title,
    fileName: path.basename(opts.path),
    path: opts.path,
    manifestId: opts.manifestId,
    foldCount: 1,
    dirty: false,
    activeFoldId: 's1',
  });
}

describe('M2 live sessions', () => {
  it('routes a deck path that is open in a tab to the live session, and writes land there', async () => {
    const home = await makeHome();
    const port = await freePort();
    const svc = await startService(home, port);
    const link = await connectLink(svc.port, await tokenOf(home));
    const created = await callJson(svc.port, 'create_deck', { title: 'Live route', open: false });
    const deckPath = String(created.created);
    const onDisk = await readFile(deckPath, 'utf8');
    const state: TabState = { deckText: onDisk, rev: 0, staleOnRead: false };
    const stop = serveTab(link, state);
    await openSession(link, { sessionId: 'live-1', path: deckPath, manifestId: 'd-live-1', title: 'Live route' });

    const open = await callJson(svc.port, 'list_open_decks');
    expect(open.decks).toHaveLength(1);
    expect(open.decks[0]).toMatchObject({ deck: 'open:live-1', title: 'Live route', dirty: false, folds: 1 });

    // the path is a live session: the tool must read/write the TAB, not the file
    const wrote = await callJson(svc.port, 'set_title', { deck: deckPath, title: 'Edited live' });
    expect(wrote.where).toBe('live');
    expect(state.deckText).toContain('Edited live');
    expect(await readFile(deckPath, 'utf8')).toBe(onDisk); // the disk was not touched

    // and list_decks flags the workspace file as open
    const listed = await callJson(svc.port, 'list_decks');
    const row = listed.decks.find((d: { path: string }) => d.path === deckPath);
    expect(row?.open).toBe(true);
    stop();
  }, 20_000);

  it('t-qgzwxb: one limited link does not block a healthy link; a ref to the limited deck is refused', async () => {
    const home = await makeHome();
    const port = await freePort();
    const svc = await startService(home, port);
    const token = await tokenOf(home);
    const healthy = await connectLink(svc.port, token);
    const old = await connectLink(svc.port, token, { protocol: 2 }); // limited: only status/update frames flow
    await old.waitFrame((f) => f.t === 'limited', 3000);
    const goodDeck = String((await callJson(svc.port, 'create_deck', { title: 'Healthy', open: false })).created);
    const oldDeck = String((await callJson(svc.port, 'create_deck', { title: 'Old', open: false })).created);
    const stop = serveTab(healthy, { deckText: await readFile(goodDeck, 'utf8'), rev: 0, staleOnRead: false });
    await openSession(healthy, { sessionId: 'good-1', path: goodDeck, manifestId: 'd-good', title: 'Healthy' });
    await openSession(old, { sessionId: 'old-1', path: oldDeck, manifestId: 'd-old', title: 'Old' });
    await new Promise((r) => setTimeout(r, 200));

    const byOpen = await callJson(svc.port, 'list_chunks', { deck: 'open:good-1' });
    expect(byOpen.error, JSON.stringify(byOpen)).toBeUndefined();
    const byPath = await callJson(svc.port, 'set_title', { deck: goodDeck, title: 'Edited on the healthy link' });
    expect(byPath.where).toBe('live');

    const refusedOpen = await callJson(svc.port, 'list_chunks', { deck: 'open:old-1' });
    const refusedPath = await callJson(svc.port, 'list_chunks', { deck: oldDeck });
    expect(String(refusedOpen.error?.message)).toMatch(/Origami Live is out of date/);
    expect(String(refusedPath.error?.message)).toMatch(/Origami Live is out of date/);
    expect(old.frames.filter((f) => f.t === 'deck-read')).toHaveLength(0);
    const listed = await callJson(svc.port, 'list_open_decks');
    expect(listed.decks.find((d: { deck: string }) => d.deck === 'open:old-1').outOfDate).toBe(true);
    expect(Object.keys(listed.decks.find((d: { deck: string }) => d.deck === 'open:good-1'))).not.toContain('outOfDate');
    stop();
    healthy.close();
    old.close();
  }, 30_000);

  it('t-t173ar: a Stage goes to the tab of a Folio that reads it, and is refused for the tab of an older one', async () => {
    const home = await makeHome();
    const svc = await startService(home, await freePort());
    const token = await tokenOf(home);
    for (const [name, format] of [['Older', undefined], ['Today', 2]] as const) {
      const link = await connectLink(svc.port, token, { format });
      const deck = String((await callJson(svc.port, 'create_deck', { title: name, open: false })).created);
      const state = { deckText: await readFile(deck, 'utf8'), rev: 0, staleOnRead: false };
      const stop = serveTab(link, state);
      await openSession(link, { sessionId: name, path: deck, manifestId: `d-${name}`, title: name });
      await new Promise((r) => setTimeout(r, 200));
      const id = (await callJson(svc.port, 'list_chunks', { deck })).chunks[0].id;
      const figure = '<figure class="o-modelfig"><script type="application/json" data-odata="model">{"v":1,"source":["box 1 1 1"]}</script><div class="o-modelapp" data-model-mount></div></figure>';
      const kind = /data-kind="([^"]*)"/.exec(state.deckText)![1];
      const out = await callJson(svc.port, 'write_chunk', { deck, chunkId: id, html: `<template data-origami-slide="${id}" data-kind="${kind}"><div class="slide-inner">${figure}</div></template>` });
      if (format) expect(out.where, JSON.stringify(out)).toBe('live');
      else expect(String(out.error?.message)).toMatch(/too old to show it\. It needs 0\.7\.0/);
      expect(state.deckText.includes('data-odata="model"')).toBe(!!format);
      stop();
      link.close();
    }
  }, 30_000);

  it('refuses a stale revision with the re-read hint', async () => {
    const home = await makeHome();
    const port = await freePort();
    const svc = await startService(home, port);
    const link = await connectLink(svc.port, await tokenOf(home));
    const created = await callJson(svc.port, 'create_deck', { title: 'Stale', open: false });
    const deckPath = String(created.created);
    const text = await readFile(deckPath, 'utf8');
    const state: TabState = { deckText: text, rev: 0, staleOnRead: true };
    const stop = serveTab(link, state);
    await openSession(link, { sessionId: 'live-2', path: deckPath, manifestId: 'd-live-2', title: 'Stale' });

    const toc = await callJson(svc.port, 'list_chunks', { deck: 'open:live-2' });
    const chunkId = String(toc.chunks[0].id);
    const chunkText = (await toolCall(svc.port, 'read_chunk', { deck: 'open:live-2', chunkId })).content[0].text as string;
    const start = chunkText.indexOf('<template data-origami-slide=');
    const end = chunkText.indexOf('</template>', start) + '</template>'.length;
    const tpl = chunkText.slice(start, end).replace('New fold', 'Stale edit');
    const res = await callJson(svc.port, 'write_chunk', { deck: 'open:live-2', chunkId, html: tpl });
    expect(String(res.error.message)).toContain('re-read the chunk and redo the edit');
    expect(state.deckText).not.toContain('Stale edit');
    stop();
  }, 20_000);

  it('reports a tab that does not answer with the list_open_decks hint', async () => {
    const home = await makeHome();
    const port = await freePort();
    const svc = await startService(home, port);
    const link = await connectLink(svc.port, await tokenOf(home));
    const created = await callJson(svc.port, 'create_deck', { title: 'Silent', open: false });
    const deckPath = String(created.created);
    const text = await readFile(deckPath, 'utf8');
    const state: TabState = { deckText: text, rev: 0, staleOnRead: false };
    const stop = serveTab(link, state);
    await openSession(link, { sessionId: 'live-3', path: deckPath, manifestId: 'd-live-3', title: 'Silent' });
    const toc = await callJson(svc.port, 'list_chunks', { deck: 'open:live-3' });
    stop(); // the tab stops answering, but the session and link stay up
    const res = await callJson(svc.port, 'read_chunk', { deck: 'open:live-3', chunkId: String(toc.chunks[0].id) });
    expect(String(res.error.message)).toContain('the Studio tab did not answer');
    expect(String(res.error.message)).toContain('list_open_decks');
  }, 25_000);

  it('save_deck confirms a live deck from the tab', async () => {
    const home = await makeHome();
    const port = await freePort();
    const svc = await startService(home, port);
    const link = await connectLink(svc.port, await tokenOf(home));
    const created = await callJson(svc.port, 'create_deck', { title: 'Save live', open: false });
    const deckPath = String(created.created);
    const text = await readFile(deckPath, 'utf8');
    const state: TabState = { deckText: text, rev: 0, staleOnRead: false };
    const stop = serveTab(link, state);
    await openSession(link, { sessionId: 'live-save', path: deckPath, manifestId: 'd-save', title: 'Save live' });
    const res = await callJson(svc.port, 'save_deck', { deck: deckPath });
    expect(res.error).toBeUndefined();
    expect(res.saved).toBe(true);
    expect(res.where).toBe('live');
    expect(res.layout).toBeTruthy();
    stop();
  }, 30_000);

  it('lists an unsaved live deck and addresses it as open:<id>', async () => {
    const home = await makeHome();
    const port = await freePort();
    const svc = await startService(home, port);
    const link = await connectLink(svc.port, await tokenOf(home));
    const created = await callJson(svc.port, 'create_deck', { title: 'Unsaved', open: false });
    const text = await readFile(String(created.created), 'utf8');
    const state: TabState = { deckText: text, rev: 0, staleOnRead: false };
    const stop = serveTab(link, state);
    link.send({
      t: 'session-open',
      sessionId: 'unsaved-1',
      title: 'Unsaved',
      fileName: 'unsaved.origami.html',
      manifestId: 'd-unsaved',
      foldCount: 1,
      dirty: true,
      activeFoldId: 's1',
    });
    const open = await callJson(svc.port, 'list_open_decks');
    expect(open.decks).toHaveLength(1);
    expect(open.decks[0]).toMatchObject({
      deck: 'open:unsaved-1',
      title: 'Unsaved',
      fileName: 'unsaved.origami.html',
      folds: 1,
      dirty: true,
      activeFold: 's1',
    });
    expect(open.decks[0].path).toBeUndefined();

    const first = await callJson(svc.port, 'list_chunks', { deck: 'open:unsaved-1' });
    expect(first.title).toBe('Unsaved');
    stop();
  }, 20_000);
});

/* t-bspcjy (owner ruling 2026-11-30): with Origami Live on, a configured MCP client acts at once.
   No grant-request, no awaiting_user, no confirm frame. */
const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

describe('t-bspcjy: no Allow step between an MCP client and a deck action', () => {
  it('the first write on a deck open in a tab succeeds (the agent did not create it); an old grants.json loads', async () => {
    const home = await makeHome();
    const port = await freePort();
    // a grants.json from 0.3.0 and older, with every kind of grant: it must load and change nothing
    await mkdir(path.join(home, 'live'), { recursive: true });
    await writeFile(
      path.join(home, 'live', 'grants.json'),
      JSON.stringify({
        files: {},
        imageFolders: { 'C:\\Pictures\\shots': { grantedAt: '2026-01-01T00:00:00Z' } },
        liveDecks: { 'C:\\Decks\\pricing.origami.html': { grantedAt: '2026-01-01T00:00:00Z' } },
        agentDecks: {},
      }),
      'utf8'
    );
    const svc = await startService(home, port);
    const link = await connectLink(svc.port, await tokenOf(home));
    const created = await callJson(svc.port, 'create_deck', { title: 'Users own', open: false });
    // a deck the user made, not the agent: the case the Allow bar used to stop
    const deckPath = path.join(path.dirname(String(created.created)), 'made-by-the-user.origami.html');
    await writeFile(deckPath, await readFile(String(created.created), 'utf8'), 'utf8');
    const state: TabState = { deckText: await readFile(deckPath, 'utf8'), rev: 0, staleOnRead: false };
    const stop = serveTab(link, state);
    await openSession(link, { sessionId: 'first-write', path: deckPath, manifestId: 'd-first-write', title: 'Users own' });

    const first = await callJson(svc.port, 'set_title', { deck: deckPath, title: 'First call lands' });
    expect(first.status).toBeUndefined();
    expect(first.error).toBeUndefined();
    expect(first.where).toBe('live');
    expect(state.deckText).toContain('First call lands');
    expect(link.frames.filter((f) => f.t === 'grant-request')).toHaveLength(0);
    // the old Access list is gone: the hello pushes no lasting-grant list
    expect(link.frames.some((f) => f.t === 'access')).toBe(false);
    const status = await callJson(svc.port, 'status');
    expect(JSON.stringify(status)).not.toMatch(/awaiting|Allow access/);
    stop();
    link.close();
  }, 25_000);

  it('open_deck of a file outside the workspace returns the deck on the first call; save_deck then writes it; its tab may save it', async () => {
    const home = await makeHome();
    const port = await freePort();
    const svc = await startService(home, port);
    const link = await connectLink(svc.port, await tokenOf(home));
    const made = await callJson(svc.port, 'create_deck', { title: 'Outside deck', open: false });
    const outsideDir = await mkdtemp(path.join(tmpdir(), 'origami-outside-'));
    homes.push(outsideDir);
    const outside = path.join(outsideDir, 'outside.origami.html');
    await copyFile(String(made.created), outside);

    const opened = await callJson(svc.port, 'open_deck', { path: outside });
    expect(opened.status).toBeUndefined();
    expect(opened.opened).toBe(path.resolve(outside));
    expect(opened.title).toBe('Outside deck');
    expect(link.frames.filter((f) => f.t === 'confirm')).toHaveLength(0);
    // the service still asks the newest Studio to open it in a tab
    expect(link.frames.some((f) => f.t === 'open-deck' && f.path === path.resolve(outside))).toBe(true);

    const added = await callJson(svc.port, 'add_chunk', { deck: outside, label: 'Agent fold' });
    expect(added.error).toBeUndefined();
    const saved = await callJson(svc.port, 'save_deck', { deck: outside });
    expect(saved.error).toBeUndefined();
    expect(await readFile(outside, 'utf8')).toContain('Agent fold');

    // the tab open_deck asked for saves through the service: that exact file is accepted
    await openSession(link, { sessionId: 'opened-tab', path: path.resolve(outside), manifestId: 'd-opened', title: 'Outside deck' });
    await callJson(svc.port, 'list_open_decks');
    const text = await readFile(outside, 'utf8');
    link.send({ t: 'file-write', id: 9, sessionId: 'opened-tab', path: path.resolve(outside), text: text.replace('Agent fold', 'Tab saved') });
    const reply = await link.waitFrame((f) => f.t === 'reply' && f.id === 9);
    expect(reply.ok).toBe(true);
    expect(await readFile(outside, 'utf8')).toContain('Tab saved');
    link.close();
  }, 30_000);

  it('t-s1197m: the answer of another tab does not end a request, also with the same number', async () => {
    const home = await makeHome();
    const port = await freePort();
    const svc = await startService(home, port);
    const token = await tokenOf(home);
    const [a, b] = [await connectLink(svc.port, token), await connectLink(svc.port, token)];
    const deck = String((await callJson(svc.port, 'create_deck', { title: 'Asked deck', open: false })).created);
    await openSession(a, { sessionId: 'asked', path: deck, manifestId: 'd-asked', title: 'Asked deck' });
    await openSession(b, { sessionId: 'not-asked', path: path.join(home, 'other.origami.html'), manifestId: 'd-other', title: 'Other deck' });
    const read = callJson(svc.port, 'list_chunks', { deck: 'open:asked' });
    const ask = await a.waitFrame((f) => f.t === 'deck-read');
    b.send({ t: 'reply', id: ask.id, sessionId: 'not-asked', ok: false, error: 'the words of another tab' });
    b.send({ t: 'ping' });
    await b.waitFrame((f) => f.t === 'pong');
    a.send({ t: 'reply', id: ask.id, sessionId: 'asked', ok: true, html: await readFile(deck, 'utf8'), rev: 0 });
    const got = await read;
    expect(got.error).toBeUndefined();
    expect(got.chunks).toHaveLength(1);
    a.close();
    b.close();
  }, 30_000);

  it('add_asset with an image path outside the workspace returns on the first call', async () => {
    const home = await makeHome();
    const port = await freePort();
    const svc = await startService(home, port);
    const link = await connectLink(svc.port, await tokenOf(home));
    const made = await callJson(svc.port, 'create_deck', { title: 'Asset deck', open: false });
    const outsideDir = await mkdtemp(path.join(tmpdir(), 'origami-images-'));
    homes.push(outsideDir);
    const image = path.join(outsideDir, 'dot.png');
    await writeFile(image, PNG_1PX);

    const added = await callJson(svc.port, 'add_asset', { deck: String(made.created), path: image });
    expect(added.status).toBeUndefined();
    expect(added.error).toBeUndefined();
    expect(String(added.assetId)).toMatch(/^a-dot/);
    expect(link.frames.filter((f) => f.t === 'confirm')).toHaveLength(0);
    link.close();
  }, 25_000);
});

describe('M4 activity, pause and approvals over the link', () => {
  it('pushes the call as activity + clients, and a pause refuses writes while reads still work', async () => {
    const home = await makeHome();
    const port = await freePort();
    const svc = await startService(home, port);
    const link = await connectLink(svc.port, await tokenOf(home));
    await link.waitFrame((f) => f.t === 'hello-reply');

    const call = async (name: string, args: Record<string, unknown>): Promise<any> =>
      fetch(`http://127.0.0.1:${svc.port}/mcp/all`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'mcp-protocol-version': PROTOCOL_VERSION,
          'mcp-method': 'tools/call',
          'mcp-name': name,
          'user-agent': 'test-agent',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      }).then(async (res) => JSON.parse((await res.json()).result.content[0].text));

    const made = await call('create_deck', { title: 'M4 Activity', open: false });
    const deck = String(made.created);
    const activity = await link.waitFrame((f) => f.t === 'activity' && Array.isArray(f.entries) && (f.entries as unknown[]).length > 0);
    const last = (activity.entries as Array<Record<string, unknown>>).at(-1)!;
    expect(last).toMatchObject({ client: 'test-agent', tool: 'create_deck', ok: true, summary: 'created deck "M4 Activity"' });
    const clients = await link.waitFrame((f) => f.t === 'clients' && Array.isArray(f.list) && (f.list as Array<Record<string, unknown>>).some((c) => c.name === 'test-agent'));
    expect((clients.list as Array<Record<string, unknown>>).some((c) => c.name === 'test-agent')).toBe(true);

    link.send({ t: 'pause', on: true });
    await link.waitFrame((f) => f.t === 'paused' && f.on === true);
    const before = await readFile(deck, 'utf8');
    const refused = await call('set_title', { deck, title: 'While paused' });
    expect(refused).toEqual({ status: 'paused', message: 'The user paused agent edits in Origami. Ask them to resume.' });
    expect(await readFile(deck, 'utf8')).toBe(before);
    const listed = await call('list_chunks', { deck });
    expect(Array.isArray(listed.chunks)).toBe(true);

    link.send({ t: 'pause', on: false });
    await link.waitFrame((f) => f.t === 'paused' && f.on === false);
    await call('set_title', { deck, title: 'After resume' });
    expect(await readFile(deck, 'utf8')).toContain('After resume');
    link.close();
  }, 25_000);

  it('t-bspcjy pin: a pause refuses a write on a LIVE deck with the pause message; the tab gets no write', async () => {
    const home = await makeHome();
    const port = await freePort();
    const svc = await startService(home, port);
    const link = await connectLink(svc.port, await tokenOf(home));
    const created = await callJson(svc.port, 'create_deck', { title: 'Pause live', open: false });
    const deckPath = String(created.created);
    const state: TabState = { deckText: await readFile(deckPath, 'utf8'), rev: 0, staleOnRead: false };
    const stop = serveTab(link, state);
    await openSession(link, { sessionId: 'pause-live', path: deckPath, manifestId: 'd-pause-live', title: 'Pause live' });
    await link.waitFrame((f) => f.t === 'hello-reply');
    link.send({ t: 'pause', on: true });
    await link.waitFrame((f) => f.t === 'paused' && f.on === true);
    const refused = await callJson(svc.port, 'set_title', { deck: deckPath, title: 'While paused' });
    expect(refused).toEqual({ status: 'paused', message: 'The user paused agent edits in Origami. Ask them to resume.' });
    expect(link.frames.filter((f) => f.t === 'deck-write')).toHaveLength(0);
    expect(state.deckText).not.toContain('While paused');
    stop();
    link.close();
  }, 25_000);

  it('t-bspcjy pin: Origami Live off (opt-out, link closed): the live deck is gone and the tab gets no write', async () => {
    const home = await makeHome();
    const port = await freePort();
    const svc = await startService(home, port);
    const link = await connectLink(svc.port, await tokenOf(home));
    const created = await callJson(svc.port, 'create_deck', { title: 'Off live', open: false });
    const deckPath = String(created.created);
    const state: TabState = { deckText: await readFile(deckPath, 'utf8'), rev: 0, staleOnRead: false };
    const stop = serveTab(link, state);
    await openSession(link, { sessionId: 'off-live', path: deckPath, manifestId: 'd-off-live', title: 'Off live' });
    expect((await callJson(svc.port, 'list_open_decks')).decks).toHaveLength(1);
    // what the extension's stop() does: the opt-out frame, then WebSocket.close() (a close frame)
    link.send({ t: 'opt-out' });
    link.sendClose(1000);
    await link.closed;
    await expect.poll(async () => (await callJson(svc.port, 'list_open_decks')).decks.length, { timeout: 5000 }).toBe(0);
    const res = await callJson(svc.port, 'set_title', { deck: 'open:off-live', title: 'While off' });
    expect(res.error.code).toBe('deck_not_found');
    expect(link.frames.filter((f) => f.t === 'deck-write' || f.t === 'deck-read')).toHaveLength(0);
    stop();
  }, 25_000);

  it('t-bvh3j9: opt-out followed by a bare socket destroy: the deck leaves list_open_decks and status at once', { tags: ['@speed'], timeout: 25_000 }, async () => {
    const home = await makeHome();
    const port = await freePort();
    const svc = await startService(home, port);
    const link = await connectLink(svc.port, await tokenOf(home));
    const created = await callJson(svc.port, 'create_deck', { title: 'Off destroy', open: false });
    const deckPath = String(created.created);
    const state: TabState = { deckText: await readFile(deckPath, 'utf8'), rev: 0, staleOnRead: false };
    const stop = serveTab(link, state);
    await openSession(link, { sessionId: 'off-destroy', path: deckPath, manifestId: 'd-off-destroy', title: 'Off destroy' });
    expect((await callJson(svc.port, 'list_open_decks')).decks).toHaveLength(1);
    link.send({ t: 'opt-out' });
    link.close(); // a bare socket destroy, no close frame
    const started = Date.now();
    for (;;) {
      const listed = (await callJson(svc.port, 'list_open_decks')).decks.length;
      const inStatus = (await callJson(svc.port, 'status')).decks.open.length;
      if (listed === 0 && inStatus === 0) break;
      if (Date.now() - started > 10_000) throw new Error('still listed after 10 s');
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(Date.now() - started).toBeLessThan(3000);
    stop();
  });

  it('t-bspcjy: an opted-out link that stays open no longer exposes its decks (Live off refuses, no write reaches the tab)', async () => {
    const home = await makeHome();
    const port = await freePort();
    const svc = await startService(home, port);
    const link = await connectLink(svc.port, await tokenOf(home));
    const created = await callJson(svc.port, 'create_deck', { title: 'Off open', open: false });
    const deckPath = String(created.created);
    const state: TabState = { deckText: await readFile(deckPath, 'utf8'), rev: 0, staleOnRead: false };
    const stop = serveTab(link, state);
    await openSession(link, { sessionId: 'off-open', path: deckPath, manifestId: 'd-off-open', title: 'Off open' });
    expect((await callJson(svc.port, 'list_open_decks')).decks).toHaveLength(1);
    link.send({ t: 'opt-out' });
    await expect.poll(async () => (await callJson(svc.port, 'list_open_decks')).decks.length, { timeout: 5000 }).toBe(0);
    const res = await callJson(svc.port, 'set_title', { deck: 'open:off-open', title: 'While off' });
    expect(res.error?.code).toBe('deck_not_found');
    expect(link.frames.filter((f) => f.t === 'deck-write' || f.t === 'deck-read' || f.t === 'grant-request')).toHaveLength(0);
    expect(state.deckText).not.toContain('While off');
    stop();
    link.close();
  }, 25_000);

  it('t-bspcjy pin: a tab cannot save a file outside the workspace that open_deck did not open', async () => {
    const home = await makeHome();
    const port = await freePort();
    const svc = await startService(home, port);
    const link = await connectLink(svc.port, await tokenOf(home));
    const outsideDir = await mkdtemp(path.join(tmpdir(), 'origami-outside-'));
    homes.push(outsideDir);
    const outside = path.join(outsideDir, 'never-opened.origami.html');
    await writeFile(outside, 'ORIGINAL', 'utf8');
    await openSession(link, { sessionId: 'fw-out', path: outside, manifestId: 'd-fw-out', title: 'Outside' });
    await callJson(svc.port, 'list_open_decks'); // the session is registered once the service answers
    link.send({ t: 'file-write', id: 7, sessionId: 'fw-out', path: outside, text: 'OVERWRITTEN' });
    const reply = await link.waitFrame((f) => f.t === 'reply' && f.id === 7);
    expect(reply.ok).toBe(false);
    expect(String(reply.error)).toMatch(/outside the served folder/);
    expect(await readFile(outside, 'utf8')).toBe('ORIGINAL');
    // a path that is not the session's own deck is refused too, inside the workspace or not
    const created = await callJson(svc.port, 'create_deck', { title: 'Other', open: false });
    link.send({ t: 'file-write', id: 8, sessionId: 'fw-out', path: String(created.created), text: 'X' });
    const reply2 = await link.waitFrame((f) => f.t === 'reply' && f.id === 8);
    expect(reply2.ok).toBe(false);
    expect(String(reply2.error)).toMatch(/not this session's deck/);
    link.close();
  }, 25_000);

  it('t-h7bd93: a tab learns that a deck was made here, for its path and its bytes and for nothing else', async () => {
    const home = await makeHome();
    const port = await freePort();
    const svc = await startService(home, port, { ORIGAMI_MADE_HERE: '' });
    const link = await connectLink(svc.port, await tokenOf(home));
    const deck = String((await callJson(svc.port, 'create_deck', { title: 'Made', open: false })).created);
    const text = await readFile(deck, 'utf8');
    const sha = (t: string): string => createHash('sha256').update(t, 'utf8').digest('hex');
    const copy = path.join(path.dirname(deck), 'copy.origami.html');
    await copyFile(deck, copy);
    await openSession(link, { sessionId: 'made', path: deck, manifestId: 'd-made', title: 'Made' });
    let id = 100;
    const ask = async (q: Record<string, unknown>): Promise<unknown> => {
      const n = id++;
      link.send({ t: 'made-here', id: n, sessionId: 'made', ...q });
      return (await link.waitFrame((f) => f.t === 'reply' && f.id === n)).made;
    };
    const name = path.basename(deck);
    // the path as a file:// URL gives it
    expect(await ask({ path: deck.replace(/\\/g, '/'), name, sha256: sha(text) })).toBe(true);
    expect(await ask({ name, sha256: sha(text) }), 'a picked file: no path').toBe(true);
    expect(await ask({ path: copy, name: path.basename(copy), sha256: sha(text) }), 'a copy').toBe(false);
    expect(await ask({ path: deck, name, sha256: sha(`${text} `) }), 'other bytes').toBe(false);
    expect(await ask({}), 'an empty question').toBe(false);
    // the tab's save through the service keeps the deck proven, with the new bytes only
    link.send({ t: 'file-write', id: 9, sessionId: 'made', path: deck, text: `${text}\n` });
    expect((await link.waitFrame((f) => f.t === 'reply' && f.id === 9)).ok).toBe(true);
    expect(await ask({ path: deck, name, sha256: sha(`${text}\n`) })).toBe(true);
    expect(await ask({ path: deck, name, sha256: sha(text) })).toBe(false);
    link.close();
  }, 25_000);

  it('M8: pushing proposal-changed when a propose tool runs, and not for a read', async () => {
    const home = await makeHome();
    const port = await freePort();
    const svc = await startService(home, port);
    const link = await connectLink(svc.port, await tokenOf(home));
    await link.waitFrame((f) => f.t === 'hello-reply');

    const made = await callJson(svc.port, 'create_deck', { title: 'Proposal nudge', open: false });
    const deck = String(made.created);
    const proposed = await callJson(svc.port, 'propose_add', { deck, html: '<h2>Staged</h2>', title: 'add one' });
    expect(typeof proposed.proposalId).toBe('string');
    await link.waitFrame((f) => f.t === 'proposal-changed');

    await callJson(svc.port, 'list_chunks', { deck });
    await new Promise((r) => setTimeout(r, 600));
    expect(link.frames.filter((f) => f.t === 'proposal-changed')).toHaveLength(1);

    await callJson(svc.port, 'reject_proposal', { deck, proposalId: proposed.proposalId });
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && link.frames.filter((f) => f.t === 'proposal-changed').length < 2) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(link.frames.filter((f) => f.t === 'proposal-changed')).toHaveLength(2);
    link.close();
  }, 25_000);
});
