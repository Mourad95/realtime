#!/usr/bin/env bash
# =============================================================================
# Déploiement de ltm-hub-realtime sur l'hôte : charge l'image construite et
# scannée en CI, recrée le conteneur, vérifie qu'il sert, sinon revient à
# l'image précédente. Même schéma que `apps/reporting/deploy/deploy.sh`.
#
# Lancé par `azure-templates/deploy-ssh-realtime.yml`, depuis le dossier où le
# pipeline a déposé l'archive.
#
# Le service est décrit par le compose de LTM-HUB-API (`COMPOSE_DIR`), qui lui
# fait lire le `.env` de l'API. Ce compose garde un `build:` vers le clone
# `../realtime` : `--no-build` l'écarte, l'image chargée est la seule source.
# =============================================================================
set -euo pipefail

CONTAINER=ltm-hub-realtime
REPO=ltm-hub-realtime
COMPOSE_DIR="${COMPOSE_DIR:-/home/LTM-HUB-API}"
IMAGE_TAG="${IMAGE_TAG:?IMAGE_TAG (SHA git) requis}"
TARBALL="${TARBALL:-realtime-image.tar.gz}"
HEALTH_TRIES="${HEALTH_TRIES:-12}"
# 4 tags <sha> hors latest et rollback : le service et rollback y comptent (2 + 2) ; avec 2, rien ne resterait au-delà de rollback.
RETAIN_IMAGES="${RETAIN_IMAGES:-4}"

fail() { echo "::error::$1"; exit 1; }

check_tarball() {
  [ -s "$TARBALL" ] || fail "archive absente ou vide : $TARBALL"
  gzip -t "$TARBALL" 2>/dev/null || fail "archive corrompue : $TARBALL"
}

# Healthcheck Docker (start_period 20 s), sondé toutes les 5 s.
healthy() {
  local status
  for _ in $(seq 1 "$HEALTH_TRIES"); do
    status=$(docker inspect -f '{{.State.Health.Status}}' "$CONTAINER" 2>/dev/null || echo absent)
    [ "$status" = healthy ] && return 0
    sleep 5
  done
  echo "::error::$CONTAINER pas healthy (statut : $status)"
  return 1
}

# Un healthcheck vert dit seulement que le port répond : sans Redis, le
# service est en ligne mais muet.
redis_connected() {
  local health
  health=$(docker exec "$CONTAINER" node -e "require('http').get('http://127.0.0.1:1340/health', r => { let d=''; r.on('data',c=>d+=c); r.on('end',()=>process.stdout.write(d)); }).on('error', () => process.exit(1))") || return 1
  echo "$health"
  grep -q '"status":"connected"' <<<"$health"
}

# --no-deps : ne touche ni redis ni api. Recréer redis ferait abandonner
# ioredis à l'API après 10 essais (incident du 25/07).
start_and_check() {
  (cd "$COMPOSE_DIR" && docker compose up -d --no-build --force-recreate --no-deps realtime) || return 1
  healthy && redis_connected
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
  start_and_check || fail "le retour arrière ne tient pas non plus"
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
  echo "--- $CONTAINER sert ($IMAGE_TAG) ---"
  exit 0
fi
echo "::error::$CONTAINER ne sert pas ; journal :"
docker logs --tail 50 "$CONTAINER" 2>&1 || true
rollback
