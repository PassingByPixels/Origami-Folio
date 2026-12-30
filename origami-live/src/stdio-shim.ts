/* `OrigamiLive mcp` — a stdio MCP shim. A client that only understands `command` + `args` can
   point here: the shim makes sure the service is running, then forwards each JSON-RPC message
   from stdin to the service's POST /mcp and writes the reply to stdout. */
import { ensureServiceRunning } from './launcher.js';

const NAMED_METHODS = new Set(['tools/call', 'prompts/get', 'resources/read']);

export async function runStdioShim(args: string[] = []): Promise<void> {
  const svc = await ensureServiceRunning();
  if (!svc.ok) {
    process.stderr.write(`origami-live mcp: ${svc.error}\n`);
    process.exit(1);
  }
  // M5 (t-emy797): `--toolsets board,ledger` maps to the service's query form.
  const i = args.indexOf('--toolsets');
  const spec = i !== -1 && i + 1 < args.length ? args[i + 1] : undefined;
  // t-jfpei2: search, execute and look are the default; `--surface tools` lists every tool.
  const surface = args.includes('--surface') ? args[args.indexOf('--surface') + 1] : undefined;
  if (args.includes('--surface') && surface !== 'hybrid' && surface !== 'tools') {
    process.stderr.write(`origami-live mcp: unknown surface "${surface ?? ''}". Valid: tools, hybrid\n`);
    process.exit(1);
  }
  const url = `http://127.0.0.1:${svc.port}/mcp${surface ? (surface === 'tools' ? '/all' : '/hybrid') : spec ? `?toolsets=${encodeURIComponent(spec)}` : ''}`;
  let negotiated = '2025-11-25';
  let acc = '';
  let queue: Promise<void> = Promise.resolve();

  const handle = async (line: string): Promise<void> => {
    let body: { id?: unknown; method?: string; params?: Record<string, unknown> };
    try {
      body = JSON.parse(line) as typeof body;
    } catch {
      return;
    }
    const method = typeof body.method === 'string' ? body.method : '';
    const params = body.params ?? {};
    const version = typeof params.protocolVersion === 'string' ? params.protocolVersion : negotiated;
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'mcp-protocol-version': version,
    };
    if (method) headers['mcp-method'] = method;
    if (NAMED_METHODS.has(method) && typeof params.name === 'string') headers['mcp-name'] = params.name;

    try {
      const res = await fetch(url, { method: 'POST', headers, body: line });
      if (res.status === 202 || res.status === 204) return;
      const text = await res.text();
      if (text.trim().length === 0) return;
      try {
        const json = JSON.parse(text) as { result?: { protocolVersion?: unknown } };
        if (method === 'initialize' && typeof json.result?.protocolVersion === 'string') {
          negotiated = json.result.protocolVersion;
        }
      } catch {
        /* a non-JSON body still goes through verbatim */
      }
      process.stdout.write(`${text}\n`);
    } catch (e) {
      if (body.id === undefined) return;
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: body.id ?? null, error: { code: -32603, message: `Origami Live is not reachable: ${(e as Error).message}` } })}\n`
      );
    }
  };

  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    acc += chunk;
    while (acc.includes('\n')) {
      const i = acc.indexOf('\n');
      const line = acc.slice(0, i);
      acc = acc.slice(i + 1);
      if (line.trim().length > 0) queue = queue.then(() => handle(line));
    }
  });
  process.stdin.on('end', () => {
    void queue;
  });
}
