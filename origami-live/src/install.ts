/* Install Origami Live to a fixed per-user place and register it with every Chromium browser.
   The downloaded file becomes a throwaway: the service always runs the installed copy, so moving
   or deleting the download cannot break the connection.

   Windows:  %LOCALAPPDATA%\Origami\Live\OrigamiLive.exe + HKCU NativeMessagingHosts keys.
   macOS:    ~/Library/Application Support/Origami/Live/ + each browser's NativeMessagingHosts.
   Linux:    ~/.local/share/origami/live/ + each browser's NativeMessagingHosts.

   The path logic and the writes are split: installLayout() is pure and unit-tested per platform;
   installLive() takes an injectable filesystem and registry runner so a test never touches the
   real disk, HKCU or the owner's browser profile. The macOS and Linux paths are untested on real
   hardware (there is no release binary for them yet) — the ticket says to mark that. */
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import * as path from 'node:path';
import { HOST_NAME, REG_BASES, nativeManifest, resolveExtensionIds } from './manifest.js';

export type HostPlatform = 'win32' | 'darwin' | 'linux';

export const INSTALLED_EXE_NAME = 'OrigamiLive';

export interface InstallFs {
  exists(file: string): boolean;
  mkdir(dir: string): void;
  copyFile(from: string, to: string): void;
  writeFile(file: string, text: string): void;
  readFile(file: string): string;
  rm(file: string): void;
}

/** The real filesystem; a test supplies an in-memory one instead. */
export const nodeInstallFs: InstallFs = {
  exists: (file) => existsSync(file),
  mkdir: (dir) => mkdirSync(dir, { recursive: true }),
  copyFile: (from, to) => copyFileSync(from, to),
  writeFile: (file, text) => writeFileSync(file, text, 'utf8'),
  readFile: (file) => readFileSync(file, 'utf8'),
  rm: (file) => rmSync(file, { force: true }),
};

/** A registry write (Windows) or a manifest write (macOS/Linux). */
export type Registration =
  | { kind: 'registry'; key: string }
  | { kind: 'manifest'; file: string };

export interface InstallLayout {
  dir: string;
  exe: string;
  /** The manifest beside the installed copy (Windows reads this one; all platforms write it). */
  manifest: string;
  registrations: Registration[];
}

/** Paths for the TARGET platform, not the host: a test can assert the Linux layout on Windows. */
const pfor = (platform: HostPlatform): typeof path.win32 | typeof path.posix =>
  platform === 'win32' ? path.win32 : path.posix;

const winLocalAppData = (p: typeof path.win32 | typeof path.posix, env: NodeJS.ProcessEnv): string =>
  env.LOCALAPPDATA && env.LOCALAPPDATA.length > 0
    ? env.LOCALAPPDATA
    : p.join(env.USERPROFILE ?? env.HOME ?? '', 'AppData', 'Local');

const homeOf = (env: NodeJS.ProcessEnv): string => env.HOME || env.USERPROFILE || '';

const xdgConfig = (p: typeof path.win32 | typeof path.posix, env: NodeJS.ProcessEnv): string =>
  env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.length > 0 ? env.XDG_CONFIG_HOME : p.join(homeOf(env), '.config');

const xdgData = (p: typeof path.win32 | typeof path.posix, env: NodeJS.ProcessEnv): string =>
  env.XDG_DATA_HOME && env.XDG_DATA_HOME.length > 0 ? env.XDG_DATA_HOME : p.join(homeOf(env), '.local', 'share');

/** Chrome, Brave, Edge and Chromium, in the order the ticket names them. */
const MAC_BROWSER_DIRS = [
  'Google/Chrome',
  'BraveSoftware/Brave-Browser',
  'Microsoft Edge',
  'Chromium',
];

const LINUX_BROWSER_DIRS = ['google-chrome', 'BraveSoftware/Brave-Browser', 'microsoft-edge', 'chromium'];

/** The fixed install location, its manifest and every browser registration, for one platform. */
export function installLayout(platform: HostPlatform, env: NodeJS.ProcessEnv): InstallLayout {
  const p = pfor(platform);
  const manifestName = `${HOST_NAME}.json`;
  if (platform === 'win32') {
    const dir = p.join(winLocalAppData(p, env), 'Origami', 'Live');
    return {
      dir,
      exe: p.join(dir, `${INSTALLED_EXE_NAME}.exe`),
      manifest: p.join(dir, manifestName),
      registrations: REG_BASES.map((base) => ({ kind: 'registry' as const, key: `${base}\\${HOST_NAME}` })),
    };
  }
  if (platform === 'darwin') {
    const dir = p.join(homeOf(env), 'Library', 'Application Support', 'Origami', 'Live');
    const hosts = 'NativeMessagingHosts';
    return {
      dir,
      exe: p.join(dir, INSTALLED_EXE_NAME),
      manifest: p.join(dir, manifestName),
      registrations: MAC_BROWSER_DIRS.map((b) => ({
        kind: 'manifest' as const,
        file: p.join(homeOf(env), 'Library', 'Application Support', ...b.split('/'), hosts, manifestName),
      })),
    };
  }
  const dir = p.join(xdgData(p, env), 'origami', 'live');
  return {
    dir,
    exe: p.join(dir, INSTALLED_EXE_NAME),
    manifest: p.join(dir, manifestName),
    registrations: LINUX_BROWSER_DIRS.map((b) => ({
      kind: 'manifest' as const,
      file: p.join(xdgConfig(p, env), ...b.split('/'), 'NativeMessagingHosts', manifestName),
    })),
  };
}

export interface InstallOptions {
  platform: HostPlatform;
  env: NodeJS.ProcessEnv;
  /** The file the user ran; it is copied to the fixed place. */
  sourceExe: string;
  /** Run the installed copy as the detached service. */
  startService: (exe: string) => void;
  /** Ask a running service to stop so its locked exe can be replaced. */
  stopService?: () => Promise<void>;
  onInstalled?: (layout: InstallLayout) => void;
  fs?: InstallFs;
  /** Registry writes, injectable so tests never touch HKCU. */
  runReg?: (args: string[]) => void;
  extensionIds?: string[];
  sleep?: (ms: number) => Promise<void>;
}

export interface InstallResult {
  ok: boolean;
  exe: string;
  error?: string;
}

const isLockError = (error: unknown): boolean =>
  /EPERM|EBUSY|EACCES|being used by another process|Access is denied/i.test(String(error));

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const defaultReg = (args: string[]): void => {
  execFileSync('reg', args, { stdio: 'ignore' });
};

/** Copy with a lock retry: the Windows helper is locked while a browser (or the service) holds
    it, so ask the service to stop, then wait up to 5 s before giving up. */
async function copyIntoPlace(opts: InstallOptions, layout: InstallLayout, fs: InstallFs): Promise<string | null> {
  const sleep = opts.sleep ?? defaultSleep;
  let stopped = false;
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      fs.copyFile(opts.sourceExe, layout.exe);
      return null;
    } catch (error) {
      if (!isLockError(error)) return String((error as Error)?.message ?? error);
      if (!stopped && opts.stopService) {
        stopped = true;
        await opts.stopService().catch(() => {});
      }
      await sleep(100);
    }
  }
  return 'Origami Live could not replace its installed copy — another process is using it.';
}

/** Install (or reinstall) to the fixed place, register every browser, and start the service. */
export async function installLive(opts: InstallOptions): Promise<InstallResult> {
  const fs = opts.fs ?? nodeInstallFs;
  const layout = installLayout(opts.platform, opts.env);
  fs.mkdir(layout.dir);
  // Running the installed copy again is a repair, not a download: never copy a file onto itself.
  const p = pfor(opts.platform);
  const sameFile = p.resolve(opts.sourceExe).toLowerCase() === p.resolve(layout.exe).toLowerCase();
  const failure = sameFile ? null : await copyIntoPlace(opts, layout, fs);
  if (failure) return { ok: false, exe: layout.exe, error: failure };

  const ids = opts.extensionIds ?? resolveExtensionIds(layout.dir);
  const manifest = JSON.stringify(nativeManifest(layout.exe, ids), null, 2);
  fs.writeFile(layout.manifest, manifest);

  const runReg = opts.runReg ?? defaultReg;
  for (const registration of layout.registrations) {
    try {
      if (registration.kind === 'registry') {
        runReg(['add', registration.key, '/ve', '/t', 'REG_SZ', '/d', layout.manifest, '/f']);
      } else {
        fs.mkdir(p.dirname(registration.file));
        fs.writeFile(registration.file, manifest);
      }
    } catch {
      /* that browser cannot be registered here — skip it, as the old self-install did */
    }
  }

  opts.startService(layout.exe);
  opts.onInstalled?.(layout);
  return { ok: true, exe: layout.exe };
}

export interface UninstallOptions {
  platform: HostPlatform;
  env: NodeJS.ProcessEnv;
  fs?: InstallFs;
  runReg?: (args: string[]) => void;
  stopService?: () => Promise<void>;
}

/** Remove the browser registrations, the manifests and the installed copy. `~/.origami` stays. */
export async function uninstallLive(opts: UninstallOptions): Promise<{ removed: string[] }> {
  const fs = opts.fs ?? nodeInstallFs;
  const layout = installLayout(opts.platform, opts.env);
  const runReg = opts.runReg ?? defaultReg;
  const removed: string[] = [];
  await opts.stopService?.().catch(() => {});
  for (const registration of layout.registrations) {
    try {
      if (registration.kind === 'registry') {
        runReg(['delete', registration.key, '/f']);
        removed.push(registration.key);
      } else if (fs.exists(registration.file)) {
        fs.rm(registration.file);
        removed.push(registration.file);
      }
    } catch {
      /* already absent */
    }
  }
  for (const file of [layout.manifest, layout.exe]) {
    try {
      if (fs.exists(file)) {
        fs.rm(file);
        removed.push(file);
      }
    } catch {
      /* already absent */
    }
  }
  return { removed };
}

/** The real service start: the installed copy, detached. */
export function startInstalledService(exe: string): void {
  const child = spawn(exe, ['service'], { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
}


