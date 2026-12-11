import type { Collection, Db } from 'mongodb';
import { isDuplicateKey, messageOf } from './errors';
import { scheduleEvery, type PassLogger } from './schedule';
import type { PostOutcome } from './slack/slack-webhook';

/**
 * Seuil de reprise de la décision cache du 2026-11-18 (wiki, assistant README, « Profil du cache en prod ») : le
 * volume multiplié par 10, sur environ 770 documents du journal par semaine relevés du 12 au 18 novembre.
 */
export const VOLUME_TURNS_PER_WEEK = 7_700;
export const VOLUME_EVERY_MS = 6 * 3600 * 1000;
const WEEK_MS = 7 * 24 * 3600 * 1000;

interface VolumeMarker {
  _id: string;
  at: Date;
  turns: number;
}

export type VolumePost = (text: string) => Promise<PostOutcome>;

export interface VolumeAlert {
  turns: number;
  outcome: PostOutcome;
  /** Le document de `assistant_meta` qui fait taire l'alerte : retiré après un `not_sent`, gardé sinon. */
  marker: string;
}

export const markerOf = (threshold: number): string => `volume-alert-${threshold}`;
const rearmHint = (marker: string): string => `supprimer \`${marker}\` de \`assistant_meta\` pour réarmer`;

export function volumeMessage(turns: number, threshold: number): string {
  return [
    `📈 Chopy : ${turns} tours sur les 7 derniers jours, au-delà du seuil de ${threshold} fixé par la décision cache du 2026-11-18.`,
    'Reprendre la décision : refaire le classement des écritures en cache sur le journal de prod (wiki, assistant README, « Profil du cache en prod »).',
    `Message unique : ${rearmHint(markerOf(threshold))}.`,
  ].join('\n');
}

/**
 * Un seul message par seuil, toutes instances confondues : le marqueur de `assistant_meta` se pose par `insertOne`
 * avant l'envoi, et l'instance qui perd la course se tait. Un envoi dont rien n'est parti (`not_sent`) retire le
 * marqueur, et le passage suivant réessaie ; un envoi peut-être parti (`unknown`), refusé tel quel (`rejected`) ou
 * qui lève le garde, pour ne jamais doubler le message (`src/slack/slack-webhook.ts`). Le message arrive donc au plus
 * une fois : un arrêt entre la pose du marqueur et l'envoi le perd. Un `not_sent` se réessaie au passage suivant (six
 * heures, ou le démarrage d'une instance), quel que soit son `retryAfterMs` ; le seuil suit une tendance sur sept
 * jours, le délai ne change rien.
 */
export class VolumeWatch {
  private readonly journal: Collection<{ at: Date }>;
  private readonly meta: Collection<VolumeMarker>;

  constructor(
    db: Db,
    private readonly post: VolumePost,
    private readonly threshold = VOLUME_TURNS_PER_WEEK,
  ) {
    this.journal = db.collection('assistant_journal');
    this.meta = db.collection('assistant_meta');
  }

  private get marker(): string {
    return markerOf(this.threshold);
  }

  /** Les tours des 7 derniers jours s'ils franchissent le seuil et que ce passage a posté, sinon `null`. */
  async run(now: Date): Promise<VolumeAlert | null> {
    if (await this.meta.findOne({ _id: this.marker })) return null;
    // Index TTL `{at: 1}` du journal (`src/journal.ts`) : le comptage se lit sur l'index.
    const turns = await this.journal.countDocuments({ at: { $gte: new Date(now.getTime() - WEEK_MS) } });
    if (turns < this.threshold) return null;
    try {
      await this.meta.insertOne({ _id: this.marker, at: now, turns });
    } catch (error) {
      if (isDuplicateKey(error)) return null;
      throw error;
    }
    let outcome: PostOutcome;
    try {
      outcome = await this.post(volumeMessage(turns, this.threshold));
    } catch (error) {
      // `postToSlack` ne lève jamais (`src/slack/slack-webhook.ts`) : une exception ici ne dit pas que rien n'est parti,
      // le marqueur reste comme pour `unknown`.
      throw new Error(`envoi peut-être parti, marqueur gardé, ${rearmHint(this.marker)} s'il n'est pas arrivé : ${messageOf(error)}`, { cause: error });
    }
    if (outcome.kind === 'not_sent') await this.rearm(outcome.detail);
    return { turns, outcome, marker: this.marker };
  }

  private async rearm(detail: string): Promise<void> {
    try {
      await this.meta.deleteOne({ _id: this.marker });
    } catch (error) {
      throw new Error(`envoi non parti (${detail}) et marqueur non retiré, ${rearmHint(this.marker)} : ${messageOf(error)}`, { cause: error });
    }
  }
}

/** Surveille le volume au démarrage puis toutes les six heures ; une panne se trace et le passage suivant reprend. */
export function scheduleVolumeWatch(watch: Pick<VolumeWatch, 'run'>, logger: PassLogger): () => Promise<void> {
  return scheduleEvery(async () => {
    try {
      const alert = await watch.run(new Date());
      if (!alert) return;
      if (alert.outcome.kind === 'sent') logger.log(`alerte de volume postée : ${alert.turns} tours sur 7 jours`);
      else if (alert.outcome.kind === 'not_sent') logger.error(`alerte de volume non postée, réessai au passage suivant : not_sent ${alert.outcome.detail}`);
      else logger.error(`alerte de volume peut-être non postée, marqueur gardé, ${rearmHint(alert.marker)} si elle n'est pas arrivée : ${alert.outcome.kind} ${alert.outcome.detail}`);
    } catch (error) {
      logger.error(`surveillance du volume : ${messageOf(error)}`);
    }
  }, VOLUME_EVERY_MS);
}
