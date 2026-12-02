import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { isPinned } from '../prompt';
import { type CatalogExport, canonicalKinds, catalogFor, CATALOGS, fnv1a, MAX_TOOL_CUTS, surfaceOf, takesCurrentRules, targetsPitch, toolsForRequest, VARIANT_D, versionSource } from './catalog';

/** Les goldens de `hub/front` (`commands/__golden__`), copiés tels quels : leur nom porte les types présents. */
const GOLDENS = path.join(__dirname, '../../test/fixtures/catalog');
const exported = CATALOGS.get('8b3343ec')!;

describe('catalogue', () => {
  it('chaque version connue est le haché de sa source : le texte canonique, puis les schémas après 47f05f2f', () => {
    expect(CATALOGS.size).toBeGreaterThan(0);
    for (const [version, catalog] of CATALOGS) expect(fnv1a(versionSource(catalog))).toBe(version);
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

  it('seule une version D reçoit les dernières consignes ; une version D plus ancienne peut figer les siennes', () => {
    const latest = [...CATALOGS].filter(([version, catalog]) => surfaceOf(catalog) === 'score' && !isPinned(version)).map(([version]) => version);
    expect(latest).toHaveLength(1);
    expect([...VARIANT_D]).toContain(latest[0]);
    expect([...CATALOGS.keys()]).toEqual(expect.arrayContaining([...VARIANT_D]));
  });

  it('b0d9c181 : une seule recopie de batterie couvre tout le morceau, sans plafond de mesures (recette du 2026-11-17)', () => {
    type Repeat = { properties: { params: { properties: { count: unknown } } } };
    const count = (version: string) => (CATALOGS.get(version)!.commands.find(({ name }) => name === 'repeat_measure')!.input_schema as unknown as Repeat).properties.params.properties.count;
    expect(count('73dd9d34')).toMatchObject({ minimum: 1, maximum: 7 });
    expect(count('b0d9c181')).toEqual({ type: 'integer', minimum: 1 });
  });

  it('5ae9b9e3 : shift_time décale dans le temps, et b0d9c181, figé à sa livraison, ne l\'a pas', () => {
    const names = (version: string) => CATALOGS.get(version)!.commands.map(({ name }) => name);
    expect(names('5ae9b9e3')).toContain('shift_time');
    expect(names('b0d9c181')).not.toContain('shift_time');
  });

  it('9eb808af : shift_time vise aussi la sélection et des mesures (S, M), 5ae9b9e3, figé à sa livraison, seulement P et A', () => {
    type Shift = { properties: { target: { properties: { scope: { enum: string[] } } } } };
    const scopes = (version: string) => (CATALOGS.get(version)!.commands.find(({ name }) => name === 'shift_time')!.input_schema as unknown as Shift).properties.target.properties.scope.enum;
    expect(scopes('9eb808af')).toEqual(['selection', 'measures', 'part', 'all']);
    expect(scopes('5ae9b9e3')).toEqual(['part', 'all']);
  });

  it('00b4b084 : set_note_names affiche ou retire les noms des notes, 9eb808af, figé à sa livraison, ne l\'a pas', () => {
    const names = (version: string) => CATALOGS.get(version)!.commands.map(({ name }) => name);
    expect(names('00b4b084')).toContain('set_note_names');
    expect(names('9eb808af')).not.toContain('set_note_names');
  });

  it('8eadd9f8 : scale_durations double ou réduit de moitié les durées, 00b4b084, figé à sa livraison, ne l\'a pas', () => {
    const names = (version: string) => CATALOGS.get(version)!.commands.map(({ name }) => name);
    expect(names('8eadd9f8')).toContain('scale_durations');
    expect(names('00b4b084')).not.toContain('scale_durations');
  });

  it('2f67ff4e précise « en croches au lieu de noires » pour scale_durations ; 8eadd9f8, figé à sa livraison, ne le dit pas', () => {
    const line = (version: string) => CATALOGS.get(version)!.commands.find(({ name }) => name === 'scale_durations')!.line;
    expect(line('2f67ff4e')).toContain('au lieu de noires');
    expect(line('8eadd9f8')).not.toContain('au lieu de noires');
  });

  it('47f05f2f : simplify_notes accepte les méthodes rythmiques dans only ; 2f67ff4e, figé à sa livraison, ne les a pas', () => {
    const only = (version: string) => {
      const command = CATALOGS.get(version)!.commands.find(({ name }) => name === 'simplify_notes')!;
      return JSON.stringify(command.input_schema);
    };
    for (const method of ['ornaments', 'broken_chords', 'bass_on_beats', 'repeated_chords', 'passing_notes']) {
      expect(only('47f05f2f')).toContain(`"${method}"`);
      expect(only('2f67ff4e')).not.toContain(`"${method}"`);
    }
  });

  it('92483329 : le texte de 47f05f2f, le seul schéma de simplify_rhythm (grid), la cible à pitch ; la version hache aussi les schémas', () => {
    const [prod, next] = [CATALOGS.get('47f05f2f')!, CATALOGS.get('92483329')!];
    expect(catalogFor(next, canonicalKinds(next)).text).toBe(catalogFor(prod, canonicalKinds(prod)).text);
    const schema = (exported: CatalogExport) => JSON.stringify(exported.commands.find(({ name }) => name === 'simplify_rhythm')!.input_schema);
    expect(schema(next)).toBe(schema(prod));
    for (const field of ['fromMeasure', 'toMeasure', 'melody']) expect(schema(next)).not.toContain(`"${field}"`);
    expect(fnv1a(versionSource(next))).not.toBe(fnv1a(catalogFor(next, canonicalKinds(next)).text));
  });

  it('92483329 : la cible prend pitch, et lui seul prend les règles du jour ; 47f05f2f, figé à sa livraison, ne l\'a pas', () => {
    expect(targetsPitch(CATALOGS.get('92483329')!)).toBe(true);
    expect(takesCurrentRules(CATALOGS.get('92483329')!)).toBe(true);
    for (const version of [...CATALOGS.keys()].filter((version) => version !== '92483329')) {
      expect(targetsPitch(CATALOGS.get(version)!)).toBe(false);
      expect(takesCurrentRules(CATALOGS.get(version)!)).toBe(false);
    }
  });

  it('92483329 : pitch ne se montre qu\'aux demandes qui nomment une hauteur ; les autres reçoivent au caractère près les outils de 47f05f2f', () => {
    const [prod, next] = [CATALOGS.get('47f05f2f')!, CATALOGS.get('92483329')!];
    const tools = (exported: CatalogExport) => catalogFor(exported, canonicalKinds(exported)).tools;
    const pitched = (shown: ReturnType<typeof tools>) => shown.filter(({ input_schema }) => JSON.stringify(input_schema).includes('"pitch"')).map(({ name }) => name);
    for (const request of ['monte la mélodie d\'un ton', 'Ajoute une partie de trombone', 'sans doubles croches', 'write this in english']) {
      expect(JSON.stringify(toolsForRequest(tools(next), request))).toBe(JSON.stringify(tools(prod)));
    }
    expect(pitched(toolsForRequest(tools(next), 'monte tous les mi d\'un ton'))).toEqual(['transpose', 'step_diatonic']);
    expect(pitched(toolsForRequest(tools(next), 'raise every E by a step'))).toEqual(['transpose', 'step_diatonic']);
    expect(toolsForRequest(tools(prod), 'monte la mélodie d\'un ton')).toEqual(tools(prod));
  });

  it('le roll a sa surface et son catalogue entier : aucune version de partition n\'est figée par sa livraison', () => {
    const roll = [...CATALOGS.values()].filter((catalog) => surfaceOf(catalog) === 'roll');
    expect(roll.map(({ version }) => version)).toEqual(['27867157', 'ee46c82a']);
    const latest = roll[1]!;
    const { tools, prompt } = catalogFor(latest, canonicalKinds(latest));
    expect(tools).toHaveLength(latest.commands.length);
    expect(tools.map(({ name }) => name)).toEqual(expect.arrayContaining(['set_drum_piece', 'simplify_notes']));
    expect(prompt).toContain(latest.drumLine);
    expect([...CATALOGS.values()].filter((catalog) => catalog.surface === undefined)).toHaveLength(CATALOGS.size - 2);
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

  it('coupe la tête d’outils là où elle cesse d’être commune : universelles, parties à hauteur, doigtés', () => {
    const cuts = (...kinds: string[]) => catalogFor(exported, new Set(kinds)).cacheCuts;
    expect(cuts('piano')).toEqual([4, 12, 19]);
    expect(cuts('voice')).toEqual([4, 12]);
    expect(cuts('drums')).toEqual([4]);
    expect(cuts('piano', 'drums')).toEqual([4, 12, 19]);
  });

  it('une tête coupée est la même, outil pour outil, pour toute combinaison qui porte la coupure', () => {
    const combos = [['piano'], ['voice'], ['drums'], ['violin'], ['gtrA', 'bass'], ['piano', 'other', 'choir', 'gtrE', 'bass', 'drums'], [...canonicalKinds(exported)]];
    const heads = new Map<number, string>();
    for (const kinds of combos) {
      const { tools, cacheCuts } = catalogFor(exported, new Set(kinds));
      expect(cacheCuts.length).toBeLessThanOrEqual(MAX_TOOL_CUTS);
      for (const cut of cacheCuts) {
        const head = JSON.stringify(tools.slice(0, cut));
        expect(heads.get(cut) ?? head).toBe(head);
        heads.set(cut, head);
      }
    }
    expect([...heads.keys()].sort((a, b) => a - b)).toEqual([4, 12, 19]);
  });

  it('une commande qui énumère tous les types ne coupe rien ; au-delà de trois coupures, les plus profondes restent', () => {
    const types = ['a', 'b', 'c', 'd', 'e'];
    const synthetic: CatalogExport = {
      version: '00000000',
      header: [],
      drumLine: '',
      familyLines: {},
      instrumentTypes: types.map((type) => ({ type, family: null })),
      commands: [null, types, types.slice(0, 4), types.slice(0, 3), types.slice(0, 2), ['a']].map((appliesTo, index) => ({
        name: `c${index}`,
        line: `c${index}`,
        appliesTo,
        input_schema: { type: 'object', properties: {} },
      })),
    };
    const cuts = (...kinds: string[]) => catalogFor(synthetic, new Set(kinds)).cacheCuts;
    expect(cuts('a')).toEqual([3, 4, 5]);
    expect(cuts('e')).toEqual([2]);
  });

  it('chaque version connue garde au plus trois coupures, toutes à l’intérieur des outils', () => {
    for (const catalog of CATALOGS.values()) {
      const { tools, cacheCuts } = catalogFor(catalog, canonicalKinds(catalog));
      expect(cacheCuts.length).toBeLessThanOrEqual(MAX_TOOL_CUTS);
      for (const cut of cacheCuts) {
        expect(cut).toBeGreaterThan(0);
        expect(cut).toBeLessThan(tools.length);
      }
    }
  });
});
