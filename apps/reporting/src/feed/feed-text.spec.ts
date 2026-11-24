import { describe, expect, it } from 'vitest';
import { GOLDEN, reportEvents } from '../../test/v57-rules';
import { appOf, feedText } from './feed-text';

describe('feedText, format v57', () => {
  it.each(GOLDEN)('$name : texte exact', ({ fact: f, text }) => {
    expect(feedText(f, 'a@b.fr')).toBe(text);
  });

  it.each(GOLDEN)('$name : slack-report en tire exactement l’événement attendu', ({ fact: f, events }) => {
    expect(reportEvents(feedText(f, 'a@b.fr'))).toEqual(events);
  });

  it('le préfixe préprod fait ignorer le message par le rapport', () => {
    expect(reportEvents(`[PREPROD] ${feedText(GOLDEN[0].fact, 'a@b.fr')}`)).toEqual([{ type: 'ignored', family: 'hub' }]);
  });
});

describe('appOf', () => {
  it('reconnaît une app quelle que soit la casse et les espaces', () => {
    expect(appOf(' scoreconvert ')).toEqual({ displayName: 'ScoreConvert', emoji: '📄', name: 'ScoreConvert' });
  });

  it.each(['constructor', 'toString', '__proto__'])('une clé héritée du prototype (%s) n’est pas une app', (service) => {
    expect(appOf(service)).toEqual({ displayName: '', emoji: '🎵', name: 'GalaxyConvert' });
  });

  it('une app absente s’affiche GalaxyConvert', () => {
    expect(appOf(undefined)).toEqual({ displayName: '', emoji: '🎵', name: 'GalaxyConvert' });
  });
});
