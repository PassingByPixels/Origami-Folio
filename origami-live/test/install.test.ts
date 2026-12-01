/* Install / uninstall path logic. Every test uses an in-memory filesystem and a recording
   registry runner, so nothing here touches the real disk, HKCU or a browser profile. The macOS
   and Linux paths are UNTESTED ON REAL HARDWARE (the release ships a Windows exe only); these
   tests pin the path rules the ticket specifies. */
import { describe, expect, it, vi } from 'vitest';
import * as path from 'node:path';
import { installLayout, installLive, uninstallLive, type InstallFs } from '../src/install.js';

const WIN_ENV = { LOCALAPPDATA: 'C:\\Users\\ana\\AppData\\Local', USERPROFILE: 'C:\\Users\\ana', HOME: 'C:\\Users\\ana' };
const MAC_ENV = { HOME: '/Users/ana' };
const LINUX_ENV = { HOME: '/home/ana' };

interface MemFs extends InstallFs {
  files: Map<string, string>;
  dirs: Set<string>;
  /** Fail this many copies with a lock error before succeeding. */
  lockedCopies: number;
}

function memFs(initial: Record<string, string> = {}): MemFs {
  const files = new Map(Object.entries(initial));
  const dirs = new Set<string>();
  return {
    files,
    dirs,
    lockedCopies: 0,
    exists(file) {
      return files.has(file) || dirs.has(file);
    },
    mkdir(dir) {
      dirs.add(dir);
    },
    copyFile(from, to) {
      if (this.lockedCopies > 0) {
        this.lockedCopies -= 1;
        throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      }
      const data = files.get(from);
      if (data === undefined) throw Object.assign(new Error(`ENOENT: ${from}`), { code: 'ENOENT' });
      files.set(to, data);
    },
    writeFile(file, text) {
      files.set(file, text);
    },
    readFile(file) {
      const data = files.get(file);
      if (data === undefined) throw new Error(`ENOENT: ${file}`);
      return data;
    },
    rm(file) {
      files.delete(file);
    },
  };
}

const winOptions = (fs: MemFs, extra: Record<string, unknown> = {}) => ({
  platform: 'win32' as const,
  env: WIN_ENV,
  sourceExe: 'C:\\Users\\ana\\Downloads\\OrigamiLive.exe',
  startService: vi.fn(),
  fs,
  ...extra,
});

describe('installLayout', () => {
  it('Windows: %LOCALAPPDATA%\\Origami\\Live, a manifest beside the copy and four HKCU keys', () => {
    const layout = installLayout('win32', WIN_ENV);
    expect(layout.dir).toBe('C:\\Users\\ana\\AppData\\Local\\Origami\\Live');
    expect(layout.exe).toBe('C:\\Users\\ana\\AppData\\Local\\Origami\\Live\\OrigamiLive.exe');
    expect(layout.manifest).toBe(path.win32.join(layout.dir, 'com.origami.live.json'));
    const keys = layout.registrations.map((r) => (r.kind === 'registry' ? r.key : r.file));
    expect(keys).toEqual([
      'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.origami.live',
      'HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\com.origami.live',
      'HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\com.origami.live',
      'HKCU\\Software\\Chromium\\NativeMessagingHosts\\com.origami.live',
    ]);
  });

  it('macOS: ~/Library/Application Support/Origami/Live and four NativeMessagingHosts manifests', () => {
    const layout = installLayout('darwin', MAC_ENV);
    expect(layout.dir).toBe('/Users/ana/Library/Application Support/Origami/Live');
    expect(layout.exe).toBe('/Users/ana/Library/Application Support/Origami/Live/OrigamiLive');
    const files = layout.registrations.map((r) => (r.kind === 'manifest' ? r.file : r.key));
    expect(files).toEqual([
      '/Users/ana/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.origami.live.json',
      '/Users/ana/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts/com.origami.live.json',
      '/Users/ana/Library/Application Support/Microsoft Edge/NativeMessagingHosts/com.origami.live.json',
      '/Users/ana/Library/Application Support/Chromium/NativeMessagingHosts/com.origami.live.json',
    ]);
  });

  it('Linux: ~/.local/share/origami/live and four ~/.config manifests', () => {
    const layout = installLayout('linux', LINUX_ENV);
    expect(layout.dir).toBe('/home/ana/.local/share/origami/live');
    expect(layout.exe).toBe('/home/ana/.local/share/origami/live/OrigamiLive');
    expect(layout.registrations.map((r) => (r.kind === 'manifest' ? r.file : r.key))).toEqual([
      '/home/ana/.config/google-chrome/NativeMessagingHosts/com.origami.live.json',
      '/home/ana/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts/com.origami.live.json',
      '/home/ana/.config/microsoft-edge/NativeMessagingHosts/com.origami.live.json',
      '/home/ana/.config/chromium/NativeMessagingHosts/com.origami.live.json',
    ]);
  });
});

describe('installLive', () => {
  it('copies the download to the fixed place, writes the manifest it points at, registers all four and starts the copy', async () => {
    const fs = memFs({ 'C:\\Users\\ana\\Downloads\\OrigamiLive.exe': 'downloaded-bytes' });
    const reg: string[][] = [];
    const startService = vi.fn();
    const result = await installLive(winOptions(fs, { runReg: (args: string[]) => reg.push(args), startService }));

    expect(result).toMatchObject({ ok: true, exe: 'C:\\Users\\ana\\AppData\\Local\\Origami\\Live\\OrigamiLive.exe' });
    expect(fs.files.get(result.exe)).toBe('downloaded-bytes');
    const manifestPath = path.win32.join(path.win32.dirname(result.exe), 'com.origami.live.json');
    const manifest = JSON.parse(fs.files.get(manifestPath)!);
    // the manifest names the INSTALLED copy, so deleting the download cannot break the helper
    expect(manifest.path).toBe(result.exe);
    expect(manifest.type).toBe('stdio');
    expect(reg).toHaveLength(4);
    expect(reg[0]).toEqual([
      'add',
      'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.origami.live',
      '/ve',
      '/t',
      'REG_SZ',
      '/d',
      manifestPath,
      '/f',
    ]);
    expect(startService).toHaveBeenCalledWith(result.exe);
  });

  it('replaces an older installed copy on reinstall', async () => {
    const installed = 'C:\\Users\\ana\\AppData\\Local\\Origami\\Live\\OrigamiLive.exe';
    const fs = memFs({
      'C:\\Users\\ana\\Downloads\\OrigamiLive.exe': 'new-build',
      [installed]: 'old-build',
    });
    const result = await installLive(winOptions(fs, { runReg: () => {} }));
    expect(result.ok).toBe(true);
    expect(fs.files.get(installed)).toBe('new-build');
  });

  it('asks the service to stop and waits when the target is locked, then finishes', async () => {
    const fs = memFs({ 'C:\\Users\\ana\\Downloads\\OrigamiLive.exe': 'bytes' });
    fs.lockedCopies = 3;
    const stopService = vi.fn(async () => {});
    const sleep = vi.fn(async () => {});
    const result = await installLive(winOptions(fs, { runReg: () => {}, stopService, sleep }));
    expect(result.ok).toBe(true);
    expect(stopService).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledTimes(3);
  });

  it('reports a locked target that never frees instead of claiming success', async () => {
    const fs = memFs({ 'C:\\Users\\ana\\Downloads\\OrigamiLive.exe': 'bytes' });
    fs.lockedCopies = 1000;
    const result = await installLive(winOptions(fs, { runReg: () => {}, stopService: async () => {}, sleep: async () => {} }));
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/another process is using it/i);
  });

  it('macOS and Linux write per-browser manifests (untested on real hardware)', async () => {
    const fs = memFs({ '/tmp/OrigamiLive': 'bytes' });
    const result = await installLive({
      platform: 'linux',
      env: LINUX_ENV,
      sourceExe: '/tmp/OrigamiLive',
      startService: () => {},
      fs,
    });
    expect(result.ok).toBe(true);
    const manifest = JSON.parse(fs.files.get('/home/ana/.config/google-chrome/NativeMessagingHosts/com.origami.live.json')!);
    expect(manifest.path).toBe('/home/ana/.local/share/origami/live/OrigamiLive');
    expect(manifest.allowed_origins).toHaveLength(2);
  });
});

describe('uninstallLive', () => {
  it('removes the keys, the manifests and the installed copy, and leaves ~/.origami alone', async () => {
    const fs = memFs({ 'C:\\Users\\ana\\Downloads\\OrigamiLive.exe': 'bytes', 'C:\\Users\\ana\\.origami\\live\\config.json': '{}' });
    const reg: string[][] = [];
    await installLive(winOptions(fs, { runReg: (args: string[]) => reg.push(args) }));

    const removed = await uninstallLive({
      platform: 'win32',
      env: WIN_ENV,
      fs,
      runReg: (args: string[]) => reg.push(args),
    });
    const installed = 'C:\\Users\\ana\\AppData\\Local\\Origami\\Live\\OrigamiLive.exe';
    expect(fs.exists(installed)).toBe(false);
    expect(fs.exists(path.win32.join(path.win32.dirname(installed), 'com.origami.live.json'))).toBe(false);
    // the user's settings and decks stay
    expect(fs.files.get('C:\\Users\\ana\\.origami\\live\\config.json')).toBe('{}');
    expect(removed.removed).toContain(installed);
    expect(reg.filter((a) => a[0] === 'delete')).toHaveLength(4);
  });
});
