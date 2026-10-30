import { describe, it, expect } from 'vitest';
import { isPurchaseDecisions } from './purchase-decisions.guard';

describe('isPurchaseDecisions', () => {
  it('accepte le contrat de hub/api : refus codé, store, avertissement', () => {
    expect(
      isPurchaseDecisions({
        universe: {
          month: {
            allowed: true,
            billedElsewhere: [{ provider: 'google', manageUrl: 'https://play.google.com/store/account/subscriptions' }],
          },
          year: { allowed: true },
        },
        pianogo: { half_year: { allowed: false, code: 'plan_covered' } },
        solo: {
          pianoconvert: {
            month: { allowed: false, code: 'pianogo_already_billed_by_store', provider: 'apple', manageUrl: null },
          },
        },
      }),
    ).toBe(true);
  });

  // Chaque cas n'a qu'un défaut : `solo` présent partout sauf dans le premier.
  it.each([
    { universe: { month: { allowed: true } } },
    [{ solo: {} }],
    { solo: [] },
    { solo: {}, universe: [{ allowed: true }] },
    { solo: {}, pianogo: { month: { allowed: false, code: 'pianogo_already_billed_by_store', provider: 1 } } },
    { solo: {}, pianogo: { month: { allowed: false, code: 'plan_covered', manageUrl: 2 } } },
    { solo: {}, universe: { year: { allowed: true, billedElsewhere: { provider: 'apple' } } } },
    { solo: {}, universe: { year: { allowed: true, billedElsewhere: [{ provider: 'apple', manageUrl: 3 }] } } },
    { solo: {}, universe: { month: { allowed: 'true' } } },
    { solo: {}, universe: { month: { allowed: false } } },
    { solo: { pianoconvert: { month: { allowed: true, billedElsewhere: [{ manageUrl: null }] } } } },
    { solo: { pianoconvert: { allowed: true } } },
    { solo: {}, universe: { month: { allowed: false, code: 123 } } },
    { solo: {}, universe: { month: { allowed: true, code: 123 } } },
    { solo: {}, universe: { year: { allowed: true, billedElsewhere: [{ provider: 1, manageUrl: null }] } } },
  ])('refuse %j', (value) => {
    expect(isPurchaseDecisions(value)).toBe(false);
  });
});
