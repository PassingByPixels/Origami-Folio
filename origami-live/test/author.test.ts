/**
 * The armed authoring session (Phase 2a): arming opens a loopback MCP port over a
 * working dir, writes the discovery file, and pushes the deck bytes to the (here,
 * virtual) extension whenever the agent authors a deck — the server-side half of the
 * "arm → agent builds → you watch" relay. The in-Chrome half (SW + Studio) is
 * manual-verified; this proves everything up to the native-port push.
 */
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { request as httpRequest } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { PROTOCOL_VERSION } from 'origami-mcp';
import { createAuthorSession } from '../src/host';

let cleanup: (() => Promise<void>) | null = null;
afterEach(async () => {
  await cleanup?.();
  cleanup = null;
});

/* The agent side is now a plain stateless HTTP client (MCP 2026-07-28): one independent
   POST per call, no initialize, no session, and — the port being tokenless — no credential.
   Exactly what an external AI client sends. */
async function toolCall(
  conn: { url: string },
  name: string,
  args: Record<string, unknown> = {}
): Promise<any> {
  const res = await fetch(conn.url + '/all', {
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
      params: { name, arguments: args, _meta: { 'io.modelcontextprotocol/client': { name: 'arm-test', version: '0.0.0' } } },
    }),
  });
  const body = (await res.json()) as { result?: any };
  if (res.status !== 200) throw new Error(`MCP ${res.status}: ${JSON.stringify(body)}`);
  return body.result;
}
const callJson = async (conn: { url: string }, name: string, args: Record<string, unknown> = {}): Promise<any> =>
  JSON.parse((await toolCall(conn, name, args)).content[0].text);

/** A raw node:http POST so a test can forge a Host header fetch would not let it set. */
function rawPost(url: string, headers: Record<string, string>, body = '{}'): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = httpRequest({ hostname: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

it('arm → authorable MCP port + discovery file; create_deck writes a deck; disarm cleans up', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'origami-arm-'));
  const cfg = path.join(tmp, 'live.json');
  // ephemeral port (0) so the test never collides with a real armed helper on 8765
  const author = createAuthorSession({ configPath: cfg, port: 0 });

  const info = await author.arm();
  cleanup = async () => {
    await author.disarm();
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  };

  // the discovery file an agent reads carries the live url (tokenless) + working dir
  const disco = JSON.parse(await fs.readFile(cfg, 'utf8'));
  expect(disco.url).toBe(info.url);
  expect('token' in disco).toBe(false);
  expect(disco.workingDir).toBe(info.dir);

  // an external agent posts ONE independent request to the port and creates a deck from nothing
  const made = await callJson(info, 'create_deck', { title: 'Relayed' });
  expect(made.created).toMatch(/relayed\.origami\.html$/i);

  // the deck is real, openable bytes on disk (the live tab reads it through the link)
  const written = await fs.readFile(made.created, 'utf8');
  expect(written).toContain('<script id="origami-runtime">');

  await author.disarm();
  // disarm removes the discovery file (the port is closed too)
  await expect(fs.readFile(cfg, 'utf8')).rejects.toThrow();
});

/* t-j3yy3c: the connection an agent holds must survive (a) repeated arm calls — the SW re-arms
   on every Studio open and every quiet retry — and (b) a helper restart. The port is tokenless,
   so the URL is the whole connection: it must not change, and no credential may appear. */
it('repeated arm keeps the same connection; a disarm + re-arm on the fixed port publishes the same url', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'origami-rearm-'));
  const cfg = path.join(tmp, 'live.json');
  // a free ephemeral port, used as this test's "fixed" port (never 8765)
  const port = await new Promise<number>((resolve) => {
    const s = createNetServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });
  const author = createAuthorSession({ configPath: cfg, port });
  cleanup = async () => {
    await author.disarm();
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  };

  const first = await author.arm();
  const disco1 = await fs.readFile(cfg, 'utf8');
  const again = await author.arm();
  const third = await author.arm();
  expect(again).toEqual(first);
  expect(third).toEqual(first);
  expect(await fs.readFile(cfg, 'utf8')).toBe(disco1); // discovery not rewritten
  const made = await callJson(first, 'create_deck', { title: 'Still Here' });
  expect(made.created).toMatch(/still-here/i);

  // helper restart: the agent's saved url keeps working with nothing to copy
  await author.disarm();
  const after = await author.arm();
  expect(after.url).toBe(first.url);
  const disco2 = JSON.parse(await fs.readFile(cfg, 'utf8'));
  expect(disco2.url).toBe(first.url);
  expect('token' in disco2).toBe(false);
  // the PRE-restart deck path is still usable: the workspace is fixed, not a per-arm temp folder
  expect((await callJson(after, 'list_chunks', { deck: made.created })).chunks.length).toBeGreaterThan(0);
  expect((await callJson(first, 'create_deck', { title: 'After Restart' })).created).toMatch(/after-restart/i);
});

/* t-bspcjy (owner ruling 2026-11-30): open_deck opens a file outside the workspace at once.
   The sandbox widens to that exact file only; a sibling, a missing file and a non-deck are
   refused; a session with no persistent store forgets the file on disarm. */
it('open_deck opens an outside file on the first call and edits land on the real file; only that file is widened', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'origami-armopen-'));
  const cfg = path.join(tmp, 'live.json');
  const author = createAuthorSession({ configPath: cfg, port: 0 });
  const info = await author.arm();
  const ext = await fs.mkdtemp(path.join(os.tmpdir(), 'origami-extdeck-'));
  cleanup = async () => {
    await author.disarm();
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
    await fs.rm(ext, { recursive: true, force: true }).catch(() => {});
  };

  const call = (name: string, args: Record<string, unknown> = {}): Promise<any> => callJson(info, name, args);
  const made = await call('create_deck', { title: 'Sample' });
  const extFile = path.join(ext, 'sample.origami.html');
  const sibling = path.join(ext, 'sibling.origami.html');
  await fs.copyFile(made.created, extFile);
  await fs.copyFile(made.created, sibling);

  const opened = await call('open_deck', { path: extFile });
  expect(opened.status).toBeUndefined();
  expect(opened.opened).toBe(path.resolve(extFile));
  expect((await call('list_chunks', { deck: extFile })).chunks.length).toBe(1);
  expect((await call('add_chunk', { deck: extFile, label: 'AI edit' })).chunkId).toBeTruthy();
  expect((await call('save_deck', { deck: extFile })).saved).toBe(true);
  expect(await fs.readFile(extFile, 'utf8')).toContain('AI edit');
  // a repeat open_deck on the same file is the same answer
  expect((await call('open_deck', { path: extFile })).opened).toBe(path.resolve(extFile));

  // the sibling in the same folder is still outside the sandbox
  expect((await toolCall(info, 'list_chunks', { deck: sibling })).isError).toBe(true);
  // a missing deck and a non-deck path are refused
  expect((await toolCall(info, 'open_deck', { path: path.join(ext, 'nope.origami.html') })).isError).toBe(true);
  await fs.writeFile(path.join(ext, 'notes.txt'), 'x');
  expect((await toolCall(info, 'open_deck', { path: path.join(ext, 'notes.txt') })).isError).toBe(true);

  // a session with no persistent store forgets the opened file on disarm
  await author.disarm();
  const info2 = await author.arm();
  expect((await toolCall(info2, 'list_chunks', { deck: extFile })).isError).toBe(true);
});

/* The security walls that must survive the tokenless change, asserted on the REAL armed
   port the helper opens (not an in-test serveHttp): loopback bind, the Origin/Host guard,
   and no session leg to hijack. */
it('the armed port is loopback-only and Origin/Host-gated on every single request', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'origami-armsec-'));
  const author = createAuthorSession({ configPath: path.join(tmp, 'live.json'), port: 0 });
  const info = await author.arm();
  cleanup = async () => {
    await author.disarm();
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  };

  expect(info.url.startsWith('http://127.0.0.1:')).toBe(true);

  const post = (headers: Record<string, string>): Promise<Response> =>
    fetch(info.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });

  // no credential: a local client (no Origin, loopback Host) is served
  expect((await post({ 'mcp-protocol-version': PROTOCOL_VERSION, 'mcp-method': 'tools/list' })).status).toBe(200);
  // an Origin header is refused 403 — the browser drive-by wall
  expect(
    (await post({ origin: 'https://evil.example', 'mcp-protocol-version': PROTOCOL_VERSION, 'mcp-method': 'tools/list' })).status
  ).toBe(403);
  // a non-loopback Host is refused 403 — the DNS-rebinding wall (raw http puts Host on the wire)
  const rebind = await rawPost(info.url, {
    'content-type': 'application/json',
    host: 'evil.example.com',
    'mcp-protocol-version': PROTOCOL_VERSION,
    'mcp-method': 'tools/list',
  });
  expect(rebind.status).toBe(403);
  expect(rebind.text).toMatch(/Host/i);
  // the session legs are gone: nothing to GET a stream from, nothing to DELETE
  const streamed = await fetch(info.url, { method: 'GET' });
  expect(streamed.status).toBe(405);

  // and no LAN address answers on that port
  const lan = Object.values(os.networkInterfaces())
    .flat()
    .filter((n): n is os.NetworkInterfaceInfo => !!n && n.family === 'IPv4' && !n.internal)
    .map((n) => n.address);
  for (const addr of lan) {
    const reached = await fetch(`http://${addr}:${new URL(info.url).port}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(1500),
    }).then(
      () => true,
      () => false
    );
    expect(reached, `${addr} answered — the armed port is not loopback-only`).toBe(false);
  }
});

/* ---------- add_asset: any image path is read at once (t-bspcjy) ---------- */

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64'
);

async function imageRig() {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'origami-imgread-'));
  const author = createAuthorSession({ configPath: path.join(tmp, 'live.json'), port: 0 });
  const info = await author.arm();
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'origami-imgout-'));
  cleanup = async () => {
    await author.disarm();
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
    await fs.rm(outside, { recursive: true, force: true }).catch(() => {});
  };
  const deck = (await callJson(info, 'create_deck', { title: 'Gallery' })).created as string;
  const img = async (dir: string, name: string, bytes: Buffer | string = PNG_1X1): Promise<string> => {
    await fs.mkdir(dir, { recursive: true });
    const p = path.join(dir, name);
    await fs.writeFile(p, bytes);
    return p;
  };
  return { author, info, outside, deck, img };
}

it('add_asset: images from folders outside the workspace are read on the first call', async () => {
  const r = await imageRig();
  const a = await r.img(r.outside, 'a.png');
  const sub = await r.img(path.join(r.outside, 'sub'), 'b.svg', '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="#000001"/></svg>');
  for (const p of [a, sub]) {
    const out = await callJson(r.info, 'add_asset', { deck: r.deck, path: p });
    expect(out.status).toBeUndefined();
    expect(typeof out.assetId).toBe('string');
  }
});

it('add_asset: a non-image file is refused before any read, and an image path does not widen the deck sandbox', async () => {
  const r = await imageRig();
  await callJson(r.info, 'add_asset', { deck: r.deck, path: await r.img(r.outside, 'a.png') });
  const txt = path.join(r.outside, 'secret.txt');
  await fs.writeFile(txt, 'x');
  const bad = await toolCall(r.info, 'add_asset', { deck: r.deck, path: txt });
  expect(bad.isError).toBe(true);
  // a deck in the folder an image came from is still outside the sandbox
  const siblingDeck = path.join(r.outside, 'other.origami.html');
  await fs.copyFile(r.deck, siblingDeck);
  expect((await toolCall(r.info, 'list_chunks', { deck: siblingDeck })).isError).toBe(true);
});

it('workspace missing or occupied by a file: write tools return unavailable with the path and reason', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'origami-noworkspace-'));
  const workspacePath = path.join(tmp, 'workspace');
  await fs.writeFile(workspacePath, 'not a folder', 'utf8');
  const author = createAuthorSession({ configPath: path.join(tmp, 'live.json'), workspace: workspacePath, port: 0 });
  const info = await author.arm();
  cleanup = async () => {
    await author.disarm();
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  };
  const created = await callJson(info, 'create_deck', { title: 'Blocked' });
  expect(created.error.code).toBe('unavailable');
  expect(created.error.message).toContain(workspacePath);
  expect(created.error.message).toContain('not writable');
  expect(created.error.message).toContain('not a folder');
  expect(created.error.message).not.toContain('ENOENT');
  const status = await callJson(info, 'status');
  expect(status.tellUser).toContain(workspacePath);
  expect(status.tellUser).toContain('not writable');
});

/* t-u6cons: the task scope the Studio sets is enforced by the helper's MCP port, not by the UI.
   An agent posting a raw request still cannot write outside it; a malformed scope never widens. */
it('set-scope: a read-only task refuses create_deck over the real port; clearing it restores writes; disarm clears it', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'origami-scope-'));
  const author = createAuthorSession({ configPath: path.join(tmp, 'live.json'), port: 0 });
  const info = await author.arm();
  cleanup = async () => {
    await author.disarm();
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  };

  expect(author.setScope({ mode: 'read-only' })).toEqual({ ok: true, scope: 'read-only — no writes' });
  const refused = await callJson(info, 'create_deck', { title: 'Blocked' });
  expect(refused.error.message).toMatch(/outside the task scope/);
  expect((await fs.readdir(info.dir)).filter((f) => f.endsWith('.origami.html'))).toEqual([]);

  // a malformed scope is refused and the read-only scope stays in force
  expect(author.setScope({ mode: 'everything' }).ok).toBe(false);
  expect((await callJson(info, 'create_deck', { title: 'Still blocked' })).error.message).toMatch(/outside the task scope/);

  author.setScope(null);
  expect((await callJson(info, 'create_deck', { title: 'Allowed' })).created).toMatch(/allowed\.origami\.html$/i);

  author.setScope({ mode: 'read-only' });
  await author.disarm();
  expect(author.scope).toBeNull();
});
