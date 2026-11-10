/**
 * Les tessitures (spec 2026-11-10-chopy-analyse-musicale §4.3, D6), en hauteur réelle (MIDI, C4 = 60), chacune avec sa
 * source, relevée le 2026-11-10. Un instrument sans source vérifiée n'a pas d'entrée : le fait « jouable / hors
 * étendue » est alors absent, jamais deviné.
 *
 * Écart à la spec (signalé en PR) : la spec demandait aussi une zone confortable par entrée. Aucune n'a pu être sourcée
 * (traités d'Adler, Rimsky-Korsakov, Piston, Blatter illisibles en ligne : tableaux en image), donc aucune n'est donnée.
 */
export interface Range {
  /** Le nom français du fait (« étendue du violon »). */
  name: string;
  low: number;
  /** `null` : plancher seul, le plafond n'a pas de source (guitare acoustique). */
  high: number | null;
  /** Un repère ajouté au fait, sourcé comme la limite. */
  note?: string;
}

const PIANO: Range = {
  name: 'piano',
  // DPA Microphones, « Fast facts about the piano » : « ranging from the lowest note A0 (27.5 Hz) to the highest C8 (4186.01 Hz) » ;
  // Yamaha Hub (hub.yamaha.com/?p=4830) : « 88 keys spanning 7 ¼ octaves », « 27.5 Hz to 4,186 Hz ».
  low: 21,
  high: 108,
};

const VIOLIN: Range = {
  name: 'violon',
  // HyperPhysics « Playing Ranges of Instruments », d'après Rossing, The Science of Sound, p. 219 : « Violin: G3 (196.0 Hz) to E7 (2637.0 Hz) ».
  low: 55,
  high: 100,
};

const FLUTE: Range = {
  name: 'flûte',
  // HyperPhysics (Rossing) : « Flute: C4 (261.6 Hz) to C7 (2093.0 Hz) » ; Wikipedia « Concert flute » : « The B foot
  // extends the range of the flute down one semitone to B3 » ; UNSW (phys.unsw.edu.au/music/flute) : « Its lowest note is B3. »
  low: 60,
  high: 96,
  note: 'B3 exige la patte de si',
};

const ALTO_SAX: Range = {
  name: 'saxophone alto',
  // Classic FM, « Saxophone » : « The range of the alto saxophone is from concert D♭3 […] to concert A♭5 » (A5 avec la clef de fa♯ aigu, non retenu).
  // Les autres saxophones n'ont pas d'entrée : leurs limites sonores ne seraient que calculées, pas sourcées.
  low: 49,
  high: 80,
};

const ELECTRIC_GUITAR: Range = {
  name: 'guitare électrique',
  // Accord standard, mi grave E2 (Wikipedia « Guitar ») ; Fender American Professional II Stratocaster : 22 frettes, donc
  // mi aigu E4 (64) + 22 = D6 (86). Hugill, The Orchestra: A User's Manual : « All guitars sound an octave lower than written. »
  low: 40,
  high: 86,
};

const ACOUSTIC_GUITAR: Range = {
  name: 'guitare acoustique',
  // Plancher de l'accord standard, E2 (Wikipedia « Guitar »). Plafond sans fiche de fabricant lue : absent.
  low: 40,
  high: null,
};

const BASS: Range = {
  name: 'basse',
  // New Grove (Sadie & Tyrrell 2001), cité par Wikipedia « Bass guitar » : « four heavy strings tuned E1–A1–D2–G2 » ;
  // Fender Player Precision Bass : 20 frettes, donc G2 (43) + 20 = Eb4 (63).
  low: 28,
  high: 63,
};

const DOUBLE_BASS: Range = {
  name: 'contrebasse',
  // HyperPhysics (Rossing ; White & White) : « Double bass: E1 (41.2 Hz) to B3 (246.9 Hz) ».
  low: 28,
  high: 59,
};

const TRUMPET: Range = {
  name: 'trompette',
  // HyperPhysics (Rossing ; White & White) : « Trumpet (Bb): E3 (164.8 Hz) to Bb5 (932.3 Hz) ». Hugill donne un écrit
  // F#3-E6 (D6 sonore) : plafond prudent, celui des deux sources qui s'accordent sur le grave.
  low: 52,
  high: 82,
};

/**
 * Par `InstrumentType` du front (`instruments.ts`). Sans entrée : voix et chœur (aucune plage sans pupitre ; Wikipedia
 * « Vocal range » : « approximations and are not meant to be too rigidly applied »), orgue (la hauteur réelle dépend
 * des jeux), batterie (pas de hauteur), et le saxophone hors alto.
 */
const BY_TYPE: Readonly<Record<string, Range>> = { piano: PIANO, violin: VIOLIN, flute: FLUTE, gtrE: ELECTRIC_GUITAR, gtrA: ACOUSTIC_GUITAR, bass: BASS, cbass: DOUBLE_BASS, trumpet: TRUMPET };

/** L'alto en mi♭ sonne une sixte majeure sous l'écrit : c'est sa transposition dans le modèle (`Part.transpose`). */
const ALTO_CHROMATIC = -9;

/** La tessiture d'une partie de la partition, ou `null` sans source. */
export function scoreRange(type: string, transpose?: { chromatic: number }): Range | null {
  if (type === 'sax') return transpose?.chromatic === ALTO_CHROMATIC ? ALTO_SAX : null;
  return BY_TYPE[type] ?? null;
}

/**
 * Programmes General MIDI (base 0, comme `gm-N` du roll) : 0-7 pianos, 24-25 guitares à cordes nylon et acier, 26-31
 * guitares électriques, 32-37 basses (pas les basses de synthèse 38-39), 40 violon, 43 contrebasse, 56 trompette,
 * 65 saxophone alto, 73 flûte (General MIDI Level 1, MIDI Manufacturers Association).
 */
const PROGRAMS: readonly (readonly [number, number, Range])[] = [
  [0, 7, PIANO],
  [24, 25, ACOUSTIC_GUITAR],
  [26, 31, ELECTRIC_GUITAR],
  [32, 37, BASS],
  [40, 40, VIOLIN],
  [43, 43, DOUBLE_BASS],
  [56, 56, TRUMPET],
  [65, 65, ALTO_SAX],
  [73, 73, FLUTE],
];

/** La tessiture d'une piste du roll (`drums` ou `gm-N`), ou `null` sans source. */
export function rollRange(instrument: string): Range | null {
  const match = /^gm-(\d{1,3})$/.exec(instrument);
  if (!match) return null;
  const program = Number(match[1]);
  return PROGRAMS.find(([from, to]) => program >= from && program <= to)?.[2] ?? null;
}

/** Les familles où le souffle compte (§4.3 « souffle pour les vents et la voix »). */
export const BREATHING_TYPES: ReadonlySet<string> = new Set(['flute', 'sax', 'trumpet', 'voice', 'choir']);

/** Les programmes GM soufflés : cuivres 56-63, anches 64-71, flûtes 72-79, voix 52-54. */
export const breathingProgram = (instrument: string): boolean => {
  const match = /^gm-(\d{1,3})$/.exec(instrument);
  const program = match ? Number(match[1]) : -1;
  return (program >= 52 && program <= 54) || (program >= 56 && program <= 79);
};
