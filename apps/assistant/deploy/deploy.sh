#!/usr/bin/env bash
# =============================================================================
# Déploiement de ltm-assistant sur l'hôte : charge l'image construite et scannée
# en CI, relance le conteneur, vérifie qu'il répond et qu'il joint le HUB, sinon
# revient à l'image précédente. Modèle : `apps/reporting/deploy/deploy.sh`.
#
# Lancé par `azure-templates/deploy-ssh-assistant.yml`, depuis le dossier de
# déploiement, une fois `.env`, `docker-compose.yml` et l'archive déposés.
#
# Contrôle de démarrage, dans le conteneur (rien à installer sur l'hôte) :
#  - GET /health doit répondre 200 : la configuration et Mongo sont bons, le
#    service s'arrête sinon (code 1) ;
#  - GET /api/assistant/quota avec un cookie sans valeur doit répondre 401 : le
#    HUB a été joint et ne reconnaît pas ce cookie. 503 : `HUB_API_URL` ne répond
#    pas. Sans cookie, le service répondrait 401 sans interroger le HUB
#    (`src/identity.ts`) : la sonde ne prouverait rien.
# =============================================================================
set -euo pipefail

CONTAINER=ltm-assistant
REPO=ltm-assistant
PORT=1341
IMAGE_TAG="${IMAGE_TAG:?IMAGE_TAG (SHA git) requis}"
TARBALL="${TARBALL:-assistant-image.tar.gz}"
SMOKE_TIMEOUT="${SMOKE_TIMEOUT:-60}"
RETAIN_IMAGES="${RETAIN_IMAGES:-5}"

fail() { echo "::error::$1"; exit 1; }

check_tarball() {
  [ -s "$TARBALL" ] || fail "archive absente ou vide : $TARBALL"
  gzip -t "$TARBALL" 2>/dev/null || fail "archive corrompue : $TARBALL"
}

# Vrai si le conteneur tourne sans avoir redémarré une seule fois.
holds() {
  [ "$(docker inspect -f '{{.State.Running}} {{.RestartCount}}' "$CONTAINER" 2>/dev/null)" = "true 0" ]
}

# Rend le statut HTTP d'une route du service, vu du conteneur.
status_of() {
  docker exec "$CONTAINER" node -e "
    fetch('http://127.0.0.1:$PORT$1', { headers: { cookie: 'sonde-deploiement=1' }, signal: AbortSignal.timeout(10000) })
      .then((r) => console.log(r.status))
      .catch(() => console.log(0));
  " 2>/dev/null
}

start_and_check() {
  docker compose up -d --force-recreate || return 1
  local waited=0
  until [ "$(status_of /health || true)" = "200" ]; do
    holds || { echo "$CONTAINER s'est arrêté"; return 1; }
    [ "$waited" -lt "$SMOKE_TIMEOUT" ] || { echo "/health sans réponse après ${SMOKE_TIMEOUT} s"; return 1; }
    sleep 2
    waited=$((waited + 2))
  done
  local quota
  quota=$(status_of /api/assistant/quota || true)
  [ "$quota" = "401" ] || { echo "/api/assistant/quota rend $quota, 401 attendu : le HUB n'est pas joint"; return 1; }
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
  echo "--- $CONTAINER répond ($IMAGE_TAG) ---"
  exit 0
fi
echo "::error::$CONTAINER ne tient pas ; journal :"
docker logs --tail 50 "$CONTAINER" 2>&1 || true
rollback
