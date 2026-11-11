import { z } from 'zod';
import { MAX_COMMANDS } from './contract';
import { MEMORY_MAX } from './memory';
import { REQUEST_MAX } from './prompt';
import { SAY_MAX } from './say';

/**
 * Le fil en octets (JSON) : deux écritures pleines de l'ancien historique (MAX_TOKENS jetons de notes chacune, près de
 * 67 Kio) y tiennent encore, six n'y tiennent pas. Le front retire les notes écrites du fil : en pratique il pèse
 * quelques Kio, et le corps reste sous `BODY_LIMIT` (`main.spec.ts`, `largestBody`).
 */
export const MEMORY_BYTES = 72 * 1024;

/** En caractères, comme le compteur du navigateur et l'Édition (`service.ts`) : la borne ne coupe pas un emoji en deux. */
export const fits = (text: string) => Array.from(text).length <= REQUEST_MAX;
/** Une demande du fil : jamais blanche, sans être retouchée (le prompt de l'Édition la rend telle qu'elle a été écrite). */
const text = () => z.string().max(2 * REQUEST_MAX).refine((value) => value.trim().length > 0 && fits(value));
/** Une question, du tour (`analysis/analyze.ts`) comme du fil : jamais blanche. `max` en UTF-16 borne d'abord le coût. */
export const question = () => z.string().trim().min(1).max(2 * REQUEST_MAX).refine(fits);

/** Les commandes d'une modification lue par l'Analyse : elle les résume, jamais ne les exécute. */
export const looseCommands = z
  .array(z.object({ command: z.string().min(1).max(64), target: z.record(z.string(), z.unknown()).optional(), params: z.record(z.string(), z.unknown()).optional() }))
  .max(MAX_COMMANDS);

/** La mémoire commune (`memory.ts`) telle que le front l'envoie à chaque profil, avec les commandes de sa surface. */
export const memorySchema = <C extends z.ZodType>(commands: C) =>
  z
    .array(z.union([z.object({ request: text(), commands, undone: z.literal(true).optional() }), z.object({ question: question(), say: z.string().max(SAY_MAX) })]))
    .max(MEMORY_MAX)
    .refine((memory) => Buffer.byteLength(JSON.stringify(memory)) <= MEMORY_BYTES);
