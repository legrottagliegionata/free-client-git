import { defineConfig } from 'vitest/config';

// Il resto lo decide ng test: qui c'è solo ciò che vale per tutto il giro, come per i test del server.
export default defineConfig({
  test: { globalSetup: ['test/leftovers.ts'], teardownTimeout: 30_000 },
});
