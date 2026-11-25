---
name: ship-branch
description: Vérifier, pousser la branche courante de hub/realtime et ouvrir la PR vers develop. À lancer quand le chantier est prêt à relire.
disable-model-invocation: true
---

# Livrer la branche courante

Effet de bord : pousse et ouvre une PR. **Jamais** de merge local dans `develop`
ni `main` — le merge appartient à l'équipe, et le merge EST le déploiement.

## 1. Préconditions

- Branche courante ≠ `develop`, `main` ; nom `type/sujet-en-kebab-case`.
- `git status` propre ; sinon demander quoi faire du travail non commité.

## 2. Vérifier, en s'arrêtant au premier échec

```bash
pnpm run lint            # oxlint type-aware, specs comprises
pnpm run test:tooling
pnpm run build
pnpm run test:coverage   # seuils compris
```

Un échec se corrige à la cause, puis on relance. Ne pas contourner
(`--no-verify`, règle désactivée, test `skip`).

## 3. Pousser et ouvrir la PR

```bash
git push -u origin HEAD
az repos pr create --org https://dev.azure.com/aumarmourad \
  --project LTM-HUB --repository realtime \
  --source-branch "$(git branch --show-current)" --target-branch develop \
  --title "<type(scope): sujet>" --description "<corps>"
```

Sans `az` (`command -v az` vide) : ne pas l'installer d'office ; donner
`https://dev.azure.com/aumarmourad/LTM-HUB/_git/realtime/pullrequestcreate?sourceRef=<branche>&targetRef=develop`
et le corps de PR à coller.

Corps de PR : le problème, ce qui change, comment c'est vérifié (commandes et
résultats réels), ce qui reste hors périmètre.

## Gotchas

- ⚠️ **Ordre de déploiement : `realtime` → `api` → `front`.** Le dire dans la PR
  si le changement touche le contrat du canal (noms d'événements, forme des
  payloads) : `hub/api` et `hub/front` ne doivent pas partir avant.
- L'image est construite et scannée par Trivy dans le stage `Package` du
  pipeline. Le stage n'a pas de condition de branche : il tourne seul après un
  merge dans `develop` ou `main` (trigger ; aucun build de PR, `az repos policy
  list` vide le 2026-11-25), et sur la branche par un lancement manuel du
  pipeline, qui le rejoue avant le merge. En local, un changement de
  `Dockerfile` se vérifie par `docker build --platform linux/amd64 .` ; un échec
  de `Package` bloque le déploiement et garde l'ancienne image.
