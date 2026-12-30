import '../../tools/run-temp.mjs';
import { defineConfig } from 'vitest/config';
import { tags } from '../../tools/speed-tag.mjs';

export default defineConfig({
  test: {
    tags,
    testTimeout: 15_000,
    hookTimeout: 20_000,
    setupFiles: ['../mcp/test/isolate-home.ts'],
  },
});
