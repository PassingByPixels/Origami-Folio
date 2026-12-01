/* Where Origami Live keeps its per-user state. ORIGAMI_HOME moves the whole tree for tests,
   so a test never touches the real ~/.origami. */
import { homedir } from 'node:os';
import * as path from 'node:path';

export function origamiHome(): string {
  const override = process.env.ORIGAMI_HOME;
  return override && override.length > 0 ? override : path.join(homedir(), '.origami');
}

/** The Origami Live service state directory: service.json, link-token, config.json, grants.json. */
export function liveDir(): string {
  return path.join(origamiHome(), 'live');
}

/** The discovery file an MCP client reads for the loopback URL. */
export function liveConfigPath(): string {
  return path.join(origamiHome(), 'live.json');
}
