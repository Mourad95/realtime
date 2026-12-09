# Conventions agents — hub/realtime

Conventions **communes** au dépôt, lues par Claude Code et, via `AGENTS.md`,
par Codex. Celles d'une app vivent dans son `CLAUDE.md`
(`apps/realtime/CLAUDE.md`). Tout ce qu'elles citent est **dans ce dépôt** ou
dans `hub/api`. Préférences personnelles : `CLAUDE.local.md` (non versionné).

## Structure

Workspace pnpm (`pnpm-workspace.yaml`) : **une app par conteneur**, chacune
avec son `package.json`, son `tsconfig.json`, ses tests et son `CLAUDE.md`
(rôle, architecture, configuration, déploiement), lu dès qu'on ouvre un de
ses fichiers.

| App | Paquet | Rôle |
|---|---|---|
| `apps/realtime` | `@ltm/realtime` | Canal temps réel : pub/sub Redis de `hub/api` → SSE navigateur |
| `apps/reporting` | `@ltm/reporting` | Lecteur du journal `facts` de `hub/api` : fil `#ltm-app-news` (rapport du matin à venir). Pipeline et image propres (`apps/reporting/azure-pipelines.yml`) |
| `apps/assistant` | `@ltm/assistant` | Assistants LLM du HUB (ADR-0045) : `score.edit`, l'assistant Chopy de l'éditeur de partition. Pipeline et image propres (`apps/assistant/azure-pipelines.yml`) |

La racine ne porte que ce qui est commun : toolchain (`oxlint`), lockfile,
garde-fous, hooks, pipeline. Une dépendance d'app se déclare dans **son**
`package.json` (`pnpm --filter <paquet> add …`). Un paquet partagé n'entre dans
`packages/` qu'à sa troisième occurrence, pas avant.

Chaque image se construit depuis la racine, où vit le lockfile : `Dockerfile`
pour realtime, `apps/reporting/Dockerfile` pour reporting,
`apps/assistant/Dockerfile` pour l'assistant. `pnpm deploy` en extrait l'app avec
ses seules dépendances de production. Les trois sont construites et scannées par Trivy en CI, puis chargées telles quelles sur
l'hôte : rien n'y est buildé.

## Toolchain

- **Node ≥ 26.13.0**, **pnpm@12.28.0** (`packageManager` + `engines` fixés dans
  `package.json`). La CI lit la version de Node dans `.nvmrc` : une montée de
  Node touche `.nvmrc`, les `engines` de chaque `package.json` (racine et
  `apps/*`) et le `FROM` des trois Dockerfiles (tag exact, sans digest). Une
  montée de pnpm touche aussi, dans ces trois Dockerfiles, l'image
  `ghcr.io/pnpm/pnpm` (tag **et** digest) : le build échoue si elle ne suit pas
  `packageManager`. Jamais
  `npm install`.
- **TypeScript 7** (compilateur natif), **Vitest** (pas Jest), **oxlint** (pas
  ESLint : typescript-eslint ne supporte pas TypeScript 7).

Depuis la racine — chaque script est rejoué dans toutes les apps (`pnpm -r`) :

```bash
pnpm install
pnpm run lint            # oxlint type-aware — seuils, promesses, types des specs compris
pnpm build               # tsc -> apps/*/dist/
pnpm test                # build puis vitest run
pnpm run test:coverage   # avec seuils de couverture (ce que lance la CI)
pnpm run test:tooling    # tests des hooks
```

Une seule app : `pnpm --filter @ltm/realtime <script>` (`start` : `node dist/main.js`).

## Garde-fous : l'outil tranche, pas la prose

- **oxlint** (`.oxlintrc.json`, en `error`) : fichier ≤ 400 lignes de code,
  fonction ≤ 50, complexité ≤ 10, imbrication ≤ 4, paramètres ≤ 4 ; `any`
  interdit ; promesse non attendue ou passée là où un callback synchrone est
  attendu interdite. `--type-check` vérifie aussi les **specs**, que `tsc`
  ignore (le tsconfig de chaque app n'inclut que son `src/` hors specs) et que
  Vitest ne type pas.
- ⚠️ **Jamais `import type` pour une dépendance injectée.** NestJS lit le type
  des paramètres de constructeur à l'exécution (`emitDecoratorMetadata`) ; un
  `import type` l'efface et l'injection échoue au démarrage, sans erreur de
  compilation. C'est pourquoi `consistent-type-imports` n'est pas activée.
- Couverture ≥ 80 % (`apps/*/vitest.config.mts`), et 80 % visés sur les lignes
  modifiées d'une PR (`azurepipelines-coverage.yml`).
- Le hook `.claude/hooks/post-edit.mjs` rejoue oxlint sur chaque fichier
  modifié par l'agent ; la CI rejoue tout.

## Méthode de travail

- **Diff descriptible en une phrase** → le faire directement.
- **Plusieurs fichiers ou approche incertaine** → plan mode (`Shift+Tab`).
- **Chantier sur plusieurs PR** → spec autonome dans
  `docs/specs/AAAA-MM-JJ-<sujet>.md`, exécutée dans une nouvelle session.
- **Avant de rendre** → `/code-review` sur le diff.

## Où vit le reste

Le reste se charge automatiquement au bon moment. Rôle, architecture et
déploiement du canal → `apps/realtime/CLAUDE.md` (en ouvrant un de ses
fichiers). Déployer et ses pièges → skill
`deployer-realtime` (à l'invocation). Les deux régimes de test, `connectRedis`,
`Module._load` → rule `tests-socket-reelle` (en ouvrant un test ou une fixture).
Citer du code, ici et vers un autre dépôt → rule `citation-inter-depots` (en
ouvrant un `.md` ou un `.ts`). Livrer une branche → skill `ship-branch`.

## Coût des sous-agents et du contexte

`.claude/settings.json` fixe le modèle des sous-agents à Sonnet
(`CLAUDE_CODE_SUBAGENT_MODEL`) et déclenche la compaction à 20 % de la fenêtre
(`CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`, ~200k sur le 1M) : l'extraction confiée à un
`general-purpose` en Opus et un fil principal jamais compacté sont les deux
postes qui coûtent.

- Lecture, recherche, extraction → `Explore` (lit des extraits), pas
  `general-purpose` (charge les fichiers entiers). `model: "opus"` seulement pour
  un raisonnement que Sonnet ne tient pas.
- Un sous-agent par morceau **indépendant** ; en dessous de 10 fichiers, lire
  soi-même.
- Au-delà d'environ 150k de contexte : `/compact` en cours de tâche, `/clear` au
  changement de sujet.

## Git

- **`develop` = préprod, `main` = prod** ; le merge est le déploiement. Ni
  commit ni push direct : refusés par `.githooks/` (armés par `pnpm install`)
  et par la branch policy Azure.
- **Le merge dans `develop`** : la session pousse sa branche et ouvre la PR ; l'agent
  la merge seul, sans contourner de politique, aux conditions de la règle commune
  (`AGENTS.md` de ltm-workspace, § Sessions parallèles, « Merge » ; ADR-0051 amendé le
  2026-12-09) : revue par agent et `scripts/ci-locale.py` (ltm-workspace) verts sur la
  tête, sortie citée dans la PR. Le dépôt n'a ni build de PR ni relecteur requis : la
  seule policy est « Work item linking » (PR liée à un work item, une Task selon le Board ; `az repos policy list`,
  relevé du 2026-12-09), et `ci-locale` ne passe ni l'image Docker ni Trivy, que le
  pipeline de `develop` rejoue au merge. Le merge déclenche chaque pipeline dont le
  `trigger.paths` (`azure-pipelines.yml` de `apps/realtime`, `apps/reporting`,
  `apps/assistant`) correspond aux fichiers de la PR : une, plusieurs ou aucune ; sans
  run, rien n'est déployé. Relever chaque run (CI, Package, DeployPreprod) et ne pas
  déclarer la PR livrée tant qu'ils ne sont pas tous verts. `main` reste au merge humain,
  comme tout cas que la règle commune réserve à l'humain (`.claude/`, gardes dont
  `.githooks/`, ADR).
  Pas de `git merge` local suivi d'un push.
- **Une branche par chantier**, `type/sujet-en-kebab-case` ; **commit**
  `type(scope): sujet`, refusé sinon par `.githooks/commit-msg`.
- **Correctif de production** : `hotfix/*` depuis `main`, mergé dans `main` et
  `develop`.
- PR : `az repos pr create --org https://dev.azure.com/aumarmourad --project
  LTM-HUB --repository realtime --source-branch <branche> --target-branch
  develop` si `az` est installé ; sinon
  `https://dev.azure.com/aumarmourad/LTM-HUB/_git/realtime/pullrequestcreate?sourceRef=<branche>&targetRef=develop`.

- Sécurité : état et points ouverts dans `docs/securite.md`.
