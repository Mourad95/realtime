# Guide de Chopy : comprendre l'utilisateur avant de le router (2026-11-19)

Demande de Joris, 2026-11-19 : « il faut totalement revoir la logique de questions, réponses, propositions, routage,
compréhension des users et leurs questions ». Déclencheur : Chopy a affirmé que l'utilisateur avait de la batterie alors
qu'il ne l'avait jamais dit.

## Constat (journal préprod, utilisateur ccb530a7cc71d6bf, promptVersion 8e452803, `db_chopy_turns` du 2026-11-19)

| Heure (UTC) | Demande | Réponse servie | Défaut |
|---|---|---|---|
| 10:52:36 | « j'ai un audio qiue je veux en partition que dois je faire » | 1er appel `ask:content`, relance carnet, `route:drumconvert/transcription/file`, « Puisque votre audio contient de la batterie et que vous voulez un PDF… » | carnet pris pour un fait, question écrasée |
| 10:54:40 | « je n'ai jamais dit que je voulais de la batterie… » | « Votre dernier réglage enregistré était la batterie » | idem |
| 10:55:06 | « lien youtube avec voix, guitare, piano » | `route:singconvert/arrangement/youtube` | cible jamais demandée |
| 10:56:27 | « je veux partition guitare » | `route:guitarconvert/extraction/file` | source YouTube du tour d'avant perdue |
| 10:42:57 | libellé de puce « A PDF score » (écran en fr) | réponse en anglais | langue prise sur le libellé |

## Causes, dans le code (`apps/assistant/src`, origin/develop 2159e36)

- **(a) Le carnet tient lieu de réponse.** `guide/guide-prompt.ts:61` : « a new song or a new link keeps the format and
  the content of <notes> ». `:62` : route quand format et contenu sont connus « from … <notes> ». `:80` : le besoin se
  remplit « from <notes> when nothing newer contradicts it », que `needOf` puis `noteOf` (`guide/guide.ts`) réécrivent au
  carnet : une valeur héritée se perpétue.
- **(b) Le carnet est énoncé comme un fait** dans `say` (ligne 10:52:36) malgré la consigne 7.
- **(c) La relance carnet écrase la question du modèle.** `notedAnswers` et `settled` (`guide/guide.ts`) relancent avec
  le contenu et le format du carnet quand le modèle pose la question.
- **(d) Aucune question de cible.** `ASK_VOCAB` (`guide/context.ts:44`) n'a que `format`, `content` et `level` : rien ne
  demande « quel instrument voulez-vous en partition ».
- **(e) La route n'est pas confrontée à ce qui a été dit.** Rien ne contrôle qu'elle suive la cible, le contenu ou la
  source déjà donnés dans la conversation. L'historique arrive pourtant au modèle (`hub/front`
  `src/containers/chopy-guide/useChopyGuide.ts:48`) : c'est le modèle qui l'a ignoré (10:56:27).
- **(f) Langue d'une puce.** Une puce envoie son libellé comme `request` (`useChopyGuide.ts:92-93`) et la langue est
  prise sur `request` (`languageReminder`). Un libellé tombé sur son repli anglais donne une réponse en anglais.
- **(g) Journal.** `route/route.ts:81` écrit `history: previous ? 1 : 0` : la taille du fil du guide n'y figure jamais.

## Deuxième demande (2026-11-19, après la première version)

Joris : « il faut que ce soit beaucoup plus strict niveau ordre : d'abord on demande ce qu'il veut comme résultat […]
Ensuite, que veut il importer ? […] Ensuite, de quoi est composé son audio ? […] Ensuite, […] arrangement […] ou bien il
veut extraire son instrument tel quel ». Puis une carte récapitulative (app, mode, ce qu'il recevra) avec un bouton qui
lance le pas à pas, des puces pour chaque question, et des prompts suggérés dans le profil guide hors `/my-score`.

## Principes

1. **Le questionnaire est conduit par le code, pas par le modèle** (`guide/questionnaire.ts`). Ordre strict : `target`
   (le résultat voulu, donc l'app), `source` (`youtube`, `tiktok`, `file`, `record`), `content` (l'instrument voulu est
   `alone`, `mixed` ou `absent` dans l'audio), `mode` (`arrangement` ou `extraction`, posé seulement pour `mixed`).
   `nextStep` rend la prochaine question ou la route ; aucune réponse fermée n'est devinée.
2. **Le modèle ne fait que deux choses** : choisir la forme (`guide` pour un besoin d'orientation) et relever `said`, ce
   que la demande dit en toutes lettres de chaque question (`unknown` sinon, `reset` quand elle rejette une réponse
   donnée). `mergeSlots` fusionne réponses données, `said`, puis la puce cliquée ; changer l'instrument efface contenu
   et mode, changer le contenu efface le mode.
3. **Le carnet ne remplit jamais une réponse**, sauf « comme la dernière fois » demandé en toutes lettres (l'app de la
   dernière route devient la cible). Il garde l'instrument dit, la dernière route, la dernière offre.
4. **Une puce ne coûte rien** : sa réponse avance le questionnaire sans appel au modèle ni question décomptée.

## Règles du questionnaire

| Cas | Suite |
|---|---|
| `scoreconvert` (partition existante, papier, photo, PDF) | route `file`/`transcription` dès le résultat |
| `bandconvert` (une portée par instrument) | route après la source, ni contenu ni mode |
| `content: alone` | `transcription`, sans question de mode |
| `content: absent` | `arrangement`, sans question de mode (rien à extraire) |
| `content: mixed` | question `mode` ; `drumconvert` → `extraction` d'office |
| `drumconvert` | `content` ne propose que `alone` et `mixed` |
| `source: tiktok` | étape du lien du tunnel (`youtube`) ; le front masque la puce si le compte ne l'accepte pas |

Filets dans le code (`guide/guide.ts`, `judgeForm`), contre une réponse simple du modèle là où le questionnaire
s'impose : un `reset` d'une réponse donnée relance le questionnaire ; une demande qui dit l'instrument et l'import part
au questionnaire, sauf l'instrument d'une autre app sur un forfait Solo (l'offre Galaxy reste la réponse).

## Changements

### `apps/assistant` (ce dépôt)

- `guide/questionnaire.ts` (nouveau) : vocabulaire, `nextStep`, `mergeSlots`, `choicesOf`, schémas `slotsSchema` et
  `slotAnswerSchema`.
- `guide/guide.ts` : formes servies `say`, `ask` (question, choix, `slots`), `route` (`app`, `source`, `mode`, sans phrase
  ni niveau), `cancel`, `human`. Retrait de la relance carnet (`notedAnswers`, `settled`). Code journalisé
  `ask:<question>@<réponses connues>` ou `route:<app>/<mode>/<source>`.
- `guide/guide-prompt.ts` : formes `say`/`guide`/`cancel`/`human`/`out_of_scope`, consignes `said`, retrait du carnet
  comme source d'une route.
- `route/route.ts` : corps `guide: 3`, `answer` (puce), `answers` (réponses connues) ; un front en `guide: 2` ne reçoit
  pas la forme `guide`.
- `notes.ts` : le carnet ne lit plus et n'écrit plus `content` ni `format`.

### `hub/front` (PR liée, `feat/chopy-guide-design`)

- `guide: 3`, vocabulaire du questionnaire, `answers` = `slots` renvoyés ; puces cliquables par question ; carte
  récapitulative (app, mode, résultat) dont le bouton lance le pas à pas ; prompts suggérés hors `/my-score`. Textes en
  CMS, 19 langues.

## Hors périmètre

- L'Analyse et l'édition de partition.
- Le niveau d'un arrangement : il se choisit dans le tunnel, plus dans le questionnaire.

## Vérification

- Tests unitaires : `questionnaire.spec.ts` (ordre, règles, fusion), `guide.spec.ts` (filets), `route.spec.ts`.
- Banc payant `guide-bench.json`, 66 cas dont 16 du questionnaire (q01-q16) tirés du journal du constat, bras `off` :
  69/69 (100 %), contextuels 28/28, 0,00015 $ par tour en moyenne, latence médiane 1,46 s (relevé du 2026-11-19,
  4e passage après corrections du prompt ; les trois précédents : 91,3 %, 94,2 %, 97,1 %).
- Recette préprod : rejouer les tours du constat sur le HUB et vérifier au journal (`db_chopy_turns`).
