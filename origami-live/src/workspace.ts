/* The fixed workspace the Origami Live service authors decks in. It is chosen once, stored in
   config.json, and kept across service restarts — so an agent's deck path stays valid.
   config.json also carries the one optional preference: `{ "updateCheck": false }`. */
import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { liveDir, origamiHome } from './paths.js';

export interface LiveConfig {
  workspace: string;
  /** false turns the daily GitHub release check off. Absent or true keeps it on. */
  updateCheck?: boolean;
}

/** `<Documents>\Origami Folio` — resolved from the user's home, as the ticket specifies.
    ORIGAMI_HOME (tests) relocates the whole tree, including this default. */
export function defaultWorkspace(): string {
  const home = process.env.ORIGAMI_HOME && process.env.ORIGAMI_HOME.length > 0 ? origamiHome() : homedir();
  return path.join(home, 'Documents', 'Origami Folio');
}

const configFile = (): string => path.join(liveDir(), 'config.json');

/** The stored object, or null when absent/unreadable. */
async function readRaw(): Promise<Record<string, unknown> | null> {
  try {
    const raw = JSON.parse(await fs.readFile(configFile(), 'utf8')) as unknown;
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Read config.json, creating it (and its workspace) with the default on first use. */
export async function loadConfig(): Promise<LiveConfig> {
  const dir = liveDir();
  const file = configFile();
  const raw = await readRaw();
  if (raw && typeof raw.workspace === 'string' && raw.workspace.trim().length > 0) {
    await fs.mkdir(raw.workspace, { recursive: true });
    return {
      workspace: raw.workspace,
      ...(raw.updateCheck === false ? { updateCheck: false } : {}),
    };
  }
  const workspace = defaultWorkspace();
  await fs.mkdir(workspace, { recursive: true });
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    file,
    `${JSON.stringify({ workspace, ...(raw?.updateCheck === false ? { updateCheck: false } : {}) }, null, 2)}\n`,
    'utf8'
  );
  return { workspace, ...(raw?.updateCheck === false ? { updateCheck: false } : {}) };
}

/** Merge a patch into config.json, keeping every other stored field. */
export async function saveConfig(patch: Partial<LiveConfig>): Promise<LiveConfig> {
  const current = await loadConfig();
  const next: LiveConfig = {
    ...current,
    ...(typeof patch.workspace === 'string' && patch.workspace.trim().length > 0 ? { workspace: patch.workspace } : {}),
    ...(typeof patch.updateCheck === 'boolean' ? { updateCheck: patch.updateCheck } : {}),
  };
  await fs.mkdir(path.dirname(configFile()), { recursive: true });
  await fs.mkdir(next.workspace, { recursive: true });
  await fs.writeFile(configFile(), `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return next;
}
