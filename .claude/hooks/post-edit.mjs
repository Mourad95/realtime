// PostToolUse (Edit|Write) — rejoue oxlint (type-aware) sur le fichier que
// l'agent vient de modifier : mêmes règles que la CI, au moment où l'écart se
// crée. Sortie 2 = le message est rendu à l'agent.
//
// Fail-open : un défaut du hook lui-même ne bloque jamais le travail.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const LINTABLE = /^(apps\/[^/]+\/(src|test)|\.githooks|\.claude\/hooks)\/.*\.(ts|mts|cts|mjs|cjs)$/;

export function oxlint(root, rel) {
  const bin = join(root, "node_modules", ".bin", "oxlint");
  const result = spawnSync(bin, ["--type-check", "--deny-warnings", rel], { cwd: root, encoding: "utf8" });
  // oxlint absent (dépendances non installées) : pas de verdict, pas de blocage.
  if (result.error || result.status === 0) return null;
  return `oxlint — ${rel}\n${(result.stdout + result.stderr).trim()}\n\nCorriger la cause (découper, typer, attendre la promesse), jamais en désactivant la règle.`;
}

/** Messages bloquants pour le fichier `rel` du dépôt `root`. */
export function runChecks({ root, rel, lint = oxlint }) {
  if (!LINTABLE.test(rel)) return [];
  const message = lint(root, rel);
  return message ? [message] : [];
}

function readPayload() {
  try {
    return JSON.parse(readFileSync(0, "utf8"));
  } catch {
    return null;
  }
}

function main() {
  const filePath = readPayload()?.tool_input?.file_path;
  if (typeof filePath !== "string" || !existsSync(filePath)) return 0;
  const root = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
  // Hors du projet, `rel` commence par « .. » : LINTABLE ne le vise pas.
  const messages = runChecks({ root, rel: relative(root, filePath) });
  if (!messages.length) return 0;
  process.stderr.write(`${messages.join("\n\n")}\n`);
  return 2;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let code = 0;
  try {
    code = main();
  } catch (error) {
    process.stderr.write(`[post-edit] contrôle ignoré : ${error.message}\n`);
  }
  process.exit(code);
}
