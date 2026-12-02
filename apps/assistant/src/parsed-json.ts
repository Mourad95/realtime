export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Le modèle rend parfois params ou target en texte JSON, avec une accolade de trop, sans la dernière (`write_notes`
 * d'une variation) ou suivi de balises parasites (`{"scope": "track", "track": 1}</invoke>`, banc du roll du
 * 2026-11-09) : seule la forme se répare, le schéma juge le reste. Partagé par le juge (`judge.ts`) et la sortie de la
 * phrase (`said.ts`), qui lit `message` dans un `params` rendu en texte (prod du 2026-12-01).
 */
export function parsedJson(text: string): unknown {
  for (const candidate of [text, text.replace(/\}$/, ''), `${text}}`, text.slice(0, text.lastIndexOf('}') + 1)]) {
    try {
      return JSON.parse(candidate);
    } catch {
      continue;
    }
  }
  return text;
}
