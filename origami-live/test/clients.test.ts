/* One writer per client, against a fixture of that client's REAL file format.

   Every test runs in a temp HOME and a temp state directory: no real client config, no real
   ~/.origami. What is asserted is observable: the `origami` entry, the rest of the file's meaning,
   the `.bak`, idempotence and Undo. */
import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CLIENT_SPECS,
  addClient,
  clientSpec,
  parseJsonc,
  setupStatus,
  undoClient,
  type ClientContext,
  type ClientId,
} from '../src/clients.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(here, 'fixtures', 'clients');
const URL_MCP = 'http://127.0.0.1:8765/mcp';
const EXE = 'C:\\Users\\ana\\AppData\\Local\\Origami\\Live\\OrigamiLive.exe';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function home(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'origami-clients-'));
  dirs.push(dir);
  return dir;
}

function ctx(root: string): ClientContext {
  return {
    home: root,
    platform: 'win32',
    env: { APPDATA: path.join(root, 'AppData', 'Roaming'), HOME: root, USERPROFILE: root },
    exe: EXE,
    url: URL_MCP,
  };
}

const FIXTURE_FOR: Record<string, string> = {
  'claude-code': 'claude-code.json',
  'claude-desktop': 'claude-desktop.json',
  cursor: 'cursor.json',
  vscode: 'vscode.json',
  windsurf: 'windsurf.json',
  codex: 'codex.toml',
  opencode: 'opencode.jsonc',
  gemini: 'gemini.json',
};

/** Put the fixture at the client's own path inside the temp home. */
function seedFixture(root: string, id: ClientId): { file: string; text: string } {
  const spec = clientSpec(id)!;
  const file = spec.configPath(ctx(root));
  const text = readFileSync(path.join(FIXTURES, FIXTURE_FOR[id]), 'utf8');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text, 'utf8');
  return { file, text };
}

const EXPECTED_ENTRY: Record<string, (c: ClientContext) => Record<string, unknown>> = {
  'claude-code': (c) => ({ type: 'http', url: c.url }),
  'claude-desktop': (c) => ({ command: c.exe, args: ['mcp'] }),
  cursor: (c) => ({ url: c.url }),
  vscode: (c) => ({ type: 'http', url: c.url }),
  windsurf: (c) => ({ serverUrl: c.url }),
  opencode: (c) => ({ type: 'remote', url: c.url }),
  gemini: (c) => ({ httpUrl: c.url }),
};

const readJsonDoc = (id: ClientId, text: string): Record<string, unknown> =>
  id === 'opencode' ? parseJsonc(text) : (JSON.parse(text) as Record<string, unknown>);

const entryIn = (id: ClientId, text: string): unknown => {
  const doc = readJsonDoc(id, text);
  return id === 'opencode'
    ? (doc.mcp as Record<string, unknown>).servers
    : (doc.mcpServers as Record<string, unknown>);
};

describe('client specs', () => {
  it('covers every client the ticket names, and each names its documentation', () => {
    const ids = CLIENT_SPECS.map((s) => s.id);
    for (const id of ['claude-code', 'claude-desktop', 'cursor', 'vscode', 'windsurf', 'codex', 'opencode', 'gemini']) {
      expect(ids).toContain(id);
    }
    for (const spec of CLIENT_SPECS) expect(spec.doc).toMatch(/^https:\/\//);
  });
});

describe.each(CLIENT_SPECS.filter((s) => s.id !== 'codex'))('%s writer', (spec) => {
  const id = spec.id;

  it('adds origami while the rest of the file keeps its meaning, and writes a .bak', () => {
    const root = home();
    const { file, text } = seedFixture(root, id);
    const result = addClient(id, { ctx: ctx(root), stateDir: path.join(root, '.origami', 'live') });
    expect(result.ok, result.error).toBe(true);
    expect(result.path).toBe(file);

    const after = readFileSync(file, 'utf8');
    const servers = entryIn(id, after) as Record<string, unknown>;
    expect(servers.origami).toEqual(EXPECTED_ENTRY[id](ctx(root)));

    // every other server and every other root setting survives, in meaning
    const before = readJsonDoc(id, text);
    const now = readJsonDoc(id, after);
    const nowServers = (id === 'opencode'
      ? (now.mcp as Record<string, unknown>).servers
      : now.mcpServers) as Record<string, unknown>;
    delete nowServers.origami;
    expect(now).toEqual(structuredClone(before));

    const backups = readdirSync(path.dirname(file)).filter((f) => f.startsWith(path.basename(file)) && f.endsWith('.bak'));
    expect(backups).toHaveLength(1);
    expect(readFileSync(path.join(path.dirname(file), backups[0]), 'utf8')).toBe(text);
  });

  it('is idempotent: a second Add changes nothing and makes no second backup', () => {
    const root = home();
    const { file } = seedFixture(root, id);
    const stateDir = path.join(root, '.origami', 'live');
    expect(addClient(id, { ctx: ctx(root), stateDir }).ok).toBe(true);
    const afterFirst = readFileSync(file, 'utf8');

    const second = addClient(id, { ctx: ctx(root), stateDir });
    expect(second).toMatchObject({ ok: true, unchanged: true });
    expect(readFileSync(file, 'utf8')).toBe(afterFirst);
    expect(readdirSync(path.dirname(file)).filter((f) => f.endsWith('.bak'))).toHaveLength(1);
  });

  it('Undo restores the .bak byte for byte', () => {
    const root = home();
    const { file, text } = seedFixture(root, id);
    const stateDir = path.join(root, '.origami', 'live');
    addClient(id, { ctx: ctx(root), stateDir });
    expect(readFileSync(file, 'utf8')).not.toBe(text);

    const undone = undoClient(id, { stateDir });
    expect(undone.ok, undone.error).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe(text);
    expect(undoClient(id, { stateDir }).ok).toBe(false);
  });

  it('Undo removes a config file that Add created (first run, no config yet)', () => {
    const root = home();
    const spec = clientSpec(id)!;
    const file = spec.configPath(ctx(root));
    expect(existsSync(file), 'the fixture left a config behind').toBe(false);

    const added = addClient(id, { ctx: ctx(root), stateDir: path.join(root, 'state') });
    expect(added.ok, added.error).toBe(true);
    expect(existsSync(file)).toBe(true);

    const undone = undoClient(id, { stateDir: path.join(root, 'state') });
    expect(undone.ok, undone.error).toBe(true);
    // the machine is back to "no config file", not an empty one
    expect(existsSync(file)).toBe(false);
  });
});

describe('codex TOML writer', () => {
  it('adds [mcp_servers.origami] and keeps the other servers, settings and comments', () => {
    const root = home();
    const { file, text } = seedFixture(root, 'codex');
    expect(addClient('codex', { ctx: ctx(root), stateDir: path.join(root, 'state') }).ok).toBe(true);

    const after = readFileSync(file, 'utf8');
    // the new table is exactly one URL line
    expect(after).toContain(`[mcp_servers.origami]\nurl = "${URL_MCP}"`);
    expect(after.match(/\[mcp_servers\.origami\]/g)).toHaveLength(1);
    // every other server and setting is byte-identical
    expect(after).toContain('# my codex settings');
    expect(after).toContain('model = "o3"');
    expect(after).toContain('approval_policy = "on-request"');
    expect(after).toContain('# about the github server\n[mcp_servers.github]');
    expect(after).toContain('command = "npx"');
    expect(after).toContain('args = ["-y", "@modelcontextprotocol/server-github"]');
    expect(after).toContain('env = { GITHUB_TOKEN = "x" }');
    expect(after).toContain('[profiles.fast]\nmodel = "gpt-5"');
    expect(text).toContain('[profiles.fast]');
  });

  it('replaces a stale origami URL rather than adding a second table', () => {
    const root = home();
    const { file } = seedFixture(root, 'codex');
    const old = '[mcp_servers.origami]\nurl = "http://127.0.0.1:9999/mcp"\n';
    writeFileSync(file, `${readFileSync(file, 'utf8')}\n${old}`, 'utf8');
    expect(addClient('codex', { ctx: ctx(root), stateDir: path.join(root, 'state') }).ok).toBe(true);
    const after = readFileSync(file, 'utf8');
    expect(after.match(/\[mcp_servers\.origami\]/g)).toHaveLength(1);
    expect(after).toContain(URL_MCP);
    expect(after).not.toContain('9999');
  });

  it('keeps the comment and blank block that belong to the NEXT table', () => {
    // The reproduced bug: the old body's region ended at the next `[`, so a comment sitting above
    // that table was spliced away with it.
    const root = home();
    const file = clientSpec('codex')!.configPath(ctx(root));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(
      file,
      [
        'model = "o3"',
        '',
        '[mcp_servers.origami]',
        'url = "http://127.0.0.1:9999/mcp"',
        '',
        '# about the github server',
        '[mcp_servers.github]',
        'command = "npx"',
        '',
      ].join('\n'),
      'utf8'
    );

    expect(addClient('codex', { ctx: ctx(root), stateDir: path.join(root, 'state') }).ok).toBe(true);
    const after = readFileSync(file, 'utf8');
    expect(after).toContain('# about the github server');
    // and it is still directly above the table it describes
    expect(after).toMatch(/# about the github server\n\[mcp_servers\.github\]/);
    expect(after).toContain(URL_MCP);
    expect(after).not.toContain('9999');
    expect(after).toContain('model = "o3"');
  });

  it('is a no-op on a second run: same bytes, no second .bak', () => {
    const root = home();
    const { file } = seedFixture(root, 'codex');
    const stateDir = path.join(root, 'state');
    expect(addClient('codex', { ctx: ctx(root), stateDir }).ok).toBe(true);
    const first = readFileSync(file, 'utf8');

    const second = addClient('codex', { ctx: ctx(root), stateDir });
    expect(second).toMatchObject({ ok: true, unchanged: true });
    expect(readFileSync(file, 'utf8')).toBe(first);
    expect(readdirSync(path.dirname(file)).filter((f) => f.endsWith('.bak'))).toHaveLength(1);
  });

  it('refuses a malformed TOML file and leaves the bytes untouched', () => {
    const root = home();
    const file = clientSpec('codex')!.configPath(ctx(root));
    mkdirSync(path.dirname(file), { recursive: true });
    const broken = '[mcp_servers.origami\nurl = "http://127.0.0.1:9999/mcp"\n';
    writeFileSync(file, broken, 'utf8');

    const result = addClient('codex', { ctx: ctx(root), stateDir: path.join(root, 'state') });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/not valid TOML/i);
    expect(readFileSync(file, 'utf8')).toBe(broken);
  });
});

describe('safety and detection', () => {
  it('refuses a file it cannot parse, says why, and leaves the bytes untouched', () => {
    const root = home();
    const file = clientSpec('cursor')!.configPath(ctx(root));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, '{ this is not json', 'utf8');
    const result = addClient('cursor', { ctx: ctx(root), stateDir: path.join(root, 'state') });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/Cursor.*could not be read/i);
    expect(readFileSync(file, 'utf8')).toBe('{ this is not json');
  });

  it('detects which clients are installed, and marks the one that now has the entry', () => {
    const root = home();
    mkdirSync(clientSpec('cursor')!.detectPath(ctx(root)), { recursive: true });
    mkdirSync(clientSpec('gemini')!.detectPath(ctx(root)), { recursive: true });
    seedFixture(root, 'cursor');

    const before = setupStatus({ ctx: ctx(root), installed: true, workspace: 'C:\\Decks' });
    expect(before.clients.find((c) => c.id === 'cursor')).toMatchObject({ installed: true, added: false });
    expect(before.clients.find((c) => c.id === 'gemini')).toMatchObject({ installed: true, added: false });
    expect(before.clients.find((c) => c.id === 'windsurf')).toMatchObject({ installed: false });
    expect(before.clients.find((c) => c.id === 'other')).toMatchObject({ installed: true });
    expect(before.workspace).toBe('C:\\Decks');

    addClient('cursor', { ctx: ctx(root), stateDir: path.join(root, 'state') });
    const after = setupStatus({ ctx: ctx(root), installed: true });
    expect(after.clients.find((c) => c.id === 'cursor')).toMatchObject({ added: true });
  });

  it('writes nothing when the helper is not installed at the fixed path', () => {
    const root = home();
    const status = setupStatus({ ctx: ctx(root), installed: false });
    expect(status.installed).toBe(false);
    expect(status.exe).toBeUndefined();
    expect(existsSync(clientSpec('cursor')!.configPath(ctx(root)))).toBe(false);
  });
});
