import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "deploy.sh");

// Faux `docker` : chaque `inspect -f <gabarit de holds>` consomme une ligne de
// STATES (la dernière se répète) ; `FAIL` y simule un inspect en échec. Les
// autres sous-commandes réussissent et s'inscrivent dans CALLS.
const FAKE_DOCKER = `#!/usr/bin/env bash
echo "$*" >> "$CALLS"
if [ "$1" = inspect ] && [ "$2" = -f ]; then
  case "$3" in *.Image*) echo sha256:old; exit 0 ;; esac
  n=$(cat "$CURSOR"); total=$(wc -l < "$STATES")
  [ "$n" -lt "$total" ] && echo $((n + 1)) > "$CURSOR"
  line=$(sed -n "$((n < total ? n + 1 : total))p" "$STATES")
  [ "$line" = FAIL ] && exit 1
  echo "$line"
fi
exit 0
`;

function deploy(states, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), "deploy-reporting-"));
  const bin = join(dir, "bin");
  spawnSync("mkdir", [bin]);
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
      ...env,
    },
  });
  const calls = readFileSync(join(dir, "calls"), "utf8").trim().split("\n");
  return { ...result, calls };
}

const healthSleeps = (calls) => calls.filter((c) => c === "sleep 5").length;
const rolledBack = (calls) => calls.includes("tag ltm-reporting:rollback ltm-reporting:latest");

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
});
