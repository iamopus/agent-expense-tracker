import { defineConfig } from 'vitest/config';

// Every test file starts its own Postgres (PGlite), which takes 4 to 5 seconds on a
// busy machine. The default limit of 5 seconds made tests fail at random.
export default defineConfig({
  test: { testTimeout: 30_000, hookTimeout: 30_000 },
});
