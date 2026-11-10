/**
 * Copie de `apps/reporting/src/slack/slack-webhook.ts` : un paquet partagé n'entre
 * dans `packages/` qu'à sa troisième occurrence (`pnpm-workspace.yaml`). Toute
 * correction se reporte des deux côtés.
 *
 * Envoi d'un message par webhook entrant Slack, et classement du résultat
 * selon ce qu'il dit de l'envoi :
 *
 * - `sent` : posté ;
 * - `rejected` : Slack refuse le message lui-même ; le renvoyer tel quel
 *   échouerait encore (« should not be retried without correction ») ;
 * - `not_sent` : rien n'est parti (webhook révoqué, canal archivé, débit
 *   dépassé, hôte injoignable) ; on peut réessayer plus tard ;
 * - `unknown` : le message est peut-être parti (délai dépassé, 5xx) ; on ne
 *   le renvoie jamais, pour ne pas le doubler.
 *
 * Sources : docs.slack.dev, « Sending messages using incoming webhooks »
 * (erreurs) et « Rate limits » (429 et `Retry-After` valent aussi pour les
 * webhooks entrants), lues le 2026-10-19. L'URL du webhook est son secret :
 * elle n'apparaît dans aucun détail.
 */
export type PostOutcome =
  | { kind: 'sent' }
  | { kind: 'rejected'; detail: string }
  | { kind: 'not_sent'; detail: string; retryAfterMs?: number }
  | { kind: 'unknown'; detail: string };

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Un message en Block Kit. Le webhook exige `text` même avec des blocs
 * (`no_text` : « the `text` attribute was missing from the payload ») ; il
 * sert alors de texte de notification.
 */
export interface SlackMessage {
  text: string;
  blocks?: readonly object[];
  /** Blocs sous une barre de couleur (format de #ltm-app-news pour les stores). */
  attachments?: readonly object[];
}

export const POST_TIMEOUT_MS = 10_000;

const PAYLOAD_ERRORS: ReadonlySet<string> = new Set(['invalid_payload', 'no_text', 'too_many_attachments']);
// Échecs de connexion : la requête n'a pas quitté le poste.
const NOT_CONNECTED: ReadonlySet<string> = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);

export function responseOutcome(status: number, body: string, retryAfter: string | null): PostOutcome {
  if (status >= 200 && status < 300) return { kind: 'sent' };
  const detail = body ? `HTTP ${status} ${body.slice(0, 64)}` : `HTTP ${status}`;
  if (PAYLOAD_ERRORS.has(body)) return { kind: 'rejected', detail };
  if (status >= 500) return { kind: 'unknown', detail };
  const seconds = Number(retryAfter);
  if (status === 429 && Number.isFinite(seconds) && seconds > 0) {
    return { kind: 'not_sent', detail, retryAfterMs: seconds * 1000 };
  }
  return { kind: 'not_sent', detail };
}

export function networkOutcome(error: unknown): PostOutcome {
  const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  if (typeof code === 'string' && NOT_CONNECTED.has(code)) return { kind: 'not_sent', detail: code };
  const name = error instanceof Error ? error.name : 'Error';
  return { kind: 'unknown', detail: typeof code === 'string' ? code : name };
}

export async function postToSlack(url: string, message: string | SlackMessage, fetchImpl: FetchLike = fetch): Promise<PostOutcome> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(typeof message === 'string' ? { text: message } : message),
      signal: AbortSignal.timeout(POST_TIMEOUT_MS),
    });
  } catch (error) {
    return networkOutcome(error);
  }
  const body = await response.text().catch(() => '');
  return responseOutcome(response.status, body.trim(), response.headers.get('retry-after'));
}
