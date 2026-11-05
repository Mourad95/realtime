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

La racine ne porte que ce qui est commun : toolchain (`oxlint`), lockfile,
garde-fous, hooks, pipeline. Une dépendance d'app se déclare dans **son**
`package.json` (`pnpm --filter <paquet> add …`). Un paquet partagé n'entre dans
`packages/` qu'à sa troisième occurrence, pas avant.

Chaque image se construit depuis la racine, où vit le lockfile : `Dockerfile`
pour realtime, `apps/reporting/Dockerfile` pour reporting. `pnpm deploy` en
extrait l'app avec ses seules dépendances de production. Les deux sont
construites et scannées par Trivy en CI, puis chargées telles quelles sur
l'hôte : rien n'y est buildé.

### App prévue : `apps/assistant`

Le cœur de l'assistant LLM commun aux surfaces n'existe pas encore. Décision :
ADR-0045, **proposée**, dans le dépôt `wiki`
(`07-decisions/0045-assistant-musical-transversal.md` ; conception :
`09-plans/2026-11-05-assistant-musical-transversal-design.md`). Rien ne s'écrit
sous `apps/assistant` avant l'acceptation de l'ADR et le plan de la phase P0.

Ce que l'ADR prévoit pour ce dépôt. Ce sont des règles de conception, pas encore
un état ; si l'ADR change, ce bloc change dans la même unité de travail.

- **Pas de SDK de fournisseur LLM** : la passerelle appelle le fournisseur en
  HTTP direct. Le but est de rendre rares les changements du lockfile partagé :
  `pnpm-lock.yaml` figure dans les `trigger.paths` d'`azure-pipelines.yml` et
  d'`apps/reporting/azure-pipelines.yml`. Toute dépendance ajoutée redéploie
  donc realtime, ce qui ferme les flux SSE, **et** reporting.
- **Pas de vérification locale de jeton** : `hub/api` juge l'identité à chaque
  tour, et le conteneur d'`apps/assistant` ne doit pas recevoir `JWT_SECRET`,
  contrairement à `apps/realtime`, quel que soit son mode de déploiement : ni dans
  le bloc `environment:` de son service s'il passe par le compose de LTM-HUB-API,
  ni dans son `.env` s'il en génère un comme reporting
  (`apps/reporting/azure-templates/deploy-ssh-reporting.yml`). Source : dépôt
  `wiki`, `09-plans/2026-11-05-assistant-musical-transversal-design.md`,
  section « Authentification : `hub/api` juge chaque tour ».

À la création de l'app :

- La création elle-même change `pnpm-lock.yaml` (une entrée `importers` par app) :
  son merge redéploie realtime et reporting, même sans dépendance.
- Ce fichier change avec elle : sa ligne dans le tableau ci-dessus, son propre
  pipeline et ses `trigger.paths` (lockfile compris), et les passages qui comptent
  les apps : « Les deux sont construites » (Structure), les `engines` des
  `package.json` et le `FROM` des Dockerfiles (Toolchain).

## Toolchain

- **Node ≥ 24.22.1**, **pnpm@12.16.1** (`packageManager` + `engines` fixés dans
  `package.json`). La CI lit la version de Node dans `.nvmrc` : une montée de
  Node touche `.nvmrc`, les `engines` des trois `package.json` (racine et
  `apps/*`) et le `FROM` des deux Dockerfiles, tag **et** digest. Jamais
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
- **Le merge dans `develop` n'appartient pas à la session** : elle pousse sa
  branche et ouvre la PR ; l'équipe merge.
- **Une branche par chantier**, `type/sujet-en-kebab-case` ; **commit**
  `type(scope): sujet`, refusé sinon par `.githooks/commit-msg`.
- **Correctif de production** : `hotfix/*` depuis `main`, mergé dans `main` et
  `develop`.
- PR : `az repos pr create --org https://dev.azure.com/aumarmourad --project
  LTM-HUB --repository realtime --source-branch <branche> --target-branch
  develop` si `az` est installé ; sinon
  `https://dev.azure.com/aumarmourad/LTM-HUB/_git/realtime/pullrequestcreate?sourceRef=<branche>&targetRef=develop`.

- Sécurité : état et points ouverts dans `docs/securite.md`.
