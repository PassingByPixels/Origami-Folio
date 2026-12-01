/* Persistent helper state: the exact files open_deck opened outside the workspace. They are
   saved so a deck opened before a service restart is still reachable after it.

   t-bspcjy: the keys that 0.3.0 and older wrote for the Allow steps (liveDecks, imageFolders,
   agentDecks) are ignored when the file loads, and dropped when it is next written. */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';

interface GrantedAt {
  grantedAt: string;
}

export interface GrantsFile {
  files: Record<string, GrantedAt>;
}

type GrantKind = keyof GrantsFile;

/** A Set the MCP store shares; an add/clear is written to grants.json. */
class PersistedGrantSet extends Set<string> {
  constructor(
    private readonly owner: GrantStore,
    private readonly kind: GrantKind
  ) {
    super();
    for (const key of Object.keys(owner.snapshot()[kind])) super.add(key);
  }

  override add(value: string): this {
    if (!this.has(value)) {
      super.add(value);
      this.owner.record(this.kind, value);
    }
    return this;
  }

  override clear(): void {
    super.clear();
    this.owner.clear(this.kind);
  }

  override delete(value: string): boolean {
    if (!this.has(value)) return false;
    super.delete(value);
    this.owner.revoke(this.kind, value);
    return true;
  }
}

export class GrantStore {
  private data: GrantsFile;

  constructor(private readonly file: string) {
    this.data = this.load();
  }

  private load(): GrantsFile {
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<GrantsFile>;
      return { files: raw.files && typeof raw.files === 'object' ? raw.files : {} };
    } catch {
      return { files: {} };
    }
  }

  /** A copy for the grant sets to seed from; never handed out directly. */
  snapshot(): GrantsFile {
    return this.data;
  }

  record(kind: GrantKind, key: string): void {
    this.data[kind][key] = { grantedAt: new Date().toISOString() };
    this.save();
  }

  clear(kind: GrantKind): void {
    this.data[kind] = {};
    this.save();
  }

  /** Drop ONE entry and write the file. */
  revoke(kind: GrantKind, key: string): void {
    if (!(key in this.data[kind])) return;
    delete this.data[kind][key];
    this.save();
  }

  private save(): void {
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.data, null, 2)}\n`, 'utf8');
    renameSync(tmp, this.file);
  }

  /** The files open_deck opened outside the workspace. */
  files(): Set<string> {
    return new PersistedGrantSet(this, 'files');
  }
}
