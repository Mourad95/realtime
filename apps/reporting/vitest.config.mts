import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.spec.ts'],
    globals: false,
    coverage: {
      provider: 'v8',
      // Un fichier qu'aucun test n'importe figure à 0 % au lieu d'être absent
      // (même réglage que apps/realtime/vitest.config.mts).
      include: ['src/**/*.ts'],
      // `main.ts` ne fait que démarrer le contexte Nest : son câblage est testé
      // par `app.module.spec.ts`. `healthcheck.ts` n'appelle que `checkHeartbeat`
      // (`heartbeat.spec.ts`) et termine le processus.
      exclude: ['src/**/*.spec.ts', 'src/main.ts', 'src/healthcheck.ts'],
      reporter: ['text', 'json-summary', 'cobertura'],
      thresholds: { lines: 80, functions: 80, branches: 80, statements: 80 },
    },
  },
});
