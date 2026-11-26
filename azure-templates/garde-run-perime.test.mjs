import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Garde « Run périmé » du déploiement (ltm-workspace : azure-templates/garde-run-perime.yml,
// son comportement y est testé). Ici, son branchement dans les trois pipelines : il surveille
// exactement les chemins du trigger (un chemin d'un côté seulement fait déployer un commit sans
// run, ou écarter un run dont le code n'a pas changé), et rien ne part vers l'hôte sans lui.
// Lancé par `pnpm test:tooling` (CI de realtime) et par une étape de la CI d'assistant et de reporting.
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const CAS = [
  ["realtime", "azure-pipelines.yml", "azure-templates/deploy-ssh-realtime.yml"],
  ["assistant", "apps/assistant/azure-pipelines.yml", "apps/assistant/azure-templates/deploy-ssh-assistant.yml"],
  ["reporting", "apps/reporting/azure-pipelines.yml", "apps/reporting/azure-templates/deploy-ssh-reporting.yml"],
];

// Séquences de flux YAML, donc du JSON : une autre forme fait échouer JSON.parse au lieu de
// tronquer la liste.
function flowList(texte, cle) {
  const m = new RegExp(`^ +${cle}: (\\[.*\\])$`, "m").exec(texte);
  assert.ok(m, `« ${cle}: [...] » introuvable`);
  return JSON.parse(m[1]);
}

// Étapes de premier niveau du template (`  - ` sous `steps:`).
function etapes(template) {
  const corps = template.slice(template.indexOf("\nsteps:\n") + 8);
  return corps.split(/^(?= {2}- )/m).filter((b) => b.startsWith("  - "));
}

for (const [nom, cheminPipeline, cheminTemplate] of CAS) {
  describe(`garde Run périmé : ${nom}`, () => {
    const pipeline = read(cheminPipeline);
    const template = read(cheminTemplate);

    it("surveille exactement trigger.paths", () => {
      const trigger = /^trigger:\n((?:[ #].*\n|\n)*)/m.exec(pipeline)?.[1] ?? "";
      for (const [cleTrigger, cleGarde] of [["include", "chemins"], ["exclude", "exclusions"]]) {
        const attendu = flowList(trigger, cleTrigger);
        assert.ok(attendu.length > 0);
        assert.deepEqual(flowList(template, cleGarde), attendu, cleGarde);
      }
    });

    it("vient de ltm-workspace, épinglé par tag", () => {
      assert.match(
        pipeline,
        /- repository: garde\n {6}type: git\n {6}name: LTM-HUB\/ltm-workspace\n {6}ref: refs\/tags\/garde-run-perime-v\d+\n/,
      );
      assert.equal(pipeline.match(/^ +retourArriere: \$\{\{ parameters\.retourArriere \}\}$/gm)?.length, 2);
    });

    it("précède toutes les étapes suivantes, qui portent sa condition sauf le nettoyage", () => {
      const liste = etapes(template);
      const garde = liste.findIndex((b) => b.includes("template: azure-templates/garde-run-perime.yml@garde"));
      assert.ok(garde >= 0, "appel du garde introuvable");
      const hote = liste.filter((b) => /^(?: {2}- | {4})task: (SSH|CopyFilesOverSSH)@/m.test(b));
      assert.ok(hote.length >= 2, `${hote.length} étapes vers l'hôte, au moins 2 attendues`);
      assert.ok(hote.every((b) => liste.indexOf(b) > garde), "étape vers l'hôte avant le garde");
      for (const b of liste.slice(garde + 1)) {
        if (/^ {4}condition: always\(\)$/m.test(b)) continue;
        assert.match(b, /^ {4}condition: .*eq\(variables\['gardeRunDeploie'\], 'true'\)/m, `sans le garde :\n${b}`);
      }
    });
  });
}
