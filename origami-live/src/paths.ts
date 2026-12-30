/* Where Origami Live keeps its per-user state. ORIGAMI_HOME moves the whole tree for tests,
   so a test never touches the real ~/.origami. */
import { homedir } from 'node:os';
import * as path from 'node:path';

export function origamiHome(): string {
  const real = path.join(homedir(), '.origami');
  const home = process.env.ORIGAMI_HOME || real;
  // t-jmlzm3: as in mcp/src/home.ts, which this small file does not load
  if (process.env.ORIGAMI_TEST_RUN && path.resolve(home) === real) throw new Error(`a test run may not use the real Origami folder ${real}: set ORIGAMI_HOME to a temp folder`);
  return home;
}

/** The Origami Live service state directory: service.json, link-token, config.json, grants.json. */
export function liveDir(): string {
  return path.join(origamiHome(), 'live');
}

/** The discovery file an MCP client reads for the loopback URL. */
export function liveConfigPath(): string {
  return path.join(origamiHome(), 'live.json');
}
