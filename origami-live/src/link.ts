/* The Origami Live link — a loopback WebSocket the extension (and later the desktop app)
   uses to reach the service. One JSON object per text frame. Mirrors the types in
   packages/studio-core/src/live-link-types.ts; kept dependency-free so the helper bundle
   does not pull the Studio.

   The upgrade and framing are hand-rolled on Node's http server (RFC 6455): no third-party
   WebSocket package. Only text frames and the close/ping/pong control frames are accepted;
   client frames must be masked; a frame (or a fragmented message) may be at most 64 MB. */
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { createHash } from 'node:crypto';
import * as path from 'node:path';

export const LINK_PROTOCOL = 1;
export const LINK_CLOSE_BAD_TOKEN = 4401;
export const LINK_CLOSE_PROTOCOL = 4426;
/** The oldest extension this service serves in full mode. */
export const SERVICE_MIN_APP = '0.6.0';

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

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_PAYLOAD = 64 * 1024 * 1024;
const HELLO_TIMEOUT_MS = 5000;
const CLOSE_FLUSH_MS = 1000;

export type LinkClientKind = 'extension' | 'desktop';
/** Which side must update when the link protocol does not match. */
export type LinkNeed = 'extension' | 'helper';

export interface LinkDeckUpdate {
  t: 'deck-update';
  name: string;
  path: string;
  html: string;
}

export interface LinkFrame {
  t: string;
  id?: number;
  token?: string;
  client?: LinkClientKind;
  appVersion?: string;
  linkProtocol?: number;
  minHelper?: string;
  format?: number;
  minApp?: string;
  instance?: string;
  reqId?: string;
  allow?: boolean;
  scope?: unknown;
  ok?: boolean;
  need?: LinkNeed;
  message?: string;
  [key: string]: unknown;
}

/** A deck open in a Studio tab, reported over the link. */
export interface LinkSessionMeta {
  sessionId: string;
  title: string;
  fileName: string;
  path?: string;
  manifestId?: string;
  foldCount: number;
  dirty: boolean;
  activeFoldId?: string;
  /** True when the link that holds this tab is too old (limited mode). Set by the hub, never by a frame. */
  limited?: boolean;
  /** The file format that the Folio of this tab reads (t-t173ar). Set by the hub. */
  format?: number;
}

export interface LinkHubOptions {
  server: Server;
  token: string;
  extensionIds: string[];
  version: string;
  /** Test seams; production uses the ticket's values (60 s silence, 5 s hello). */
  silenceMs?: number;
  helloTimeoutMs?: number;
  onSetScope?: (scope: unknown) => { ok: boolean; scope?: string | null; error?: string };
  onOptOut?: () => void;
  /** A Studio tab reported a deck it has open. */
  onSessionOpen?: (session: LinkSessionMeta) => void;
  /** A session went away (tab closed, link closed). */
  onSessionClose?: (sessionId: string) => void;
  /** The tab asked the service to write a file it owns (a live-opened deck). */
  onFileWrite?: (sessionId: string, absPath: string, text: string) => Promise<{ ok: boolean; error?: string }>;
  /** t-h7bd93: a tab asks if this computer's server wrote exactly these bytes to this deck. `path` is null for a file the person picked. */
  onMadeHere?: (q: { path: string | null; name: string; sha256: string }) => Promise<boolean>;
  /** The panel pressed Update: download, verify and hand over to the self-replacer. */
  onHelperUpdate?: () => void;
  /** M1's port note, sent in hello-reply so the panel can say which port it is really on. */
  portNote?: () => string | undefined;
  /** The newest release found so far, sent in hello-reply so a later connection still sees it. */
  updateStatus?: () => { version: string; notesUrl?: string } | null;
  /** M4: a linked Studio paused or resumed agent edits. */
  onPause?: (on: boolean) => void;
  /** M4: a client said hello; the host pushes its current activity, client list and pause state. */
  onHello?: () => void;
}

export interface LinkHub {
  readonly count: number;
  /** Send to the most recently active link. Returns false when no link is connected. */
  sendNewest(frame: LinkDeckUpdate | Record<string, unknown>): boolean;
  /** True while any client is connected and not opted out. */
  hasLink(): boolean;
  /** The decks open in Studio tabs now. A link that opted out (Origami Live off) exposes none. */
  sessions(): LinkSessionMeta[];
  session(sessionId: string): LinkSessionMeta | undefined;
  /** The live session whose path equals absPath (case-insensitive on Windows). */
  sessionByPath(absPath: string): LinkSessionMeta | undefined;
  /** Send a frame to one session's tab. */
  sendToSession(sessionId: string, frame: Record<string, unknown>): boolean;
  /** Send a request to one session's tab and wait for its `reply` frame. */
  request(sessionId: string, frame: Record<string, unknown>, timeoutMs: number): Promise<LinkFrame>;
  /** Wait for a tab to register a deck at absPath (after `open-deck`). */
  waitForSessionPath(absPath: string, timeoutMs: number): Promise<LinkSessionMeta | undefined>;
  /** The linked clients (kind + app version), for the status tool. */
  clients(): Array<{ kind: 'extension' | 'desktop'; appVersion: string }>;
  /** True when ANY linked client is too old: only status/update frames flow on that link. */
  limited(): boolean;
  /** The newest file format that a linked Folio reads; undefined with no link. */
  format(): number | undefined;
  /** True when at least one link is connected, not opted out and NOT limited: it can carry live work. */
  hasHealthyLink(): boolean;
  limitedMessage(): string;
  /** True when the user turned Origami Live off in a browser. */
  optedOut(): boolean;
  /** A short label for the linked client, e.g. "extension 0.6.2". */
  clientLabel(): string | undefined;
  close(): void;
}

/** `chrome-extension://<id>` for an allow-listed id, or the Tauri desktop origin. */
export function isAllowedOrigin(origin: string | undefined, extensionIds: string[]): boolean {
  if (!origin) return false;
  if (origin === 'tauri://localhost') return true;
  const m = /^chrome-extension:\/\/([a-p]{32})\/?$/i.exec(origin);
  return m !== null && extensionIds.includes(m[1]);
}

export function isLoopbackHost(host: string | undefined): boolean {
  return typeof host === 'string' && /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host);
}

/** A chunk list: append without copying the whole backlog, so a frame that arrives in many
    TCP chunks is buffered once (no quadratic Buffer.concat) and parsed incrementally. */
class ByteQueue {
  private chunks: Buffer[] = [];
  private total = 0;

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.chunks.push(chunk);
    this.total += chunk.length;
  }

  get length(): number {
    return this.total;
  }

  /** Copy up to n bytes from the front WITHOUT consuming them. */
  peek(n: number): Buffer | null {
    if (this.total < n) return null;
    const out = Buffer.allocUnsafe(n);
    let off = 0;
    for (const chunk of this.chunks) {
      const take = Math.min(chunk.length, n - off);
      chunk.copy(out, off, 0, take);
      off += take;
      if (off === n) break;
    }
    return out;
  }

  /** Consume n bytes, or null when fewer are buffered. */
  read(n: number): Buffer | null {
    if (this.total < n) return null;
    const out = Buffer.allocUnsafe(n);
    let off = 0;
    while (off < n) {
      const chunk = this.chunks[0];
      const take = Math.min(chunk.length, n - off);
      chunk.copy(out, off, 0, take);
      off += take;
      if (take === chunk.length) this.chunks.shift();
      else this.chunks[0] = chunk.subarray(take);
    }
    this.total -= n;
    return out;
  }
}

interface Link {
  socket: Duplex;
  helloed: boolean;
  optedOut: boolean;
  closing: boolean;
  limited: boolean;
  limitedMessage: string;
  lastFrameAt: number;
  instance: string;
  client: LinkClientKind | 'unknown';
  appVersion: string;
  format: number;
  helloTimer?: NodeJS.Timeout;
  silenceTimer?: NodeJS.Timeout;
  queue: ByteQueue;
  frag: Buffer[] | null;
  fragBytes: number;
}

interface LinkSession extends LinkSessionMeta {
  link: Link;
  lastSeen: number;
}

interface PendingRequest {
  resolve: (frame: LinkFrame) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  sessionId: string;
}

const NO_ANSWER = 'the Studio tab did not answer; it may be closed. Call list_open_decks.';

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);

function sessionMeta(frame: LinkFrame): LinkSessionMeta | null {
  const sessionId = str(frame.sessionId);
  if (!sessionId) return null;
  return {
    sessionId,
    title: typeof frame.title === 'string' ? frame.title : '',
    fileName: typeof frame.fileName === 'string' ? frame.fileName : '',
    ...(str(frame.path) ? { path: String(frame.path) } : {}),
    ...(str(frame.manifestId) ? { manifestId: String(frame.manifestId) } : {}),
    foldCount: typeof frame.foldCount === 'number' && Number.isFinite(frame.foldCount) ? frame.foldCount : 0,
    dirty: frame.dirty === true,
    ...(str(frame.activeFoldId) ? { activeFoldId: String(frame.activeFoldId) } : {}),
  };
}

/** Server → client frame: FIN set, no mask. */
function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | opcode;
  return Buffer.concat([header, payload]);
}

function acceptKey(key: string): string {
  return createHash('sha1').update(key + WS_GUID).digest('base64');
}

function protocolReply(clientProtocol: number, serviceProtocol: number): { need: LinkNeed; message: string } {
  if (clientProtocol < serviceProtocol) {
    return {
      need: 'extension',
      message: `Update the Origami Folio extension — it speaks link protocol ${clientProtocol}, this Origami Live service needs ${serviceProtocol}.`,
    };
  }
  return {
    need: 'helper',
    message: `Update Origami Live — it speaks link protocol ${serviceProtocol}, the extension needs ${clientProtocol}.`,
  };
}

export function createLinkHub(opts: LinkHubOptions): LinkHub {
  const links = new Set<Link>();
  const sessions = new Map<string, LinkSession>();
  const pending = new Map<number, PendingRequest>();
  let nextRequestId = 1;
  const helloMs = opts.helloTimeoutMs ?? HELLO_TIMEOUT_MS;
  const silenceMs = opts.silenceMs ?? 60_000;

  const unref = (t: NodeJS.Timeout): NodeJS.Timeout => {
    if (typeof t.unref === 'function') t.unref();
    return t;
  };

  const metaOf = (s: LinkSession): LinkSessionMeta => {
    const { link, lastSeen: _lastSeen, ...meta } = s;
    return { ...meta, limited: link.limited, format: link.format };
  };

  /** Drop this link's sessions and fail anything waiting on them. */
  const dropLink = (link: Link): void => {
    const dropped = new Set<string>();
    for (const [id, s] of [...sessions]) {
      if (s.link !== link) continue;
      dropped.add(id);
      sessions.delete(id);
      opts.onSessionClose?.(id);
    }
    for (const [id, p] of [...pending]) {
      if (!dropped.has(p.sessionId)) continue;
      clearTimeout(p.timer);
      pending.delete(id);
      p.reject(new Error(NO_ANSWER));
    }
  };

  const cleanup = (link: Link): void => {
    clearTimeout(link.helloTimer);
    clearTimeout(link.silenceTimer);
    dropLink(link);
    links.delete(link);
  };

  const writeFrame = (link: Link, opcode: number, payload: Buffer): void => {
    if (link.closing || !link.socket.writable) return;
    try {
      link.socket.write(encodeFrame(opcode, payload));
    } catch {
      /* the socket is gone; 'close'/'error' cleans up */
    }
  };

  const sendText = (link: Link, frame: Record<string, unknown>): void => {
    writeFrame(link, 0x1, Buffer.from(JSON.stringify(frame), 'utf8'));
  };

  const closeWith = (link: Link, code: number, reason: string): void => {
    if (link.closing) return;
    link.closing = true;
    clearTimeout(link.helloTimer);
    clearTimeout(link.silenceTimer);
    dropLink(link);
    links.delete(link);
    const reasonBytes = Buffer.from(reason, 'utf8').subarray(0, 123);
    const payload = Buffer.alloc(2 + reasonBytes.length);
    payload.writeUInt16BE(code, 0);
    reasonBytes.copy(payload, 2);
    try {
      link.socket.write(encodeFrame(0x8, payload));
      link.socket.end();
    } catch {
      try {
        link.socket.destroy();
      } catch {
        /* already gone */
      }
    }
    unref(setTimeout(() => {
      try {
        link.socket.destroy();
      } catch {
        /* already gone */
      }
    }, CLOSE_FLUSH_MS));
  };

  const touch = (link: Link): void => {
    link.lastFrameAt = Date.now();
    clearTimeout(link.silenceTimer);
    link.silenceTimer = unref(setTimeout(() => closeWith(link, 1001, 'link silent'), silenceMs));
  };

  const onPeerClose = (link: Link, payload: Buffer): void => {
    const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
    if (!link.closing) {
      link.closing = true;
      clearTimeout(link.helloTimer);
      clearTimeout(link.silenceTimer);
      const echo = Buffer.alloc(2);
      echo.writeUInt16BE(code === 1005 ? 1000 : code, 0);
      try {
        link.socket.write(encodeFrame(0x8, echo));
        link.socket.end();
      } catch {
        /* already gone */
      }
      unref(setTimeout(() => {
        try {
          link.socket.destroy();
        } catch {
          /* already gone */
        }
      }, CLOSE_FLUSH_MS));
    }
    dropLink(link);
    links.delete(link);
  };

  const onText = (link: Link, text: string): void => {
    let frame: LinkFrame;
    try {
      frame = JSON.parse(text) as LinkFrame;
    } catch {
      closeWith(link, 1002, 'bad frame');
      return;
    }
    if (!link.helloed) {
      if (frame.t !== 'hello') {
        closeWith(link, 4400, 'expected hello');
        return;
      }
      if (frame.token !== opts.token) {
        closeWith(link, LINK_CLOSE_BAD_TOKEN, 'bad link token');
        return;
      }
      const protocol = typeof frame.linkProtocol === 'number' ? frame.linkProtocol : 0;
      link.helloed = true;
      link.instance = typeof frame.instance === 'string' ? frame.instance : '';
      link.client = frame.client === 'extension' || frame.client === 'desktop' ? frame.client : 'unknown';
      link.appVersion = typeof frame.appVersion === 'string' ? frame.appVersion : '';
      link.format = typeof frame.format === 'number' ? frame.format : 1; // Folio 0.6.20 and older do not say it
      clearTimeout(link.helloTimer);

      // Version handshake both ways. A too-old side does not close the link: it stays up in a
      // limited mode that carries only status and update messages, so the panel can show Update.
      const minHelper = typeof frame.minHelper === 'string' ? frame.minHelper : '';
      const minApp = typeof frame.minApp === 'string' ? frame.minApp : '';
      if (protocol !== LINK_PROTOCOL) {
        const fix = protocolReply(protocol, LINK_PROTOCOL);
        link.limited = true;
        link.limitedMessage = fix.message;
        sendText(link, { t: 'limited', ok: false, need: fix.need, message: fix.message });
      } else if (minHelper && versionOlder(opts.version, minHelper)) {
        link.limited = true;
        link.limitedMessage = `Update Origami Live — this service is ${opts.version}, the extension needs ${minHelper}.`;
        sendText(link, { t: 'limited', ok: false, need: 'helper', message: link.limitedMessage });
      } else if (minApp && versionOlder(frame.appVersion ?? '0.0.0', minApp)) {
        link.limited = true;
        link.limitedMessage = `Update the Origami Folio extension — this service needs ${minApp}, the extension is ${frame.appVersion}.`;
        sendText(link, { t: 'limited', ok: false, need: 'extension', message: link.limitedMessage });
      }
      // Tell the extension what this service needs, so it can show Update on its side too.
      sendText(link, {
        t: 'hello-reply',
        ok: true,
        version: opts.version,
        minApp: SERVICE_MIN_APP,
        linkProtocol: LINK_PROTOCOL,
        ...(opts.portNote?.() ? { portNote: opts.portNote() } : {}),
        ...(opts.updateStatus?.() ? { update: opts.updateStatus() } : {}),
        ...(link.limited ? { limited: true } : {}),
      });
      opts.onHello?.();
      return;
    }
    switch (frame.t) {
      case 'ping':
        sendText(link, { t: 'pong' });
        return;
      case 'set-scope': {
        const result = opts.onSetScope?.(frame.scope) ?? { ok: true, scope: null };
        sendText(link, {
          t: 'reply',
          id: frame.id,
          ok: result.ok,
          scope: result.scope,
          ...(result.error ? { error: result.error } : {}),
        });
        return;
      }
      case 'opt-out':
        link.optedOut = true;
        opts.onOptOut?.();
        return;
      case 'helper-update':
        opts.onHelperUpdate?.();
        return;
      // M4: the user paused or resumed agent edits from the Studio's switch or header chip.
      case 'pause':
        opts.onPause?.(frame.on === true);
        return;
      // A Studio tab reports the deck it has open. It is the source of truth for that deck
      // while the tab lives; the session is dropped when its link closes.
      case 'session-open': {
        const meta = sessionMeta(frame);
        if (!meta) return;
        sessions.set(meta.sessionId, { ...meta, link, lastSeen: Date.now() });
        opts.onSessionOpen?.(meta);
        return;
      }
      case 'session-update': {
        const id = str(frame.sessionId);
        if (!id) return;
        const s = sessions.get(id);
        if (!s) return;
        if (typeof frame.title === 'string') s.title = frame.title;
        if (typeof frame.fileName === 'string') s.fileName = frame.fileName;
        if (str(frame.path)) s.path = String(frame.path);
        if (str(frame.manifestId)) s.manifestId = String(frame.manifestId);
        if (typeof frame.foldCount === 'number' && Number.isFinite(frame.foldCount)) s.foldCount = frame.foldCount;
        if (typeof frame.dirty === 'boolean') s.dirty = frame.dirty;
        if (str(frame.activeFoldId)) s.activeFoldId = String(frame.activeFoldId);
        s.lastSeen = Date.now();
        return;
      }
      case 'session-close': {
        const id = str(frame.sessionId);
        if (!id) return;
        sessions.delete(id);
        opts.onSessionClose?.(id);
        return;
      }
      case 'file-write': {
        const id = typeof frame.id === 'number' ? frame.id : undefined;
        const sessionId = str(frame.sessionId) ?? '';
        const absPath = str(frame.path) ?? '';
        const text = typeof frame.text === 'string' ? frame.text : '';
        void (async () => {
          const result = opts.onFileWrite
            ? await opts.onFileWrite(sessionId, absPath, text).catch((e: unknown) => ({ ok: false, error: String(e) }))
            : { ok: false, error: 'this service has no file writer' };
          const s = sessions.get(sessionId);
          if (s) sendText(s.link, { t: 'reply', id, sessionId, ...result });
        })();
        return;
      }
      case 'made-here': {
        const sessionId = str(frame.sessionId) ?? '';
        const q = { path: str(frame.path) ?? null, name: str(frame.name) ?? '', sha256: str(frame.sha256) ?? '' };
        void (async () => {
          const made = opts.onMadeHere ? await opts.onMadeHere(q).catch(() => false) : false;
          const s = sessions.get(sessionId);
          if (s?.link === link) sendText(link, { t: 'reply', id: frame.id, sessionId, ok: true, made });
        })();
        return;
      }
      // A reply to a request this service sent (deck-read / deck-write). Resolve the waiter;
      // an unmatched id is a reply to something else (e.g. set-scope) and is ignored.
      case 'reply': {
        const id = typeof frame.id === 'number' ? frame.id : undefined;
        if (id === undefined) return;
        const p = pending.get(id);
        if (!p || (str(frame.sessionId) ?? p.sessionId) !== p.sessionId) return; // the answer of another tab (t-s1197m)
        pending.delete(id);
        clearTimeout(p.timer);
        p.resolve(frame);
        return;
      }
      default:
        return;
    }
  };

  const handle = (link: Link, fin: boolean, opcode: number, payload: Buffer): void => {
    if (link.closing) return;
    touch(link);
    if (opcode >= 0x8) {
      if (!fin) {
        closeWith(link, 1002, 'fragmented control frame');
        return;
      }
      if (payload.length > 125) {
        closeWith(link, 1002, 'control frame too long');
        return;
      }
      if (opcode === 0x8) {
        onPeerClose(link, payload);
        return;
      }
      if (opcode === 0x9) {
        writeFrame(link, 0xa, payload);
        return;
      }
      if (opcode === 0xa) return;
      closeWith(link, 1002, 'unknown control opcode');
      return;
    }
    if (opcode === 0x1) {
      if (link.frag) {
        closeWith(link, 1002, 'new text during fragmented message');
        return;
      }
      if (fin) {
        onText(link, payload.toString('utf8'));
        return;
      }
      link.frag = [payload];
      link.fragBytes = payload.length;
      return;
    }
    if (opcode === 0x0) {
      if (!link.frag) {
        closeWith(link, 1002, 'unexpected continuation');
        return;
      }
      link.frag.push(payload);
      link.fragBytes += payload.length;
      if (link.fragBytes > MAX_PAYLOAD) {
        closeWith(link, 1009, 'message too large');
        return;
      }
      if (fin) {
        const text = Buffer.concat(link.frag).toString('utf8');
        link.frag = null;
        link.fragBytes = 0;
        onText(link, text);
      }
      return;
    }
    if (opcode === 0x2) {
      closeWith(link, 1003, 'binary frames are not supported');
      return;
    }
    closeWith(link, 1002, 'unknown opcode');
  };

  const parse = (link: Link): void => {
    while (!link.closing) {
      const head = link.queue.peek(2);
      if (!head) return;
      const b0 = head[0];
      const b1 = head[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      if ((b0 & 0x70) !== 0) {
        closeWith(link, 1002, 'reserved bits set');
        return;
      }
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let headerLen = 2;
      if (len === 126) {
        const h = link.queue.peek(4);
        if (!h) return;
        len = h.readUInt16BE(2);
        headerLen = 4;
      } else if (len === 127) {
        const h = link.queue.peek(10);
        if (!h) return;
        const big = h.readBigUInt64BE(2);
        if (big > BigInt(MAX_PAYLOAD)) {
          closeWith(link, 1009, 'frame too large');
          return;
        }
        len = Number(big);
        headerLen = 10;
      }
      if (len > MAX_PAYLOAD) {
        closeWith(link, 1009, 'frame too large');
        return;
      }
      if (!masked) {
        closeWith(link, 1002, 'client frame not masked');
        return;
      }
      // reject an over-cap fragmented message from its header, before buffering the payload
      if (opcode === 0x0 && link.frag && link.fragBytes + len > MAX_PAYLOAD) {
        closeWith(link, 1009, 'message too large');
        return;
      }
      const total = headerLen + 4 + len;
      if (link.queue.length < total) {
        // a valid frame is at most MAX_PAYLOAD + 14 bytes; a longer backlog is a broken peer
        if (link.queue.length > MAX_PAYLOAD + 14) closeWith(link, 1009, 'frame too large');
        return;
      }
      const frame = link.queue.read(total);
      if (!frame) return;
      const mask = frame.subarray(headerLen, headerLen + 4);
      const payload = frame.subarray(headerLen + 4);
      for (let i = 0; i < len; i++) payload[i] ^= mask[i & 3];
      handle(link, fin, opcode, payload);
    }
  };

  const attach = (socket: Duplex, head: Buffer): void => {
    const link: Link = {
      socket,
      helloed: false,
      optedOut: false,
      closing: false,
      limited: false,
      limitedMessage: '',
      lastFrameAt: Date.now(),
      instance: '',
      client: 'unknown',
      appVersion: '',
      format: 1,
      queue: new ByteQueue(),
      frag: null,
      fragBytes: 0,
    };
    links.add(link);
    link.helloTimer = unref(setTimeout(() => closeWith(link, 4408, 'no hello'), helloMs));
    touch(link);
    if (head.length > 0) link.queue.push(head);
    socket.on('data', (chunk: Buffer) => {
      if (link.closing) return;
      link.queue.push(chunk);
      parse(link);
      if (!link.closing && link.queue.length > MAX_PAYLOAD + 14) closeWith(link, 1009, 'frame too large');
    });
    socket.on('close', () => cleanup(link));
    socket.on('error', () => {
      cleanup(link);
      try {
        socket.destroy();
      } catch {
        /* already gone */
      }
    });
    parse(link);
  };

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    const pathname = (req.url ?? '/').split('?')[0];
    if (pathname !== '/link') {
      socket.destroy();
      return;
    }
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    const host = typeof req.headers.host === 'string' ? req.headers.host : undefined;
    if (!isAllowedOrigin(origin, opts.extensionIds) || !isLoopbackHost(host)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const key = typeof req.headers['sec-websocket-key'] === 'string' ? req.headers['sec-websocket-key'] : '';
    const version = req.headers['sec-websocket-version'];
    const upgrade = typeof req.headers.upgrade === 'string' ? req.headers.upgrade.toLowerCase() : '';
    if (key.length === 0 || version !== '13' || upgrade !== 'websocket') {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`
    );
    socket.resume();
    attach(socket, head);
  };

  opts.server.on('upgrade', onUpgrade);

  const samePath = (a: string, b: string): boolean => {
    const na = path.normalize(a);
    const nb = path.normalize(b);
    return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
  };

  /** A link whose decks an agent may read and write. An opted-out link (the user turned Origami
      Live off) is not one, even while its socket is still open: with no Allow step (t-bspcjy)
      this is what keeps Live off a refusal. */
  const reachable = (link: Link): boolean => !link.closing && !link.optedOut && link.socket.writable;

  const findSessionByPath = (absPath: string): LinkSessionMeta | undefined => {
    for (const s of sessions.values()) {
      if (!reachable(s.link)) continue;
      if (s.path && samePath(s.path, absPath)) return metaOf(s);
    }
    return undefined;
  };

  return {
    get count(): number {
      return links.size;
    },
    sendNewest(frame): boolean {
      let newest: Link | null = null;
      for (const link of links) {
        if (!link.helloed || link.optedOut || link.closing) continue;
        if (newest === null || link.lastFrameAt > newest.lastFrameAt) newest = link;
      }
      if (newest === null) return false;
      sendText(newest, frame as Record<string, unknown>);
      return true;
    },
    hasLink(): boolean {
      for (const link of links) if (link.helloed && !link.optedOut && !link.closing) return true;
      return false;
    },
    clients(): Array<{ kind: 'extension' | 'desktop'; appVersion: string }> {
      const out: Array<{ kind: 'extension' | 'desktop'; appVersion: string }> = [];
      for (const link of links) {
        if (!link.helloed || link.closing || link.client === 'unknown') continue;
        out.push({ kind: link.client, appVersion: link.appVersion });
      }
      return out;
    },
    format(): number | undefined {
      const all = [...links].filter((l) => l.helloed && !l.optedOut && !l.closing).map((l) => l.format);
      return all.length ? Math.max(...all) : undefined;
    },
    limited(): boolean {
      for (const link of links) if (link.helloed && link.limited && !link.closing) return true;
      return false;
    },
    hasHealthyLink(): boolean {
      for (const link of links) if (link.helloed && !link.limited && !link.optedOut && !link.closing) return true;
      return false;
    },
    limitedMessage(): string {
      for (const link of links) if (link.helloed && link.limited && !link.closing) return link.limitedMessage;
      return '';
    },
    optedOut(): boolean {
      for (const link of links) if (link.helloed && link.optedOut) return true;
      return false;
    },
    clientLabel(): string | undefined {
      for (const link of links) {
        if (!link.helloed || link.closing || link.optedOut || link.client === 'unknown') continue;
        return `${link.client} ${link.appVersion || '?'}`;
      }
      return undefined;
    },
    sessions(): LinkSessionMeta[] {
      // a link whose socket is gone no longer owns a live deck, even before 'close' fires
      return [...sessions.values()]
        .filter((s) => reachable(s.link))
        .map(metaOf);
    },
    session(sessionId: string): LinkSessionMeta | undefined {
      const s = sessions.get(sessionId);
      if (!s || !reachable(s.link)) return undefined;
      return metaOf(s);
    },
    sessionByPath(absPath: string): LinkSessionMeta | undefined {
      const found = findSessionByPath(absPath);
      return found;
    },
    sendToSession(sessionId: string, frame: Record<string, unknown>): boolean {
      const s = sessions.get(sessionId);
      if (!s || !reachable(s.link)) return false;
      sendText(s.link, frame);
      return true;
    },
    request(sessionId: string, frame: Record<string, unknown>, timeoutMs: number): Promise<LinkFrame> {
      return new Promise<LinkFrame>((resolve, reject) => {
        const s = sessions.get(sessionId);
        if (!s || !reachable(s.link)) {
          reject(new Error(NO_ANSWER));
          return;
        }
        const id = nextRequestId++;
        const timer = unref(
          setTimeout(() => {
            pending.delete(id);
            reject(new Error(NO_ANSWER));
          }, timeoutMs)
        );
        pending.set(id, { resolve, reject, timer, sessionId });
        sendText(s.link, { ...frame, id });
      });
    },
    async waitForSessionPath(absPath: string, timeoutMs: number): Promise<LinkSessionMeta | undefined> {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const found = findSessionByPath(absPath);
        if (found) return found;
        if (Date.now() >= deadline) return undefined;
        await new Promise<void>((r) => setTimeout(r, 50));
      }
    },
    close(): void {
      for (const link of [...links]) closeWith(link, 1001, 'service stopping');
      opts.server.off('upgrade', onUpgrade);
    },
  };
}
