/**
 * Taux de référence de la BCE, portés de `hub/api`
 * (`services/reporting/stores/ecbRates.ts`) : la même source que la collecte
 * des revenus store et que `ltm-mcp`.
 *
 * Le fichier ne publie que les jours ouvrés : un week-end ou un jour férié
 * prend le dernier jour publié avant lui, au plus sept jours en arrière.
 * Au-delà, ou pour une devise que la BCE ne publie pas, pas de taux : le
 * montant sort du CA et s'affiche à part, plutôt qu'à un taux inventé.
 *
 * Taux BCE = unités de la devise pour 1 euro, donc `euros = montant ÷ taux`.
 */
import { own } from '../own';

export const ECB_HISTORY_90_DAYS_URL = 'https://www.ecb.europa.eu/stats/eurofxref/eurofxref-hist-90d.xml';
const MAX_DAYS_BACK = 7;
const FETCH_TIMEOUT_MS = 10_000;

/** Taux par jour (`AAAA-MM-JJ`), puis par devise (`USD`). */
export type EcbRates = Readonly<Record<string, Readonly<Record<string, number>>>>;

export function parseEcbHistory(xml: string): EcbRates {
  const rates: Record<string, Record<string, number>> = {};
  for (const day of xml.matchAll(/<Cube time="(\d{4}-\d{2}-\d{2})">([\s\S]*?)<\/Cube>/g)) {
    const currencies: Record<string, number> = {};
    for (const rate of day[2].matchAll(/<Cube currency="([A-Z]{3})" rate="([0-9.]+)"\s*\/>/g)) {
      currencies[rate[1]] = Number(rate[2]);
    }
    rates[day[1]] = currencies;
  }
  if (Object.keys(rates).length === 0) throw new Error('fichier BCE illisible : aucun taux');
  return rates;
}

const daysBefore = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);

/** Le taux d'une devise (`USD`) pour un jour, ou `null`. */
export function rateFor(rates: EcbRates, currency: string, day: string): number | null {
  if (currency === 'EUR') return 1;
  for (let n = 0; n <= MAX_DAYS_BACK; n += 1) {
    const published = rates[daysBefore(day, n)];
    if (published) return own(published, currency) ?? null;
  }
  return null;
}

/** Les 90 derniers jours publiés : la veille y est toujours. */
export async function fetchEcbRates(fetchImpl: typeof fetch = fetch): Promise<EcbRates> {
  const response = await fetchImpl(ECB_HISTORY_90_DAYS_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`taux BCE indisponibles : HTTP ${response.status}`);
  return parseEcbHistory(await response.text());
}
