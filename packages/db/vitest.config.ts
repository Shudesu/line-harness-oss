import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Cost tests import worker helpers, and Cost Safety runs without building
// workspace packages, so resolve workspace packages to their sources.
const source = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@line-crm/db': source('./src/index.ts'),
      '@line-crm/line-sdk': source('../line-sdk/src/index.ts'),
      '@line-crm/shared': source('../shared/src/index.ts'),
    },
  },
  test: {
    environment: 'node',
    globals: false,
    include: ['test/**/*.test.ts'],
  },
});
