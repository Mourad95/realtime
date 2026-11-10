import { describe, expect, it } from 'vitest';
import { redact, redactEntry } from './redact';

describe('redact', () => {
  it('masque les e-mails, les URL et les numéros de téléphone', () => {
    expect(redact('écris à jean.dupont@mail.fr ou au 06 12 34 56 78, voir https://exemple.fr/a?b=1 et www.site.com')).toBe('écris à [email] ou au [tel], voir [url] et [url]');
    expect(redact('appelle le +33 (0)6-12-34-56-78 ou 0612345678')).toBe('appelle le [tel] ou [tel]');
  });

  it('laisse la musique : tempos, mesures, hauteurs, réponses JSON', () => {
    for (const text of ['tempo 120, mesures 12 à 24', 'transpose de 2 demi-tons mesures 1-8', 'C4 D4 E4 en noires', 'mesure 3, 4, 5 et 6', 'doigté 1 2 3 1 2 3 4 5 1 2', 'doigtés 1-2-3-4-5-4-3-2-1', '[{"command":"write_notes","params":{"pitches":[60,62,64,65,67,69,71,72]}}]']) {
      expect(redact(text)).toBe(text);
    }
  });

  it('masque aussi ce qu’un caractère invisible ou la pleine chasse déguise : la forme compatible est masquée', () => {
    expect(redact('écrivez à jo\u200b@ex.com')).toBe('écrivez à [email]');
    expect(redact('voir ｈｔｔｐｓ：／／promo．shop／x')).toBe('voir [url]');
    expect(redact('ht\u200btps://promo.shop')).toBe('[url]');
    expect(redact('ht\u0000tps://x\u202e.fr\nfin\u00ad.')).toBe('[url]\nfin.');
  });

  it('rend le texte tel qu\u2019il est saisi quand rien n\u2019est à masquer : emoji composés, pleine chasse et tabulation restent', () => {
    expect(redact('\u{1f468}\u200d\u{1f469}\u200d\u{1f467} ｍｅｓｕｒｅ １２\tfin \u2764\ufe0f')).toBe('\u{1f468}\u200d\u{1f469}\u200d\u{1f467} ｍｅｓｕｒｅ １２\tfin \u2764\ufe0f');
  });

  it('retire à l\u2019affichage les invisibles qui ne composent pas un emoji : marques bidi, largeur nulle', () => {
    expect(redact('Sol\u202e majeur\u200b.')).toBe('Sol majeur.');
  });

  it('garde les sélecteurs de variation, idéographiques compris : la variante d\u2019un kanji reste celle saisie', () => {
    expect(redact('辻\u{e0100}さん、mesure 3\ufe0e')).toBe('辻\u{e0100}さん、mesure 3\ufe0e');
  });

  it('garde la tabulation et les sauts de ligne autour d\u2019une adresse masquée', () => {
    expect(redact('mail\tjo\u200b@ex.com\nfin')).toBe('mail\t[email]\nfin');
  });
});

describe('redactEntry', () => {
  it('masque chaque champ de texte libre, laisse le reste', () => {
    const entry = { request: 'mail a@b.fr', question: 'tel 0612345678 ?', answer: '[{"text":"https://x.fr"}]', calls: 'c@d.com', code: 'a@b.fr', history: 2 };
    expect(redactEntry(entry)).toEqual({ request: 'mail [email]', question: 'tel [tel] ?', answer: '[{"text":"[url]"}]', calls: '[email]', code: 'a@b.fr', history: 2 });
    expect(redactEntry({ request: 'tempo 90' })).toEqual({ request: 'tempo 90' });
  });
});
