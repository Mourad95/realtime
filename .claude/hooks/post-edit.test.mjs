import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { oxlint, runChecks } from "./post-edit.mjs";

const HOOK = join(dirname(fileURLToPath(import.meta.url)), "post-edit.mjs");

function fakeRepo(files) {
  const root = mkdtempSync(join(tmpdir(), "post-edit-"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

describe("runChecks", () => {
  it("ne dit rien d'un fichier conforme", () => {
    assert.deepEqual(runChecks({ root: "/r", rel: "src/main.ts", lint: () => null }), []);
  });

  it("remonte la sortie du lint quand il échoue", () => {
    const [message] = runChecks({ root: "/r", rel: "src/main.ts", lint: () => "typescript(no-explicit-any)" });
    assert.match(message, /no-explicit-any/);
  });

  it("ne lint pas un fichier que le lint ne couvre pas", () => {
    let linted = false;
    runChecks({ root: "/r", rel: "CLAUDE.md", lint: () => { linted = true; return null; } });
    assert.equal(linted, false);
  });
});

describe("oxlint", () => {
  it("ne rend aucun verdict quand oxlint n'est pas installé", () => {
    const root = fakeRepo({ "src/a.ts": "export const a: any = 1;\n" });
    assert.equal(oxlint(root, "src/a.ts"), null);
  });
});

describe("post-edit (processus)", () => {
  const run = (payload, env = {}) =>
    spawnSync(process.execPath, [HOOK], { input: payload, encoding: "utf8", env: { ...process.env, ...env } });

  it("laisse passer (fail-open) une entrée illisible", () => {
    assert.equal(run("pas du json").status, 0);
  });

  it("laisse passer quand oxlint n'est pas installé", () => {
    const root = fakeRepo({ "src/a.ts": "export const a: any = 1;\n" });
    const payload = JSON.stringify({ tool_input: { file_path: join(root, "src/a.ts") } });
    assert.equal(run(payload, { CLAUDE_PROJECT_DIR: root }).status, 0);
  });

  it("sort en 2 avec le motif sur stderr sur une vraie violation", () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
    const probe = join(root, "src", `zz-post-edit-probe-${process.pid}.ts`);
    writeFileSync(probe, "export const a: any = 1;\n");
    try {
      const result = run(JSON.stringify({ tool_input: { file_path: probe } }), { CLAUDE_PROJECT_DIR: root });
      assert.equal(result.status, 2);
      assert.match(result.stderr, /no-explicit-any/);
    } finally {
      spawnSync("rm", [probe]);
    }
  });
});
