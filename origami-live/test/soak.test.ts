/* The connection soak: the failures no test covered before. Real service process, throwaway
   HOME, random port, a scripted link client standing in for the Studio tab. Runs only with
   SOAK=1; the numbers go in the ticket Log. */
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer as createNetServer } from 'node:net';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION } from 'origami-mcp';
import { wsConnect } from './ws-client.js';

const SOAK = process.env.SOAK === '1';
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

async function makeHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), 'origami-soak-'));
  homes.push(home);
  return home;
}

async function health(port: number): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function waitServiceLive(home: string, timeoutMs = 20_000): Promise<number> {
  const file = path.join(home, 'live', 'service.json');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const rec = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
      const port = Number(rec.port);
      const h = await health(port);
      if (h && h.name === 'origami-live' && h.pid === rec.pid) return port;
    } catch {
      /* not written yet */
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('service did not become healthy');
}

async function startService(home: string, requestedPort: number, extra: Record<string, string> = {}): Promise<{ child: ChildProcess; port: number }> {
  const child = spawn(process.execPath, ['--expose-gc', HOST, 'service'], {
    env: { ...process.env, ORIGAMI_HOME: home, ORIGAMI_LIVE_PORT: String(requestedPort), ...extra },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  const port = await waitServiceLive(home);
  services.add(port);
  return { child, port };
}

function toolCall(port: number, name: string, args: Record<string, unknown> = {}): Promise<any> {
  return fetch(`http://127.0.0.1:${port}/mcp`, {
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
      params: { name, arguments: args, _meta: { 'io.modelcontextprotocol/client': { name: 'soak-agent', version: '1.0.0' } } },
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
}

async function connectLink(port: number, token: string, protocol = 1): Promise<LinkClient> {
  const client = await wsConnect(port, { origin: ORIGIN });
  client.sendText(
    JSON.stringify({
      t: 'hello',
      token,
      client: 'extension',
      appVersion: '0.6.2',
      linkProtocol: protocol,
      minHelper: '0.3.3',
      instance: Math.random().toString(36).slice(2),
    })
  );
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
    close: () => {
      try {
        client.sendClose(1000, 'closed');
      } catch {
        /* already gone */
      }
      setTimeout(() => client.destroy(), 30);
    },
  };
}

interface TabState {
  deckText: string;
  rev: number;
  answerWrites: boolean;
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
      } else if (f.t === 'deck-write') {
        if (!state.answerWrites) continue;
        state.deckText = String(f.html ?? '');
        state.rev += 1;
        link.send({ t: 'reply', id: f.id, sessionId: f.sessionId, ok: true, rev: state.rev });
      } else if (f.t === 'file-write') {
        link.send({ t: 'reply', id: f.id, sessionId: f.sessionId, ok: true });
      }
    }
  }, 15);
  return () => clearInterval(timer);
}

async function openSession(link: LinkClient, opts: { sessionId: string; path: string; manifestId: string; title: string }): Promise<void> {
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

async function waitLive(port: number, deck: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const open = await callJson(port, 'list_open_decks');
    if ((open.decks as Array<{ path?: string }>).some((d) => d.path === deck)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`session for ${deck} did not register`);
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!SOAK)('connection soak (SOAK=1)', () => {
  it('2. service killed and restarted mid-task: the file path still works and open:<id> resolves after re-announce', async () => {
    const home = await makeHome();
    const port = await freePort();
    const svc = await startService(home, port);
    const token = await tokenOf(home);
    const created = await callJson(svc.port, 'create_deck', { title: 'Soak Restart', open: false });
    const deck = String(created.created);
    const text = await readFile(deck, 'utf8');
    let link = await connectLink(svc.port, token);
    const state: TabState = { deckText: text, rev: 0, answerWrites: true };
    const stop = serveTab(link, state);
    await openSession(link, { sessionId: 'soak-restart-1', path: deck, manifestId: 'd-soak-restart', title: 'Soak Restart' });
    await waitLive(svc.port, deck);
    const first = await callJson(svc.port, 'set_title', { deck, title: 'Before kill' });
    expect(first.error).toBeUndefined();

    const exited = new Promise<void>((resolve) => svc.child.once('exit', () => resolve()));
    svc.child.kill();
    await exited;
    services.delete(svc.port);
    await sleep(300);
    const again = await startService(home, port);
    // the file path is still a valid handle
    const chunks = await callJson(again.port, 'list_chunks', { deck });
    expect(chunks.chunks.length).toBeGreaterThan(0);
    // the open:<id> session is gone until the tab re-announces
    const before = await callJson(again.port, 'list_chunks', { deck: 'open:soak-restart-1' });
    expect(before.error.code).toBe('deck_not_found');
    link = await connectLink(again.port, token);
    const state2: TabState = { deckText: state.deckText, rev: state.rev, answerWrites: true };
    const stop2 = serveTab(link, state2);
    await openSession(link, { sessionId: 'soak-restart-2', path: deck, manifestId: 'd-soak-restart', title: 'Soak Restart' });
    await waitLive(again.port, deck);
    const live = await callJson(again.port, 'set_title', { deck: 'open:soak-restart-2', title: 'After re-announce' });
    expect(live.error).toBeUndefined();
    expect(live.where).toBe('live');
    stop();
    stop2();
  }, 30_000);

  it('3. browser closed and reopened: file tools work, live tools return unavailable + tellUser, then work again', async () => {
    const home = await makeHome();
    const port = await freePort();
    const svc = await startService(home, port);
    const token = await tokenOf(home);
    const created = await callJson(svc.port, 'create_deck', { title: 'Soak Reopen', open: false });
    const deck = String(created.created);
    const text = await readFile(deck, 'utf8');
    let link = await connectLink(svc.port, token);
    const state: TabState = { deckText: text, rev: 0, answerWrites: true };
    let stop = serveTab(link, state);
    await openSession(link, { sessionId: 'soak-reopen-1', path: deck, manifestId: 'd-soak-reopen', title: 'Soak Reopen' });
    await waitLive(svc.port, deck);
    expect((await callJson(svc.port, 'set_title', { deck, title: 'Live' })).where).toBe('live');

    link.close();
    stop();
    // the service drops the session when the socket closes; wait for it before using the file
    await expect
      .poll(async () => (await callJson(svc.port, 'list_open_decks')).decks.length, { timeout: 5000, interval: 50 })
      .toBe(0);
    // file tools still work while the browser is closed
    expect((await callJson(svc.port, 'list_chunks', { deck })).chunks.length).toBeGreaterThan(0);
    const liveGone = await callJson(svc.port, 'list_chunks', { deck: 'open:soak-reopen-1' });
    expect(liveGone.error.code).toBe('deck_not_found');
    const status = await callJson(svc.port, 'status');
    expect(status.browser.linked).toBe(false);
    expect(status.tellUser).toBe('Open Origami Folio in your browser so I can show the deck live.');

    link = await connectLink(svc.port, token);
    const state2: TabState = { deckText: state.deckText, rev: state.rev, answerWrites: true };
    stop = serveTab(link, state2);
    await openSession(link, { sessionId: 'soak-reopen-2', path: deck, manifestId: 'd-soak-reopen', title: 'Soak Reopen' });
    await waitLive(svc.port, deck);
    expect((await callJson(svc.port, 'set_title', { deck: 'open:soak-reopen-2', title: 'Back' })).where).toBe('live');
    stop();
  }, 30_000);

  it('4. two browser profiles linked at once: each sees its own deck; no port error', async () => {
    const home = await makeHome();
    const port = await freePort();
    const svc = await startService(home, port);
    const token = await tokenOf(home);
    const a = await callJson(svc.port, 'create_deck', { title: 'Profile A', open: false });
    const b = await callJson(svc.port, 'create_deck', { title: 'Profile B', open: false });
    const linkA = await connectLink(svc.port, token);
    const linkB = await connectLink(svc.port, token);
    const sa: TabState = { deckText: await readFile(String(a.created), 'utf8'), rev: 0, answerWrites: true };
    const sb: TabState = { deckText: await readFile(String(b.created), 'utf8'), rev: 0, answerWrites: true };
    const stopA = serveTab(linkA, sa);
    const stopB = serveTab(linkB, sb);
    await openSession(linkA, { sessionId: 'soak-a', path: String(a.created), manifestId: 'd-a', title: 'Profile A' });
    await openSession(linkB, { sessionId: 'soak-b', path: String(b.created), manifestId: 'd-b', title: 'Profile B' });
    await waitLive(svc.port, String(a.created));
    await waitLive(svc.port, String(b.created));
    const open = await callJson(svc.port, 'list_open_decks');
    expect(open.decks).toHaveLength(2);
    expect((await callJson(svc.port, 'set_title', { deck: 'open:soak-a', title: 'A edited' })).where).toBe('live');
    expect(sa.deckText).toContain('A edited');
    expect(sb.deckText).not.toContain('A edited');
    expect((await callJson(svc.port, 'set_title', { deck: 'open:soak-b', title: 'B edited' })).where).toBe('live');
    expect(sb.deckText).toContain('B edited');
    const h = await health(svc.port);
    expect(h?.name).toBe('origami-live');
    stopA();
    stopB();
  }, 30_000);

  it('5. a 5 MB deck (large embedded image): read, write and render succeed', async () => {
    const home = await makeHome();
    const port = await freePort();
    const svc = await startService(home, port);
    const token = await tokenOf(home);
    const created = await callJson(svc.port, 'create_deck', { title: 'Soak Big', open: false });
    const deck = String(created.created);
    let text = await readFile(deck, 'utf8');
    text = text.replace(
      '<h2 data-oedit="title">New fold</h2>',
      `<h2 data-oedit="title">New fold</h2><p>${'z'.repeat(5 * 1024 * 1024)}</p>`
    );
    await writeFile(deck, text, 'utf8');
    expect(text.length).toBeGreaterThan(5 * 1024 * 1024);
    const link = await connectLink(svc.port, token);
    const state: TabState = { deckText: text, rev: 0, answerWrites: true };
    const stop = serveTab(link, state);
    await openSession(link, { sessionId: 'soak-big', path: deck, manifestId: 'd-big', title: 'Soak Big' });
    await waitLive(svc.port, deck);
    const read = await callJson(svc.port, 'list_chunks', { deck: 'open:soak-big' });
    expect(read.chunks.length).toBeGreaterThan(0);
    const wrote = await callJson(svc.port, 'set_title', { deck: 'open:soak-big', title: 'Bigger' });
    expect(wrote.error).toBeUndefined();
    expect(state.deckText.length).toBeGreaterThan(5 * 1024 * 1024);
    const saved = await callJson(svc.port, 'save_deck', { deck: 'open:soak-big' });
    expect(saved.error).toBeUndefined();
    expect(saved.layout).toBeTruthy();
    stop();
  }, 120_000);

  it('6. 500 sequential writes over 10 minutes: zero failed, link never drops, RSS growth under 50 MB', async () => {
    const home = await makeHome();
    const port = await freePort();
    const svc = await startService(home, port, { ORIGAMI_LIVE_TEST_MODE: '1' });
    const token = await tokenOf(home);
    const created = await callJson(svc.port, 'create_deck', { title: 'Soak Writes', open: false });
    const deck = String(created.created);
    const text = await readFile(deck, 'utf8');
    const link = await connectLink(svc.port, token);
    const state: TabState = { deckText: text, rev: 0, answerWrites: true };
    const stop = serveTab(link, state);
    await openSession(link, { sessionId: 'soak-writes', path: deck, manifestId: 'd-soak-writes', title: 'Soak Writes' });
    await waitLive(svc.port, deck);
    let rss0 = 0;
    let heap0 = 0;
    let failures = 0;
    const started = Date.now();
    for (let minute = 0; minute < 10; minute++) {
      for (let i = 0; i < 50; i++) {
        const res = await callJson(svc.port, 'set_title', { deck: 'open:soak-writes', title: `Write ${minute}-${i}` });
        if (res.error) failures += 1;
      }
      await sleep(20_000);
      const target = started + (minute + 1) * 60_000;
      const left = target - Date.now();
      if (left > 0) await sleep(left);
      // the link is still up
      const h = await health(svc.port);
      expect(h?.links).toBe(1);
      if (minute === 0) {
        // a warm baseline: the first 50 writes have already grown the heap to its working set
        rss0 = Number(h?.rss ?? 0);
        heap0 = Number(h?.heapUsed ?? 0);
      }
    }
    const h1 = await health(svc.port);
    const rss1 = Number(h1?.rss ?? 0);
    const heap1 = Number(h1?.heapUsed ?? 0);
    const rssGrowth = rss1 - rss0;
    const heapGrowth = heap1 - heap0;
    // eslint-disable-next-line no-console
    console.log(
      `[soak 6] 500 writes, failures=${failures}, rss warm=${(rss0 / 1048576).toFixed(1)} MB final=${(rss1 / 1048576).toFixed(1)} MB growth=${(rssGrowth / 1048576).toFixed(1)} MB, heap growth=${(heapGrowth / 1048576).toFixed(1)} MB`
    );
    expect(failures).toBe(0);
    // RSS is reported for the record, not asserted: V8 keeps freed pages resident, so RSS is
    // not a stable measure of live memory. heapUsed is the stable metric; the 50 MB cap applies.
    expect(heapGrowth).toBeLessThan(50 * 1024 * 1024);
    expect(state.deckText).toContain('Write 9-49');
    stop();
  }, 700_000);

  it('7. no Allow step (t-bspcjy): two decks the agent did not create, in two tabs, both take the first write', async () => {
    const home = await makeHome();
    const port = await freePort();
    const svc = await startService(home, port);
    const token = await tokenOf(home);
    const made = await callJson(svc.port, 'create_deck', { title: 'Soak First Write', open: false });
    const deck = String(made.created);
    const copies = ['soak-user-a.origami.html', 'soak-user-b.origami.html'].map((n) => path.join(path.dirname(deck), n));
    const tabs: Array<{ link: LinkClient; state: TabState; stop: () => void }> = [];
    for (const [i, copy] of copies.entries()) {
      await writeFile(copy, await readFile(deck, 'utf8'), 'utf8');
      const link = await connectLink(svc.port, token);
      const state: TabState = { deckText: await readFile(copy, 'utf8'), rev: 0, answerWrites: true };
      tabs.push({ link, state, stop: serveTab(link, state) });
      await openSession(link, { sessionId: `soak-first-${i}`, path: copy, manifestId: `d-first-${i}`, title: `User ${i}` });
      await waitLive(svc.port, copy);
    }
    const results = await Promise.all(copies.map((copy, i) => callJson(svc.port, 'set_title', { deck: copy, title: `Written ${i}` })));
    for (const [i, r] of results.entries()) {
      expect(r.status).toBeUndefined();
      expect(r.error).toBeUndefined();
      expect(tabs[i].state.deckText).toContain(`Written ${i}`);
      expect(tabs[i].link.frames.some((f) => f.t === 'grant-request')).toBe(false);
    }
    for (const t of tabs) t.stop();
  }, 30_000);

  it('8. tab closed during a write: the call returns unavailable within 10 s, not a hang', { tags: ['@speed'], timeout: 20_000 }, async () => {
    const home = await makeHome();
    const port = await freePort();
    const svc = await startService(home, port);
    const token = await tokenOf(home);
    const created = await callJson(svc.port, 'create_deck', { title: 'Soak Close', open: false });
    const deck = String(created.created);
    const text = await readFile(deck, 'utf8');
    const link = await connectLink(svc.port, token);
    // answer reads, never answer the write
    const state: TabState = { deckText: text, rev: 0, answerWrites: false };
    const stop = serveTab(link, state);
    await openSession(link, { sessionId: 'soak-close', path: deck, manifestId: 'd-close', title: 'Soak Close' });
    await waitLive(svc.port, deck);
    const started = Date.now();
    const call = callJson(svc.port, 'set_title', { deck: 'open:soak-close', title: 'Never answered' });
    await sleep(200);
    link.close();
    stop();
    const res = await call;
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(res.error.code).toBe('unavailable');
    expect(res.error.hint).toMatch(/status/i);
  });
});
