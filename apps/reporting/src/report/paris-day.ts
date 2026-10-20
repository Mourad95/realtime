/**
 * Le jour du rapport est un jour de Paris, comme celui de l'Apps Script
 * (manifeste `timeZone: Europe/Paris`, relevé R0 du 16/10) : 23 h au passage
 * à l'heure d'été, 25 h au retour à l'heure d'hiver.
 */
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 3600 * 1000;
const offsetFormat = new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Paris', timeZoneName: 'longOffset' });

/** Décalage de Paris sur UTC à l'instant `at` (« GMT+01:00 » ou « GMT+02:00 »), en millisecondes. */
function parisOffsetMs(at: Date): number {
  const zone = offsetFormat.formatToParts(at).find((part) => part.type === 'timeZoneName')?.value ?? '';
  const match = /^GMT\+(\d{2}):(\d{2})$/.exec(zone);
  if (!match) throw new Error(`Décalage de Paris illisible : ${zone}`);
  return (Number(match[1]) * 60 + Number(match[2])) * 60_000;
}

/**
 * Minuit à Paris le jour UTC qui commence à `utcMidnight`. Paris change
 * d'heure à 01:00 UTC : entre son minuit (22:00 ou 23:00 UTC la veille) et
 * 00:00 UTC, le décalage ne change jamais, celui de 00:00 UTC vaut donc.
 */
const parisMidnight = (utcMidnight: number) => new Date(utcMidnight - parisOffsetMs(new Date(utcMidnight)));

/** Minuit UTC du jour `day` (AAAA-MM-JJ) ; lève si ce n'est pas un jour du calendrier. */
function utcMidnightOf(day: string): number {
  const utcMidnight = DAY.test(day) ? Date.parse(`${day}T00:00:00Z`) : Number.NaN;
  if (Number.isNaN(utcMidnight) || new Date(utcMidnight).toISOString().slice(0, 10) !== day) {
    throw new Error(`Jour invalide : ${day} (attendu AAAA-MM-JJ)`);
  }
  return utcMidnight;
}

/** Bornes UTC du jour de Paris `day` (AAAA-MM-JJ) : `start` inclus, `end` exclu. */
export function parisDayRange(day: string): { start: Date; end: Date } {
  const utcMidnight = utcMidnightOf(day);
  return { start: parisMidnight(utcMidnight), end: parisMidnight(utcMidnight + DAY_MS) };
}

/** Le jour `day` décalé de `days` jours. */
export const shiftDay = (day: string, days: number) =>
  new Date(utcMidnightOf(day) + days * DAY_MS).toISOString().slice(0, 10);

const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' });

/** Le jour de Paris (AAAA-MM-JJ) de l'instant `at`. */
export const parisDayOf = (at: Date) => dayFormat.format(at);

/**
 * L'instant `hour` h 00 à Paris le jour `day`. Valable à partir de 3 h : le
 * changement d'heure (01:00 UTC) est passé, le décalage de cet instant en UTC
 * est donc celui de l'heure de Paris.
 */
export function parisTime(day: string, hour: number): Date {
  if (!Number.isInteger(hour) || hour < 3 || hour > 23) throw new Error(`Heure hors de 3–23 : ${hour}`);
  const utc = utcMidnightOf(day) + hour * 3600_000;
  return new Date(utc - parisOffsetMs(new Date(utc)));
}
