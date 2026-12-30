/* The exe's command line, as a pure function (t-rpivvh). Nothing here runs OrigamiLive.exe, the
   SEA entry or the install flow: argv goes in, an action comes out. The last test checks that
   reading the command line writes nothing, with the install folder and the home pointed at
   temporary folders, and that the real installed exe and the real service.json are unchanged. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import * as path from 'node:path';
import { decideEntry, entryOutput } from '../src/entry.js';
import { HOST_VERSION } from '../src/version.js';

const EXE = 'C:\\Users\\someone\\Downloads\\OrigamiLive.exe';
const NODE = 'C:\\Program Files\\nodejs\\node.exe';
/** A Node SEA exe sees its own path twice: argv[0] and argv[1]. */
const packaged = (...args: string[]): string[] => [EXE, EXE, ...args];

describe('entry: the words the exe already knows keep their action', () => {
  it('maps each explicit word', () => {
    expect(decideEntry(packaged('service'), EXE)).toEqual({ action: 'service' });
    expect(decideEntry(packaged('stop'), EXE)).toEqual({ action: 'stop' });
    expect(decideEntry(packaged('status'), EXE)).toEqual({ action: 'status' });
    expect(decideEntry(packaged('script-worker'), EXE)).toEqual({ action: 'script-worker' });
    expect(decideEntry(packaged('uninstall'), EXE)).toEqual({ action: 'uninstall' });
    expect(decideEntry(packaged('mcp', '--toolsets', 'board'), EXE)).toEqual({ action: 'mcp', args: ['--toolsets', 'board'] });
    expect(decideEntry(packaged('self-replace', 'C:\\x\\OrigamiLive.exe', '4242'), EXE)).toEqual({
      action: 'self-replace',
      installed: 'C:\\x\\OrigamiLive.exe',
      oldPid: 4242,
    });
  });

  it('a Chrome launch is the native host, with or without the parent-window flag', () => {
    expect(decideEntry(packaged('chrome-extension://abc/'), EXE)).toEqual({ action: 'native-host' });
    expect(decideEntry(packaged('chrome-extension://abc/', '--parent-window=123'), EXE)).toEqual({ action: 'native-host' });
  });

  it('the dev host.cjs run by node is the native host', () => {
    expect(decideEntry([NODE, 'C:\\repo\\packages\\serve\\dist\\host.cjs'], NODE)).toEqual({ action: 'native-host' });
  });

  it('a double-click (no argument) installs; node with no script argument does nothing', () => {
    expect(decideEntry(packaged(), EXE)).toEqual({ action: 'install' });
    expect(decideEntry([NODE, 'C:\\tools\\vitest.mjs', 'run'], NODE)).toEqual({ action: 'none' });
  });
});

describe('entry: --version, --help and unknown words never install', () => {
  it.each(['--version', '-v'])('%s prints the version', (flag) => {
    expect(decideEntry(packaged(flag), EXE)).toEqual({ action: 'version' });
  });

  it.each(['--help', '-h', '/?'])('%s prints the commands', (flag) => {
    expect(decideEntry(packaged(flag), EXE)).toEqual({ action: 'help' });
  });

  it.each(['--versoin', 'install', 'help', '--VERSION', '', 'C:\\somewhere\\file.origami.html'])('the unknown word %j is named, not run', (word) => {
    expect(decideEntry(packaged(word), EXE)).toEqual({ action: 'unknown', arg: word });
  });

  it('an unknown word after a known one does not change the known one', () => {
    expect(decideEntry(packaged('status', '--json'), EXE)).toEqual({ action: 'status' });
  });

  it('a Chrome launch wins over an unknown word beside it', () => {
    expect(decideEntry(packaged('--odd', 'chrome-extension://abc/'), EXE)).toEqual({ action: 'native-host' });
  });

  it('node (a test run, a script) is never told off for its own arguments', () => {
    expect(decideEntry([NODE, 'C:\\tools\\vitest.mjs', '--version'], NODE)).toEqual({ action: 'none' });
    expect(decideEntry([NODE, 'C:\\tools\\vitest.mjs', '-h'], NODE)).toEqual({ action: 'none' });
  });

  it('the dev host answers --version and --help too, without starting the native host', () => {
    const host = 'C:\\repo\\packages\\serve\\dist\\host.cjs';
    expect(decideEntry([NODE, host, '--version'], NODE)).toEqual({ action: 'version' });
    expect(decideEntry([NODE, host, '--help'], NODE)).toEqual({ action: 'help' });
  });
});

describe('entry: what is printed', () => {
  it('--version prints the helper version on one line and exits 0', () => {
    expect(entryOutput({ action: 'version' })).toEqual({ stdout: `Origami Live ${HOST_VERSION}\n`, code: 0 });
  });

  it('--help lists every command the exe knows and exits 0', () => {
    const out = entryOutput({ action: 'help' });
    expect(out?.code).toBe(0);
    for (const word of ['service', 'mcp', 'stop', 'status', 'uninstall', '--version', '--help']) {
      expect(out?.stdout).toContain(word);
    }
    expect(out?.stdout).toContain(HOST_VERSION);
  });

  it('an unknown word gives ONE line that names it and points at --help, with a non-zero code', () => {
    const out = entryOutput({ action: 'unknown', arg: '--versoin' });
    expect(out?.code).not.toBe(0);
    expect(out?.stderr).toBe('Unknown argument "--versoin". Run OrigamiLive --help for the commands.\n');
    expect(out?.stdout).toBeUndefined();
  });

  it('actions that run something have no fixed output', () => {
    for (const a of ['service', 'stop', 'status', 'uninstall', 'native-host', 'install', 'none'] as const) {
      expect(entryOutput({ action: a })).toBeNull();
    }
  });
});

/* The real files the incident replaced. Read only: hash and time before and after. */
function snapshot(file: string): string {
  if (!existsSync(file)) return 'absent';
  const s = statSync(file);
  return `${s.size}:${s.mtimeMs}:${createHash('sha256').update(readFileSync(file)).digest('hex')}`;
}

describe('entry: reading the command line writes nothing', () => {
  const dirs: string[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('leaves the real installed exe and the real service.json unchanged, and the temporary folders empty', () => {
    const realExe = path.join(process.env.LOCALAPPDATA ?? '', 'Origami', 'Live', 'OrigamiLive.exe');
    const realService = path.join(homedir(), '.origami', 'live', 'service.json');
    const before = [snapshot(realExe), snapshot(realService)];

    const tmp = mkdtempSync(path.join(tmpdir(), 'origami-entry-'));
    dirs.push(tmp);
    const local = path.join(tmp, 'local');
    const home = path.join(tmp, 'home');
    vi.stubEnv('LOCALAPPDATA', local);
    vi.stubEnv('ORIGAMI_HOME', home);
    vi.stubEnv('ORIGAMI_LIVE_PORT', '0');

    for (const word of ['--version', '-v', '--help', '-h', '/?', '--versoin', 'install', '']) {
      const action = decideEntry(packaged(word), EXE);
      entryOutput(action);
    }

    expect(readdirSync(tmp)).toEqual([]);
    expect([snapshot(realExe), snapshot(realService)]).toEqual(before);
  });
});
