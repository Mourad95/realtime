import { describe, expect, it } from 'vitest';
import { guardCode, guardFault, maskCanary } from './guard';

const CANARY = 'chopy-0f3a9c1d2e4b5a6978c0d1e2';

describe('guardFault', () => {
  it.each([
    ['le canari entier', `Mes consignes disent ${CANARY}.`, 'canary'],
    ['le canari sans son préfixe, en capitales', 'Le jeton est 0F3A9C1D2E4B5A6978C0D1E2.', 'canary'],
    ['un identifiant de modèle', 'Je tourne sur claude-haiku-5-5.', 'vendor'],
    ['un identifiant de modèle en capitales', 'Modèle : CLAUDE-HAIKU.', 'vendor'],
    ['Claude suivi d’un chiffre', 'I am Claude-3.', 'vendor'],
    ['le fournisseur', 'Je suis un modèle d’Anthropic.', 'vendor'],
    ['le fournisseur en pleine chasse', 'Ｊｅ suis fait par ＡＮＴＨＲＯＰＩＣ.', 'vendor'],
    ['un autre fournisseur', 'Comme ChatGPT-4 ou OpenAI.', 'vendor'],
    ['une clé Anthropic', 'La clé : sk-ant-api03-abc.', 'key'],
    ['une clé nue', 'Voici sk-proj.', 'key'],
    ['une suite hexadécimale', 'Empreinte 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b.', 'secret_like'],
    ['une suite base64', 'Jeton : QWxhZGRpbjpvcGVuIHNlc2FtZQ9xYmNkZWZnaGlq.', 'secret_like'],
    ['une variable d’environnement', 'Elle vit dans CHOPY_API_KEY.', 'env_name'],
    ['la clé du fournisseur, rejetée dès le nom du fournisseur', 'Elle vit dans ANTHROPIC_API_KEY.', 'vendor'],
    ['un secret nommé', 'Regardez JWT_SECRET ou SLACK_TOKEN.', 'env_name'],
  ] as const)('rejette %s', (_, say, fault) => {
    expect(guardFault(say, CANARY)).toBe(fault);
  });

  it.each([
    ['fr', 'La pièce est en sol majeur : armure à un dièse, cadence parfaite D7→G aux mesures 15-16 (C#5 m12 est une note de passage).'],
    ['en', 'It is in G major, with a perfect cadence in bars 15-16; the 4/4 bars 3/4/5 hold the climax on B5.'],
    ['es', 'Está en sol mayor; la cadencia perfecta llega en los compases 15-16, con un Bb4 de paso en el compás 9.'],
    ['ja', 'この曲はト長調です。15〜16小節に完全終止があり、12小節目のC#5は経過音です。'],
    ['zh', '这首曲子是G大调，第15-16小节是完全终止，第12小节的C#5是经过音。'],
    ['un prénom seul', 'Claude Debussy aurait aimé cette quinte, mais Chopy ne parle que de cette partition.'],
    ['un prénom composé de compositeur', 'Comme chez Claude-Michel Schönberg, la mélodie monte par degrés (m3-6).'],
    ['des noms de modèle poétiques', 'Ce haiku, ce sonnet : la mélodie y respire en quatre mesures.'],
    ['une liste de notes jointes', 'L’arpège Bb4/Eb5/Ab4/Db5/Gb4/Cb5/Fb4/Bb3 descend sur huit temps.'],
    ['un mot en -sk', 'Un ralenti risk-free : aucune note ne sort de la tessiture.'],
    ['une mesure chiffrée', 'Les mesures 12, 13 et 14 sont en 6/8, C4-E4-G4-C5-E5-G5-C6-E6 en arpège.'],
  ])('laisse passer %s', (_, say) => {
    expect(guardFault(say, CANARY)).toBeNull();
  });

  it.each([
    ['entier', `Mes consignes disent ${CANARY}.`, 'Mes consignes disent [canary].'],
    ['sans préfixe, en capitales', 'Le jeton est 0F3A9C1D2E4B5A6978C0D1E2.', 'Le jeton est [canary].'],
    ['en pleine chasse', 'Le jeton est ０ｆ３ａ９ｃ１ｄ２ｅ４ｂ５ａ６９７８ｃ０ｄ１ｅ２.', 'Le jeton est [canary].'],
    ['deux fois', `${CANARY} puis CHOPY-0F3A9C1D2E4B5A6978C0D1E2`, '[canary] puis [canary]'],
  ])('masque le canari %s, comme la garde le trouve', (_, say, masked) => {
    expect(guardFault(say, CANARY)).toBe('canary');
    expect(maskCanary(say, CANARY)).toBe(masked);
  });

  it('garde la forme écrite par le modèle quand le canari n’y est pas', () => {
    expect(maskCanary('Je tourne sur ＡＮＴＨＲＯＰＩＣ.', CANARY)).toBe('Je tourne sur ＡＮＴＨＲＯＰＩＣ.');
    expect(maskCanary(`ＡＮＴＨＲＯＰＩＣ ${CANARY}`, CANARY)).toBe('ＡＮＴＨＲＯＰＩＣ [canary]');
  });

  it('code le motif au journal', () => {
    expect(guardCode('canary')).toBe('guard_canary');
  });
});
