/* One writer per AI client for the "Connect an agent" screen.

   The service owns the writes: the panel asks, the helper edits the client's own config, and
   the row says what file changed. Every writer changes only the `origami` entry and keeps a
   timestamped `.bak` that Undo restores — or records that Add created the file, so Undo removes
   it again. JSON files are parsed and re-serialised; see the Codex section for the textual TOML
   edit.

   Entry forms follow each client's CURRENT public documentation (the URL is in the spec and in
   the ticket Log):
     HTTP-capable clients get `{ url: http://127.0.0.1:<port>/mcp }` (or that client's URL key).
     Clients that need a process get `{ command: <installed exe>, args: ["mcp"] }` — the M1 stdio
     shim. Claude Desktop is the documented command-only client; the rest take the URL.
   The Codex writer is TOML: it validates the file structurally and rewrites ONLY the
   `[mcp_servers.origami]` block textually, so a user's comments, formatting and other settings
   survive byte for byte. No TOML library is involved (owner decision, review of 2e49f67e). */
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { liveDir } from './paths.js';
import type { HostPlatform } from './install.js';

export type ClientId =
  | 'claude-code'
  | 'claude-desktop'
  | 'cursor'
  | 'vscode'
  | 'windsurf'
  | 'codex'
  | 'opencode'
  | 'gemini'
  | 'other';

export type ClientTransport = 'http' | 'command';

export interface ClientContext {
  home: string;
  platform: HostPlatform;
  env: NodeJS.ProcessEnv;
  /** The installed helper. */
  exe: string;
  /** `http://127.0.0.1:<port>/mcp` */
  url: string;
}

export interface ClientStatus {
  id: ClientId;
  name: string;
  transport: ClientTransport;
  doc: string;
  /** The client's own folder/file exists. */
  installed: boolean;
  /** `origami` is already in its config. */
  added: boolean;
}

export interface SetupStatus {
  /** The helper is installed at the fixed path. */
  installed: boolean;
  exe?: string;
  workspace?: string;
  clients: ClientStatus[];
}

interface ClientSpec {
  id: ClientId;
  name: string;
  doc: string;
  transport: ClientTransport;
  configPath(ctx: ClientContext): string;
  detectPath(ctx: ClientContext): string;
  has(text: string): boolean;
  write(text: string, ctx: ClientContext): string;
}

const jsonEntry = (ctx: ClientContext): Record<string, unknown> => ({ url: ctx.url });
const stdioEntry = (ctx: ClientContext): Record<string, unknown> => ({ command: ctx.exe, args: ['mcp'] });

function parseJsonObject(text: string): Record<string, unknown> {
  if (text.trim().length === 0) return {};
  const value = JSON.parse(text) as unknown;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('the configuration is not a JSON object');
  return value as Record<string, unknown>;
}

function at(obj: Record<string, unknown>, keys: string[]): Record<string, unknown> | undefined {
  let cur: Record<string, unknown> = obj;
  for (const key of keys) {
    const next = cur[key];
    if (!next || typeof next !== 'object' || Array.isArray(next)) return undefined;
    cur = next as Record<string, unknown>;
  }
  return cur;
}

function ensureAt(obj: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  let cur = obj;
  for (const key of keys) {
    const next = cur[key];
    if (!next || typeof next !== 'object' || Array.isArray(next)) cur[key] = {};
    cur = cur[key] as Record<string, unknown>;
  }
  return cur;
}

/** Parse JSON with comments and trailing commas (OpenCode documents `.jsonc`). The writer emits
    plain JSON, which a `.jsonc` reader accepts; comments in that one file are not kept. */
export function parseJsonc(text: string): Record<string, unknown> {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i += 1;
      continue;
    }
    out += ch;
  }
  return parseJsonObject(out.replace(/,(\s*[}\]])/g, '$1'));
}

const home = (ctx: ClientContext): string => ctx.home;
const appData = (ctx: ClientContext): string =>
  ctx.env.APPDATA && ctx.env.APPDATA.length > 0 ? ctx.env.APPDATA : path.join(home(ctx), 'AppData', 'Roaming');
const xdgConfig = (ctx: ClientContext): string =>
  ctx.env.XDG_CONFIG_HOME && ctx.env.XDG_CONFIG_HOME.length > 0 ? ctx.env.XDG_CONFIG_HOME : path.join(home(ctx), '.config');

const jsonWriter = (keys: string[], entry: (ctx: ClientContext) => Record<string, unknown>, parse = parseJsonObject) => {
  return (text: string, ctx: ClientContext): string => {
    const root = parse(text);
    ensureAt(root, keys).origami = entry(ctx);
    return `${JSON.stringify(root, null, 2)}\n`;
  };
};

const jsonHas = (keys: string[], parse = parseJsonObject) => (text: string): boolean => {
  try {
    return !!at(parse(text), [...keys, 'origami']);
  } catch {
    return false;
  }
};

const desktopConfigPath = (ctx: ClientContext): string =>
  ctx.platform === 'darwin'
    ? path.join(home(ctx), 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
    : ctx.platform === 'win32'
      ? path.join(appData(ctx), 'Claude', 'claude_desktop_config.json')
      : path.join(xdgConfig(ctx), 'Claude', 'claude_desktop_config.json');

/* ---------- Codex TOML: a structural scan, then a one-block textual edit ----------
   This is deliberately NOT a TOML parser. It scans just enough to know where strings, brackets
   and table headers are, so the writer can replace only the `[mcp_servers.origami]` key lines and
   leave every other byte alone. A file whose structure the scan cannot follow is refused, never
   half-edited. */

interface TomlHeader {
  name: string;
  /** Zero-based line index of the header line. */
  start: number;
}

interface TomlScan {
  problem?: string;
  headers: TomlHeader[];
}

const ORIGAMI_TABLE = 'mcp_servers.origami';
/** Keys that define this server's transport. Rewriting the block drops only these. */
const OWNED_CODEX_KEYS = new Set(['url', 'command', 'args', 'env', 'env_vars', 'http_headers', 'bearer_token_env_var']);

type TomlStringState = 'out' | 'basic' | 'literal' | 'multi-basic' | 'multi-literal';

/** `[mcp_servers."origami"]` and `[mcp_servers.origami]` are the same table for our purpose. */
function normalizeTableName(name: string): string {
  return name
    .split('.')
    .map((part) => {
      const t = part.trim();
      if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t.slice(1, -1);
      return t;
    })
    .join('.');
}

/** Structural validation: headers are closed, every line outside a value is `key = value`, strings
    and brackets close. It does not judge TOML values — only the shape the edit relies on. */
function scanToml(text: string): TomlScan {
  const lines = text.split(/\r?\n/);
  const headers: TomlHeader[] = [];
  let state: TomlStringState = 'out';
  let depth = 0;

  for (let n = 0; n < lines.length; n++) {
    const line = lines[n];
    const lineNo = n + 1;
    const continuation = state !== 'out' || depth > 0;
    let i = 0;

    if (!continuation) {
      while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i++;
      if (i < line.length && line[i] === '[') {
        const m = /^(\[\[?)([^\[\]]+)(\]\]?)\s*(?:#.*)?$/.exec(line.slice(i));
        if (!m) return { problem: `line ${lineNo}: bad table header`, headers };
        if ((m[1] === '[[') !== (m[3] === ']]')) return { problem: `line ${lineNo}: mismatched table header`, headers };
        const name = normalizeTableName(m[2]);
        if (!name) return { problem: `line ${lineNo}: empty table name`, headers };
        headers.push({ name, start: n });
        continue; // a header carries no value; nothing after it needs the string scanner
      }
    }

    let firstEq = -1;
    for (; i < line.length; i++) {
      const c = line[i];
      if (state === 'out') {
        if (c === '#') break;
        if (c === '"') {
          if (line[i + 1] === '"' && line[i + 2] === '"') {
            state = 'multi-basic';
            i += 2;
          } else state = 'basic';
          continue;
        }
        if (c === "'") {
          if (line[i + 1] === "'" && line[i + 2] === "'") {
            state = 'multi-literal';
            i += 2;
          } else state = 'literal';
          continue;
        }
        if (c === '[' || c === '{') depth++;
        else if (c === ']' || c === '}') {
          depth--;
          if (depth < 0) return { problem: `line ${lineNo}: stray ${c}`, headers };
        } else if (c === '=' && firstEq < 0) firstEq = i;
        continue;
      }
      if (state === 'basic') {
        if (c === '\\') i++;
        else if (c === '"') state = 'out';
        continue;
      }
      if (state === 'literal') {
        if (c === "'") state = 'out';
        continue;
      }
      if (state === 'multi-basic') {
        if (c === '\\') i++;
        else if (c === '"' && line[i + 1] === '"' && line[i + 2] === '"') {
          state = 'out';
          i += 2;
        }
        continue;
      }
      if (c === "'" && line[i + 1] === "'" && line[i + 2] === "'") {
        state = 'out';
        i += 2;
      }
    }

    if (!continuation && line.trim() !== '' && !line.trimStart().startsWith('#')) {
      if (firstEq < 0) return { problem: `line ${lineNo}: expected key = value`, headers };
      if (line.slice(0, firstEq).trim() === '') return { problem: `line ${lineNo}: empty key`, headers };
    }
    if (state === 'basic' || state === 'literal') return { problem: `line ${lineNo}: unterminated string`, headers };
  }
  if (state !== 'out') return { problem: 'unterminated multi-line string', headers };
  if (depth !== 0) return { problem: 'unclosed array or inline table', headers };
  return { headers };
}

/** The first `=` outside a quoted key, or -1. */
function equalsOutsideStrings(line: string): number {
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (quote === '"' && c === '\\') i++;
      else if (c === quote) quote = '';
      continue;
    }
    if (c === '#') return -1;
    if (c === '"' || c === "'") quote = c;
    else if (c === '=') return i;
  }
  return -1;
}

/** The key on a `key = value` line, unquoted; null when the line is not a key line. */
function leadingKey(line: string): string | null {
  const eq = equalsOutsideStrings(line);
  if (eq < 0) return null;
  const raw = line.slice(0, eq).trim();
  if (raw.length === 0) return null;
  return raw.replace(/^["']|["']$/g, '');
}

/** How many lines a key statement spans (arrays, inline tables, multi-line strings). */
function statementLines(lines: string[], start: number): number {
  let state: TomlStringState = 'out';
  let depth = 0;
  for (let n = start; n < lines.length; n++) {
    const line = lines[n];
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (state === 'out') {
        if (c === '#') break;
        if (c === '"') {
          if (line[i + 1] === '"' && line[i + 2] === '"') {
            state = 'multi-basic';
            i += 2;
          } else state = 'basic';
          continue;
        }
        if (c === "'") {
          if (line[i + 1] === "'" && line[i + 2] === "'") {
            state = 'multi-literal';
            i += 2;
          } else state = 'literal';
          continue;
        }
        if (c === '[' || c === '{') depth++;
        else if (c === ']' || c === '}') depth--;
        continue;
      }
      if (state === 'basic') {
        if (c === '\\') i++;
        else if (c === '"') state = 'out';
      } else if (state === 'literal') {
        if (c === "'") state = 'out';
      } else if (state === 'multi-basic') {
        if (c === '\\') i++;
        else if (c === '"' && line[i + 1] === '"' && line[i + 2] === '"') {
          state = 'out';
          i += 2;
        }
      } else if (c === "'" && line[i + 1] === "'" && line[i + 2] === "'") {
        state = 'out';
        i += 2;
      }
    }
    if (state === 'out' && depth <= 0) return n - start + 1;
  }
  return lines.length - start;
}

/** Set `url` in the `[mcp_servers.origami]` table. Every other byte is preserved. */
function writeCodexEntry(text: string, url: string): string {
  const scan = scanToml(text);
  if (scan.problem) throw new Error(`the file is not valid TOML (${scan.problem})`);
  const targets = scan.headers.filter((h) => h.name === ORIGAMI_TABLE);
  if (targets.length > 1) throw new Error('the file defines [mcp_servers.origami] more than once');

  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const headerLine = '[mcp_servers.origami]';
  const desired = `url = ${JSON.stringify(url)}`;

  if (targets.length === 0) {
    const endsEol = /\r?\n$/.test(text);
    const body = endsEol ? lines.slice(0, -1) : [...lines];
    if (body.length > 0 && body[body.length - 1].trim() !== '') body.push('');
    body.push(headerLine, desired);
    const out = body.join(eol) + (endsEol ? eol : '');
    const check = scanToml(out);
    if (check.problem) throw new Error(`the edit would make the file invalid (${check.problem})`);
    return out;
  }

  const header = targets[0];
  const next = scan.headers.find((h) => h.start > header.start);
  const end = next ? next.start : lines.length;
  // Blank lines and comments at the end of the region are the NEXT table's leading trivia.
  // Keeping them is what stops "# about the github server" disappearing with the old body.
  let keepFrom = end;
  while (keepFrom > header.start + 1) {
    const line = lines[keepFrom - 1];
    if (line.trim() === '' || /^\s*#/.test(line)) keepFrom--;
    else break;
  }
  const region = lines.slice(header.start + 1, keepFrom);
  const trailing = lines.slice(keepFrom, end);

  // Drop only the transport keys this writer owns; keep comments and any other keys.
  const kept: string[] = [];
  for (let i = 0; i < region.length; ) {
    const key = leadingKey(region[i]);
    if (key && OWNED_CODEX_KEYS.has(key)) {
      i += statementLines(region, i);
      continue;
    }
    kept.push(region[i]);
    i++;
  }

  const content = [desired, ...kept];
  if (content.join(eol) === region.join(eol)) return text; // already exact: no write, no .bak
  const out = [...lines.slice(0, header.start + 1), ...content, ...trailing, ...lines.slice(end)].join(eol);
  const check = scanToml(out);
  if (check.problem) throw new Error(`the edit would make the file invalid (${check.problem})`);
  return out;
}

const codex: ClientSpec = {
  id: 'codex',
  name: 'Codex CLI',
  doc: 'https://developers.openai.com/codex/mcp',
  transport: 'http',
  configPath: (ctx) => path.join(home(ctx), '.codex', 'config.toml'),
  detectPath: (ctx) => path.join(home(ctx), '.codex'),
  has: (text) => {
    const scan = scanToml(text);
    return !scan.problem && scan.headers.some((h) => h.name === ORIGAMI_TABLE);
  },
  write: (text, ctx) => writeCodexEntry(text, ctx.url),
};

export const CLIENT_SPECS: ClientSpec[] = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    doc: 'https://code.claude.com/docs/en/mcp',
    transport: 'http',
    configPath: (ctx) => path.join(home(ctx), '.claude.json'),
    detectPath: (ctx) => path.join(home(ctx), '.claude'),
    has: jsonHas(['mcpServers']),
    // user scope: the same `mcpServers` entry `claude mcp add --scope user --transport http` writes,
    // and `type` is required — a URL without it is read as a stdio server.
    write: jsonWriter(['mcpServers'], (ctx) => ({ type: 'http', url: ctx.url })),
  },
  {
    id: 'claude-desktop',
    name: 'Claude Desktop',
    doc: 'https://modelcontextprotocol.io/docs/develop/connect-local-servers',
    transport: 'command',
    configPath: desktopConfigPath,
    detectPath: (ctx) => path.dirname(desktopConfigPath(ctx)),
    has: jsonHas(['mcpServers']),
    write: jsonWriter(['mcpServers'], stdioEntry),
  },
  {
    id: 'cursor',
    name: 'Cursor',
    doc: 'https://cursor.com/docs/context/mcp',
    transport: 'http',
    configPath: (ctx) => path.join(home(ctx), '.cursor', 'mcp.json'),
    detectPath: (ctx) => path.join(home(ctx), '.cursor'),
    has: jsonHas(['mcpServers']),
    write: jsonWriter(['mcpServers'], jsonEntry),
  },
  {
    id: 'vscode',
    name: 'VS Code (Copilot agent mode)',
    doc: 'https://code.visualstudio.com/docs/agents/reference/mcp-configuration',
    transport: 'http',
    configPath: (ctx) =>
      path.join(ctx.env.COPILOT_HOME && ctx.env.COPILOT_HOME.length > 0 ? ctx.env.COPILOT_HOME : path.join(home(ctx), '.copilot'), 'mcp-config.json'),
    detectPath: (ctx) =>
      ctx.env.COPILOT_HOME && ctx.env.COPILOT_HOME.length > 0 ? ctx.env.COPILOT_HOME : path.join(home(ctx), '.copilot'),
    has: jsonHas(['mcpServers']),
    write: jsonWriter(['mcpServers'], (ctx) => ({ type: 'http', url: ctx.url })),
  },
  {
    id: 'windsurf',
    name: 'Windsurf',
    doc: 'https://docs.windsurf.com/windsurf/cascade/mcp',
    transport: 'http',
    configPath: (ctx) => path.join(home(ctx), '.codeium', 'windsurf', 'mcp_config.json'),
    detectPath: (ctx) => path.join(home(ctx), '.codeium', 'windsurf'),
    has: jsonHas(['mcpServers']),
    write: jsonWriter(['mcpServers'], (ctx) => ({ serverUrl: ctx.url })),
  },
  codex,
  {
    id: 'opencode',
    name: 'OpenCode',
    doc: 'https://opencode.ai/docs/mcp-servers/',
    transport: 'http',
    configPath: (ctx) => {
      const base = path.join(xdgConfig(ctx), 'opencode');
      return existsSync(path.join(base, 'opencode.jsonc')) && !existsSync(path.join(base, 'opencode.json'))
        ? path.join(base, 'opencode.jsonc')
        : path.join(base, 'opencode.json');
    },
    detectPath: (ctx) => path.join(xdgConfig(ctx), 'opencode'),
    has: jsonHas(['mcp', 'servers'], parseJsonc),
    write: jsonWriter(['mcp', 'servers'], (ctx) => ({ type: 'remote', url: ctx.url }), parseJsonc),
  },
  {
    id: 'gemini',
    name: 'Gemini CLI',
    doc: 'https://geminicli.com/docs/tools/mcp-server/',
    transport: 'http',
    configPath: (ctx) => path.join(home(ctx), '.gemini', 'settings.json'),
    detectPath: (ctx) => path.join(home(ctx), '.gemini'),
    has: jsonHas(['mcpServers']),
    // Gemini's Streamable HTTP key is `httpUrl`; plain `url` means the deprecated SSE transport.
    write: jsonWriter(['mcpServers'], (ctx) => ({ httpUrl: ctx.url })),
  },
];

/** "Other (copy config)" has no file to write; the panel shows its snippets. */
export const OTHER_CLIENT = {
  id: 'other' as const,
  name: 'Other (copy config)',
  doc: 'https://modelcontextprotocol.io/docs/develop/connect-local-servers',
};

export function clientSpec(id: ClientId): ClientSpec | undefined {
  return CLIENT_SPECS.find((spec) => spec.id === id);
}

function readOptional(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

export function setupStatus(opts: {
  ctx: ClientContext;
  installed: boolean;
  workspace?: string;
}): SetupStatus {
  const clients: ClientStatus[] = [
    ...CLIENT_SPECS.map((spec) => {
      const file = spec.configPath(opts.ctx);
      return {
        id: spec.id,
        name: spec.name,
        transport: spec.transport,
        doc: spec.doc,
        installed: existsSync(spec.detectPath(opts.ctx)),
        added: existsSync(file) && spec.has(readOptional(file)),
      };
    }),
    { id: 'other', name: OTHER_CLIENT.name, transport: 'http', doc: OTHER_CLIENT.doc, installed: true, added: false },
  ];
  return {
    installed: opts.installed,
    ...(opts.installed ? { exe: opts.ctx.exe } : {}),
    ...(opts.workspace ? { workspace: opts.workspace } : {}),
    clients,
  };
}

interface ClientRecord {
  path: string;
  /** The file we copied to `.bak`. Absent when Add created the file (Undo deletes it). */
  bak?: string;
  /** True when the config file did not exist before Add. */
  created?: boolean;
  at: string;
}

interface ClientStore {
  version: 1;
  clients: Record<string, ClientRecord>;
}

const storePath = (stateDir: string): string => path.join(stateDir, 'clients.json');

function readStore(stateDir: string): ClientStore {
  try {
    const raw = JSON.parse(readFileSync(storePath(stateDir), 'utf8')) as Partial<ClientStore>;
    if (raw && raw.version === 1 && raw.clients && typeof raw.clients === 'object') {
      return { version: 1, clients: raw.clients as Record<string, ClientRecord> };
    }
  } catch {
    /* first write */
  }
  return { version: 1, clients: {} };
}

function writeStore(stateDir: string, store: ClientStore): void {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(storePath(stateDir), `${JSON.stringify(store, null, 2)}\n`, 'utf8');
}

const stamp = (now: Date): string => now.toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');

export interface ClientWriteResult {
  ok: boolean;
  path?: string;
  unchanged?: boolean;
  error?: string;
}

/** Write `origami` into one client's config. A timestamped `.bak` is written first. */
export function addClient(
  id: ClientId,
  opts: { ctx: ClientContext; stateDir?: string; now?: Date }
): ClientWriteResult {
  const spec = clientSpec(id);
  if (!spec) return { ok: false, error: 'This client has no config file to write.' };
  const file = spec.configPath(opts.ctx);
  const before = readOptional(file);
  let after: string;
  try {
    after = spec.write(before, opts.ctx);
  } catch (e) {
    const detail = (e as Error)?.message ?? String(e);
    return { ok: false, path: file, error: `${spec.name}'s configuration could not be read (${detail}).` };
  }
  if (after === before) return { ok: true, path: file, unchanged: true };

  const stateDir = opts.stateDir ?? liveDir();
  mkdirSync(path.dirname(file), { recursive: true });
  const store = readStore(stateDir);
  if (existsSync(file)) {
    const bak = `${file}.${stamp(opts.now ?? new Date())}.bak`;
    copyFileSync(file, bak);
    store.clients[id] = { path: file, bak, at: (opts.now ?? new Date()).toISOString() };
  } else {
    // Add created the file. Undo must put the machine back to "no config file", not leave an
    // empty one behind — otherwise a first run reports Added with no working Undo.
    store.clients[id] = { path: file, created: true, at: (opts.now ?? new Date()).toISOString() };
  }
  writeStore(stateDir, store);
  writeFileSync(file, after, 'utf8');
  return { ok: true, path: file };
}

/** Undo the last Add for that client: restore its `.bak`, or delete a file Add created. */
export function undoClient(id: ClientId, opts: { stateDir?: string } = {}): ClientWriteResult {
  const stateDir = opts.stateDir ?? liveDir();
  const store = readStore(stateDir);
  const record = store.clients[id];
  if (!record) return { ok: false, error: 'There is nothing to undo.' };
  try {
    if (record.created) {
      rmSync(record.path, { force: true });
    } else {
      if (!record.bak || !existsSync(record.bak)) {
        delete store.clients[id];
        writeStore(stateDir, store);
        return { ok: false, path: record.path, error: 'The backup file is gone.' };
      }
      mkdirSync(path.dirname(record.path), { recursive: true });
      copyFileSync(record.bak, record.path);
    }
    delete store.clients[id];
    writeStore(stateDir, store);
    return { ok: true, path: record.path };
  } catch (e) {
    return { ok: false, path: record.path, error: String((e as Error)?.message ?? e) };
  }
}
