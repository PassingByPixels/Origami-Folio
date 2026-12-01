/* The native-messaging manifest Chrome reads, and the extension ids the helper accepts.
   Kept apart from the host entry so the allow-list can be asserted without the disk or registry. */
import { readFileSync } from 'node:fs';
import * as path from 'node:path';

export const HOST_NAME = 'com.origami.live';
export const STORE_EXTENSION_ID = 'flhbdfakcooaomfaehhgenmmnlglhehk';
export const DEV_EXTENSION_ID = 'oghflmdefaljpkmdeeijbjbhofadhkli';
export const DEFAULT_EXTENSION_IDS = [STORE_EXTENSION_ID, DEV_EXTENSION_ID];

const parseIds = (raw: string): string[] => raw.split(/[,\s]+/).filter((id) => id.length > 0);

/** ORIGAMI_EXTENSION_ID, then extension-id.txt beside the exe, then the pinned pair. */
export function resolveExtensionIds(exeDir: string, env = process.env.ORIGAMI_EXTENSION_ID): string[] {
  const fromEnv = parseIds(env ?? '');
  if (fromEnv.length) return fromEnv;
  try {
    const fromSidecar = parseIds(readFileSync(path.join(exeDir, 'extension-id.txt'), 'utf8'));
    if (fromSidecar.length) return fromSidecar;
  } catch {
    /* no sidecar — ship the pinned pair */
  }
  return DEFAULT_EXTENSION_IDS;
}

/** The manifest object; separated from the write so tests can assert what it permits. */
export function nativeManifest(exe: string, ids: string[]): Record<string, unknown> {
  return {
    name: HOST_NAME,
    description: 'Origami Live - serves the current deck on localhost so it plays like a real web page',
    path: exe,
    type: 'stdio',
    allowed_origins: ids.map((id) => `chrome-extension://${id}/`),
  };
}

export const REG_BASES = [
  'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts',
  'HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts',
  'HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts',
  'HKCU\\Software\\Chromium\\NativeMessagingHosts',
];
