#!/usr/bin/env bash
# =============================================================================
# Déploiement de ltm-reporting sur l'hôte : charge l'image construite et
# scannée en CI, relance le conteneur, vérifie qu'il tient, sinon revient à
# l'image précédente. Modèle : hub/mcp `scripts/deploy.sh`.
#
# Lancé par `azure-templates/deploy-ssh-reporting.yml`, depuis le dossier de
# déploiement, une fois `.env`, `docker-compose.yml` et l'archive déposés.
#
# Contrôle de démarrage : le service n'a pas de serveur HTTP, donc pas de
# /health. Il s'arrête (code 1) si une variable manque ou si Mongo est
# injoignable (sélection de serveur : 30 s par défaut du driver). Après
# SMOKE_DELAY, il doit tourner, sans aucun redémarrage, puis être `healthy` :
# le HEALTHCHECK de l'image vérifie le fichier de battement que le fil touche à
# chaque passage (`src/heartbeat.ts`).
# =============================================================================
set -euo pipefail

CONTAINER=ltm-reporting
REPO=ltm-reporting
IMAGE_TAG="${IMAGE_TAG:?IMAGE_TAG (SHA git) requis}"
TARBALL="${TARBALL:-reporting-image.tar.gz}"
SMOKE_DELAY="${SMOKE_DELAY:-45}"
HEALTH_TRIES="${HEALTH_TRIES:-18}"
RETAIN_IMAGES="${RETAIN_IMAGES:-5}"

fail() { echo "::error::$1"; exit 1; }

check_tarball() {
  [ -s "$TARBALL" ] || fail "archive absente ou vide : $TARBALL"
  gzip -t "$TARBALL" 2>/dev/null || fail "archive corrompue : $TARBALL"
}

# Vrai si le conteneur tourne sans avoir redémarré une seule fois, et que le
# HEALTHCHECK passe au vert (sondé toutes les 5 s, `unhealthy` met fin à l'attente).
# `absent` : image sans HEALTHCHECK (retour arrière vers une image d'avant ce
# contrôle) ; le test « tourne, sans redémarrage » suffit alors.
holds() {
  local status
  [ "$(docker inspect -f '{{.State.Running}} {{.RestartCount}}' "$CONTAINER" 2>/dev/null)" = "true 0" ] || return 1
  for _ in $(seq 1 "$HEALTH_TRIES"); do
    status=$(docker inspect -f '{{.State.Health.Status}}' "$CONTAINER" 2>/dev/null || echo absent)
    [ "$status" = healthy ] && return 0
    [ "$status" = absent ] && return 0
    [ "$status" = unhealthy ] && break
    sleep 5
  done
  echo "::error::$CONTAINER pas healthy (statut : ${status:-inconnu})"
  return 1
}

start_and_check() {
  docker compose up -d --force-recreate || return 1
  echo "Attente de ${SMOKE_DELAY} s (démarrage + connexion Mongo)"
  sleep "$SMOKE_DELAY"
  holds
}

retain_recent_images() {
  docker images "$REPO" --format '{{.Tag}} {{.ID}}' \
    | grep -vE '^(latest|rollback) ' \
    | awk -v keep="$RETAIN_IMAGES" 'NR > keep {print $2}' \
    | xargs -r docker rmi -f >/dev/null 2>&1 || true
}

rollback() {
  docker image inspect "$REPO:rollback" >/dev/null 2>&1 || fail "aucune image précédente : pas de retour arrière"
  docker tag "$REPO:rollback" "$REPO:latest"
  start_and_check || fail "le retour arrière ne tient pas non plus"
  fail "déploiement de $IMAGE_TAG en échec ; image précédente rétablie"
}

echo "--- Déploiement $REPO:$IMAGE_TAG ---"
check_tarball
if OLD_IMAGE=$(docker inspect -f '{{.Image}}' "$CONTAINER" 2>/dev/null); then
  docker tag "$OLD_IMAGE" "$REPO:rollback"
fi
docker load -i "$TARBALL" || fail "docker load en échec ; conteneur inchangé"
rm -f "$TARBALL"
docker tag "$REPO:$IMAGE_TAG" "$REPO:latest"

if start_and_check; then
  retain_recent_images
  echo "--- $CONTAINER tourne ($IMAGE_TAG) ---"
  exit 0
fi
echo "::error::$CONTAINER ne tient pas ; journal :"
docker logs --tail 50 "$CONTAINER" 2>&1 || true
rollback
