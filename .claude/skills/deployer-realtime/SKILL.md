---
name: deployer-realtime
description: Use when un déploiement de hub/realtime échoue ou doit être préparé ; quand le pipeline Azure s'arrête sur `dubious ownership` ; quand un flux SSE arrive en tampon ou n'arrive pas côté navigateur après une mise en ligne ; quand `/health` répond mais que `redis.status` n'est pas `connected` ; avant une première mise en production de ce service, qui exige deux préparations manuelles qu'aucun pipeline ne fait.
---

# Déployer hub/realtime

CI et déploiement vivent dans `azure-pipelines.yml` : install, build `tsc`,
`vitest`, puis **`develop` → préprod, `main` → prod** — même convention que
LTM-HUB-API et LTM-HUB-FRONT, adoptée le 2026-08-06. Avant cette date le canal ne
visait que la préprod, et c'est `main` qui l'y déployait : un pipeline plus ancien
que cette date ne se lit pas comme celui d'aujourd'hui.

L'étape SSH est **partagée** par les deux environnements
(`azure-templates/deploy-ssh-realtime.yml`, paramétré par hôte et par branche).
Soixante lignes de bash dupliquées auraient fini par diverger.

## Ce que fait le déploiement

1. met à jour `/home/realtime` — `git reset --hard origin/<branche>` ;
2. lance, **depuis `/home/LTM-HUB-API`** :
   `docker compose up -d --build --force-recreate --no-deps realtime`.
   C'est ce dépôt-là qui porte le `docker-compose.yml` décrivant ce service.
3. vérifie deux choses après recréation : le healthcheck Docker, **puis** que
   `/health` renvoie `redis.status = connected`. Sans ce second contrôle, un
   service démarré mais déconnecté de Redis passerait pour sain tout en étant
   muet.

## Les deux préparations manuelles de la production

Aucun pipeline ne peut les faire à la place.

1. **Le clone `/home/realtime`** — l'étape SSH le suppose existant, et il doit
   appartenir à `deploy` (voir Gotchas).
2. **Le `location /api/events` de nginx** — sans lui le flux est mis en tampon et
   le navigateur ne reçoit rien avant la fin. Configuration dans
   [`nginx.md`](nginx.md), avec le `deny` de l'endpoint interne.

## Gotchas

- ⚠️ **`dubious ownership` : ne pas ajouter de `safe.directory`.** Un clone fait
  en `root` fait échouer le pipeline dès la première commande git :
  `fatal: detected dubious ownership in repository at '/home/realtime'`. C'est la
  protection Git contre CVE-2022-24765, et elle est légitime — un
  `safe.directory` masquerait la vraie anomalie. La parade est
  `chown -R deploy:deploy /home/realtime`. `deploy` a sa propre clé Azure
  (`~/.ssh/azure_repos_ltmhub`) et appartient au groupe docker ; aucun sudo
  n'est requis. Le piège s'est produit à la mise en place du 05/08.
- ⚠️ **`--no-deps` n'est pas une optimisation.** Sans lui, `redis` est recréé, et
  l'API abandonne ioredis après 10 essais — incident du 25/07.
- ⚠️ **Un healthcheck vert ne prouve pas que le canal fonctionne.** C'est
  précisément pourquoi le pipeline lit `redis.status` en second.

## Ce qui n'est pas ici

**Deux** invariants restent dans `CLAUDE.md`, parce que les ignorer casse la
production même sans déployer soi-même : l'**ordre `realtime → api → front`** et
le fait que ce service **ne génère pas de `.env`**. Ce sont des faits sur le
système, pas des étapes d'une procédure.

`--no-deps` n'en est pas un, malgré les apparences : il n'a de sens qu'attaché à
la commande `docker compose` qu'il modifie, et cette commande est ici. Il reste
donc dans cette skill, en Gotchas, et **nulle part ailleurs**.
