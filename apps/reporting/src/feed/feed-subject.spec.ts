import { describe, expect, it } from 'vitest';
import { subjectDecision } from './feed-subject';

describe('subjectDecision', () => {
  it('poste avec l’adresse normalisée', () => {
    expect(subjectDecision({ email: ' A@B.fr ' })).toEqual({ kind: 'post', email: 'a@b.fr' });
  });

  it.each([
    ['compte supprimé', null],
    ['sans adresse', { email: '' }],
    ['adresse hors forme', { email: 42 }],
  ])('%s → user_not_found', (_name, user) => {
    expect(subjectDecision(user)).toEqual({ kind: 'skip', reason: 'user_not_found' });
  });

  it.each([
    ['drapeau du hub', { email: 'a@b.fr', marketingExcluded: true }],
    ['adresse synthétique MuseHub', { email: 'musehub+1@Users.LaToucheMusicale.com' }],
  ])('%s → marketing_excluded', (_name, user) => {
    expect(subjectDecision(user)).toEqual({ kind: 'skip', reason: 'marketing_excluded' });
  });

  it('compte interne (équipe, test) → internal_account', () => {
    expect(subjectDecision({ email: 'a@b.fr', isInternal: true })).toEqual({ kind: 'skip', reason: 'internal_account' });
    expect(subjectDecision({ email: 'a@b.fr', isInternal: 'true' })).toEqual({ kind: 'post', email: 'a@b.fr' });
  });

  it('un drapeau autre que true n’exclut pas', () => {
    expect(subjectDecision({ email: 'a@b.fr', marketingExcluded: 'true' })).toEqual({ kind: 'post', email: 'a@b.fr' });
  });
});
