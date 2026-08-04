import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.spec.ts'],
    globals: false,
    // Patch bas niveau require('ioredis') -> double en mémoire, chargé avant
    // chaque fichier de test. Voir test/fixtures/patch-ioredis-require.cjs
    // pour l'explication complète (vi.mock et resolve.alias ne suffisent
    // pas : @nestjs/microservices résout ioredis via un require() CJS
    // littéral interne, en dessous de ce que Vite intercepte). N'affecte que
    // les runs de test — jamais le build de prod (tsconfig n'inclut que
    // src/, ce fichier vit sous test/).
    setupFiles: ['./test/fixtures/patch-ioredis-require.cjs'],
  },
});
