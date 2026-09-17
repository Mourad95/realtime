import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HOOK = join(dirname(fileURLToPath(import.meta.url)), "commit-msg");

function runHook(message) {
  const file = join(mkdtempSync(join(tmpdir(), "commit-msg-")), "MSG");
  writeFileSync(file, message);
  return spawnSync("sh", [HOOK, file], { encoding: "utf8" });
}

describe("commit-msg", () => {
  const accepted = [
    "feat(admin): la table par produit dit ses abonnés",
    "fix: un titre d'abonnement ne fait plus planter la carte",
    "refactor(my-account)!: sortir le résumé de plan",
    "chore(hooks): garder la parité\n\nCorps du message.\n",
    "Merge branch 'develop' into feat/x",
    "Merged PR 195: fix/admin-kpi",
    'Revert "feat(admin): KPIs lisibles"',
    "fixup! feat(admin): KPIs lisibles",
    "# commentaire git\nfeat(ui): un seul thème",
  ];
  for (const message of accepted) {
    it(`accepte « ${message.split("\n")[0]} »`, () => {
      assert.equal(runHook(message).status, 0);
    });
  }

  const refused = [
    "fix",
    "fix test",
    "Apply design to learn screen",
    "feature(admin): préfixe déprécié",
    "feat(admin):sans espace",
    "feat(admin): ",
    "Utilisateurs : la recherche trouve les transcriptions",
    "```\nfeat: artefact collé",
  ];
  for (const message of refused) {
    it(`refuse « ${message.split("\n")[0]} » en expliquant la forme`, () => {
      const result = runHook(message);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /type\(scope\): sujet/);
    });
  }
});
