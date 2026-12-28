import { configDefaults, defineConfig } from 'vitest/config';
import vue from '@vitejs/plugin-vue';

// The arena sweep runs only with `ARENA` set, which `pnpm arena` does. It is excluded here instead of skipped in the
// spec because a skipped spec still loads its imports, which include the HiGHS wasm and the 84 MB loot dataset.
const ARENA_REQUESTED = process.env.ARENA !== undefined;

// Update this when the spec moves. A path that matches nothing gives no error, and `pnpm test` would run the whole
// sweep.
const ARENA_SWEEP = 'tests/arena/invariants.spec.ts';

// The node-budget bench runs only with `BENCH` set, for the same reason.
const BENCH_REQUESTED = process.env.BENCH !== undefined;
const TUNING_BENCH = 'tests/arena/tuning-bench.spec.ts';

export default defineConfig({
  plugins: [vue()],
  // Parse the loot dataset as one JSON value instead of generating an export per key. It is only imported as a default.
  json: { stringify: true, namedExports: false },
  resolve: {
    alias: {
      '@': new URL('./src', import.meta.url).pathname,
    },
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.{test,spec}.ts'],
    // These two files only. The other specs in `tests/arena/` belong to `pnpm test`, and `pnpm arena:check` runs one of
    // them through this config.
    exclude: [
      ...configDefaults.exclude,
      ...(ARENA_REQUESTED ? [] : [ARENA_SWEEP]),
      ...(BENCH_REQUESTED ? [] : [TUNING_BENCH]),
    ],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
    },
  },
});
