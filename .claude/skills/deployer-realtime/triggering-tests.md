# Jeu de déclenchement — `deployer-realtime`

Écrit **avant** le corps, description arrêtée contre lui. Rejouer après toute
modification de la `description` et après chaque montée de modèle.

## Positifs — doivent déclencher

| # | Prompt |
|---|---|
| P1 | « Le pipeline de realtime s'arrête sur le scan Trivy » |
| P2 | « Le déploiement passe mais le front ne reçoit plus rien en SSE » |
| P3 | « `/health` répond 200 mais `redis.status` n'est pas `connected` » |
| P4 | « Je dois mettre realtime en production pour la première fois » |
| P5 | « Faut-il déployer realtime avant ou après l'API ? » |
| P6 | « Le flux SSE arrive d'un coup à la fin au lieu d'être progressif » |
| P7 | « `docker compose up` sur realtime a coupé Redis, l'API a lâché » |
| P8 | « Comment le pipeline sait-il que le service est réellement sain ? » |
| P9 | « Le déploiement de realtime part-il de `develop` ou de `main` ? » |
| P10 | « Le déploiement de realtime est revenu à l'image précédente » |

## Négatifs — ne doivent PAS déclencher

| # | Prompt | Pourquoi c'est proche |
|---|---|---|
| N1 | « Le déploiement de hub/front échoue » | même famille, autre service |
| N2 | « `app.inject()` renvoie 500 sur `/api/events` » | même dépôt, sujet de test — c'est la rule `tests-socket-reelle` |
| N3 | « Comment citer un fichier de hub/api depuis ce dépôt ? » | même dépôt, sujet d'écriture — c'est la rule `citation-inter-depots` |
| N4 | « Redis est plein, comment purger les timelines ? » | mentionne Redis, sans rapport avec le déploiement |
| N5 | « Ajouter un événement au canal temps réel » | développement, pas mise en ligne |

## Passe manuelle (2026-08-21)

`skill-creator` n'est pas disponible ici ; la confrontation est manuelle, prompt
par prompt, et ce n'est donc **pas une mesure** — c'est un contrôle.

- **P1 → P10 déclenchent.** Chacun porte au moins un terme de la description :
  « déploiement », « Trivy », « image précédente », « SSE en tampon »,
  `redis.status`, « première mise en production », ou la question de l'ordre.
  P1 et P10 remplacent le 2026-10-19 deux prompts sur le clone
  `/home/realtime`, que le pipeline n'utilise plus.
- **N1 ne déclenche pas** : la description nomme `hub/realtime`, pas un
  déploiement en général.
- **N4, N5 ne déclenchent pas** : aucun terme commun ; « Redis » seul n'est pas
  un déclencheur, il n'apparaît qu'accompagné de `redis.status`.
- **N2 et N3 sont les cas serrés.** Ils portent sur le même dépôt et pourraient
  attirer une skill trop large. Ils ne déclenchent pas parce que la description
  reste bornée à la mise en ligne — mais ce sont les deux premiers à re-tester
  si elle bouge, et la raison pour laquelle ces deux sujets sont des **rules** et
  non des sections de cette skill.
