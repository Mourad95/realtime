# Conventions agents — `apps/reporting`

Lecteur du journal de faits de `hub/api`. Conventions **propres à cette app** ;
toolchain, garde-fous, méthode et git : `CLAUDE.md` de la racine. Chemins cités
depuis la racine du dépôt.

## Rôle

Tout ce que l'équipe voit passer dans Slack sort d'ici, lu dans la collection
`facts` que `hub/api` écrit (`hub/api`, `services/facts/factJournal.ts`) :

- **fil** `#ltm-app-news` — un message par fait de compte (`apps/reporting/src/feed/`) ;
- **alertes** d'exploitation (`apps/reporting/src/slack/alerter.ts`) ;
- **rapport du matin** — en cours : le calcul, la mise en forme et la lecture
  des faits du jour existent (`apps/reporting/src/report/`), pas encore les
  montants ni l'envoi. Il remplacera l'Apps Script `slack-report`.

`hub/api` émet des faits sans connaître leurs lecteurs ; ce service ne leur
écrit jamais. Il ne parle qu'à l'équipe : les e-mails et Brevo restent au
worker `hub/mailing`.

## Le fil

Une boucle (`apps/reporting/src/feed/feed.service.ts`) relit `facts` toutes
les 5 s au-delà d'un point de reprise, et poste chaque fait affichable.

- **Périmètre** : les 4 faits de compte (`FEED_FACT_TYPES`,
  `apps/reporting/src/feed/feed-fact.ts`), et seulement ceux dont le relais est
  `queue`. Les paiements restent aux Workflows Stripe, qui les postent déjà
  dans le même canal : les reprendre ferait doublon.
- **Format v57 jusqu'à la bascule du rapport (T3)** : `slack-report` lit ces
  messages par regex. `apps/reporting/src/feed/feed-text.spec.ts` rejoue ses
  règles sur chaque texte produit ; un changement de libellé qui casse le
  rapport y échoue. Le webhook doit être celui de l'app Slack que le rapport
  filtre (bot `galaxyApp`).
- **E-mail en dernière ligne** : décision assumée. Lu dans `users` au moment
  de poster, jamais transporté dans le fait.
- **Garde du sujet**, la même que le worker : compte absent → rien ; compte
  exclu (`marketingExcluded`, adresse synthétique MuseHub) → rien. Un fait de
  plus de 24 h n'est plus annoncé.

### Garanties

- **Au plus une fois.** Chaque fait est réservé dans `feed_posts` (clé =
  eventId) **avant** l'envoi. Une réservation restée `processing` (arrêt
  brutal pendant l'envoi) n'est jamais renvoyée : elle passe `uncertain` au
  démarrage suivant et lève une alerte. Mieux vaut un message manquant,
  signalé, qu'un doublon dans un canal lu en direct.
- **Rien de perdu.** Le point de reprise (`feed_checkpoint`) n'avance qu'au
  `recordedAt` du dernier fait réglé, horloge de `hub/api` seule : un décalage
  d'horloge entre les deux conteneurs ne fait rien sauter. Chaque passage
  relit 2 min en arrière (`FEED_OVERLAP_MS`) ; les faits déjà réglés sont
  écartés par `feed_posts`.
- **Premier démarrage** : sans point de reprise, le fil part de maintenant et
  ne rejoue pas l'historique.
- **Réponse de Slack** (classement dans
  `apps/reporting/src/slack/slack-webhook.ts`) :
  - rien n'est parti (429, webhook révoqué, hôte injoignable) : réservation
    rendue, fil arrêté 1 min ou le temps du `Retry-After`, reprise au même fait ;
  - message refusé (`invalid_payload`…) : `failed` et alerte, le fil continue ;
  - peut-être parti (5xx, délai dépassé) : `uncertain`, jamais renvoyé, alerte
    et fil arrêté 1 min.

`feed_posts` expire à 90 jours (index TTL posé au démarrage). La lecture de
`facts` s'appuie sur l'index `feed_by_recorded_at`, posé par `hub/api`
(`services/facts/factJournal.ts`, branche `feat/facts-index-recorded-at`).

## Le rapport du matin

Le cœur est **pur** (`apps/reporting/src/report/`) : des événements du jour
entrent, un agrégat et un Block Kit sortent. Aucune entrée-sortie : les
sources et l'envoi se branchent autour.

**Ni Google Sheets ni BigQuery** (décision du 19/10) : la feuille Looker que
remplissait l'Apps Script n'est plus lue, l'espace admin de `hub/front` a pris
le relais ; la table BigQuery `slack_logs` n'avait d'autre lecteur régulier que
l'Apps Script lui-même (historique des jobs du projet, 21/07–19/10). Elles
restent en l'état, gelées. L'historique du rapport vivra dans `daily_reports`.

- `report-event.ts` : les événements comptés, sous la forme de l'Apps Script
  (`slack-report/rules.gs`). Seule leur source change : les faits au lieu des
  messages Slack.
- `aggregate.ts` : compteurs, montants, les trois taux.
- `render.ts`, `render-format.ts` : le message Slack, au caractère près.

**Tests dorés** (`apps/reporting/src/report/golden.spec.ts`) : tant que
l'Apps Script tourne (jusqu'à la bascule T3), il est la référence. Ses sorties
sont enregistrées dans `apps/reporting/test/fixtures/golden/` — trois jours
réels de `#ltm-app-news` (sans e-mail ni identifiant), un cas synthétique qui
passe par chaque branche, un jour vide, un jour à un signal de chaque sorte.
Le portage doit les reproduire à l'identique. Après une modification de
`slack-report`, régénérer depuis la racine du dépôt :

```bash
node apps/reporting/test/fixtures/golden/generate.cjs <chemin de slack-report>
```

### Les faits du jour

- `paris-day.ts` : le jour du rapport est un jour de Paris, comme celui de
  l'Apps Script (23 h ou 25 h aux changements d'heure).
- `day-facts.ts` : lit dans `facts` les types du rapport (`REPORT_FACT_TYPES`,
  `report-fact.ts`) dont `occurredAt` tombe ce jour-là, **tous relais
  confondus** (le fil, lui, ne lit que `queue`). `occurredAt` est l'heure de la
  source : un webhook rejoué le lendemain compte pour son jour.
- `from-facts.ts` : un fait → ses événements, avec les compteurs de
  `slack-report`. Les faits de compte sont vérifiés contre les règles v57
  rejouées sur le message du fil (`apps/reporting/test/v57-rules.ts`).

**Écarts voulus avec l'Apps Script**, chacun testé dans
`apps/reporting/src/report/from-facts.spec.ts` :

- conversion d'essai legacy : compte l'abonné **et** l'essai converti
  (l'Apps Script ne comptait que l'abonné) ;
- signaux Stripe legacy (annulation programmée ou retirée, pause, reprise) :
  comptés en apprentissage ; l'Apps Script n'en lisait aucun (ses règles
  exigent « · HUB ») ;
- `REVOKE`, `PRICE_INCREASE_CONFIRMED`, `OFFER_REDEEMED`, `RENEWAL_EXTENDED`,
  `DID_CHANGE_RENEWAL_PREF` : connus, non comptés ; ils ressortaient en « non
  reconnus » ;
- un fait hors contrat ou un type store inconnu ressort en « non reconnu »,
  bot `facts`, sous son type.

**Restent à 0** faute d'émetteur : Pass Culture, B2B hors stores, inscrits
Freemium (`FREEMIUM_SIGNUP` déclaré dans hub/api, jamais émis). **Montants**
(CA, remboursements, prix store, `DID_RENEW`, `REFUND`) : viendront des balance
transactions Stripe et des prix store, pas des faits.

**Index** : la lecture filtre sur `type` et `occurredAt`. `hub/api` ne pose
aujourd'hui aucun index qui la serve (`FACT_INDEXES`,
`services/facts/factJournal.ts`) ; `{type: 1, occurredAt: 1}` est à ajouter
côté `hub/api` avant la mise en service du rapport.

## Configuration

Les six variables sont décrites dans `apps/reporting/.env.example`. Le service
**refuse de démarrer** si l'une manque ou est invalide, et ne nomme que les
variables fautives : leurs valeurs portent des identifiants.

Accès propres au service, créés par un humain : utilisateur Atlas
`ltm-reporting` (lecture de `facts` et `users`, écriture dans sa base propre),
webhook du fil, webhook des alertes.

## Déploiement

Pipeline propre, `apps/reporting/azure-pipelines.yml` (`develop` → préprod,
`main` → prod), sur le modèle de hub/mcp : l'image est construite et scannée en
CI, puis chargée telle quelle sur l'hôte. Rien n'est buildé en production.

1. **CI** : lint du workspace, build, tests avec couverture.
2. **Package** : `apps/reporting/Dockerfile`, construit depuis la racine en
   `linux/amd64` ; Trivy (HIGH/CRITICAL corrigeables) bloque ; `docker save` →
   artefact `reporting-image`. Le job part sur le Mac de qui a lancé le run
   (capability `LTM_OWNER`) ; ce Mac éteint, relancer à la main avec
   `agent: n-importe-lequel`.
3. **Deploy** (`azure-templates/deploy-ssh-reporting.yml`) :
   - un run devenu périmé (la branche porte depuis une version plus récente de
     l'app) échoue sans rien déployer ;
   - le `.env` est généré à partir du groupe Library `ltm-reporting-{preprod,prod}` ;
     une variable absente fait échouer le run, nommée, sans valeur ;
   - `.env`, `docker-compose.yml`, `deploy.sh` et l'image sont déposés dans
     `DEPLOY_DIR` (`/home/deploy/ltm-reporting`) : aucun clone sur l'hôte ;
   - `deploy/deploy.sh` charge l'image, relance le conteneur `ltm-reporting`,
     puis exige après 45 s qu'il tourne sans aucun redémarrage (pas de
     serveur HTTP, donc pas de /health ; 45 s > les 30 s de sélection de
     serveur Mongo). Sinon : journal, puis retour à l'image précédente
     (tag `rollback`) et run en échec.

Arrêt : `stop_grace_period: 30s`, pour que l'envoi Slack en cours (10 s au
plus) se termine au lieu de passer `uncertain`.

**À faire une fois, par un humain, avant le premier run** : utilisateur Atlas
`ltm-reporting` ; groupes Library `ltm-reporting-{preprod,prod}` (les six
variables, `MONGO_URI` et les deux webhooks en secret) ; enregistrement du
pipeline dans Azure DevOps (fichier `apps/reporting/azure-pipelines.yml`).

## Pas encore là

- Les montants du rapport (Stripe, stores).
- Son envoi : Slack, planification, état `daily_reports`.
