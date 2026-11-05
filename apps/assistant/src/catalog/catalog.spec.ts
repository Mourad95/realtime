import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { canonicalKinds, catalogFor, CATALOGS, fnv1a } from './catalog';

/** Les goldens de `hub/front` (`commands/__golden__`), copiés tels quels : leur nom porte les types présents. */
const GOLDENS = path.join(__dirname, '../../test/fixtures/catalog');
const exported = CATALOGS.get('2e3be3ac')!;

describe('catalogue', () => {
  it('chaque version connue est le haché de son catalogue canonique', () => {
    expect(CATALOGS.size).toBeGreaterThan(0);
    for (const [version, catalog] of CATALOGS) expect(fnv1a(catalogFor(catalog, canonicalKinds(catalog)).text)).toBe(version);
  });

  it('rend au caractère près chaque golden du front', () => {
    const files = readdirSync(GOLDENS);
    expect(files.length).toBeGreaterThan(10);
    for (const file of files) {
      const name = file.replace(/^catalog-|\.txt$/g, '');
      const kinds = name === 'canonical' ? canonicalKinds(exported) : new Set(name.split('+'));
      expect(`${file}\n${catalogFor(exported, kinds).text}`).toBe(`${file}\n${readFileSync(path.join(GOLDENS, file), 'utf8').replace(/\n$/, '')}`);
    }
  });

  it('un outil par commande retenue, description = ligne du catalogue, méta-commandes comprises', () => {
    const { text, tools } = catalogFor(exported, new Set(['piano']));
    expect(tools.map((tool) => tool.name)).toContain('split_hands');
    expect(tools.map((tool) => tool.name)).not.toContain('set_hihat');
    expect(tools.slice(-2).map((tool) => tool.name)).toEqual(['clarify', 'refuse']);
    for (const tool of tools) expect(text).toContain(tool.description);
  });

  it('FNV-1a 32 bits : valeurs de référence', () => {
    expect(fnv1a('')).toBe('811c9dc5');
    expect(fnv1a('a')).toBe('e40c292c');
  });
});
