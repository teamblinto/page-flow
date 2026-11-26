import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    // apps/web's tsconfig path, so tests can import route modules.
    alias: [
      { find: /^@\//, replacement: fileURLToPath(new URL('./apps/web/src/', import.meta.url)) },
    ],
  },
  test: {
    include: ['**/src/**/*.test.ts', 'infra/*.test.mjs'],
    exclude: ['**/node_modules/**', '**/dist/**'],
  },
});
