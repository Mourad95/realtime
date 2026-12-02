import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// « Docker disponible » (ltm-workspace : azure-templates/docker-disponible.yml, son
// comportement y est testé). Ici, le budget de chaque job Package : la formule de l'en-tête
// du template, ceil((delaiSecondes + 21) / 60) min, en plus des 15 min de build et de scan et
// des 10 min de file. Un délai relevé sans le timeout couperait le job sans le message de l'étape.
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const PIPELINES = ["azure-pipelines.yml", "apps/reporting/azure-pipelines.yml", "apps/assistant/azure-pipelines.yml"];
const APPEL = "- template: azure-templates/docker-disponible.yml@ltm-workspace";

for (const chemin of PIPELINES) {
  describe(`Docker disponible : ${chemin}`, () => {
    const pipeline = read(chemin);

    it("un seul appel, délai explicite, couvert par timeoutInMinutes du job", () => {
      const appel = pipeline.indexOf(APPEL);
      assert.ok(appel > 0, "appel du template introuvable");
      assert.equal(pipeline.indexOf(APPEL, appel + 1), -1, "un seul appel attendu");
      const delai = Number(/^\s+delaiSecondes: (\d+)/m.exec(pipeline.slice(appel))?.[1]);
      const avant = pipeline.slice(0, appel);
      const job = avant.slice(avant.lastIndexOf("- job:"));
      const timeout = Number(/timeoutInMinutes: (\d+)/.exec(job)?.[1]);
      assert.ok(delai > 0 && timeout > 0, `delaiSecondes ${delai}, timeoutInMinutes ${timeout}`);
      assert.ok(timeout >= 15 + 10 + Math.ceil((delai + 21) / 60), `${timeout} min pour ${delai} s`);
    });
  });
}
