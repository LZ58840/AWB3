import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    exclude: ['test/calibration/**', 'node_modules/**'],
    testTimeout: 30_000, // the default of 5 s is too short when heph runs many targets at the same time
    coverage: { include: ['src/core/**'] },
  },
});
