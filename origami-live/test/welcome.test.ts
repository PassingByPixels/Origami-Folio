/* The welcome page is generated from host/welcome.html at build time. It must name the build's
   own version (never a literal that goes stale) and describe the helper, not only Go Live. */
import { describe, expect, it } from 'vitest';
import { WELCOME_HTML } from '../src/welcome-html.js';
import { HOST_VERSION } from '../src/version.js';

describe('welcome page', () => {
  it('carries the build version, not a hard-coded one', () => {
    expect(WELCOME_HTML).toContain(`v${HOST_VERSION}`);
    expect(WELCOME_HTML).not.toContain('v0.1.1');
    expect(WELCOME_HTML).not.toContain('{{VERSION}}');
  });

  it('has the three blocks the ticket asks for', () => {
    expect(WELCOME_HTML).toContain('small helper that lets AI agents edit your decks');
    expect(WELCOME_HTML).toContain('You can close this tab and go back to Origami Folio.');
    expect(WELCOME_HTML).toContain('More info');
    expect(WELCOME_HTML).toContain('Run anyway');
  });

  it("is not the old Go Live-only page", () => {
    expect(WELCOME_HTML).not.toContain('Go Live');
    expect(WELCOME_HTML).not.toContain('Your deck is now a private web app');
    expect(WELCOME_HTML).not.toContain('What you just unlocked');
  });
});
