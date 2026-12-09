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
# 4 tags <sha> hors latest et rollback : le service et rollback y comptent (2 + 2) ; avec 2, rien ne resterait au-delà de rollback.
RETAIN_IMAGES="${RETAIN_IMAGES:-4}"

fail() { echo "::error::$1"; exit 1; }

check_tarball() {
  [ -s "$TARBALL" ] || fail "archive absente ou vide : $TARBALL"
  gzip -t "$TARBALL" 2>/dev/null || fail "archive corrompue : $TARBALL"
}

# Vrai si le conteneur tourne sans avoir redémarré une seule fois, et que le
# HEALTHCHECK passe au vert (sondé toutes les 5 s, `unhealthy` met fin à l'attente).
# Running et RestartCount se relisent à chaque sonde : un crash pendant l'attente
# remet Health à `starting`, puis `healthy`, sur un conteneur qui a redémarré.
# `absent` (.State.Health nul) : image sans HEALTHCHECK, retour arrière vers une
# image d'avant ce contrôle ; un inspect en échec n'est pas `absent`.
holds() {
  local fmt='{{.State.Running}} {{.RestartCount}} {{if .State.Health}}{{.State.Health.Status}}{{else}}absent{{end}}'
  local state="" try
  for try in $(seq 1 "$HEALTH_TRIES"); do
    if ! state=$(docker inspect -f "$fmt" "$CONTAINER"); then
      state="inspect en échec"
      break
    fi
    case "$state" in
      "true 0 healthy" | "true 0 absent") return 0 ;;
      "true 0 starting") if [ "$try" -lt "$HEALTH_TRIES" ]; then sleep 5; fi ;;
      *) break ;;
    esac
  done
  echo "::error::$CONTAINER ne tient pas (running, restarts, health : ${state:-inconnu})"
  return 1
}

start_and_check() {
  if ! docker compose up -d --force-recreate; then
    echo "::error::docker compose up en échec pour $CONTAINER"
    return 1
  fi
  echo "Attente de ${SMOKE_DELAY} s (démarrage + connexion Mongo)"
  sleep "$SMOKE_DELAY"
  holds
}

# $1 : l'image essayée, pour distinguer les deux journaux d'un double échec.
dump_logs() {
  if ! docker inspect "$CONTAINER" >/dev/null 2>&1; then
    echo "Aucun conteneur $CONTAINER, pas de journal ($1)"
    return 0
  fi
  echo "Journal de $CONTAINER ($1) :"
  docker logs --tail 50 "$CONTAINER" 2>&1 || true
}

# Retire des tags, pas des images par ID : `rmi -f <id>` retirerait aussi `rollback`.
retain_recent_images() {
  docker images "$REPO" --format '{{.Tag}} {{.ID}}' \
    | grep -vE '^(latest|rollback|<none>) ' \
    | awk -v keep="$RETAIN_IMAGES" -v repo="$REPO" 'NR > keep {print repo ":" $1}' \
    | xargs -r docker rmi >/dev/null 2>&1 || true
  docker image prune -f >/dev/null 2>&1 || true
}

# Le tag <sha> d'un déploiement raté ne doit pas prendre une place de la rétention. À appeler une fois
# le conteneur recréé sur l'image précédente : tant que l'image ratée sert, docker refuse de la retirer.
forget_failed_tag() {
  [ "$(docker image inspect -f '{{.Id}}' "$REPO:$IMAGE_TAG" 2>/dev/null)" = "$(docker image inspect -f '{{.Id}}' "$REPO:rollback")" ] \
    || docker rmi "$REPO:$IMAGE_TAG" >/dev/null 2>&1 || true
}

rollback() {
  docker image inspect "$REPO:rollback" >/dev/null 2>&1 || fail "aucune image précédente : pas de retour arrière"
  docker tag "$REPO:rollback" "$REPO:latest"
  start_and_check || { dump_logs rollback; fail "le retour arrière ne tient pas non plus"; }
  forget_failed_tag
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
dump_logs "$IMAGE_TAG"
rollback
