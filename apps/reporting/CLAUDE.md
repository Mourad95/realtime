# Conventions agents — `apps/reporting`

Lecteur du journal de faits de `hub/api`. Conventions **propres à cette app** ;
toolchain, garde-fous, méthode et git : `CLAUDE.md` de la racine. Chemins cités
depuis la racine du dépôt.

## Rôle

Tout ce que l'équipe voit passer dans Slack sort d'ici, lu dans la collection
`facts` que `hub/api` écrit (`hub/api`, `services/facts/factJournal.ts`) :

- **fil** `#ltm-app-news` — un message par fait de compte (`apps/reporting/src/feed/`) ;
- **rapport du matin** et **alertes** d'exploitation — à venir (le rapport
  remplacera l'Apps Script `slack-report`).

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

## Configuration

Les six variables sont décrites dans `apps/reporting/.env.example`. Le service
**refuse de démarrer** si l'une manque ou est invalide, et ne nomme que les
variables fautives : leurs valeurs portent des identifiants.

Accès propres au service, créés par un humain : utilisateur Atlas
`ltm-reporting` (lecture de `facts` et `users`, écriture dans sa base propre),
webhook du fil, webhook des alertes.

## Pas encore là

- **Déploiement** : ni image ni pipeline pour cette app à ce jour. Le
  `Dockerfile` et `azure-pipelines.yml` de la racine ne construisent que
  `apps/realtime`.
- Le rapport du matin et ses sources (Stripe, stores).
