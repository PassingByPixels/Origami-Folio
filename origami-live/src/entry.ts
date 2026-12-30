import { HOST_VERSION } from './version.js';

/* How OrigamiLive.exe reads its command line. Pure: argv in, an action out, no side effect.
   host.ts runs the action; this file never installs, stops, starts or writes anything. */

export type EntryAction =
  | { action: 'service' }
  | { action: 'mcp'; args: string[] }
  | { action: 'script-worker' }
  | { action: 'stop' }
  | { action: 'status' }
  | { action: 'uninstall' }
  | { action: 'self-replace'; installed: string | undefined; oldPid: number }
  | { action: 'native-host' }
  | { action: 'install' }
  | { action: 'version' }
  | { action: 'help' }
  | { action: 'unknown'; arg: string }
  | { action: 'none' };

/** `argv` and `execPath` are process.argv and process.execPath. */
export function decideEntry(argv: string[], execPath: string): EntryAction {
  // In a Node SEA the runtime puts the executable path in argv[1] as the "script"; drop that
  // (and the dev host.cjs path) so `OrigamiLive.exe service|mcp|stop|status` is read correctly.
  const rawArgs = argv.slice(1).filter((a) => a !== execPath && !/[\\/]host\.[cm]?js$/i.test(a));
  const mode = rawArgs[0];
  const calledByChrome = argv.some((a) => a.startsWith('chrome-extension://'));
  const devHost = /host\.[cm]?js$/.test(argv[1] ?? '');
  const isPackagedExe = !/[\\/]node(\.exe)?$/i.test(execPath);

  // A harmless question is answered by the packaged exe and the dev host only. Node running a test
  // or a script has its own arguments and is left alone.
  if (isPackagedExe || devHost) {
    if (mode === '--version' || mode === '-v') return { action: 'version' };
    if (mode === '--help' || mode === '-h' || mode === '/?') return { action: 'help' };
  }
  if (mode === 'service') return { action: 'service' };
  if (mode === 'mcp') return { action: 'mcp', args: rawArgs.slice(1) };
  if (mode === 'script-worker') return { action: 'script-worker' };
  if (mode === 'stop') return { action: 'stop' };
  if (mode === 'status') return { action: 'status' };
  if (mode === 'uninstall') return { action: 'uninstall' };
  if (mode === 'self-replace') return { action: 'self-replace', installed: rawArgs[1], oldPid: Number(rawArgs[2]) };
  if (calledByChrome || devHost) return { action: 'native-host' };
  // Only a double-click (no argument) installs. A word the exe does not know is named and ignored.
  if (isPackagedExe) return mode === undefined ? { action: 'install' } : { action: 'unknown', arg: mode };
  return { action: 'none' };
}

export interface EntryOutput {
  stdout?: string;
  stderr?: string;
  code: number;
}

const HELP = `Origami Live ${HOST_VERSION}

Run with no argument to install Origami Live for this user.

  OrigamiLive service     run the local service (MCP port, link to the browser)
  OrigamiLive mcp         a stdio MCP entry that starts the service: search, execute and look.
                          --surface tools lists every tool, --toolsets a,b some sets of them
  OrigamiLive stop        ask the running service to stop
  OrigamiLive status      print the running service's health
  OrigamiLive uninstall   remove the installed copy and the browser registration
  OrigamiLive --version   print the version (-v)
  OrigamiLive --help      print this list (-h)
`;

/** What a word prints and the exit code it ends with. Null when the action does real work. */
export function entryOutput(action: EntryAction): EntryOutput | null {
  if (action.action === 'version') return { stdout: `Origami Live ${HOST_VERSION}
`, code: 0 };
  if (action.action === 'help') return { stdout: HELP, code: 0 };
  if (action.action === 'unknown') {
    return { stderr: `Unknown argument "${action.arg}". Run OrigamiLive --help for the commands.
`, code: 2 };
  }
  return null;
}
