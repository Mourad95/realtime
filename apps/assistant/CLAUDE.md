# Conventions agents — `apps/assistant`

Service des assistants LLM du HUB (ADR-0045 du wiki,
`07-decisions/0045-assistant-musical-transversal.md`, encore sur la branche
`docs/assistant-musical-transversal` au 2026-11-05). Conventions **propres à cette app** ;
toolchain, garde-fous, méthode et git : `CLAUDE.md` de la racine. Chemins cités
depuis la racine du dépôt.

## Rôle

Première capacité : `score.edit`, l'assistant Chopy de l'éditeur de partition
(spec du front `hub/front`, `docs/specs/2026-11-05-assistant-chopy-llm.md`).
Une demande en langue naturelle devient une liste de commandes du catalogue de
l'éditeur ; le front les applique. Ce service ne lit ni n'écrit jamais une
partition.

**Parcours commun** (`apps/assistant/src/pipeline.ts`, spec du front
`docs/specs/2026-11-10-chopy-analyse-musicale.md` lot 0a) : `admit`, `gate`, `answer`,
puis le règlement de la place (`run`), paramétrés par un `Profile` (capacités
`score.edit`, `score.analyze`, `score.route`). L'Édition est le premier profil (`EDIT`,
`service.ts`) ; `src/service.freeze.spec.ts` fige son comportement de bout en bout (corps
envoyé à Anthropic, réponse, appels au compteur et au journal,
`test/fixtures/edit-freeze/`). Un écart dans ces fichiers est un changement de
comportement de l'Édition, qui repasse par ses bancs.

`POST /api/assistant/score-edit` (`apps/assistant/src/assistant.controller.ts`),
dans cet ordre (`apps/assistant/src/service.ts`, `apps/assistant/src/pipeline.ts`) :

1. corps validé par zod (`bodySchema`), sinon `400 invalid_body` ;
2. `catalogVersion` connue (`apps/assistant/src/catalog/catalogs/`), sinon `409 catalog_outdated` ;
3. identité demandée au HUB, cookie relayé tel quel
   (`GET /api/v1/assistant/identity`, `apps/assistant/src/identity.ts`) :
   `401` anonyme, `403 support_session`, `503 assistant_unavailable` si le HUB
   ne répond pas ou répond autre chose que 200 ou 401 (un 403 du HUB est celui
   d'un intermédiaire, jamais de `hub/api` : il compte comme indisponible). Ce service ne vérifie aucun jeton et ne reçoit pas `JWT_SECRET`.
   L'identité porte aussi l'adresse du compte (`email`, facultative), lue pour le fil
   Slack seul et retirée avant toute écriture du journal (`stored` dans `journal.ts`) ;
4. compte bloqué pour récidive → `429 rate_limited`, `reason: abuse`, `resetsAt` à la fin
   du blocage ; le front l'affiche comme tout 429 ;
5. plafond mensuel atteint → `503 assistant_paused` ;
6. relance de trop d'une demande retenue → `409 retries_exhausted` ; forfait mensuel épuisé → `402 quota_exceeded` avec la jauge ;
7. garde d'abus (60 demandes l'heure, 300 par jour ; un nouvel essai par `claimRetry` et la première capacité d'un tour aiguillé n'en prennent pas ; un essai qui ne modifie rien en prend un pour rendre son droit, sinon il repartirait sans fin) → `429 rate_limited` avec `reason` et `resetsAt` ;
8. appel au modèle (`apps/assistant/src/anthropic.ts`, `fetch` sans SDK,
   échéance 30 s nouveaux essais compris, 52 s pour une relance d'écriture), jugement de la réponse contre le catalogue
   (`apps/assistant/src/judge.ts`), journal, dépense. La réponse 200 porte la
   jauge `quota`.

Nouveaux essais : deux au plus sur 429, 500, 502, 503, 529 et sur une erreur réseau
autre que l'échéance ; attente de 500 ms puis 1 s, ou `retry-after` s'il est plus
long ; un essai qui n'aurait plus 3 s avant l'échéance (`MIN_ATTEMPT_MS`, porte p95
de la spec Chopy §8.4) n'est pas tenté (conduite des SDK
officiels, skill claude-api `error-codes.md`). Un refus du modèle
(`stop_reason: "refusal"`) se lit avant le contenu : le client reçoit
`refuse: out_of_scope`, le journal `result: refusal` et la catégorie dans `code`
(`none` sans catégorie).

Récidive (Anthropic, « Mitigate jailbreaks » : répondre aux récidivistes ; seuil décidé
par Dimitri le 2026-11-07) : chaque réponse `refuse: out_of_scope`, refus du modèle
compris, compte dans l'heure UTC (`store.ts`, `OFFENSE_MAX`). Une demande qui joint
`refuse` ou `clarify` à des éditions, rejouée une fois (`aloneErrors`), compte si son
premier tour refusait hors sujet, quelle que soit l'issue du rejeu, et seulement alors. Dès la 5e, un compte sans
blocage en cours est bloqué une heure (`BLOCK_MS`) et le webhook des erreurs alerté une
fois avec l'identifiant du compte : la pose est atomique (E11000 sur un blocage en cours),
et un blocage dont l'écriture a échoué se pose au refus suivant de la même heure UTC
(l'heure suivante repart de zéro). Le blocage se vérifie
avant le plafond et le forfait, sans rien réserver.

`GET /api/assistant/quota` rend la jauge du bouton Forfait
(`{plan, limit, used, renewsAt}`).

`POST /api/assistant/applied` (`{requestId}`) : le front signale qu'une
modification rendue s'est appliquée à la partition. **C'est le seul geste qui
compte au forfait** (maquette v2 §4 bis), une fois par `requestId` ; il rend la
jauge à jour. Une réponse `commands` qui ne change rien, une simulation en échec
ou une confirmation jamais donnée ne comptent pas. Ce service ne voit pas la
partition : le règlement repose sur la parole du client. Une réponse `commands`
livrée sur une place du forfait reste donc **ouverte** (`open` sur le compteur de
la période) jusqu'à son règlement. Au-delà d'autant de livraisons ouvertes que le
forfait du plan, chaque livraison compte tout de suite et garde sa place
(`remember` rend `true`), et son règlement ne la recompte pas. Un client modifié
qui n'envoie jamais `applied` reçoit ainsi au plus deux forfaits par période, au
lieu de 300 demandes par jour. Une demande n'ouvre qu'une livraison, que son
règlement ferme ; une autre livraison sous le même `requestId`, hors nouvel essai
(`claimRetry`), compte tout de suite, même loin du forfait : double envoi, ou
demande déjà réglée. Contrepartie acceptée (Dimitri, 2026-11-09, fil 11903 de la PR 2257) :
une livraison honnête jamais appliquée (confirmation refusée, simulation en
échec) reste ouverte aussi ; au-delà d'un forfait de celles-là sur la période,
l'utilisateur paie à la livraison. Les nouveaux essais d'une demande retenue
(3 au plus) n'ouvrent rien.

Forfait (`apps/assistant/src/store.ts`, `MONTHLY`) : 10 gratuit, 50 Solo,
500 Galaxy, 2000 Universe demandes par mois, modifications et questions sur un seul
compteur (D5 de la spec d'analyse). Une modification se règle à l'application
(`settleOn: 'applied'`) ; une question garde sa place dès que sa réponse `say` part
(`settleOn: 'reply'`), et la rend sur un refus, une question en retour, un renvoi vers
une autre capacité ou un échec. Une réponse `say` passe d'abord le validateur commun
(`src/say.ts`, D2 de la spec d'analyse, déclaré par le profil dans `says`, que le type
exige dès que la réponse peut porter `say`) : texte simple, longueur du profil en points
de code (1 200 pour l'Analyse), ni lien (`http`, `www.`), ni domaine nu, ni adresse mail,
ni `<`, ni caractère de contrôle (saut de ligne compris) ou invisible, contrôlés sur la
forme NFKC. Un échec rend `not_understood`, rend la place, ne compte pas comme abus et se
journalise `result: invalid`, `code: say_<motif>`, le texte rejeté dans `answer`. Un profil
forcé sans `says` rend 503 et se journalise `say_unchecked`. Une réponse qui part se journalise `result: say`, la phrase dans `answer`. La période se cale sur la recharge des crédits de
transcription : le HUB rend `renewsAt` dans l'identité (même calcul que le
plugin desktop, `nextCreditsResetAt`). Quand le HUB recharge, la date change,
la clé du compteur aussi : aucun cron ici. Sans recharge (gratuit, essai,
pause), la période finit le 1er du mois suivant, UTC. Un changement de plan
qui déplace la date de recharge remet le compteur à zéro.

La place se **réserve avant** l'appel au modèle (filtre `count < limite` et
incrément dans un même `findOneAndUpdate`) et **se rend toujours** après : le
forfait épuisé refuse la demande avant de payer le modèle. Une réponse `commands`
retient sa demande (`requestId` + empreinte du texte, 24 h) : son nouvel essai
(même `requestId`, même texte) ne prend pas de place, neuf fois au plus, et le front
peut la régler. La relance de trop se refuse en `409 retries_exhausted`, sans place ni
appel au modèle : le service seul tient ce plafond, le front n'en garde pas de copie.
Le plafond se prend atomiquement (`claimRetry`) ; un refus relit seulement si la demande
est retenue (`retained`), pas le compteur, pour qu'un essai rendu en concurrence ne fasse
pas passer la relance sur le forfait.
Une demande réglée n'a plus de nouvel essai.

Contrepartie voulue : la place reste prise pendant l'appel au modèle. À une
place de la limite, une demande lancée pendant qu'une autre attend sa réponse
reçoit 402, même si la première rend sa place. Le règlement, lui, n'a pas de
filtre de limite : l'action est faite. Deux onglets peuvent donc dépasser le
forfait, d'autant de modifications en cours ; la jauge affichée reste bornée à la limite.
Une lecture de la jauge pendant un appel au modèle compte la place réservée : le front ne relit pas pendant sa propre demande, et sa réponse ou sa relecture suivante rétablit le compte.
Une place qui ne se rend pas, ou une demande qui ne se retient pas, laisse la réponse partir et se lit dans le journal du conteneur (`quota`) : la jauge compte alors une action de plus, ou la modification ne comptera pas.

## Historique des conversations

Spec du front `docs/specs/2026-11-11-chopy-historique-conversations.md` (lot R1, PR front 2440).
Quatre routes (`src/conversation-routes.ts`), aucune ne décompte de tour du forfait, et une
route interne de purge (lot R2, plus bas) :

- `GET /api/assistant/conversations?scoreId=` : les conversations vivantes de la
  transcription pour le compte qui appelle, la plus récente d'abord, sans leurs messages ;
- `GET /api/assistant/conversations/:id` : la conversation, `404 not_found` si elle est
  absente, supprimée ou à un autre compte (sans différence visible) ;
- `POST /api/assistant/conversations/:id/messages` : 1 à 4 messages ; crée la conversation
  au premier échange (l'`id` est un UUID tiré par le front), puis ajoute. `409
  conversation_taken` si l'id est à un autre compte ou une autre transcription, `410
  conversation_deleted` si elle est supprimée ; la réponse porte `requests` et `updatedAt` ;
- `DELETE /api/assistant/conversations/:id` : `204`, idempotent.

Ordre : corps ou paramètre validé par zod (`400 invalid_body`), identité (`401`, `503
assistant_unavailable`, `403 support_session` : une session de support ne lit ni n'écrit
l'historique d'un autre), puis, pour `POST` et `DELETE`, le plafond de 600 écritures par
heure et par compte (`WRITE_HOUR_MAX`, `store.ts`, clé `<userId>:w:<heure>` d'`assistant_quota`,
indépendante de la garde des demandes) → `429 rate_limited` avec `resetsAt`. Un texte au-delà
de 2 000 caractères se coupe, un champ inconnu ne se range pas. `POST /api/assistant/undone`
passe aussi la réponse appliquée de Chopy pour cette demande en `result: undone`
(`markUndone`, erreur seulement tracée, comme le journal). Le front peut signaler
l'annulation avant d'avoir rangé l'échange : à chaque ajout, les réponses `applied` dont le
journal sait déjà l'annulation (`AssistantJournal.undoneAmong`) passent aussi en `undone`.

Un ajout est idempotent : un message dont l'`id` est déjà rangé ne se range pas deux fois
(renvoi après une réponse perdue), et seuls les nouveaux comptent dans `requests`. Deux
premiers ajouts simultanés sur le même `id` : l'upsert perdant bute sur la clé (E11000),
relit le document et réessaie, 3 essais au plus (`conversations.ts`).

Purge d'un compte supprimé (lot R2, `src/erase.ts`) : `POST /api/assistant/internal/erase`,
corps `{userId}` (identifiant HUB, `[A-Za-z0-9_-]{1,64}`), en-tête `x-internal-secret`,
appelée par `purgeAccount` du HUB avant `User.destroyOne`. Elle supprime les conversations
du compte (pierres tombales comprises), ses lignes de journal et ses compteurs
d'`assistant_quota` (clés `<userId>:…`, préfixe ancré, `quotaKeysOf`), son carnet
(`assistant_notes`), et rend `200 {removed: {conversations, journal, quota, notes}}` ; idempotente (zéros sur un compte déjà
purgé). Ni le budget (global), ni l'archive (pseudonyme HMAC, sans le compte en clair), ni
les chiffres ne sont touchés. Ordre : secret (`503 erase_unconfigured` sans
`ASSISTANT_ERASE_SECRET`, `401 unauthenticated` si l'en-tête diffère, comparé en temps
constant sur les empreintes SHA-256), puis corps (`400 invalid_body`), puis suppression
(`500 erase_failed`, journalisée sous `purge` avec le compte : le HUB relance).

## Données

Base propre (`ASSISTANT_DB`), jamais celle du HUB (`apps/assistant/src/store.ts`) :
`assistant_quota` (compteur par période, `lastAt` : sa dernière demande comptée, absent des périodes anciennes, TTL fin + 30 jours ; dédup `requestId` 24 h), `assistant_budget` (un document par mois),
`assistant_journal` (TTL 30 jours ; `capability` : la capacité du tour, absente pour
l'Édition, qui ne l'écrit pas ; `promptVersion` : l'empreinte des consignes d'un profil sans
catalogue (`fingerprint`, 8 caractères hexadécimaux), l'Édition se datant par
`catalogVersion` et `prefix` ; `prefix` : empreinte des outils et du système mis
en cache tels qu'envoyés au modèle (consignes et `Catalog.prompt`), qui lit les écritures du cache par combinaison d'instruments ;
`mixed` : un tour de l'Édition aiguillé `both` (modification et question), qui a reçu le bloc `<mixed>` (`MIXED_HINT`, `src/prompt.ts`) ;
`providerRequestId` : le `request_id` d'une erreur du fournisseur, à donner au support
d'Anthropic, celle du tour de suite d'une demande mixte comprise, l'entrée gardant alors
le résultat du premier tour et `notAloneError`). L'alerte à 80 % du plafond part une fois
par mois sur le webhook des erreurs.

Le journal sert à améliorer Chopy (`src/journal.ts`, `src/archive.ts`, `src/archive-stats.ts`, `src/redact.ts`) :

| Collection | Contenu | Durée |
|---|---|---|
| `assistant_journal` | Un document par appel au modèle : demande, réponse rendue (2 000 caractères au plus), noms des commandes, conversation, langue, app, forfait, forme de la partition (jamais son contenu), coût, latence, `appliedAt` / `undoneAt` posés par le front (`undoneAt` : défaite au moins une fois ; un rétablissement ne l'efface pas). Une demande refusée avant le modèle (`result: blocked`, raison en `code` : `assistant_paused`, `quota_exceeded`, `questions_exceeded` (guide), `retries_exhausted`, `quota_hour`, `quota_day`, `abuse`) tient en un document par compte, raison et heure UTC (`hour`, index unique partiel) : la première demande et `repeats`, le nombre d'essais ; deux refus simultanés comptent tous deux (le perdant de l'upsert se rattrape sur le doublon). Un compte refusé en boucle écrit donc 7 documents par heure au plus. Texte brut, pour le support | 30 jours (TTL) |
| `assistant_archive` | Un jour clos (`_id` `AAAA-MM-JJ`) : ses tours en JSON Lines gzip 9, `userId` remplacé par `user` (pseudonyme HMAC-SHA256 stable), e-mails, numéros de téléphone (9 chiffres au moins, dont un groupe de deux : une suite de doigtés reste lisible) et liens du texte libre remplacés par `[email]`, `[tel]`, `[url]`, cherchés sur la forme compatible (NFKC) sans caractère invisible ni contrôle hors sauts de ligne : un lien coupé par un invisible ou écrit en pleine chasse se masque aussi. Sans rien à masquer, le texte reste tel qu'il est saisi, privé des invisibles qui ne composent pas un emoji. Au-delà de 8 Mio de JSON, le jour se découpe en parties (`<jour>/<lot>/<n>`), sous la limite de 16 Mo d'un document. Lecture par `JournalArchive.read(jour)` | 365 jours (TTL) |
| `assistant_conversations` | Une conversation affichée de Chopy (`_id` UUID du front, `userId`, `scoreId`, `title` : la première demande coupée à 80 caractères, `requests`, `messages` : texte, rôle, date, surface, `requestId`, mesures, `result`). 200 messages au plus (les plus anciens tombent), 30 conversations vivantes par compte et transcription, 500 par compte toutes transcriptions confondues (au-delà, la moins récente passe en pierre tombale). Une conversation vivante porte `live: true`. Une suppression laisse une pierre tombale (`deletedAt`, messages et titre vidés, `scoreId`, `createdAt` et `live` retirés) pour qu'une écriture en vol ne la recrée pas. Index `{userId, scoreId, updatedAt}` (liste, plafond par transcription ; purge à la suppression du compte par son préfixe `userId`, `src/erase.ts`), `{userId, updatedAt, _id}` partiel sur `live: true` (plafond par compte, couvert : aucun document lu), TTL `{updatedAt}` et `{deletedAt}` | 30 jours après le dernier message (TTL sur `updatedAt`, décision de Joris du 2026-11-11 ; un index posé avec une autre durée est remis à celle du code au démarrage, `src/ttl-index.ts` ; une image d'avant ce changement repose l'index par un `createIndex` simple et ne démarre plus : retirer d'abord `updatedAt_1` pour un retour arrière) ; une pierre tombale, 30 jours (TTL sur `deletedAt`) |
| `assistant_notes` | Le carnet du guide (`src/notes.ts`, spec front `2026-11-18-chopy-guide-hub` §5.6, D9) : un document par compte (`_id` = `userId`), en valeurs fermées seulement. `need` : `app` (l'app de l'instrument joué), `content`, `format`, chacun écrit dès que l'utilisateur le dit, une valeur tue gardant la précédente ; `lastRoute` (`app`, `mode`, `difficulty`, `at`), la dernière route conseillée ; `lastOffer` (`plan`, `at`), la dernière offre proposée ; `updatedAt`. Le code seul l'écrit, après jugement du tour (`noteOf`, `src/guide/guide.ts`), jamais sur un refus ni une sortie illisible, en parallèle du journal ; un tour sans rien de neuf ne crée pas de carnet mais repousse l'expiration de celui qui existe. Lu en tête de chaque tour du guide (`route.ts`) et rendu au modèle en bloc `<notes>`, dates converties en âges en jours. Une lecture en échec se journalise (`carnet non lu`) et le tour part sans bloc ; une écriture en échec se journalise (`carnet non écrit`) sans bloquer la réponse. Purgé avec le compte (`src/erase.ts`) | 30 jours après la dernière visite au guide (TTL sur `updatedAt`, comme les conversations) |
| `assistant_meta` | Le sel du pseudonyme (`_id: pseudonym`), tiré une fois ; le marqueur de l'alerte de volume (`_id: volume-alert-7700`, `at`, `turns`), posé à son envoi | sans limite |
| `assistant_stats` | Les chiffres d'un jour actif (`_id` `AAAA-MM-JJ`) : demandes (`turns`, essais refusés compris), appels au modèle (`modelTurns`), utilisateurs, conversations, nouveaux essais, coût, latence et jetons (appels au modèle seuls), résultats, codes, commandes, langues, apps, forfaits, appliquées, annulées. Un mois se lit par `JournalArchive.month('AAAA-MM')`, somme de ses jours | sans limite |

L'archive tourne au démarrage puis toutes les 6 h ; elle prend les jours de J−29 à
J−2 (la veille reçoit encore les marques du front). Les chiffres du jour sont
réécrits (`replaceOne`), jamais incrémentés : un passage repris après une panne ne
compte rien deux fois. La première partie d'un jour se pose par `insertOne` : la
première instance gagne, la perdante efface les parties de son lot, comme un passage
qu'une panne interrompt (il ne reste rien d'orphelin, sauf si l'effacement échoue
lui aussi : ces parties expirent avec leur TTL). L'arrêt du service attend le passage en cours avant de fermer le
client Mongo. Supprimer le sel rend les pseudonymes déjà archivés impossibles à
relier aux suivants.

Masquage décidé par Joris le 2026-11-07 : archive de 12 mois, coordonnées masquées.
La mise en production attend la mise à jour de la politique de confidentialité.

## Catalogue

`apps/assistant/src/catalog/catalogs/<version>.json` est **exporté** du front, jamais
édité ici : la partition depuis `src/containers/score-editor/model/commands/__export__/`,
le piano roll depuis `src/containers/score/roll-assistant/__export__/`
(`roll-catalog-<version>.json`). Une nouvelle version du catalogue s'ajoute à côté de
l'ancienne, pour que les onglets ouverts sur l'ancienne version reçoivent encore une
réponse.

**Deux surfaces, une route.** Le champ `surface` de l'export (`"score"` ou `"roll"`,
absent = `"score"`, `surfaceOf` dans `src/catalog/catalog.ts`) décide de tout le tour :
`parse`, du profil Édition (`src/service.ts`), lit d'abord `catalogVersion` (400 si mal formée, 409 si
inconnue), puis valide le corps de la surface du catalogue, jamais celle que le client
annonce. Partition : `bodySchema`, contexte `<score>` (`src/context/context.ts`),
catalogue filtré par `partKinds`. Roll : `rollBodySchema`, `partKinds` vide, cible
`rollTargetSchema` (`scope` `selection` / `bars` / `track` / `all`), contexte `<roll>`
(`src/context/roll-context.ts`, mesures bornées à `ROLL_TEXT_MAX`) et catalogue entier.
Le quota, le limiteur, le budget, le juge et `ERROR_CODES` sont communs. Chaque rendu de
contexte est figé des deux côtés par le même fichier d'or (`test/fixtures/context/`,
`roll-golden.json` pour le roll).

Le modèle reçoit `Catalog.prompt`, pas `Catalog.text` : pour les versions de
`VARIANT_D` (`src/catalog/catalog.ts`), l'en-tête et les listes sans les lignes des
commandes, déjà portées par les descriptions des outils (variante D, mesurée au banc
v5 du front) ; pour les autres, roll compris, le texte canonique de leur banc. La
version reste le haché de `text`.

**Consignes : une version courante par surface.** `instructionsFor(version, surface)`
(`src/prompt.ts`) : le roll reçoit `ROLL_INSTRUCTIONS` ; la partition, les consignes
figées de sa livraison (`isPinned`) ou, pour la seule autre version, toujours de
`VARIANT_D`, `INSTRUCTIONS`. Livrer un nouveau catalogue de partition D fige d'abord
celles de l'ancien ; livrer un catalogue roll ne fige rien côté partition (et
inversement) : le test « latest » de `catalog.spec.ts` ne compte que la surface
partition. Un second catalogue roll figerait d'abord `ROLL_INSTRUCTIONS` du premier
dans `BY_VERSION`. Les relances propres au roll (`ROLL_RETRY_HINTS`) ne vont que dans
`<retry>`. Chaque version a sa fixture (`test/fixtures/prompt/instructions-<version>.txt`) ;
les consignes du roll sont le miroir de `hub/front`
`src/containers/score/roll-assistant/bench/rollPrompt.ts` et se mesurent au banc avant
toute retouche. La garde (`guarded`) refuse au chargement une ancre absente ou
répétée dans le texte de base, ou reprise par un ajout précédent. Toute commande d'un
catalogue a son libellé dans `src/feed-labels.ts` (`feed.spec.ts`).

## Configuration

`apps/assistant/src/config.ts` : `MONGO_URI`, `ASSISTANT_DB`, `HUB_API_URL`
(inclut déjà `/api`), `ANTHROPIC_API_KEY`, `ASSISTANT_MONTHLY_BUDGET_USD`,
`SLACK_WEBHOOK_URL_ERROR`, `ENV_TAG`, `PORT` (1341 par défaut), et, facultative,
`ANTHROPIC_API_KEY_2` : clé d'une seconde organisation Console. Quand la clé
principale essuie un refus de facturation (`402 billing_error`, ou le message documenté
« Your credit balance is too low »), `src/fallback.ts` renvoie la même demande sur la
clé de secours avec le temps qui reste, poste une alerte Slack, puis y envoie les tours
suivants pendant une heure avant de réessayer la principale. Une seconde alerte part si
la clé de secours est refusée à son tour ; les deux à sec, chaque demande retente la
principale puis la secours. Toute autre erreur ne bascule pas. Le journal garde dans
`fallbackCostUsd` la part du coût servie par la clé de secours (un seul des deux tours
d'une demande mixte peut l'être).

Facultative aussi : `ASSISTANT_ERASE_SECRET`, secret partagé avec `hub/api` qui ouvre la
purge d'un compte (32 caractères au moins, sinon le démarrage échoue en nommant la variable ;
`openssl rand -hex 32`). Absente, la purge rend 503 et le HUB la note `skipped`.

Facultative aussi : `SLACK_WEBHOOK_URL_CHOPY_MESSAGES`, webhook entrant du canal
#chopy-messages. Posée, chaque tour du journal y part en direct (`src/feed.ts`, décorateur
du journal câblé par `feedJournal` dans `app.module.ts`) : la demande citée, ce que Chopy a
fait (une commande par ligne en français, cible et paramètres en `clé valeur`), demandé
(la question de `clarify` en clair), répondu (la phrase `say`, masquée par `redact`), ou
refusé (une phrase `say` rejetée : son motif, puis le texte en code, sans ses invisibles), puis le contexte (forfait, app, sélection,
motif d'un 2e essai, coût, latence, référence de la demande et de la conversation).
Libellés dans `src/feed-labels.ts` : une commande ajoutée au catalogue sans libellé fait
échouer `feed.spec.ts`, un code du contrat (`ErrorCode`, `ClarifyCode`) sans libellé ne
compile pas. Les valeurs rendues par le modèle s'affichent en code, sur une ligne. Depuis
le 2026-11-12, l'adresse du compte (`email` rendu par `hub/api`, `speakerOf`) ouvre la ligne
de contexte, en code, chaque caractère invisible rendu par son code (`‹U+202E›`, `visible`
dans `feed.ts`) ; l'identifiant HUB n'y est pas, et l'adresse
reste hors du journal (`stored` dans `journal.ts`). L'adresse est facultative : nulle si le HUB
n'en rend pas ou hors format (`identity.ts`), la ligne s'ouvre alors sur le forfait. Slack gratuit efface au-delà d'un an
(aide Slack « Message and file retention »), le journal à 30 jours (`JOURNAL_TTL_S`) : la
purge d'un compte supprimé (`erase.ts`) n'atteint pas le canal. Texte libre masqué
par `redact`, préfixe `[PREPROD]` hors production. Un refus avant le modèle part une fois par compte, raison et heure ; une
annulation part, une application non. L'envoi ne s'attend pas et un échec Slack ne se lit
que dans les logs (`fil`). Absente, le fil est coupé, et l'alerte de volume avec lui.

Sur le même webhook, l'alerte de volume (`src/volume-watch.ts`, `VolumeLifecycle` dans
`app.module.ts`) : au démarrage puis toutes les 6 h, elle compte les documents de
`assistant_journal` des 7 derniers jours (index TTL `{at: 1}`). À 7 700 au moins
(`VOLUME_TURNS_PER_WEEK`, 10 × les ~770 par semaine de la décision cache du 2026-11-18,
wiki assistant README, « Profil du cache en prod »), un message unique demande de refaire
le classement des écritures en cache. Unique toutes instances confondues : le marqueur
`volume-alert-7700` se pose dans `assistant_meta` par `insertOne` avant l'envoi ; un envoi
`not_sent` le retire (le passage suivant réessaie) ; `unknown`, `rejected` et un envoi qui lève le gardent, et la
trace `volume` nomme alors le document à supprimer.
Supprimer ce document réarme l'alerte (écriture en prod : accord humain).
Le plafond `ASSISTANT_MONTHLY_BUDGET_USD` reste unique : avec deux organisations, le
porter à la somme des crédits. Le modèle est
une constante (`MODEL`), retenu au banc : en changer repasse par le banc et
`PRICES`. Haiku 5.5 se tarifie par requête au fournisseur : au-delà de 100 000 jetons de
prompt (lectures et écritures de cache comprises), toute la requête paie le prix long,
cinq fois le prix court. `costUsd` prend donc l'usage de chaque tour, jamais leur somme ;
le journal garde la somme dans `usage`.

## Déploiement

Image propre (`apps/assistant/Dockerfile`, construite depuis la racine), pipeline
propre (`apps/assistant/azure-pipelines.yml`), scan Trivy, puis chargement tel quel
sur l'hôte par `apps/assistant/deploy/deploy.sh` : rien n'y est buildé. `develop`
déploie en préprod, `main` en prod derrière approbation.

Conteneur `ltm-assistant`, port 1341 lié à la boucle locale, dossier
`/home/deploy/ltm-assistant`. Pas de réseau partagé avec le HUB : `HUB_API_URL` est
son URL publique. Le `.env` est généré par
`apps/assistant/azure-templates/deploy-ssh-assistant.yml`, qui échoue en nommant une
variable absente ou contenant `'`. Les valeurs y sont écrites entre guillemets simples
(`env_file` de Compose interpole `$` et coupe à ` #`), et le dossier est créé en 700
avant le dépôt ; groupes Library `ltm-assistant-preprod` et `ltm-assistant-prod`.

Contrôle de démarrage (`deploy.sh`) : `/health` en 200, puis
`/api/assistant/quota` en 401 avec un cookie factice, ce qui prouve que le HUB a été
joint (les deux sondes se répètent jusqu'à `SMOKE_TIMEOUT`, 60 s). Sinon, retour à
l'image précédente. Après succès, la même route est sondée par `HUB_API_URL` (la route
publique) : une autre réponse que 401 émet un avertissement Azure
(`##vso[task.logissue type=warning]`) qui renvoie au bloc nginx du runbook, sans faire
échouer ni annuler le déploiement. Sans cookie, `identity.ts` rend
`anonymous` sans interroger le HUB : le cookie fait partie de la sonde.

Hors dépôt : la route nginx `location ^~ /api/assistant/` vers `127.0.0.1:1341` se
pose à la main sur chaque hôte, sinon `/api/assistant/*` part vers `hub/api` et rend
404. La purge a son propre bloc, avant celui-là, qui ne laisse passer que le réseau
docker du HUB : `location ^~ /api/assistant/internal/ { allow <sous-réseau>; deny all;
proxy_pass http://127.0.0.1:1341; … }`. `hub/api` appelle l'URL publique : nginx voit
l'adresse du conteneur `ltm-hub-api` sur `ltm-hub-network`, qui change à chaque
recréation ; on autorise donc le sous-réseau, lu par
`sudo docker network inspect ltm-hub-network` (relevé du 2026-11-11 : `172.21.0.0/16` en
préprod, `192.168.0.0/20` en prod). Runbook du wiki : `06-runbooks/deployer-assistant.md`.
