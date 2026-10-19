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

/** Bornes UTC du jour de Paris `day` (AAAA-MM-JJ) : `start` inclus, `end` exclu. */
export function parisDayRange(day: string): { start: Date; end: Date } {
  const utcMidnight = Date.parse(`${day}T00:00:00Z`);
  if (!DAY.test(day) || new Date(utcMidnight).toISOString().slice(0, 10) !== day) {
    throw new Error(`Jour invalide : ${day} (attendu AAAA-MM-JJ)`);
  }
  return { start: parisMidnight(utcMidnight), end: parisMidnight(utcMidnight + DAY_MS) };
}
