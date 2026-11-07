import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { BY_VERSION } from '../prompt';
import { canonicalKinds, catalogFor, CATALOGS, fnv1a, VARIANT_D } from './catalog';

/** Les goldens de `hub/front` (`commands/__golden__`), copiés tels quels : leur nom porte les types présents. */
const GOLDENS = path.join(__dirname, '../../test/fixtures/catalog');
const exported = CATALOGS.get('8b3343ec')!;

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

  it('le catalogue envoyé au modèle est la variante D du banc : le texte canonique sans les descriptions des outils', () => {
    const measured = [...VARIANT_D].map((version) => CATALOGS.get(version)!);
    for (const catalog of measured) {
      for (const kinds of [new Set(['piano']), new Set(['drums', 'guitar']), canonicalKinds(catalog)]) {
        const { text, prompt, tools } = catalogFor(catalog, kinds);
        const described = new Set(tools.map((tool) => tool.description));
        expect(prompt).toBe(text.split('\n').filter((line) => !described.has(line)).join('\n'));
        expect(prompt.split('\n').slice(0, catalog.header.length)).toEqual(catalog.header);
        for (const command of catalog.commands) expect(prompt).not.toContain(command.line);
      }
    }
    expect(catalogFor(exported, new Set(['drums', 'guitar'])).prompt).toContain(exported.drumLine);
    expect(catalogFor(exported, new Set(['piano'])).prompt).not.toContain(exported.drumLine);
  });

  it('chaque version servie est appariée comme à son banc : D avec les dernières consignes, ou ses consignes avec le texte canonique', () => {
    for (const version of CATALOGS.keys()) expect(`${version} ${VARIANT_D.has(version)}`).toBe(`${version} ${!(version in BY_VERSION)}`);
    expect(VARIANT_D.size).toBeGreaterThan(0);
    for (const version of VARIANT_D) expect(CATALOGS.has(version)).toBe(true);
  });

  it('une version non mesurée avec la variante D garde le catalogue canonique de son banc', () => {
    const older = [...CATALOGS].filter(([version]) => !VARIANT_D.has(version)).map(([, catalog]) => catalog);
    expect(older.length).toBeGreaterThan(0);
    for (const catalog of older) {
      const { text, prompt } = catalogFor(catalog, canonicalKinds(catalog));
      expect(prompt).toBe(text);
    }
  });

  it('FNV-1a 32 bits : valeurs de référence', () => {
    expect(fnv1a('')).toBe('811c9dc5');
    expect(fnv1a('a')).toBe('e40c292c');
  });

  it('un outil sans paramètre ne montre pas de params au modèle : il y rangeait la cible (« delete the notes of the first measure », 3 fois sur 3)', () => {
    const { tools } = catalogFor(exported, new Set(['piano']));
    const schema = (name: string) => tools.find((tool) => tool.name === name)!.input_schema as { properties: Record<string, unknown>; required?: string[] };
    for (const name of ['delete', 'to_rest', 'to_note']) {
      expect(Object.keys(schema(name).properties)).toEqual(['target']);
      expect(schema(name).required).toEqual([]);
    }
    expect(schema('clean_short_notes').properties).toEqual({});
    const before = catalogFor(CATALOGS.get('31778462')!, new Set(['piano'])).tools.find((tool) => tool.name === 'delete')!;
    expect(Object.keys((before.input_schema as { properties: object }).properties)).toEqual(['target']);
    expect(Object.keys(schema('transpose').properties)).toEqual(['target', 'params']);
    expect(schema('set_tempo').required).toEqual(['params']);
  });
});
