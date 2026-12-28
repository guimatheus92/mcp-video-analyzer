import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    pool: 'forks',
    include: ['test/smoke/**/*.test.ts'],
    env: { SERPBASE_API_KEY: '' },
    testTimeout: 30_000,
    hookTimeout: 20_000,
  },
});
