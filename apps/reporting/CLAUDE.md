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

**Mise en forme** (choisie le 2026-12-01 sur essais dans un canal privé, Task
601, variante F, essais I à M1) : en-tête au jour de la semaine ; grille des
chiffres clés (inscriptions, nouveaux abonnements, solde d'abonnements,
encaissé net), une case chacun en champs de `section` : valeur et écart à la
moyenne 7 j (`render-headline.ts`) ; bloc **À surveiller**
(`render-alerts.ts`) ; deux sections repliées (`container`), chacune titre,
résumé et tableau : **Parcours** (inscriptions, premières
utilisations, activation J0, essais, paiements abandonnés, nouveaux
abonnements, abonnements / 100 premières utilisations) et tableau
**Encaissements et départs** (encaissé brut, remboursements (€ / nb),
encaissé net, impayés en relance, intentions de résiliation,
désabonnements, solde d'abonnements), colonnes Hub, moyenne du Hub sur les 7
jours précédents, puis Transcr. et Appr. ; sous
chaque tableau, un `context` du détail (langues, apps, offres, stores, signaux
hors tableau, litiges, part du Hub hors familles quand la colonne Hub
n'est pas la somme des deux autres…), 3 entrées par liste au plus, plateformes
en mots (les emojis 📱 💻 🍏 🤖 se lisaient mal sans légende) ; graphique
`data_visualization` de l'encaissé brut par famille sur 14 jours ; contrôles
(non convertis, orphelines, non reconnus).

- **Une seule référence** : la moyenne des 7 jours précédents, partout (grille,
  alertes, tableaux). L'essai I comparait aussi au même jour J-7 et aux 7 jours
  glissants face aux 7 précédents : trois références pour un message,
  « fourre-tout » (Dimitri, 2026-12-01). La tendance de la semaine va au
  rapport hebdomadaire ; une moyenne 28 j, s'il en faut une, aussi.
- **Encaissé, pas CA** (2026-12-01) : ce que le rapport additionne n'est pas un
  chiffre d'affaires comptable. Stripe : montant débité au client (balance
  transaction `amount`), frais Stripe non déduits (`balance-line.ts`). Stores :
  prix client de la notification (`priceMillis`), commission Apple / Google non
  déduite ; TVA incluse ou non côté stores : non vérifié (Task 645).
- **Vocabulaire** (essai L, 2026-12-01) : on compte des événements, pas des
  personnes. « Nouveaux abonnements » et « Inscriptions » le disent ; seule
  l'activation J0 compte des personnes distinctes. « Paiements abandonnés » :
  session Stripe Checkout expirée sans paiement (« paniers expirés » se
  confondait avec les relances panier du détail). « Encaissements et départs »
  plutôt que « Revenus et rétention » : le tableau ne mesure ni revenu
  comptable ni rétention.
- **Sections repliées** (essai M1, retenu par Dimitri le 2026-12-01) : bloc
  `container`, replié par défaut, pleine largeur ; titre et sous-titre visibles
  sans clic, tableau et détail au clic. Le sous-titre donne deux chiffres du
  Hub que la grille ne montre pas, abrégés plutôt que coupés : « J0 59,4 % ·
  307 1res utilisations », « 15 impayés · 14 intent. de résil. »
  (`render-tables.ts` § `journeySummary`, `moneySummary`) ; Slack sur Android
  tronque le sous-titre vers 34 caractères (libellés choisis par Dimitri le
  2026-12-01). Impayés et intentions sont aussi surveillés : un jour d'alerte,
  ils figurent dans les deux. `collapsed` lève au-delà de 10 blocs ou de 150
  caractères au lieu de couper (fil 30305). Ouvertes (essai M2), elles prenaient toute la largeur du
  canal pour des tableaux étroits. Le graphique reste hors section : Slack
  n'admet pas `data_visualization` dans un `container` (docs.slack.dev, bloc
  container, lu le 2026-12-01). Webhook entrant : accepté (essai du code,
  réponse 200). Android, vérifié par Dimitri le 2026-12-01 (essai O) :
  sections, sous-titres, graphique, chiffres clés et alertes lisibles. Un
  tableau déplié reste mal lu : la colonne des libellés prend presque toute la
  largeur, même le Hub demande un défilement, et les libellés disparaissent en
  défilant ; `table` n'a ni largeur de colonne ni colonne figée
  (`column_settings` : `align` et `is_wrapped` seuls). Limite acceptée pour le
  quotidien, conception figée ; un rendu sans tableau s'essaiera pour les trois
  rapports (Task 650). Hub et Moy. 7 j adjacents, en-têtes courts : validés.
  iOS : non vérifié.
- **Graphique** : barres juxtaposées par famille. Pas d'empilement : le bloc
  `data_visualization` n'en propose pas (« For multiple series, bars are
  grouped by label », docs.slack.dev, lu le 2026-12-01).
- **Remboursements** : montant et nombre (« 133,81 € (2) », nombre annoncé par
  le libellé « (€ / nb) » : en toutes lettres, la cellule élargissait le tableau),
  pour qu'un seul remboursement annuel ne passe pas pour une vague ; un échec
  de remboursement déduit son montant sans se compter (`aggregate.ts` §
  `refundCount`).

- **Blocs `table` et `data_visualization`** : acceptés par le webhook entrant
  (essais du 2026-12-01, réponse 200). Une cellule vide est refusée
  (`invalid_blocks`) : `table` y met « — ». Au-delà d'environ 8 lignes, Slack sur
  ordinateur coupe le tableau d'un fondu : 8 lignes au plus, en-tête compris.
- **Abonnements / 100 premières utilisations** : abonnements du jour pour 100
  premières utilisations du jour, Hub compris (Hub : sur les premières
  utilisations des deux familles, décision du 2026-12-01). Deux flux du même
  jour, pas une cohorte : les abonnés ne sont pas forcément ceux des premières
  utilisations, d'où l'absence de « % », qui le ferait lire comme un taux de
  conversion. La conversion par cohorte (J0, J7, J30) : Task 646. `hub.rate` de
  l'agrégat (abonnés / inscrits) reste enregistré, sans affichage.
- **Activation J0** (`aggregate.ts` § `sameDayActive`) : comptes
  inscrits ce jour-là qui ont aussi une première utilisation ce jour-là, en
  personnes distinctes, par famille et au Hub (une app ou plus) ; en part des
  inscrits. Lu sur les `userId` des faits `account.signed_up` et
  `app.first_used`. Un jour enregistré avant l'ajout n'a pas le champ : la
  moyenne de la ligne affiche « — » tant qu'un des 7 jours ne l'a pas (rejeu
  par la CLI, écriture en prod, ou 7 jours après la livraison).
- **Solde d'abonnements** : abonnements du jour moins désabonnements, toutes origines
  (web, stores, legacy). Un flux, pas l'évolution du parc : le parc n'est pas lu.
- **Moyenne 7 j** : moyenne du Hub sur les 7 jours qui précèdent le rapport,
  au dixième pour un compteur ; un rapport de flux rapporte les sommes, pas la
  moyenne des rapports. Absente s'il manque un des 7 jours : une ligne le dit
  sous les chiffres clés (« Moyenne 7 j indisponible : aucun rapport enregistré
  pour le 03/12 »), sinon le filet tombait en silence. Elle remplace la
  colonne du même jour J-7 (essai H), trop bruitée pour un seul jour. Un jour
  enregistré sous une ancienne règle (cartes cadeaux hors encaissé avant le
  2026-11-23) entre tel quel dans la moyenne.
- **À surveiller** : une ligne par indicateur du Hub qui va mal, « 🔴
  Désabonnements : *24* contre 11,1 en moyenne (+115 %) » : à au moins 50 % de
  sa moyenne 7 j, dans le sens défavorable de la ligne (`watch.worse`,
  `render-tables.ts`), sur une moyenne d'au moins `MIN_MEAN` (5) ; la plus
  forte d'abord, 3 au plus, le reste compté. Seuils choisis par Dimitri le
  2026-12-01. Le plancher vaut aussi pour la grille : en dessous, la case
  montre la moyenne, pas un écart en % (0,14 abonnement de moyenne donnait
  « +2043 % »). Il vaut aussi pour les euros : pas de seuil propre aux montants
  avant d'avoir regardé leur historique.
  - Remboursements : alerte à partir de **2** remboursements dans la journée,
    nombre affiché (« 133,81 € (2) ») ; un remboursement isolé, souvent un
    geste du SAV, reste dans le tableau. Une alerte pour un remboursement isolé
    exceptionnel, et des seuils par fournisseur (stores, que l'équipe ne
    pilote pas), sont à étudier sur l'historique.
  - Encaissé : le **brut** est surveillé à la baisse, pas le net : un gros
    remboursement prenait sinon deux lignes d'alerte pour une seule cause. Le
    brut compte aussi les renouvellements, pas seulement les nouvelles ventes.
  - Non surveillés : encaissé net, rapport pour 100, activation J0, solde. Une
    hausse de l'encaissé n'alerte plus : sous ⚠️, elle se lisait comme un
    problème (essai I).
  - Décisions du 2026-12-01, revue de la PR 4000 (fils 30250 à 30255).
- **Historique** (`report-store.ts` § `history`) : le rapport relit dans
  `daily_reports` les 13 jours qui précèdent ; un jour absent est omis (pas de
  moyenne ni d'alerte sans les 7 jours précédents, pas de graphique sous deux
  jours).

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

**Écarts voulus avec l'Apps Script**, chacun testé dans
`apps/reporting/src/report/from-facts.spec.ts` :

- conversion d'essai legacy : compte l'abonné **et** l'essai converti
  (l'Apps Script ne comptait que l'abonné) ;
- signaux Stripe legacy (annulation programmée ou retirée, pause, reprise) :
  comptés en apprentissage ; l'Apps Script n'en lisait aucun (ses règles
  exigent « · HUB ») ;
- `DID_RENEW` ou `REFUND` sans prix : « non reconnu » (`store.event X sans
  prix`) plutôt qu'un montant disparu en silence ;
- `REVOKE`, `PRICE_INCREASE_CONFIRMED`, `OFFER_REDEEMED`, `RENEWAL_EXTENDED`,
  `DID_CHANGE_RENEWAL_PREF` : connus, non comptés ; ils ressortaient en « non
  reconnus » ;
- `REFUND_REQUESTED` (demande de remboursement Apple, `CONSUMPTION_REQUEST`,
  depuis le 2026-11-03) : connu, sans montant ni compteur propre, prix ignoré ;
  seul `REFUND` rend de l'argent. Sans compte rattaché, il compte parmi les
  orphelines, comme tout kind. Sans équivalent dans l'Apps Script ;
- `REFUND_DECLINED` (refus de remboursement Apple, ajouté le 2026-11-03) : connu,
  sans montant ni compteur, comme `REFUND_REQUESTED`. Sans compte rattaché, il
  compte parmi les orphelines. Sans équivalent dans l'Apps Script ;
- un fait hors contrat ou un type store inconnu ressort en « non reconnu »,
  bot `facts`, sous son type ;
- un abonnement PianoGo web (`service: pianogo` sur une offre universe ou
  galaxy, posé par hub/api depuis le 22/10) compte en apprentissage ; avant,
  `service` n'était posé qu'en solo et ces abonnés tombaient en Transcription.
  Règle générale : Universe et Galaxy comptent dans la famille de l'app d'où ils
  sont pris (`service`, ou `app` du fait de paiement), en Transcription par
  défaut ; le bloc Hub est le total des deux familles et des cartes cadeaux
  sans famille (`aggregate.ts` § `finalize`). Pas de
  famille propre aux offres multi-apps : relevé du 19/11, Universe = 14 des 674
  paiements HUB et 10 des 315 débuts depuis le 20/10. Début, paiement et fin
  lisent la même app (fin : hub/api `webhook.js` § `noteSubscriptionEnded`,
  l'app de l'abonnement avant celle du tarif) ;
- une notification store **orpheline** (`orphan: true`, aucun compte ne porte
  l'achat) compte comme les autres et ajoute un événement `orphan` : les
  contrôles de fin de message disent « 🔗 N notifications store sans compte rattaché (🍏 · 🤖), comptées dans
  l'apprentissage ». L'Apps Script ne les voyait pas (`notifyAppNews` ne les
  annonçait pas) : `golden.spec.ts` compare l'agrégat sans `orphans`, qu'il
  exige à zéro. Dans le fil, l'en-tête porte « · 🔗 sans compte rattaché ».
- une carte cadeau vendue entre dans le CA (décision du 2026-11-23 : tout ce
  qui est encaissé compte) : dans celui de sa famille, le Hub restant le total
  (`aggregate.ts` § `addGiftCard`, `finalize`) ; son remboursement suit sa
  vente (`addRefund`). L'Apps Script tenait les cartes cadeaux hors du CA.
  Une carte sans famille (`hub`) compte au Hub seul : celles des jours de
  l'Apps Script, et sur le compte HUB celle dont le titre ne se lit pas
  (`giftCardUnreadable`, libellé `UNREADABLE_GIFT_CARD` ; une carte titrée « GiftUp »
  reste lisible). Pas de double compte : à la vente, Gift Up crée un coupon
  Stripe portant la valeur faciale, et la carte utilisée est déduite de la
  facture par ce coupon (`wiki/04-integrations/giftup.md:28-52`, relevé
  « 48,00 € redeemed - Coupon used in Stripe Invoice »). Écart de
  l'agrégat : `golden.spec.ts` l'applique aux sorties de l'Apps Script
  (`withGiftCardsInRevenue`).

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
du fait, converti au taux de la BCE du jour UTC d'`occurredAt`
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
