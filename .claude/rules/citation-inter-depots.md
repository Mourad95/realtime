---
paths:
  - "**/*.md"
  - "apps/*/src/**/*.ts"
---

# Citer du code depuis ce dépôt

Vaut pour la doc **et pour les commentaires du code** : 12 fichiers `.ts` de ce
dépôt citent `hub/api`, et c'est là que la récidive se produirait.

**À l'intérieur de ce dépôt** : chemin relatif à sa racine + plage de lignes,
`apps/realtime/src/main.ts:1-20`. Pas de `/Users/...`. Les plages y restent vérifiables, par
un test ou un check.

## ⚠️ Jamais de plage de lignes en travers d'une frontière de dépôt

Citer le fichier **et le symbole** : `hub/api`, `config/env.js`
§ `config.cookie.name`. Un symbole survit à un refactor, un numéro de ligne non.

Cas réel : cinq fichiers de ce dépôt ont cité `hub/api/config/env.js:181-183`
pour le nom du cookie pendant des mois. Ces lignes portaient la validation des
endpoints Modal, et le symbole nommé (`envConfig`) n'a jamais existé dans
`hub/api`.

**Rien ne l'attrape au commit** : la CI de ce service n'a jamais `hub/api` sous
la main. La seule garde est cette règle.

## ⚠️ Aucun décompte dans la prose

« 15 sites d'émission » périme au premier appelant ajouté. L'invariant, lui,
tient et se teste : « toute publication passe par
`hub/api/services/realtimeEvents.js`, seul point d'émission autorisé ». Donner
l'invariant, plus la commande qui produit le chiffre du jour si quelqu'un en a
besoin.
