import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// « Docker disponible » (ltm-workspace : azure-templates/docker-disponible.yml, son
// comportement y est testé). Ici, son branchement dans les trois jobs Package : délai passé
// à l'appel, étape avant la file des suites lourdes et le build, budget du job suffisant.
// Un délai relevé sans le timeout couperait le job sans le message de l'étape.
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const PIPELINES = ["azure-pipelines.yml", "apps/reporting/azure-pipelines.yml", "apps/assistant/azure-pipelines.yml"];
const APPEL = "- template: azure-templates/docker-disponible.yml@ltm-workspace";

// Copies à la main, à tenir à jour avec leur source : rien ne les relit.
// Budget du job Package, en minutes, hors Docker : build et scan, commentaire du job.
const BUILD_ET_SCAN_MIN = 15;
// Attente de la file des suites lourdes au plus (ltm-workspace : azure-templates/file-lourde.yml).
const FILE_LOURDE_MIN = 10;
// Pire cas de l'étape au-delà de delaiSecondes : une sonde de 10 s avant et après, 1 s de
// pause (en-tête de docker-disponible.yml, formule ceil((delaiSecondes + 21) / 60)).
const SONDES_ET_PAUSE_S = 21;

for (const chemin of PIPELINES) {
  describe(`Docker disponible : ${chemin}`, () => {
    const pipeline = read(chemin);
    const appel = pipeline.indexOf(APPEL);
    // Le job Package seul : jusqu'au prochain job, déploiement ou stage.
    const debut = pipeline.lastIndexOf("- job:", appel);
    const suivant = pipeline.slice(appel).search(/^\s+- (job|deployment|stage):/m);
    const job = pipeline.slice(debut, suivant < 0 ? undefined : appel + suivant);
    const dansJob = job.indexOf(APPEL);

    it("un seul appel, avant « prendre » et avant le build", () => {
      assert.ok(appel > 0, "appel du template introuvable");
      assert.equal(pipeline.indexOf(APPEL, appel + 1), -1, "un seul appel attendu");
      const prendre = job.indexOf("action: prendre", dansJob);
      const build = job.search(/^\s+docker build /m);
      assert.ok(prendre > dansJob, "« prendre » de la file après l'étape Docker");
      assert.ok(build > prendre, "docker build après « prendre »");
    });

    it("délai passé à l'appel et couvert par timeoutInMinutes du job", () => {
      // Lignes plus indentées que `- template:` : les paramètres de cet appel seulement.
      const colonne = dansJob - job.lastIndexOf("\n", dansJob) - 1;
      const suite = job.slice(dansJob).split("\n").slice(1);
      const fin = suite.findIndex((ligne) => ligne.trim() && ligne.search(/\S/) <= colonne);
      const parametres = suite.slice(0, fin < 0 ? suite.length : fin).join("\n");
      const delai = Number(/^\s+delaiSecondes: (\d+)/m.exec(parametres)?.[1]);
      const timeout = Number(/^\s+timeoutInMinutes: (\d+)/m.exec(job)?.[1]);
      assert.ok(delai > 0 && timeout > 0, `delaiSecondes ${delai}, timeoutInMinutes ${timeout}`);
      const besoin = BUILD_ET_SCAN_MIN + FILE_LOURDE_MIN + Math.ceil((delai + SONDES_ET_PAUSE_S) / 60);
      assert.ok(timeout >= besoin, `${timeout} min < ${besoin} min pour ${delai} s`);
    });
  });
}
