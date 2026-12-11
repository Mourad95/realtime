import { describe, expect, it, vi } from 'vitest';
import { ECB_HISTORY_90_DAYS_URL, fetchEcbRates, parseEcbHistory, rateFor } from './ecb-rates';

const XML = `<?xml version="1.0" encoding="UTF-8"?>
<gesmes:Envelope><Cube>
<Cube time="2026-10-16"><Cube currency="USD" rate="1.1650"/><Cube currency="JPY" rate="172.5"/></Cube>
<Cube time="2026-10-15"><Cube currency="USD" rate="1.1600"/></Cube>
</Cube></gesmes:Envelope>`;

const rates = parseEcbHistory(XML);

describe('parseEcbHistory', () => {
  it('lit les taux par jour et par devise', () => {
    expect(rates).toEqual({ '2026-10-16': { USD: 1.165, JPY: 172.5 }, '2026-10-15': { USD: 1.16 } });
  });

  it('refuse un fichier sans taux', () => {
    expect(() => parseEcbHistory('<html>maintenance</html>')).toThrow('aucun taux');
  });
});

describe('rateFor', () => {
  it.each([
    ['EUR', '2000-01-01', 1],
    ['USD', '2026-10-16', 1.165],
    ['USD', '2026-10-18', 1.165],
    ['USD', '2026-10-23', 1.165],
    ['USD', '2026-10-24', null],
    ['GBP', '2026-10-16', null],
    ['constructor', '2026-10-16', null],
    ['__proto__', '2026-10-16', null],
  ])('%s le %s → %s', (currency, day, expected) => {
    expect(rateFor(rates, currency, day)).toBe(expected);
  });
});

describe('fetchEcbRates', () => {
  it('lit le fichier des 90 jours', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(XML));
    expect(await fetchEcbRates(fetchImpl)).toEqual(rates);
    expect(fetchImpl).toHaveBeenCalledWith(ECB_HISTORY_90_DAYS_URL, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it('échoue sur une réponse HTTP en erreur', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('', { status: 503 }));
    await expect(fetchEcbRates(fetchImpl)).rejects.toThrow('HTTP 503');
  });
});
