# Garde-fous de qualité et couche agent — hub/realtime

Date : 2026-09-17. Même démarche que `hub/front` et `hub/api`, adaptée à la
seule brique déjà sur la stack cible (NestJS 11 + Fastify, TypeScript 7).

## Constat

- **Aucun linter.** typescript-eslint supporte TypeScript `>=4.8.4 <6.1.0` ; ce
  service est en TypeScript 7.
- **Couverture non appliquée en CI.** La CI lançait `pnpm test`, sans
  `--coverage` : les seuils de `vitest.config.mts` ne s'y vérifiaient pas.
- **Specs jamais typées.** `tsconfig.json` les exclut, Vitest ne vérifie pas
  les types : trois erreurs réelles dormaient dans `shutdown.spec.ts` et les
  mocks de `events.controller.spec.ts`.
- **Option morte.** `coverage.all`, retirée par Vitest 4, restait en
  configuration sans effet ; c'est `coverage.include` qui intègre les fichiers
  non testés.
- **Aucun hook git**, et une consigne d'agent qui renvoyait au wiki et à un
  plan hors dépôt.

Le code, lui, respectait déjà tous les seuils : aucune dette à geler.

## Ce qui est en place

| Élément | Rôle |
|---|---|
| `.oxlintrc.json` | oxlint type-aware (tsgo) : seuils, `any`, promesses flottantes ou mal passées |
| `pnpm run lint` | `oxlint --type-check` — types des specs compris |
| `azure-pipelines.yml` | lint, tests d'outillage, build, tests avec couverture publiée |
| `azurepipelines-coverage.yml` | 80 % sur les lignes modifiées d'une PR |
| `.githooks/` | gitflow (commit/push direct refusés), Conventional Commits |
| `.claude/settings.json`, `.claude/hooks/post-edit.mjs` | permissions d'équipe, oxlint sur chaque fichier modifié par l'agent |
| `.claude/skills/ship-branch`, `deployer-realtime/nginx.md` | livrer une branche ; config nginx du canal, jusqu'ici hors dépôt |

## Décisions

- **oxlint plutôt qu'ESLint** : seul linter compatible TypeScript 7, et
  type-aware sur le compilateur natif.
- **`consistent-type-imports` exclue** : un `import type` sur une dépendance
  injectée efface la métadonnée que NestJS lit à l'exécution.
- **Pas de gel de dette** : il n'y en avait pas ; toute violation est bloquante
  dès maintenant.
