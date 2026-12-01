import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "deploy.sh");

// Faux `docker` : chaque `inspect -f <gabarit de holds>` consomme une ligne de
// STATES (la dernière se répète) ; `FAIL` y simule un inspect en échec.
// COMPOSE_FAILS liste les numéros des `compose up` qui échouent (« 2 » : celui
// du retour arrière seul) ; NO_CONTAINER fait échouer l'inspect du conteneur.
// Les autres sous-commandes réussissent ; toutes s'inscrivent dans CALLS.
const FAKE_DOCKER = `#!/usr/bin/env bash
echo "$*" >> "$CALLS"
if [ "$1" = compose ]; then
  echo x >> "$COMPOSE_COUNT"
  n=$(wc -l < "$COMPOSE_COUNT" | tr -d ' ')
  case " \${COMPOSE_FAILS:-} " in *" $n "*) exit 1 ;; esac
  exit 0
fi
if [ "$1" = inspect ] && [ "$2" = -f ]; then
  [ "$3" = "{{.Image}}" ] && { echo sha256:old; exit 0; }
  n=$(cat "$CURSOR"); total=$(wc -l < "$STATES")
  [ "$n" -lt "$total" ] && echo $((n + 1)) > "$CURSOR"
  line=$(sed -n "$((n < total ? n + 1 : total))p" "$STATES")
  [ "$line" = FAIL ] && exit 1
  echo "$line"
  exit 0
fi
[ "$1" = inspect ] && [ -n "\${NO_CONTAINER:-}" ] && exit 1
exit 0
`;

const root = mkdtempSync(join(tmpdir(), "deploy-reporting-"));
after(() => rmSync(root, { recursive: true, force: true }));

function deploy(states, env = {}) {
  const dir = mkdtempSync(join(root, "run-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "docker"), FAKE_DOCKER);
  writeFileSync(join(bin, "sleep"), '#!/bin/sh\necho "sleep $*" >> "$CALLS"\n');
  chmodSync(join(bin, "docker"), 0o755);
  chmodSync(join(bin, "sleep"), 0o755);
  writeFileSync(join(dir, "reporting-image.tar.gz"), gzipSync("image"));
  writeFileSync(join(dir, "states"), states.join("\n") + "\n");
  writeFileSync(join(dir, "cursor"), "0");
  writeFileSync(join(dir, "calls"), "");
  const result = spawnSync("bash", [SCRIPT], {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      IMAGE_TAG: "abc123",
      HEALTH_TRIES: "3",
      STATES: join(dir, "states"),
      CURSOR: join(dir, "cursor"),
      CALLS: join(dir, "calls"),
      COMPOSE_COUNT: join(dir, "compose-count"),
      ...env,
    },
  });
  const calls = readFileSync(join(dir, "calls"), "utf8").trim().split("\n");
  return { ...result, calls };
}

const healthSleeps = (calls) => calls.filter((c) => c === "sleep 5").length;
const rolledBack = (calls) => calls.includes("tag ltm-reporting:rollback ltm-reporting:latest");
const logDumps = (calls) => calls.filter((c) => c.startsWith("logs ")).length;
const ROLLBACK_TAG = "tag ltm-reporting:rollback ltm-reporting:latest";
const beforeRollback = (calls) => calls.slice(0, calls.indexOf(ROLLBACK_TAG));

describe("deploy.sh de ltm-reporting", () => {
  it("garde la nouvelle image quand le conteneur est healthy sans redémarrage", () => {
    const r = deploy(["true 0 healthy"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(!rolledBack(r.calls));
  });

  it("attend un HEALTHCHECK en cours puis accepte healthy", () => {
    const r = deploy(["true 0 starting", "true 0 healthy"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(healthSleeps(r.calls), 1);
  });

  it("accepte une image sans HEALTHCHECK (absent)", () => {
    const r = deploy(["true 0 absent"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
  });

  it("revient en arrière si le conteneur a redémarré pendant l'attente", () => {
    const r = deploy(["true 0 starting", "true 1 healthy", "true 0 healthy"]);
    assert.equal(r.status, 1);
    assert.ok(rolledBack(r.calls));
    assert.match(r.stdout, /health : true 1 healthy\)/);
    assert.match(r.stdout, /image précédente rétablie/);
  });

  it("revient en arrière si l'inspect échoue, sans le prendre pour absent", () => {
    const r = deploy(["FAIL", "true 0 healthy"]);
    assert.equal(r.status, 1);
    assert.ok(rolledBack(r.calls));
    assert.match(r.stdout, /health : inspect en échec\)/);
  });

  it("ne dort pas après la dernière sonde, et un seul ::error:: par échec de holds", () => {
    const r = deploy(["true 0 starting", "true 0 starting", "true 0 starting", "true 0 healthy"]);
    assert.equal(r.status, 1);
    assert.equal(healthSleeps(r.calls), 2);
    const firstFailure = r.stdout.split("Journal de")[0];
    assert.equal(firstFailure.match(/::error::/g).length, 1);
  });

  for (const state of ["true 0 unhealthy", "false 0 healthy"]) {
    it(`revient en arrière sur « ${state} »`, () => {
      const r = deploy([state, "true 0 healthy"]);
      assert.equal(r.status, 1);
      assert.ok(rolledBack(r.calls));
      assert.match(r.stdout, new RegExp(`health : ${state}\\)`));
    });
  }

  it("annonce l'échec de compose up, ne sonde pas, puis revient en arrière", () => {
    const r = deploy(["true 0 healthy"], { COMPOSE_FAILS: "1", NO_CONTAINER: "1" });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /::error::docker compose up en échec pour ltm-reporting/);
    assert.match(r.stdout, /Aucun conteneur ltm-reporting, pas de journal \(abc123\)/);
    assert.ok(rolledBack(r.calls));
    const before = beforeRollback(r.calls);
    assert.ok(!before.some((c) => c.startsWith("inspect -f {{.State") || c.startsWith("logs ")));
    assert.ok(!before.includes("sleep 45"));
    assert.match(r.stdout, /image précédente rétablie/);
  });

  it("annonce l'échec du compose du retour arrière et affiche le journal de la première image", () => {
    const r = deploy(["true 0 unhealthy"], { COMPOSE_FAILS: "2" });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /Journal de ltm-reporting \(abc123\)[\s\S]*::error::docker compose up en échec/);
    assert.match(r.stdout, /Journal de ltm-reporting \(rollback\)/);
    assert.match(r.stdout, /le retour arrière ne tient pas non plus/);
  });

  it("avec une seule sonde, ne dort pas et revient en arrière sur starting", () => {
    const r = deploy(["true 0 starting", "true 0 healthy"], { HEALTH_TRIES: "1" });
    assert.equal(r.status, 1);
    assert.equal(healthSleeps(r.calls), 0);
    assert.ok(rolledBack(r.calls));
  });

  it("affiche le journal des deux conteneurs quand le retour arrière ne tient pas", () => {
    const r = deploy(["true 0 unhealthy"]);
    assert.equal(r.status, 1);
    assert.equal(logDumps(r.calls), 2);
    assert.equal(logDumps(beforeRollback(r.calls)), 1);
    assert.match(r.stdout, /Journal de ltm-reporting \(abc123\)[\s\S]*Journal de ltm-reporting \(rollback\)/);
    assert.match(r.stdout, /le retour arrière ne tient pas non plus/);
  });
});
