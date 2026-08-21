---
paths:
  - "**/*.md"
  - "src/**/*.ts"
---

# Citer du code depuis ce dépôt

Vaut pour la doc **et pour les commentaires du code** : 12 fichiers `.ts` de ce
dépôt citent `hub/api`, et c'est là que la récidive se produirait.

Chemin relatif depuis `ltm/` + plage de lignes : `hub/realtime/src/main.ts:1-20`.
Pas de `/Users/dim/...`.

**À l'intérieur de ce dépôt**, les plages de lignes restent la règle : elles sont
vérifiables ici, par un test ou un check.

## ⚠️ Jamais de plage de lignes en travers d'une frontière de dépôt

Citer le fichier **et le symbole** : `hub/api`, `config/env.js`
§ `config.cookie.name`. Un symbole survit à un refactor, un numéro de ligne non.

Cas réel : cinq fichiers de ce dépôt ont cité `hub/api/config/env.js:181-183`
pour le nom du cookie pendant des mois. Ces lignes portaient la validation des
endpoints Modal, et le symbole nommé (`envConfig`) n'a jamais existé dans
`hub/api`.

**Ce qui peut l'attraper, et ce qui ne le peut pas.** La CI de ce service n'a
jamais `hub/api` sous la main. `make wiki-citations` ne scanne que `wiki/`, et en
pure syntaxe. Depuis le 2026-08-21, le scout de `ltm-sweep` scanne aussi les
`CLAUDE.md` de dépôt et peut signaler une citation `repo/path:NN-MM` d'ici —
mais **en aval et pas au commit**, sans vérifier la sémantique. C'est un filet
tardif, pas une garde à l'écriture. Il signalera d'ailleurs le contre-exemple
ci-dessus : il ne distingue pas une citation active d'une citation montrée pour
être proscrite.

## ⚠️ Aucun décompte dans la prose

« 15 sites d'émission » périme au premier appelant ajouté. L'invariant, lui,
tient et se teste : « toute publication passe par
`hub/api/services/realtimeEvents.js`, seul point d'émission autorisé ». Donner
l'invariant, plus la commande qui produit le chiffre du jour si quelqu'un en a
besoin.
