# Conventions agents — `apps/reporting`

Lecteur du journal de faits de `hub/api`. Conventions **propres à cette app** ;
toolchain, garde-fous, méthode et git : `CLAUDE.md` de la racine. Chemins cités
depuis la racine du dépôt.

## Rôle

Tout ce que l'équipe voit passer dans Slack sort d'ici, lu dans la collection
`facts` que `hub/api` écrit (`hub/api`, `services/facts/factJournal.ts`) :

- **fil** `#ltm-app-news` — un message par fait de compte (`apps/reporting/src/feed/`) ;
- **alertes** d'exploitation (`apps/reporting/src/slack/alerter.ts`) ;
- **rapport du matin** — chaque jour à 7 h de Paris, celui de la veille
  (`apps/reporting/src/report/`, montants dans `apps/reporting/src/stripe/` et
  `apps/reporting/src/stores/`). Il remplace l'Apps Script `slack-report` depuis T3 (2026-10-20).

Une table indexée par une chaîne libre (typée `string`) venue d'un fait, de
Stripe ou d'un store se lit par `own()` et s'écrit par `setOwn()`
(`apps/reporting/src/own.ts`) : lue directement, une clé `constructor`,
`toString` ou `__proto__` rend une valeur d'`Object.prototype` au lieu de
`undefined`. Une clé d'enum zod ou d'union typée s'indexe directement ; élargir
son type à `string` fait passer la table à `own()`.

`hub/api` émet des faits sans connaître leurs lecteurs ; ce service ne leur
écrit jamais. Raisons de ces choix : ADR-0037 du wiki
(`07-decisions/0037-reporting-hub-platform.md`). Il ne parle qu'à l'équipe : les e-mails et Brevo restent au
worker `hub/mailing`.

## Le fil

Une boucle (`apps/reporting/src/feed/feed.service.ts`) relit `facts` toutes
les 5 s au-delà d'un point de reprise, et poste chaque fait affichable.

- **Périmètre** : les 4 faits de compte (`FEED_FACT_TYPES`,
  `apps/reporting/src/feed/feed-fact.ts`), et seulement ceux dont le relais est
  `queue`. Les paiements restent aux Workflows Stripe, qui les postent déjà
  dans le même canal : les reprendre ferait doublon.
- **`store.event`** (notifications Apple/Google, `store-event-message.ts`) :
  lu aussi, **quel que soit le relais** (`journal`), mais seulement si
  `FEED_STORE_EVENTS=true` (posé en prod et en préprod, `printenv` de
  `ltm-reporting` du 2026-11-05 12:55Z). Prérequis : `hub/api` en
  `ACCOUNT_EVENTS_SINK=queue` (seul mode une fois sa PR 2124 mergée ; relevé en
  prod et en préprod le même jour), où `notifyAppNews` est muet ; sinon chaque
  notification est postée deux fois (wiki
  `03-bounded-contexts/notifications/README.md`, « Fil #ltm-app-news »). Format
  repris de `hub/api/services/slackAppNews.js` (golden :
  `test/fixtures/store-event/golden.json`, régénéré par `generate.cjs`). Pas de
  garde du sujet (comme `notifyAppNews`), sauf le compte interne (`isInternal`,
  raison `internal_account`) ; l'e-mail vient de `users` (« — » si
  le compte n'est pas résolu). Un `store.event` sandbox reste étiqueté `PREPROD`.
- **Écho de la prod en préprod** : le topic RTDN Google alimente `hub-rtdn` et
  `hub-rtdn-preprod`. La préprod ne trouve pas le compte d'un achat réel et
  journalise un fait `orphan` non sandbox : le fil l'écarte (`feed_posts`,
  raison `prod_echo`). Les achats de test (sandbox) y restent annoncés.
- **Étiquette** : `[PREPROD]` seule ; la prod n'en porte pas (`envPrefix`), pas
  plus dans le pied du message d'un `store.event`.
- **Pas de rafale d'historique** : le premier passage avec le drapeau ouvert
  pose `feed_store_events_since` (`feed_checkpoint`, une seule fois) ; seuls les
  `store.event` dont `recordedAt >=` cette date sont lus, plus la garde 24 h.
- **Format v57** : la contrainte documentée (wiki O21) venait de
  `slack-report`, qui lisait ces messages par regex ; son déclencheur est
  supprimé depuis T3, le 2026-10-20, et O21 tombe avec lui.
  `feed-text.spec.ts` rejoue les règles v57 (`test/v57-rules.ts`) sur chaque
  cas `GOLDEN`, pas sur un texte qui n'y a pas de cas. Un changement de libellé
  adapte le cas concerné, que `from-facts.spec.ts` lit aussi : le retirer ôte
  aussi la vérification des compteurs du rapport.
- **E-mail en dernière ligne** : décision assumée. Lu dans `users` au moment
  de poster, jamais transporté dans le fait.
- **Garde du sujet**, la même que le worker : compte absent → rien ; compte
  exclu (`marketingExcluded`, adresse synthétique MuseHub) → rien ; compte
  interne (`users.isInternal`, équipe ou test) → rien, raison `internal_account`
  (ajout du reporting, le worker ne l'a pas). Lu au moment de poster : un compte
  marqué après coup (`scripts/internal-accounts.js marquer`) a pu être annoncé,
  le rapport du lendemain l'exclut, lui.
  Un fait de plus de 24 h n'est plus annoncé.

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
(`services/facts/factJournal.ts`).

## Le rapport du matin

Le cœur est **pur** (`apps/reporting/src/report/`) : des événements du jour
entrent, un agrégat et un Block Kit sortent. Aucune entrée-sortie : les
sources et l'envoi se branchent autour.

**Ni Google Sheets ni BigQuery** (décision du 19/10) : la feuille Looker que
remplissait l'Apps Script n'est plus lue, l'espace admin de `hub/front` a pris
le relais ; la table BigQuery `slack_logs` n'avait d'autre lecteur régulier que
l'Apps Script lui-même (historique des jobs du projet BigQuery, relevé le
20/10 sur les jobs depuis le 22/04). Elles
restent en l'état, gelées. L'historique du rapport vivra dans `daily_reports`.

- `report-event.ts` : les événements comptés, sous la forme de l'Apps Script
  (`slack-report/rules.gs`). Seule leur source change : les faits au lieu des
  messages Slack.
- `aggregate.ts` : compteurs, montants, les trois taux.
- `render.ts` (assemblage), `render-tables.ts`, `render-details.ts`,
  `render-format.ts` : le message Slack.

**Mise en forme** (Task 601, retenue par Dimitri le 2026-12-01, conception du
quotidien **figée**) : contenu, essais, définitions, seuils et rendu mobile
dans le wiki, `03-bounded-contexts/reporting/README.md` § « La mise en forme
en tableaux (Task 601) ». Un changement de rendu passe par l'accord de
Dimitri ; un changement voulu adapte la fixture `test/fixtures/golden/render/`
concernée dans le même commit. Invariants du code :

- **Une seule référence de comparaison**, la moyenne des 7 jours précédents
  (`MEAN_LABEL`), partout : grille, alertes, tableaux. S'il manque un des 7
  jours dans `daily_reports`, ni moyenne ni alerte, et le message le dit
  (`render.ts` § `missingDayNote`) ; jamais un filet qui tombe en silence.
- **Vocabulaire** : on compte des événements, pas des personnes ; seule
  l'activation J0 compte des personnes distinctes. Le message dit
  « encaissé », jamais « CA » : ni frais Stripe ni commission des stores
  déduits.
- **Lever plutôt que couper** : `collapsed`, `header` et `context`
  (`render-format.ts`) lèvent au-delà des limites de Slack (fils 30305 et
  30353) ; l'erreur fait échouer le jour, retenté avec `report:failed`.
  `section` et `fields` coupent encore.
- **Contraintes de Slack** : une cellule vide de `table` est refusée
  (`invalid_blocks`), `table` y met « — » ; 8 lignes de tableau au plus,
  en-tête compris ; `data_visualization` jamais dans un `container`.
- **Sous-titres des sections repliées** (`render-tables.ts` § `journeySummary`,
  `moneySummary`) : vers 34 caractères au plus (troncature de Slack sur
  Android), abrégés, jamais coupés ; libellés choisis par Dimitri.
- **Seuils d'alerte** (`render-alerts.ts`, `MIN_MEAN`, `watch` des lignes de
  `render-tables.ts`) : choisis par Dimitri ; ne pas les changer sans lui.
- **Jour enregistré avant l'ajout d'un champ** (activation J0, nombre de
  remboursements) : la moyenne qui en dépend affiche « — », jamais 0.

**Tests dorés** (`apps/reporting/src/report/golden.spec.ts`) : l'Apps Script,
référence jusqu'à la bascule T3 (2026-10-20), a fourni les sorties
enregistrées dans `apps/reporting/test/fixtures/golden/` — trois jours
réels de `#ltm-app-news` (sans e-mail ni identifiant), un cas synthétique qui
passe par chaque branche, un jour vide, un jour à un signal de chaque sorte.
L'agrégat doit les reproduire à l'identique. Le Block Kit de chaque cas est
enregistré dans `test/fixtures/golden/render/` (`toMatchFileSnapshot`) ; le
`payload` de l'Apps Script n'est plus comparé depuis la mise en forme du
2026-12-01. Elles sont figées depuis T3 :
`slack-report` n'est plus la référence, et un changement voulu du rapport
adapte la fixture concernée dans le même commit. Commande qui les a produites
depuis `slack-report`, gardée pour l'historique :

```bash
node apps/reporting/test/fixtures/golden/generate.cjs <chemin de slack-report>
```

### Les faits du jour

- `paris-day.ts` : le jour du rapport est un jour de Paris, comme celui de
  l'Apps Script (23 h ou 25 h aux changements d'heure).
- `day-facts.ts` : lit dans `facts` les types du rapport (`REPORT_FACT_TYPES`,
  `report-fact.ts`) dont `occurredAt` tombe ce jour-là, **tous relais
  confondus** (le fil, lui, ne lit que `queue`). `occurredAt` est l'heure de la
  source : un webhook rejoué le lendemain compte pour son jour. Les faits d'un
  compte interne (`users.isInternal`, `internal-accounts.ts`) sont retirés, une
  requête `users` par tranche de 1000 ids, par `_id` ou `legacyId` (un fait du
  Stripe legacy peut porter l'id api-legacy) ; les ventes Stripe, argent reçu,
  restent ; le montant d'un `store.event` interne sort avec le fait.
- `from-facts.ts` : un fait → ses événements, avec les compteurs de
  `slack-report`. Les faits de compte sont vérifiés contre les règles v57
  rejouées sur le message du fil (`apps/reporting/test/v57-rules.ts`).

**Écarts voulus avec l'Apps Script** : liste et raisons dans le wiki, même
page, § « Écarts voulus avec l'Apps Script ». Chacun est testé dans
`apps/reporting/src/report/from-facts.spec.ts` (carte cadeau :
`aggregate.spec.ts`) ; un nouvel écart y ajoute son test et sa ligne au wiki.
Ceux de l'agrégat s'appliquent aux sorties de l'Apps Script dans
`golden.spec.ts` (`withGiftCardsInRevenue`) ; `orphans`, inconnu de l'Apps
Script, y est exigé à zéro. Règles du code :

- un fait hors contrat ou un type store inconnu ressort en « non reconnu »,
  sous son type ; un montant n'y disparaît jamais en silence ;
- Universe et Galaxy comptent dans la famille de l'app d'où ils sont pris
  (`service`, ou `app` du fait de paiement), en Transcription par défaut ; le
  Hub est le total des deux familles et des cartes cadeaux sans famille
  (`aggregate.ts` § `finalize`) ;
- une carte cadeau vendue entre dans l'encaissé de sa famille, son
  remboursement suit sa vente (`aggregate.ts` § `addGiftCard`, `addRefund`).

**Restent à 0** faute d'émetteur : Pass Culture, B2B hors stores, inscrits
Freemium (`FREEMIUM_SIGNUP` déclaré dans hub/api, jamais émis).

**Index** : la lecture filtre sur `type` et `occurredAt`, servie par
`report_by_type_day` (`hub/api` `FACT_INDEXES`, `services/facts/factJournal.ts`,
PR 1178, mergée ; posé au démarrage de `hub/api` par `ensureFactIndexesAtBoot`,
`config/bootstrap.js`).

### Les montants

**Stripe** (`apps/reporting/src/stripe/`) : le CA est l'encaissé brut du jour
de Paris, lu dans les balance transactions des deux comptes (HUB et legacy),
en euros réels : les taux fixes de `slack-report/currency.gs` ne servent plus. Le `revenueMetricsV2` de
`hub/api` (facturé TTC du jour UTC) reste la référence des KPI admin : deux
définitions, écart assumé.

- `balance-line.ts` (pur) classe chaque transaction d'après les types de
  Stripe (`docs.stripe.com/reports/balance-transaction-types`) : `charge`,
  `payment` → CA ; `payment_failure_refund` (prélèvement différé échoué) et
  `payment_reversal` (fonds d'un paiement repris par un partenaire bancaire) →
  CA négatif ; `refund`, `payment_refund` → remboursement ; `refund_failure` →
  remboursement négatif. Frais, virements, ajustements de litige : ignorés.
  Une reprise (CA négatif) d'un achat à l'unité ou d'une carte cadeau en déduit
  le montant sans compter une vente de plus (`addSale`, `report/aggregate.ts`).
  Une reprise seule du jour s'affiche à 0 vente dans le détail, avec un CA
  négatif dans le tableau (`render-details.ts` § `amount`, `render-tables.ts`).
  `payment_reversal` : 0 sur les deux comptes au 2026-11-24
  (`stripe_list balance_transactions type=payment_reversal`, `hasMore: false`) ;
  forme de sa source non documentée (« This transaction relates to the Stripe
  object », `docs.stripe.com/api/balance_transactions/object`, lu le 2026-11-24).
  HUB : déduite du CA de la famille de son fait de vente, cherché par
  `order_reference` (`stripe/attribute.spec.ts`, forme supposée) puis par la
  session Checkout de sa PaymentIntent (`withSessionFallback`, `stripe/stripe-day.ts`) ;
  sans fait, non déduite, alerte « paiement HUB non rattaché »
  (`stripe/stripe-day.spec.ts`). Legacy : déduite de l'apprentissage.
  **PayPal** est réglé sur le solde PayPal : Stripe écrit la balance
  transaction à 0 (`docs.stripe.com/payments/paypal/choose-settlement-preference`).
  La vente est alors lue sur sa source, charge `py_…` (`payment`) ou
  remboursement `pyr_…` (`payment_refund`, et `refund_failure` au signe
  inverse), dans la devise du client. `payment_failure_refund` et `payment_reversal`
  PayPal (charge `py_…`, au signe négatif) ne sont que des gardes, pour des cas jamais observés :
  sources et relevé dans le commentaire de `PAYPAL_SOURCES` ; celle de `payment_reversal`
  suppose une reprise totale (une reprise partielle serait déduite en entier). Hors
  euro, la balance transaction porte quand même son `exchange_rate` : la vente
  est convertie à ce taux Stripe (unités mineures × taux, devises sans
  décimales comprises), comme `hub/api` (`services/stripeSettlement.ts`,
  `montantEurDuReglement`). Une seule source de taux pour Stripe ; la BCE ne
  sert qu'aux stores (`stores/store-money.ts`). Sans taux, elle reste « non
  convertie ». Sans cette lecture, le 19/10, 31,99 € sur 4 ventes manquaient
  (relevé sur 90 jours : 266 paiements PayPal HUB, dont 6 hors euro, et 3
  legacy) ; du 19/10 au 18/11, 6 ventes PayPal hors euro (173,81 € au taux
  Stripe) étaient sorties du CA en « non converti ».
- `attribute.ts` (pur) donne la famille :
  - carte **GiftUp** (métadonnée `Gift Up Order Id`, titre lu dans
    « Gift Up: N x <titre> ») : compte legacy → apprentissage ; compte HUB →
    `giftCardFamily(titre)` : transcription si le titre nomme l'offre (SOLO,
    GALAXY, UNIVERSE, en majuscules), apprentissage sinon (décision du
    2026-11-23) ; titre illisible → `hub`, vente comme remboursement, au Hub
    seul (voir les écarts voulus). Le titre est celui de l'article Gift Up,
    jamais le nom de l'app : l'ancienne règle de `slack-report/rules.gs`,
    faite pour le libellé Zapier, mettait toutes les cartes HUB en `hub`. La
    vente compte dans le CA (voir les écarts voulus) ;
  - compte **legacy** : apprentissage, sans lire les faits (comme `familyOf`,
    `hub/api` `services/facts/stripeBillingFacts.ts`) ;
  - compte **HUB** : famille et `kind` du fait `payment.succeeded` dont
    `orderReference` égale l'`order_reference` de la PaymentIntent. Une
    référence `cs_…` sans fait se résout par la facture de sa session
    (`stripe-day.ts`). Une ligne restée sans fait, avec ou sans référence,
    repasse par la session Checkout de sa PaymentIntent
    (`checkout.sessions.list({ payment_intent })`) : l'identifiant de la
    session, puis sa facture. Du 19/10 au 18/11, 6 ventes HUB (82,07 €)
    restaient « non rattachées » faute de ce repli, chacune rattachée ainsi à
    un fait du même jour et du même montant ; une 7ᵉ (19 €, 13/11) n'a pas de
    fait, son webhook Stripe (`evt_1UbGM5DF7AdmiGB5232phuBP`) étant resté en
    `processing` dans `hub/api`. Une erreur Stripe de ces lectures, 403 et 400
    compris, fait échouer le jour, retenté toutes les 10 min avec
    `report:failed` : un rapport parti n'est plus renvoyé (`claimSend`). Le
    journal du conteneur nomme la session ou la PaymentIntent, le type et le
    statut ; les lectures partent par lots de `STRIPE_CONCURRENCY` (5).
- **Non rattaché** : une ligne HUB sans fait sort du CA, ressort en « non
  reconnu » (bot `stripe`) et dans `unattributed`, destiné à l'alerte. Le
  journal ne contient des `payment.succeeded` que depuis le 16/10 15:21 UTC :
  le remboursement d'un paiement antérieur n'a pas de fait.
- Une devise de solde autre que l'euro ressort en « non converti ». Un
  remboursement non converti (Stripe ou store) s'y déduit des ventes de sa
  devise, montant négatif ; la ligne le signale (« dont 1 remboursement
  déduit »), solde nul ou négatif compris.

Un achat ponctuel dont `hub/api` a refusé le fait (référence `cs_live_`)
ressort en « non rattaché ».

**Stores** (`apps/reporting/src/stores/`) : `priceMillis` / 1000 dans la devise
du fait, converti au taux de la BCE du jour de Paris d'`occurredAt`
(`ecb-rates.ts`, portage de `hub/api` `services/reporting/stores/ecbRates.ts` :
dernier jour publié, au plus 7 jours en arrière). Sans taux, le montant sort du
CA et s'affiche « non converti ». Fichier BCE injoignable : `eurOnly`, seul
l'euro compte.

**Index** : `saleFactsByReference` filtre sur `type` et
`payload.orderReference`, servi par l'index partiel `payment_by_order_reference`
(même PR 1178).

**Rattrapage** : les paiements HUB antérieurs au journal n'ont pas de fait ;
`hub/api` `scripts/backfill-payment-facts.js` (passe à blanc par défaut) les
journalise depuis Stripe, pour que leurs remboursements se rattachent.

### L'envoi

- **Planification** (`report.service.ts`) : à 7 h de Paris, le rapport de la
  veille. Démarré après 7 h, le service rattrape la veille si elle n'est pas
  partie. Un échec se retente toutes les 10 min jusqu'à minuit ; l'alerte
  `report:failed` part au plus une fois par heure. Les jours plus anciens se
  rejouent par la CLI.
- **État** (`report-store.ts`) : `daily_reports`, un document par jour
  (`_id` = AAAA-MM-JJ) : agrégat, ids non rattachés, taux BCE lus ou non,
  `computedAt`, et `slack.status`. Un rejeu recalcule le document.
- **Au plus un envoi par jour** : `slack` est réservé (`processing`) avant
  l'envoi. Rien de parti (`not_sent`) rend la réservation ; refusé
  (`failed`, dont `invalid_blocks` : un bloc que Slack n'accepte pas) ou peut-être posté (`uncertain`) ne se renvoie jamais et part en
  alerte. Une réservation trouvée en `processing` au démarrage (arrêt pendant
  l'envoi) passe `uncertain`, avec alerte.
- **Alertes** : lignes Stripe HUB non rattachées (20 ids au plus), taux BCE
  indisponibles, rapport refusé, incertain ou non envoyé.
- **Rejeu** (`report-cli.ts`), dans le conteneur :

  ```bash
  docker exec ltm-reporting node dist/report-cli.js --date AAAA-MM-JJ
  ```

  Recalcule le jour ; Slack ne le reçoit que s'il ne l'a jamais reçu.
- **Facultatif** : sans ses deux clés Stripe, le service démarre sans rapport
  (avertissement au démarrage) et le fil tourne ; une partie seulement
  l'empêche de démarrer.
- **Envoi coupé** (`REPORT_SLACK=false` ; sans la variable, coupé hors prod,
  car la préprod partage `#ltm-app-news` avec la prod) : le rapport est
  calculé, enregistré et ses alertes partent ; le jour est réglé `muted` en une
  écriture, sans rien poster. Le service ne le recalcule pas au démarrage ;
  une fois l'envoi rouvert, la CLI de rejeu le poste (`muted` se réserve
  comme un jour jamais tenté).

## Configuration

Les variables sont décrites dans `apps/reporting/.env.example`. Le service
**refuse de démarrer** si l'une des six obligatoires manque ou est invalide, ou
si une seule des deux clés du rapport est posée ; il ne nomme que les
variables fautives : leurs valeurs portent des identifiants.

Accès propres au service, créés par un humain : utilisateur Atlas
`ltm-reporting` (lecture de `facts` et `users`, écriture dans sa base propre),
webhook #ltm-app-news (fil et rapport), webhook des alertes, et une clé Stripe
**restreinte** (`rk_live_…`, une clé secrète `sk_` est refusée) par compte.

Clés Stripe : le rapport lit les balance transactions avec leur PaymentIntent
dépliée (`GET /v1/balance_transactions`, deux comptes) et les sessions Checkout
(`GET /v1/checkout/sessions/:id`, HUB). Ne donner que la lecture de ces
ressources. Méthode de Stripe (docs.stripe.com/keys/restricted-api-keys, lu le
19/10) : créer d'abord la clé en environnement de test et lancer la CLI de
rejeu ; une permission manquante renvoie une erreur qui la nomme.

## Déploiement

Pipeline propre, `apps/reporting/azure-pipelines.yml` (`develop` → préprod,
`main` → prod), sur le modèle de hub/mcp : l'image est construite et scannée en
CI, puis chargée telle quelle sur l'hôte. Rien n'est buildé en production.

1. **CI** : lint du workspace, build, tests avec couverture.
2. **Package** : `apps/reporting/Dockerfile`, construit depuis la racine en
   `linux/amd64` ; Trivy (HIGH/CRITICAL corrigeables) bloque ; `docker save` →
   artefact `reporting-image`. Le job prend le premier Mac du pool
   qui a la capability `docker` ; si « Docker disponible » échoue sur un Mac,
   relancer à la main avec `agent: lanceur` (Mac de qui lance, capability
   `LTM_OWNER`).
3. **Deploy** (`azure-templates/deploy-ssh-reporting.yml`) :
   - un run devenu périmé (la branche porte depuis un changement des
     `trigger.paths`) finit orange sans rien déployer : garde partagé de
     `ltm-workspace`, épinglé sur le tag `garde-run-perime-v2` ; retour arrière
     par le paramètre `retourArriere` (runbook wiki
     `06-runbooks/retour-arriere-hub-api-front.md`) ;
   - le `.env` est généré à partir du groupe Library `ltm-reporting-{preprod,prod}` ;
     une variable obligatoire absente fait échouer le run, nommée, sans
     valeur ; une variable du rapport absente n'est pas écrite ;
   - `.env`, `docker-compose.yml`, `deploy.sh` et l'image sont déposés dans
     `DEPLOY_DIR` (`/home/deploy/ltm-reporting`) : aucun clone sur l'hôte ;
   - `deploy/deploy.sh` charge l'image, relance le conteneur `ltm-reporting`,
     puis exige après 45 s qu'il tourne sans aucun redémarrage (pas de
     serveur HTTP, donc pas de /health ; 45 s > les 30 s de sélection de
     serveur Mongo). Sinon : journal, puis retour à l'image précédente
     (tag `rollback`) et run en échec.

Arrêt : `stop_grace_period: 30s`, pour que l'envoi Slack en cours (10 s au
plus) se termine au lieu de passer `uncertain`.

**Accès à créer à la main pour un environnement neuf** : utilisateur Atlas
`ltm-reporting` ; groupes Library `ltm-reporting-{preprod,prod}` (les six
variables, `MONGO_URI` et les deux webhooks en secret) ; enregistrement du
pipeline dans Azure DevOps (fichier `apps/reporting/azure-pipelines.yml`).
Pour le rapport, ensuite : `STRIPE_KEY_HUB` et `STRIPE_KEY_LEGACY` en secret
dans les deux groupes ; il poste sur `SLACK_WEBHOOK_URL_APP_NEWS`, comme le fil,
en prod seulement, sauf `REPORT_SLACK` explicite.

## Mise en service

Rapport en prod depuis le 2026-10-20, T3 faite le même jour : wiki
`03-bounded-contexts/reporting/README.md`, « État au 2026-10-20 ».
