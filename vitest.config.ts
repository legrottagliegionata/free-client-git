import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { include: ['test/**/*.test.ts'], globalSetup: ['test/leftovers.ts'], teardownTimeout: 30_000, reporters: ['default', './test/report.ts'] },
});
