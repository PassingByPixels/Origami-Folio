// End-to-end check of the BUILT exe (t-cd5nec): add_asset of a 4000px JPEG through the exe's
// own MCP port must be downscaled to <=1920 and re-encoded by the sharp copy the exe carries.
// Runs a COPY of dist/OrigamiLive.exe from a temp folder, as Chrome would (native-message
// frames on stdin/stdout), with USERPROFILE/LOCALAPPDATA in that folder and the MCP port on an
// ephemeral port, so an installed helper (port 8765, ~/.origami/live.json) is never touched.
// Two launches: the first unpacks sharp, the second must reuse the unpacked copy.
// Run: npm -w origami-serve run build:exe && npm -w origami-serve run test:exe
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import sharp from 'sharp';

const exeSrc = fileURLToPath(new URL('../dist/OrigamiLive.exe', import.meta.url));
assert.ok(existsSync(exeSrc), 'build the exe first: npm -w origami-serve run build:exe');
const tmp = mkdtempSync(path.join(tmpdir(), 'origami-exe-sharp-'));
const exe = path.join(tmp, 'OrigamiLive-test.exe');
copyFileSync(exeSrc, exe);
// A SELF-CONSISTENT throwaway Windows profile. t-emz3ha added a headless browser to the
// helper; Chrome hangs before it answers CDP when USERPROFILE and LOCALAPPDATA disagree (a
// redirected USERPROFILE with the real LOCALAPPDATA). The isolation is unchanged: everything
// the helper and the browser write stays under tmp/home.
const home = path.join(tmp, 'home');
const localDir = path.join(home, 'AppData', 'Local');
const roamingDir = path.join(home, 'AppData', 'Roaming');
for (const d of [localDir, roamingDir]) mkdirSync(d, { recursive: true });
// The packaged helper asks api.github.com for a newer release at start. This test must not need the
// network, so the throwaway home carries config.json with the check off (src/workspace.ts).
const liveHome = path.join(home, '.origami', 'live');
mkdirSync(liveHome, { recursive: true });
writeFileSync(path.join(liveHome, 'config.json'), JSON.stringify({ workspace: path.join(home, 'Documents', 'Origami Folio'), updateCheck: false }));

function launch() {
  const child = spawn(exe, ['chrome-extension://testextensionid/'], {
    env: { ...process.env, USERPROFILE: home, LOCALAPPDATA: localDir, APPDATA: roamingDir, ORIGAMI_LIVE_PORT: '0' },
    cwd: tmp, // never a folder with node_modules above it: the exe must not find a dev sharp
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  let acc = Buffer.alloc(0);
  const waiting = [];
  const replies = [];
  child.stdout.on('data', (chunk) => {
    acc = Buffer.concat([acc, chunk]);
    while (acc.length >= 4 && acc.length >= 4 + acc.readUInt32LE(0)) {
      const len = acc.readUInt32LE(0);
      const msg = JSON.parse(acc.subarray(4, 4 + len).toString('utf8'));
      acc = acc.subarray(4 + len);
      if (msg.type === 'relay-update' || msg.type === 'relay-open') continue; // host pushes, not replies
      const w = waiting.shift();
      w ? w(msg) : replies.push(msg);
    }
  });
  const send = (msg) => {
    const body = Buffer.from(JSON.stringify(msg), 'utf8');
    const head = Buffer.alloc(4);
    head.writeUInt32LE(body.length);
    child.stdin.write(Buffer.concat([head, body]));
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`no reply to ${msg.cmd}`)), 20000);
      const done = (m) => (clearTimeout(t), resolve(m));
      replies.length ? done(replies.shift()) : waiting.push(done);
    });
  };
  return { child, send };
}

async function callJson(url, name, args) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': name },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args, _meta: { 'io.modelcontextprotocol/client': { name: 'exe-e2e', version: '0.0.0' } } },
    }),
  });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  return { isError: body.result.isError === true, data: JSON.parse(body.result.content[0].text), content: body.result.content };
}

/** Every tool the packaged helper lists on /mcp/all (the route that carries every toolset). */
async function listTools(url) {
  const res = await fetch(`${url}/all`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/list' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: { 'io.modelcontextprotocol/client': { name: 'exe-e2e', version: '0.0.0' } } } }),
  });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  return body.result.tools.map((t) => t.name);
}

// Agent tools that 0.3.2 added to the helper (t-rok0uh): a helper built from older code lacks them.
const NEW_TOOLS = ['read_fold_html', 'replace_in_fold', 'record_build', 'board_comments_list', 'board_comment_add', 'board_comment_reply', 'board_comment_resolve', 'ledger_format'];

// A 4000x3000 photo-like JPEG (noise defeats any trivial size win).
const src = await sharp(Buffer.alloc(400 * 300 * 3).map(() => Math.floor(Math.random() * 256)), { raw: { width: 400, height: 300, channels: 3 } })
  .resize(4000, 3000, { kernel: 'nearest' })
  .jpeg({ quality: 95 })
  .toBuffer();

async function round(label) {
  const { child, send } = launch();
  let port = 0;
  try {
    // the new launcher answers `ensure` with the service port + token and exits; `arm` is the
    // retired command that now only tells an old extension to update.
    const ensure = await send({ cmd: 'ensure' });
    assert.equal(ensure.ok, true, JSON.stringify(ensure));
    port = ensure.port;
    const url = `http://127.0.0.1:${port}/mcp`;
    console.log(`${label}: service on ${url} (helper ${ensure.version})`);
    const names = await listTools(url);
    const missing = NEW_TOOLS.filter((n) => !names.includes(n));
    assert.deepEqual(missing, [], `the exe lacks tools: ${missing}`);
    console.log(`${label}: tools/list carries ${names.length} tools, including the ${NEW_TOOLS.length} added in 0.3.2`);
    const deck = (await callJson(url, 'create_deck', { title: 'Exe sharp' })).data.created;
    // t-emz3ha: the packaged helper must MEASURE and RENDER with no Playwright in it. The CDP
    // renderer uses the installed Chrome or Edge, so the report is real inside the exe too.
    const saved = await callJson(url, 'save_deck', { deck });
    assert.equal(saved.isError, false, JSON.stringify(saved.data));
    const layout = saved.data.layout;
    assert.notEqual(layout.status, 'unavailable', `layout report unavailable in the exe: ${layout.reason ?? ''}`);
    assert.equal(layout.status, 'measured');
    const foldId = layout.folds[0].foldId;
    const shot = await callJson(url, 'render_fold', { deck, chunkId: foldId });
    assert.equal(shot.isError, false, JSON.stringify(shot.data));
    // t-4kj0wj: the picture is cropped to the fold's box and is a JPEG by default, so the width is
    // the fold's width inside the 1280 px window, not the window's.
    assert.ok(shot.data.width > 1000 && shot.data.width <= 1280, `render_fold width ${shot.data.width}`);
    assert.ok(shot.content.some((c) => c.type === 'image' && c.mimeType === 'image/jpeg'), 'render_fold returned no JPEG image');
    console.log(`${label}: save_deck measured ${layout.folds.length} fold(s) in the exe; render_fold ${shot.data.width}x${shot.data.height} ${shot.data.bytes} B`);
    const t0 = Date.now();
    const added = await callJson(url, 'add_asset', { deck, dataBase64: src.toString('base64'), mime: 'image/jpeg', name: 'photo' });
    const ms = Date.now() - t0;
    assert.equal(added.isError, false, JSON.stringify(added.data));
    const html = readFileSync(deck, 'utf8');
    const m = html.match(/data:(image\/jpeg);base64,([A-Za-z0-9+/=]+)/);
    assert.ok(m, 'no JPEG data: URL asset in the deck'); // the blank deck already carries SVG art
    const stored = Buffer.from(m[2], 'base64');
    const meta = await sharp(stored).metadata();
    assert.equal(m[1], 'image/jpeg');
    assert.equal(meta.format, 'jpeg');
    assert.ok(meta.width <= 1920 && meta.height <= 1080, `stored ${meta.width}x${meta.height}`);
    assert.ok(stored.length < src.length, 're-encoded bytes must be smaller than the 4000px source');
    console.log(`${label}: add_asset ${ms} ms, source 4000x3000 ${src.length} B -> stored ${meta.width}x${meta.height} ${meta.format} ${stored.length} B`);
  } finally {
    child.kill();
    // the service is detached: stop it and wait for the PROCESS to go (its sharp DLLs lock the
    // temp folder), so the next round starts fresh and the final rmSync succeeds
    if (port) {
      const pid = await fetch(`http://127.0.0.1:${port}/health`)
        .then((r) => r.json())
        .then((h) => h.pid, () => null);
      await fetch(`http://127.0.0.1:${port}/stop`, { method: 'POST' }).catch(() => {});
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const alive = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok, () => false);
        let pidAlive = false;
        if (pid) {
          try {
            process.kill(pid, 0);
            pidAlive = true;
          } catch {
            pidAlive = false;
          }
        }
        if (!alive && !pidAlive) break;
        await new Promise((r) => setTimeout(r, 50));
      }
    }
  }
}

try {
  await round('launch 1');
  const unpacked = readdirSync(path.join(localDir, 'OrigamiLive'));
  assert.equal(unpacked.length, 1, `one unpacked sharp folder, got ${unpacked}`);
  const marker = path.join(localDir, 'OrigamiLive', unpacked[0], '.complete');
  const firstMtime = statSync(marker).mtimeMs;
  console.log(`unpacked to %LOCALAPPDATA%\\OrigamiLive\\${unpacked[0]}`);
  await round('launch 2');
  assert.equal(statSync(marker).mtimeMs, firstMtime, 'second launch must reuse the unpacked copy');
  assert.deepEqual(readdirSync(path.join(localDir, 'OrigamiLive')), unpacked, 'no extra folders');
  console.log('PASS exe-sharp e2e');
} finally {
  await new Promise((r) => setTimeout(r, 500)); // let the killed exe release its file locks
  rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
}
