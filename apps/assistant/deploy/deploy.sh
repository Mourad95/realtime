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
#    pas, ou répond autre chose que 401 ou 200 (un 403 d'un intermédiaire, un 5xx :
#    `src/identity.ts`). Sans cookie, le service répondrait 401 sans interroger le
#    HUB : la sonde ne prouverait rien. Le HUB peut démarrer après le conteneur :
#    la sonde se répète, comme celle de /health, jusqu'à SMOKE_TIMEOUT.
#  - Après succès, GET `${HUB_API_URL}/assistant/quota` (la route publique) doit
#    aussi répondre 401 : sinon la route nginx `/api/assistant/` manque et le
#    trafic part vers hub/api. Simple AVERTISSEMENT : le déploiement reste valide.
# =============================================================================
set -euo pipefail

CONTAINER=ltm-assistant
REPO=ltm-assistant
PORT=1341
IMAGE_TAG="${IMAGE_TAG:?IMAGE_TAG (SHA git) requis}"
TARBALL="${TARBALL:-assistant-image.tar.gz}"
SMOKE_TIMEOUT="${SMOKE_TIMEOUT:-60}"
# 4 tags <sha> hors latest et rollback : le service et rollback y comptent (2 + 2) ; avec 2, rien ne resterait au-delà de rollback.
RETAIN_IMAGES="${RETAIN_IMAGES:-4}"

# Annotations Azure Pipelines (`##vso[task.logissue]`), comme `azure-pipelines.yml`.
fail() { echo "##vso[task.logissue type=error]$1"; exit 1; }
warn() { echo "##vso[task.logissue type=warning]$1"; }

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
  # SECONDS compte le temps réel : une sonde sans réponse dure jusqu'à 10 s.
  SECONDS=0
  until [ "$(status_of /health || true)" = "200" ]; do
    holds || { echo "$CONTAINER s'est arrêté"; return 1; }
    [ "$SECONDS" -lt "$SMOKE_TIMEOUT" ] || { echo "/health sans réponse après ${SECONDS} s"; return 1; }
    sleep 2
  done
  local quota
  SECONDS=0
  until quota=$(status_of /api/assistant/quota || true); [ "$quota" = "401" ]; do
    holds || { echo "$CONTAINER s'est arrêté"; return 1; }
    [ "$SECONDS" -lt "$SMOKE_TIMEOUT" ] || { echo "/api/assistant/quota rend $quota après ${SECONDS} s, 401 attendu : le HUB n'est pas joint"; return 1; }
    sleep 2
  done
  holds
}

# Route publique, depuis le conteneur : 401 si nginx l'envoie au service. Rend le statut (0 : injoignable).
public_quota_status() {
  docker exec "$CONTAINER" node -e "
    fetch(process.env.HUB_API_URL.replace(/\\/+\$/, '') + '/assistant/quota', { headers: { cookie: 'sonde-deploiement=1' }, signal: AbortSignal.timeout(10000) })
      .then((r) => console.log(r.status))
      .catch(() => console.log(0));
  " 2>/dev/null || echo 0
}

warn_if_nginx_route_missing() {
  local code
  code=$(public_quota_status)
  [ "$code" = "401" ] || warn "route publique /api/assistant/quota : HTTP $code, 401 attendu. La route nginx /api/assistant/ vers 127.0.0.1:1341 manque sans doute sur cet hôte : poser le bloc nginx du runbook (wiki 06-runbooks/deployer-assistant.md). Le déploiement reste valide."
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
  start_and_check && { forget_failed_tag; fail "déploiement de $IMAGE_TAG en échec ; image précédente rétablie"; }
  holds || fail "le retour arrière ne tient pas non plus : l'image précédente s'arrête"
  [ "$(docker inspect -f '{{.Image}}' "$CONTAINER" 2>/dev/null)" = "$(docker image inspect -f '{{.Id}}' "$REPO:rollback")" ] \
    || fail "retour arrière impossible : $CONTAINER tourne encore sur l'image en échec"
  fail "image précédente rétablie, mais elle échoue à la même sonde : la cause est hors de l'image (voir le message de la sonde ci-dessus)"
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
  warn_if_nginx_route_missing
  retain_recent_images
  echo "--- $CONTAINER répond ($IMAGE_TAG) ---"
  exit 0
fi
echo "##vso[task.logissue type=error]$CONTAINER ne tient pas ; journal :"
docker logs --tail 50 "$CONTAINER" 2>&1 || true
rollback
