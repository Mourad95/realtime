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
    coverage: {
      provider: 'v8',
      // `include` est le réglage qui rend la mesure honnête : un fichier source
      // que AUCUN test n'importe figure au rapport à 0 %, au lieu d'en être
      // absent et de faire monter la moyenne. Vitest 4 a retiré l'option
      // `all: true` qui jouait ce rôle — elle était restée ici, ignorée sans
      // avertissement ; seul le typage la refusait (vérifié le 2026-09-17 en
      // ajoutant un fichier non testé : il apparaît à 0 %).
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.spec.ts'],
      // cobertura : lu par Azure (onglet Code Coverage, couverture des lignes
      // modifiées d'une PR — azurepipelines-coverage.yml).
      reporter: ['text', 'json-summary', 'cobertura'],
      // Seuil projet (~/.claude/CLAUDE.md : « couverture ≥ 80 % sur le code
      // modifié »), désormais MESURÉ et non plus déclaré.
      //
      // Repère de départ, mesuré le 2026-08-07 avant le chantier SSE :
      // 98,63 % stmts · 90,47 % branches · 100 % funcs · 98,56 % lines.
      // L'écart avec le seuil est donc énorme, et c'est voulu : la gate
      // attrape un effondrement, pas une érosion. Une chute de 98 à 82 reste
      // verte ici — c'est à la revue de la voir. Relever le seuil au niveau
      // courant en ferait un cliquet qui rougirait sur des ajouts
      // légitimes (un provider neuf dont les branches d'erreur ne sont pas
      // toutes exerçables), pour un gain que le rapport `text` donne déjà.
      thresholds: { lines: 80, functions: 80, branches: 80, statements: 80 },
    },
  },
});
