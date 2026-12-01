/* A minimal RFC 6455 client for the service tests. It is hand-rolled because the service's
   upgrade guard requires an `Origin` header and Node's built-in WebSocket client cannot set
   one. It masks client frames, parses unmasked server frames (text, close, ping), and buffers
   with a chunk list so a 64 MB frame is not copied quadratically. */
import { connect } from 'node:net';
import { createHash, randomBytes } from 'node:crypto';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const DEV_ORIGIN = 'chrome-extension://oghflmdefaljpkmdeeijbjbhofadhkli';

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

export interface RawWsClient {
  messages: Array<Record<string, unknown>>;
  closeCodes: number[];
  closed: Promise<number>;
  sendText(text: string): void;
  sendClose(code: number, reason?: string): void;
  /** Low-level send: fin/mask/rsv are the framing-test knobs. */
  sendFrame(opcode: number, payload: Buffer, opts?: { fin?: boolean; mask?: boolean; rsv?: number }): void;
  /** A masked frame header only (declared length, no payload) for the over-cap test. */
  sendHeader(opcode: number, declaredLen: number): void;
  destroy(): void;
}

export function wsConnect(port: number, opts: { origin?: string | null; host?: string } = {}): Promise<RawWsClient> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    const key = randomBytes(16).toString('base64');
    const messages: Array<Record<string, unknown>> = [];
    const closeCodes: number[] = [];
    let resolveClosed!: (code: number) => void;
    const closed = new Promise<number>((r) => {
      resolveClosed = r;
    });
    let closedDone = false;
    const finish = (code: number): void => {
      if (!closedDone) {
        closedDone = true;
        resolveClosed(code);
      }
    };
    let handshakeDone = false;
    const handshakeBuf = { value: Buffer.alloc(0) };
    const queue = new ByteQueue();

    const sendFrame = (
      opcode: number,
      payload: Buffer,
      opts: { fin?: boolean; mask?: boolean; rsv?: number } = {}
    ): void => {
      const fin = opts.fin !== false;
      const mask = opts.mask !== false;
      const rsv = opts.rsv ?? 0;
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
      header[0] = (fin ? 0x80 : 0) | (rsv & 0x70) | opcode;
      if (!mask) {
        socket.write(Buffer.concat([header, payload]));
        return;
      }
      header[1] |= 0x80;
      const maskKey = randomBytes(4);
      const masked = Buffer.allocUnsafe(len);
      for (let i = 0; i < len; i++) masked[i] = payload[i] ^ maskKey[i & 3];
      socket.write(Buffer.concat([header, maskKey, masked]));
    };
    const sendText = (text: string): void => sendFrame(0x1, Buffer.from(text, 'utf8'));
    const sendClose = (code: number, reason = ''): void => {
      const r = Buffer.from(reason, 'utf8').subarray(0, 123);
      const p = Buffer.alloc(2 + r.length);
      p.writeUInt16BE(code, 0);
      r.copy(p, 2);
      sendFrame(0x8, p);
    };
    const sendHeader = (opcode: number, declaredLen: number): void => {
      const header = Buffer.allocUnsafe(10);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(declaredLen), 2);
      const maskKey = randomBytes(4);
      socket.write(Buffer.concat([header, maskKey]));
    };
    const destroy = (): void => {
      socket.destroy();
    };

    const parse = (): void => {
      while (true) {
        const head = queue.peek(2);
        if (!head) return;
        const opcode = head[0] & 0x0f;
        let len = head[1] & 0x7f;
        let headerLen = 2;
        if (len === 126) {
          const h = queue.peek(4);
          if (!h) return;
          len = h.readUInt16BE(2);
          headerLen = 4;
        } else if (len === 127) {
          const h = queue.peek(10);
          if (!h) return;
          len = Number(h.readBigUInt64BE(2));
          headerLen = 10;
        }
        const total = headerLen + len;
        if (queue.length < total) return;
        const frame = queue.read(total);
        if (!frame) return;
        const payload = frame.subarray(headerLen);
        if (opcode === 0x1) {
          try {
            messages.push(JSON.parse(payload.toString('utf8')) as Record<string, unknown>);
          } catch {
            /* ignore a non-JSON frame */
          }
        } else if (opcode === 0x8) {
          const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
          closeCodes.push(code);
          finish(code);
        } else if (opcode === 0x9) {
          sendFrame(0xa, payload);
        }
      }
    };

    const onData = (chunk: Buffer): void => {
      if (!handshakeDone) {
        handshakeBuf.value = Buffer.concat([handshakeBuf.value, chunk]);
        const idx = handshakeBuf.value.indexOf('\r\n\r\n');
        if (idx < 0) return;
        const head = handshakeBuf.value.subarray(0, idx).toString('utf8');
        const status = Number((head.split('\r\n')[0] ?? '').split(' ')[1]);
        if (status !== 101) {
          socket.off('data', onData);
          reject(new Error(`HTTP ${status}`));
          socket.destroy();
          return;
        }
        const acceptLine = head.split('\r\n').find((l) => /^sec-websocket-accept:/i.test(l));
        const accept = acceptLine ? acceptLine.split(':')[1].trim() : '';
        const expected = createHash('sha1').update(key + WS_GUID).digest('base64');
        if (accept !== expected) {
          socket.off('data', onData);
          reject(new Error('bad Sec-WebSocket-Accept'));
          socket.destroy();
          return;
        }
        handshakeDone = true;
        queue.push(Buffer.from(handshakeBuf.value.subarray(idx + 4)));
        resolve({ messages, closeCodes, closed, sendText, sendClose, sendFrame, sendHeader, destroy });
        parse();
        return;
      }
      queue.push(chunk);
      parse();
    };

    socket.on('data', onData);
    socket.on('connect', () => {
      const request = [
        'GET /link HTTP/1.1',
        `Host: ${opts.host ?? `127.0.0.1:${port}`}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        ...(opts.origin === null ? [] : [`Origin: ${opts.origin ?? DEV_ORIGIN}`]),
        '',
        '',
      ].join('\r\n');
      socket.write(request);
    });
    socket.on('error', (e) => {
      if (!handshakeDone) reject(e);
      finish(-1);
    });
    socket.on('close', () => {
      if (!handshakeDone) reject(new Error('socket closed'));
      finish(-1);
    });
  });
}
