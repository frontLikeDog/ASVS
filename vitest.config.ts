import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const root = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  esbuild: { jsx: 'automatic' },
  resolve: {
    // Array form, most specific first: object-form keys are prefix-matched in
    // insertion order, so `@asvs/domain` would swallow `@asvs/domain/director`.
    alias: [
      { find: '@asvs/domain/director', replacement: path.join(root, 'libs/domain/src/director.ts') },
      { find: '@asvs/domain', replacement: path.join(root, 'libs/domain/src/index.ts') },
      { find: '@asvs/state/director-actions', replacement: path.join(root, 'libs/state/src/director-actions.ts') },
      { find: '@asvs/state/director-source', replacement: path.join(root, 'libs/state/src/director-source.ts') },
      { find: '@asvs/state/director', replacement: path.join(root, 'libs/state/src/director.ts') },
      { find: '@asvs/state', replacement: path.join(root, 'libs/state/src/index.ts') },
      { find: '@asvs/ports', replacement: path.join(root, 'libs/ports/src/index.ts') },
      { find: '@asvs/adapters-http', replacement: path.join(root, 'libs/adapters-http/src/index.ts') },
      { find: '@asvs/render', replacement: path.join(root, 'libs/render/src/index.ts') },
      { find: '@asvs/mock-data', replacement: path.join(root, 'libs/mock-data/src/index.ts') },
      { find: '@asvs/mock-services', replacement: path.join(root, 'libs/mock-services/src/index.ts') },
      { find: '@asvs/ui', replacement: path.join(root, 'libs/ui/src/index.ts') },
      { find: '@asvs/features-project', replacement: path.join(root, 'libs/features/project-hub/src/index.ts') },
      { find: '@asvs/features-video', replacement: path.join(root, 'libs/features/video-studio/src/index.ts') },
      { find: '@asvs/features-production', replacement: path.join(root, 'libs/features/production-suite/src/index.ts') },
    ],
  },
  test: {
    environment: 'jsdom',
    include: [
      'libs/**/*.test.ts',
      'libs/**/*.test.tsx',
      'workers/**/*.test.ts',
      'apps/api/**/*.test.ts',
    ],
    setupFiles: ['vitest.setup.ts'],
    css: false,
    testTimeout: 15000,
  },
});
