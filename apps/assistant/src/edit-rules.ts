/**
 * Les règles posées au tour de l'Édition, comme la règle de transposition (`TRANSPOSE_RULE`) : un déclencheur sur la
 * demande, une consigne dans <rule> juste avant <request>, rien dans les consignes fixes (`INSTRUCTIONS`), que le cache
 * garde et dont chaque mot déplace la sortie de Haiku sur toutes les demandes. Défauts relevés en prod du 2026-11-30 au
 * 2026-12-01 (journal Chopy). Copie au caractère près du banc du front (`src/containers/score-editor/model/commands/bench/editRules.ts`
 * de hub/front), que l'export `edit-rules-92483329.json` contrôle (`prompt.spec.ts`).
 */

const LANGUAGES = [
  "english|anglais|ingl[eé]s|englisch|inglese|ingl[eê]s|engels|angielsk\\w*",
  "french|fran[cç]ais|franc[eé]s|franz[oö]sisch|francese|franc[eê]s|frans|francusk\\w*",
  "spanish|espagnol|espa[nñ]ol|spanisch|spagnolo|espanhol|spaans|hiszpańsk\\w*",
  "german|allemand|alem[aá]n|deutsch|tedesco|alem[aã]o|duits|niemieck\\w*",
  "italian|italien|italiano|italienisch|italiaans|włosk\\w*",
  "portuguese|portugais|portugu[eéê]s|portugiesisch|portoghese|portugees",
  "japanese|japonais|japon[eé]s|japanisch|giapponese|japans",
  "chinese|chinois|chino|chinesisch|cinese|chin[eê]s|chinees",
  "korean|cor[eé]en|coreano|koreanisch|koreaans",
  "dutch|n[eé]erlandais|neerland[eé]s|niederl[aä]ndisch|olandese|holand[eê]s|nederlands",
  "russian|russe|ruso|russisch|russo|russisch|rosyjsk\\w*",
  "arabic|arabe|[aá]rabe|arabisch|arabo",
  "turkish|turc|turco|t[uü]rkisch|turks|t[uü]rk[cç]e",
  "polish|polonais|polaco|polnisch|polacco|polon[eê]s|pools|polsk\\w*",
  "hebrew|h[eé]breu|hebreo|hebr[aä]isch|ebraico|hebraico",
  "hindi|indonesian|indon[eé]sien|indonesio|indonesisch|indonesiano|vietnamese|vietnamien|vietnamita",
].join("|");
const PLEASE = "please|pls|s['’]il te pla[iî]t|s['’]il vous pla[iî]t|stp|svp|por favor|bitte|per favore|alstublieft|proszę";
const ASK = "can you|could you|would you|peux-tu|pourrais-tu|tu peux|pouvez-vous|puedes|podr[ií]as|kannst du|k[oö]nntest du|puoi|potresti|pode|podes|você pode";
const VERB = [
  "write|say|give|repeat|translate|answer|reply|respond|explain|tell|put|rewrite|same|the same",
  "[ée]cri(?:s|re)|r[ée][ée]cri(?:s|re)|dis|dire|redis|r[ée]p[eè]te|r[ée]p[ée]ter|tradui(?:s|re)|r[ée]ponds|r[ée]pondre|explique|mets|pareil|la m[eê]me chose",
  "escribe|escr[ií]belo|escribirlo|escribir|dilo|d[ií]melo|dime|traduce|trad[uú]celo|traducir|responde|resp[oó]ndeme|repite|rep[ií]telo|explica|lo mismo",
  "schreib(?:e|s)?|sag(?:e|s)?|[uü]bersetz(?:e|en)?|antworte|wiederhole|erkl[aä]re|dasselbe",
  "scrivi|scrivilo|dillo|traduci|traducilo|rispondi|ripeti|spiega|lo stesso",
  "escreva|escreve|diga|traduza|traduz|responda|repita|o mesmo",
].join("|");
const WHAT = "this|it|that|again|that answer|this answer|the answer|your answer|your last answer|the last answer|ça|ca|cela|ceci|[àa] nouveau|encore|la r[ée]ponse|ta r[ée]ponse|votre r[ée]ponse|ce message|moi|esto|eso|lo|la|la respuesta|tu respuesta|otra vez|das|es|dies|die antwort|deine antwort|nochmal|questo|la risposta|di nuovo|isso|isto|a resposta|de novo|le|les";
const INTO = "in|en|auf|em|na|po|to|into|al|ins|w|a|in het|op";
/** « write this in English », « en anglais stp », « dilo en inglés », « auf Englisch bitte » : toute la demande, rien d'autre. */
const LATIN = `^\\s*(?:(?:${ASK}|${PLEASE}|and|now|et|maintenant|y|ahora|und|jetzt|e|ora|agora)\\s+){0,3}(?:(?:l['’])?(?:${VERB})(?:-(?:le|la|les|moi|nous|lo|la))?\\s+(?:(?:${WHAT})\\s+){0,3})?(?:${INTO})\\s+(?:the\\s+|l'|le\\s+|el\\s+|het\\s+|języku\\s+)?(?:${LANGUAGES})(?:\\s+(?:${PLEASE}))?\\s*[.!?]*\\s*$`;
/** « 英語で書いて », « 用英文写 », « 영어로 써 줘 » : la langue, puis au plus un verbe et une formule de politesse. */
const CJK = [
  "^\\s*(?:英語|日本語|中国語|韓国語|フランス語|スペイン語|ドイツ語)(?:で|に)(?:書いて|言って|答えて|説明して|翻訳して|訳して)?(?:ください|下さい|くれ|お願いします?)?[。.!！?？]*\\s*$",
  "^\\s*(?:请|請)?(?:用|翻译成|翻譯成|译成|譯成)(?:英文|英语|英語|中文|日语|日文|韩语|韓語|法语|法語|西班牙语|德语)(?:写|寫|说|說|回答|回复|回覆|解释|解釋)?(?:一下|吧)?[。.!！?？]*\\s*$",
  "^\\s*(?:영어|일본어|중국어|한국어|프랑스어|스페인어|독일어)(?:로|으로)\\s*(?:(?:써|말해|번역해|답해|설명해|해)\\s*(?:줘|주세요|줄래)?)?[.!?]*\\s*$",
].join("|");
const REPEAT_IN_LANGUAGE = new RegExp(`${LATIN}|${CJK}`, "iu");

/**
 * Une hauteur qui désigne des notes (« de la première note E à la dernière note E », « every F# », « chaque mi ») :
 * refusée `invalid_params` en prod du 2026-11-30. Sensible à la casse : la lettre de la hauteur est une majuscule, le
 * solfège ne compte qu'après un mot « note » ou en minuscule après un quantificateur. Do, la et si seulement après un
 * quantificateur roman (`ROMANCE_EACH`) : « tous les do » refusé en préprod du 2026-12-02, mais « First do », « all la ».
 */
const EACH = "[Ff]irst|[Ll]ast|[Ee]very|[Ee]ach|[Aa]ll(?: the)?|[Pp]remi(?:er|[eè]re)s?|[Dd]erni(?:er|[eè]re)s?|[Cc]haque|[Tt]ou(?:te)?s les|[Pp]rimer[oa]?s?|[ÚúUu]ltim[oa]s?|[Cc]ada|[Tt]od[oa]s l[oa]s|[Ee]rste[nrs]?|[Ll]etzte[nrs]?|[Jj]ede[nrs]?|[Aa]lle";
const NOTE = "[Nn]otes?|[Nn]otas?|[Nn]oten?";
const LETTER = "[A-G](?:#|♯|b|♭)?\\d?(?![\\p{L}\\d])";
const SOLFEGE = "(?:[Dd]o|[Rr][eé]|[Mm]i|[Ff]a|[Ss]ol|[Ll]a|[Ss]i)(?:\\s?(?:#|♯|b|♭|di[eè]se|b[eé]mol|sostenido|bemol|diesis|bemolle))?\\d?(?![\\p{L}\\d])";
const ROMANCE_EACH = "[Cc]haque|[Tt]ou(?:te)?s les|[Tt]od[oa]s l[oa]s|[Cc]ada";
export const NAMED_PITCH = new RegExp(`(?<![\\p{L}\\d])(?:(?:${EACH})\\s+(?:(?:the|la|le|les|el|los|las|die|der|den)\\s+)?(?:(?:${NOTE})\\s+(?:${LETTER}|${SOLFEGE})|${LETTER}|(?:mi|sol|r[eé]|fa)(?![\\p{L}\\d]))|(?:${ROMANCE_EACH})\\s+(?:[Dd]o|[Ll]a|[Ss]i)(?![\\p{L}\\d]))`, "u");

/**
 * Ce qui allonge le morceau ou change toutes les durées à la fois (« prolonge le morceau de deux mesures », « deux fois
 * plus long ») : `add_measures` ou réécrire double/moitié, pas une durée de note. Retiré de la demande avant `DURATION`.
 */
const LONGER = "prolong|extend|allong|rallong|lengthen|alarg|verl[aä]nger|allung|alongu";
const THE = "the|le|la|l['’]|el|das|den|die|il|lo|o|a|this|ce|cette|mon|ma|my|whole|tout|toute|entire|it|es|fin du|fin de la|end of the|end of";
const PIECE = "morceau|partition|piece|song|score|track|tune|chanson|pi[eè]ce|canci[oó]n|obra|partitura|st[uü]ck|lied|brano|canzone|m[uú]sica|music|musique|intro\\p{L}*|outro|ending";
const COUNT = "\\d+|an?|one|two|three|four|five|eight|a few|some|several|une?|deux|trois|quatre|cinq|huit|quelques|plusieurs|dos|tres|cuatro|cinco|ocho|unos|zwei|drei|vier|f[uü]nf|acht|ein(?:ige)?|due|tre|quattro|cinque|otto|alcune|duas|tr[eê]s|quatro|alguns";
const BARS = "mesures?|bars?|measures?|compas(?:es)?|takte?|battute?|compassos?";
const DURATION_NOT = new RegExp(
  [
    `(?<!\\p{L})(?:${LONGER})\\p{L}*\\s+(?:(?:${THE})\\s*){0,2}(?:${PIECE})(?!\\p{L})`,
    `(?<!\\p{L})(?:${LONGER})\\p{L}*\\s+(?:(?:${THE})\\s+)?(?:de|by|of|d['’]|um|di|en|with)\\s*(?:${COUNT})\\s+(?:more\\s+|de plus\\s+|extra\\s+)?(?:${BARS})(?!\\p{L})`,
    `(?<!\\p{L})(?:${PIECE})\\s+(?:(?:a bit|un peu|much|bien)\\s+)?(?:longer|plus long\\p{L}*|m[aá]s larg\\p{L}*|l[aä]nger)(?!\\p{L})`,
    `(?<!\\p{L})(?:deux fois|twice|two times|half|moiti[ée]|dos veces|zweimal|due volte|duas vezes)\\s+(?:as\\s+|plus\\s+|m[aá]s\\s+|so\\s+|pi[uù]\\s+|mais\\s+)?(?:long|lent|slow|lang|lento|largo|longo|court|short|kurz|cort|curt)\\p{L}*`,
    `(?<!\\p{L})(?:shorter|plus court\\p{L}*|m[aá]s cort\\p{L}*|k[uü]rzer)\\s+(?:than|que|als|di|do que)(?!\\p{L})`,
  ].join("|"),
  "giu",
);

/** Une durée changée sur des notes déjà là (« pointée », « plus longue », « a half note ») : `set_duration` rognait à la barre et disait fait. */
const DURATION = /\b(?:longer|lengthen\w*|extend\w*|hold|sustain\w*|dotted|dot|shorter|shorten\w*|duration|half[- ]notes?|whole[- ]notes?)\b|point[ée]e?s?\b|pointer\b|plus (?:longue|long|courte|court)s?\b|allong\w*|rallong\w*|prolong\w*|raccourc\w*|dur[ée]e\b|blanches?\b|rondes?\b|m[aá]s (?:larg|cort)[oa]s?\b|alarg\w*|acort\w*|con puntillo|duraci[oó]n|blancas?\b|redondas?\b|l[aä]nger\w*|verl[aä]nger\w*|k[uü]rzer\w*|verk[uü]rz\w*|punktiert\w*|aushalten|dauer\b|halbe note|ganze note|pi[uù] (?:lung|cort)[oa]\b|allung\w*|accorci\w*|puntat[oa]\b|durata\b|minima\b|semibreve\b|mais (?:long|curt)[oa]\b|alongu\w*|encurt\w*|pontuad[oa]\b|dura[cç][aã]o\b|m[ií]nima\b/iu;

/** Des notes déplacées dans le temps (« au début de la mesure 14 », « move it to beat 3 ») : `write_notes` écrivait la note seule et effaçait la mesure. */
const MOVE = /\b(?:move\w*|shift\w*|put|place|d[ée]plac\w*|d[ée]cal\w*|mets|mettre|pon|ponla|ponlo|mueve\w*|mover|desplaz\w*|verschieb\w*|setz\w*|spost\w*|metti|mova|mover|desloc\w*|coloc\w*)\b[^.;!?\n]{0,60}?(?:\b(?:beat|temps|tiempo|schlag|z[aä]hlzeit|(?<!(?:le|the|el|il|das|o|du|of|de|ton|mon|my|your) )tempo|start|beginning|d[ée]but|comienzo|principio|inicio|anfang|beginn|inizio|in[ií]cio|downbeat|earlier|later|plus t[oô]t|plus tard|antes|despu[eé]s|fr[uü]her|sp[aä]ter|prima|dopo|depois)\b)/iu;

/** Une intro ou une fin ajoutée « au tout début » : des mesures neuves (`add_measures`), pas des notes déplacées. */
const MOVE_NOT = /(?<!\p{L})(?:intro\p{L}*|outro|ending|conclusion|coda)(?!\p{L})/iu;

/**
 * Les doubles croches retirées (« sans doubles croches », « no sixteenths ») : `simplify_rhythm` laisse la mélodie telle
 * quelle. Un mot de retrait avant la figure : « d'une double croche », « one sixteenth behind » déplacent, ils ne retirent rien.
 */
const REMOVE = "sans|no|not|without|remov\\p{L}*|get rid of( all)?( the)?|delet\\p{L}*|eliminat\\p{L}*|fewer|less|enl[eè]v\\p{L}*|supprim\\p{L}*|retir\\p{L}*|[ée]limin\\p{L}*|moins de|sin|quit\\p{L}*|menos|ohne|entfern\\p{L}*|keine|weniger|senza|togli\\p{L}*|rimuov\\p{L}*|meno|sem|tir\\p{L}*";
const SIXTEENTH = "16th|sixteenths?|doubles?[- ]croches?|semicorcheas?|sechzehntel\\p{L}*|semicrome|semicolcheias?";
const SIXTEENTHS = new RegExp(`(?<![\\p{L}\\d])(?:${REMOVE})(?![\\p{L}\\d])[^.;!?\\n]{0,40}?(?<![\\p{L}\\d])(?:${SIXTEENTH})(?![\\p{L}\\d])`, "iu");
/** « shorter than a sixteenth » : les notes parasites, `clean_short_notes`, que la règle écarte. */
const SIXTEENTHS_NOT = /shorter than|plus court\p{L}* que|m[aá]s cort\p{L}* que|k[uü]rzer als|pi[uù] cort\p{L}* d|mais curt\p{L}* (?:do )?que/iu;

/**
 * Une langue ou un pays dans le nom d'un instrument ou d'un style (« French horn », « cor anglais », « guitare espagnole ») :
 * Haiku y lisait la langue de la réponse (prod du 2026-11-30, refus en français sur un écran anglais).
 */
const NATION_EN = "english|french|spanish|german|italian|portuguese|japanese|chinese|korean|russian|arabic|turkish|irish|scottish|celtic|latin|brazilian|cuban|mexican|indian|african|hawaiian|andalusian|flamenco";
const THING_EN = "horns?|guitars?|flutes?|harps?|bagpipes?|drums?|style|scale|mode|music|folk|tune|dance|waltz|ballad|feel|vibe|flavou?r|rhythm|accordion|mandolin|violin|fiddle|piano";
const THING_ROMANCE = "cors?|guitares?|fl[uû]tes?|harpes?|cornemuses?|styles?|gammes?|modes?|musiques?|valses?|danses?|rythmes?|ambiances?|accord[ée]ons?|mandolines?|chansons?|m[ée]lodies?|guitarras?|flautas?|trompas?|arpas?|estilos?|escalas?|m[uú]sicas?|ritmos?|vals|corn[oi]|chitarr[ae]|scal[ae]|ritmi";
const NATION_ROMANCE = "anglais|fran[cç]ais|espagnol|allemand|italien|portugais|japonais|chinois|cor[ée]en|russe|arabe|turc|irlandais|[ée]cossais|celtique|latin|br[ée]silien|cubain|mexicain|indien|africain|andalou|ingl[eé]s|franc[eé]s|espa[nñ]ol|alem[aá]n|italian|japon[eé]s|chin|irland[eé]s|escoc[eé]s|celt|brasile[nñ]|cuban|mexican|andaluz|ingles|frances|spagnol|tedesc|giappones|cines|portoghes|portugu[eê]s|irlandes";
const INSTRUMENT_LANGUAGE = new RegExp(
  [
    `(?<!\\p{L})(?:${NATION_EN})\\s+(?:${THING_EN})(?!\\p{L})`,
    `(?<!\\p{L})(?:${THING_ROMANCE})\\s+(?:${NATION_ROMANCE})\\p{L}{0,3}(?!\\p{L})`,
    `(?<!\\p{L})(?:englisch|franz[oö]sisch|spanisch|italienisch|irisch|keltisch)\\p{L}{0,2}\\s*(?:horn|h[oö]rner|gitarren?|fl[oö]ten?|harfen?|stil|tanz|musik)(?!\\p{L})`,
    `(?<!\\p{L})(?:[àa] l['’](?:anglaise|espagnole|italienne|allemande|irlandaise|[ée]cossaise|orientale)|[àa] la fran[cç]aise)(?!\\p{L})`,
  ].join("|"),
  "iu",
);

/**
 * Plusieurs instruments nommés (« la trompette en clé de sol et le trombone en clé de fa », 2026-12-01) : Haiku ajoutait
 * une partie et s'arrêtait. Piano, voix et basse, déjà dans presque toutes les partitions, ne comptent pas.
 */
const INSTRUMENTS: Readonly<Record<string, RegExp>> = {
  trumpet: /(?<!\p{L})(?:trumpets?|trompettes?|trompetas?|trompeten?|trompetes?|tromb[ae])(?!\p{L})/iu,
  trombone: /(?<!\p{L})(?:trombones?|tromb[oó]n(?:es)?|posaunen?|tromboni)(?!\p{L})/iu,
  horn: /(?<!\p{L})(?:horns?|cors? (?:d['’]harmonie|anglais)|trompas?|h[oö]rner|corn[oi](?: inglese| francese)?|waldhorn|englischhorn)(?!\p{L})/iu,
  tuba: /(?<!\p{L})(?:tubas?|tuben)(?!\p{L})/iu,
  cello: /(?<!\p{L})(?:cellos?|violoncell(?:e|es|o|i)|violonchelos?|violoncelos?|celli)(?!\p{L})/iu,
  violin: /(?<!\p{L})(?:violins?|violons?|viol[ií]n(?:es)?|violinen?|violin[oi]|violinos?|geigen?|fiddles?)(?!\p{L})/iu,
  viola: /(?<!\p{L})(?:violas?|bratschen?)(?!\p{L})/iu,
  flute: /(?<!\p{L})(?:flutes?|fl[ûu]tes?|flautas?|fl[öo]ten?|flaut[oi])(?!\p{L})/iu,
  clarinet: /(?<!\p{L})(?:clarinets?|clarinettes?|clarinetes?|klarinetten?|clarinett[oi])(?!\p{L})/iu,
  oboe: /(?<!\p{L})(?:oboes?|hautbois|oboen|obo[ée]s?|oboi)(?!\p{L})/iu,
  bassoon: /(?<!\p{L})(?:bassoons?|bassons?|fagot(?:e|es|ts?)?|fagott[oi]?)(?!\p{L})/iu,
  sax: /(?<!\p{L})(?:sax|saxes|saxo\p{L}*)(?!\p{L})/iu,
  guitar: /(?<!\p{L})(?:guitars?|guitares?|guitarras?|gitarren?|chitarr[ae])(?!\p{L})/iu,
  harp: /(?<!\p{L})(?:harps?|harpes?|arpas?|harfen?|arp[ae])(?!\p{L})/iu,
  harpsichord: /(?<!\p{L})(?:harpsichords?|clavecins?|clavec[ií]n(?:es)?|cembal[oi]|cravos?)(?!\p{L})/iu,
  organ: /(?<!\p{L})(?:organs?|orgues?|[oó]rganos?|orgeln?|organ[oi])(?!\p{L})/iu,
};
/** Une demande d'ajout ou d'écriture : « transpose le violon et le violoncelle » vise des parties qui sont là. */
const ADDING = /(?<!\p{L})(?:add\p{L}*|ajout\p{L}*|cr[ée]\p{L}*|new|nouv\p{L}*|lines?|lignes?|staff|staves|port[ée]es?|clefs?|cl[ée]s?|write|[ée]cri\p{L}*|a[nñ]ad\p{L}*|agreg\p{L}*|nuev\p{L}*|pentagramas?|escrib\p{L}*|f[uü]g\p{L}*|hinzu\p{L}*|neue?[nrs]?|schreib\p{L}*|aggiung\p{L}*|nuov\p{L}*|scriv\p{L}*|adicion\p{L}*|nov[oa]s?|escrev\p{L}*)(?!\p{L})/iu;
const severalParts = (request: string): boolean => ADDING.test(request) && Object.values(INSTRUMENTS).filter((pattern) => pattern.test(request)).length > 1;

export const REPEAT_RULE =
  'This request asks for your latest answer again, in another language. Call refuse with reason unsupported and, as its message, the latest "=> you answered:" line of <history> rewritten in the language the request names, under 380 characters (its gist when longer). Never edit the score.';
/**
 * La même redemande quand le dernier tour du fil est une modification : sa phrase n'est pas gardée, et le modèle lisait
 * « this » comme les noms des notes (« Write this in English » → set_note_names letters, préprod du 2026-12-02).
 */
export const REPEAT_EDIT_RULE =
  "This request asks for your latest message again, in another language, and your latest turn is the last edit of <history>. Call refuse with reason unsupported and, as its message, what that edit did (read it from its commands), said as done, in the language the request names, under 380 characters. Never edit the score.";
/** La dernière entrée du fil que lit l'Édition : une réponse de l'analyste, une modification, ou rien. */
export type Latest = 'answer' | 'edit' | undefined;
/**
 * Les catalogues dont la cible n'a pas `pitch` (47f05f2f et avant) gardent la règle de leur livraison. Haiku y visait
 * « every E » note à note, sur de mauvaises notes (banc des défauts de décembre, named_pitch, 7/18 au 2026-12-02).
 */
const NAMED_PITCH_RULE_BEFORE_PITCH =
  "A pitch the request names (the first E, every F#, from the first E to the last E, chaque mi) only picks out notes: find them in the bars in notes (read_notes those bars first when they are not there) and act on those notes alone. A target over whole bars changes every note in them: give each named note, or each run from one named note to another, its own target {scope measures, fromMeasure and toMeasure its bar, fromNote and toNote its n@ numbers}, or write_notes each bar with only those pitches changed, every other note as it was. Never refuse or clarify because a pitch is named.";
const NAMED_PITCH_RULE =
  "A pitch the request names (every E, all the F#, chaque mi, the first E, from the first E to the last E) only picks out notes: never refuse or clarify because a pitch is named. Every note of a pitch: one target over the bars asked (or the whole piece) with pitch, its letter name with # or b (mi = E, fa dièse = F#, si bémol = Bb), such as {scope measures, fromMeasure, toMeasure, pitch E}: it acts on those notes alone, at every octave. Turning it into another named pitch (every E an F, chaque mi devient fa): transpose by the second minus the first on C 0, C# Db 1, D 2, D# Eb 3, E 4, F 5, F# Gb 6, G 7, G# Ab 8, A 9, A# Bb 10, B 11, then minus 12 above 6 and plus 12 below -6 unless the request says up or down (E to F: 1, A to Bb: 1, C to B: -1); a flat or sharp in a name is part of that pitch, never a move down or up (la devient si bémol: A 9 to Bb 10, +1), never step_diatonic, which follows the key signature. The first or last of a pitch, or a run from one to another: find them in the bars in notes (read_notes those bars first when they are not there) and give each its own target {scope measures, fromMeasure and toMeasure its bar, fromNote and toNote its n@ numbers}. A target over whole bars without pitch changes every note in them.";
const DURATION_RULE =
  "When the request changes how long notes last (longer, dotted, a half note): set_duration only when the new length fits before the end of the bar. A length that runs past the end of the bar, or a set_duration the editor refused, is written with write_notes of that whole bar, every other note kept, the durations adding up to the time signature. Never say a note got a length it did not get.";
const MOVE_RULE =
  "When the request moves notes in time (not up or down in pitch): shift_time for a move by a figure (a beat later, an eighth earlier); to a named beat or to the start of a bar (au début de la mesure 14), write_notes of each bar concerned, whole: every other note kept, the moved notes at their new place, the durations adding up to the time signature. write_notes replaces the whole bar: never write only the moved notes.";
const INSTRUMENT_LANGUAGE_RULE =
  "A language or a country in the name of an instrument or a style (French horn, English horn, Spanish guitar, cor anglais) never sets the language of message and tell.";
const SEVERAL_PARTS_RULE =
  "The request names several instruments: add_part once for each one the score does not have yet (never one it has), with its name; change_part_type to its type or the nearest one (horn, trombone, tuba: trumpet; cello: cbass; clarinet, oboe, bassoon: flute or sax; harp, harpsichord: piano); set_clef when the request names a clef.";
/**
 * Le modèle ne voit ni `melody` ni les mesures de `simplify_rhythm` : tout ajout à son schéma l'écartait d'autres demandes
 * (banc des défauts de décembre, celine-en 8/8 → 0-1/8). « sans doubles croches », mélodie comprise, passe par l'analyseur
 * local (`assistant/localParser.ts`) ; ici, le modèle garde au moins la bonne commande, jamais clean_short_notes.
 */
const SIXTEENTHS_RULE =
  "When the request removes sixteenth notes (no sixteenths, sans doubles croches): simplify_rhythm with grid 8th. Never clean_short_notes for this: it turns notes into rests.";

/** Les règles du tour, dans un ordre fixe ; « répète-le » seulement quand <history> porte un tour (`REPEAT_RULE`, `REPEAT_EDIT_RULE`). */
const TRIGGERS: readonly (readonly [string, (request: string) => boolean])[] = [
  [INSTRUMENT_LANGUAGE_RULE, (request) => INSTRUMENT_LANGUAGE.test(request)],
  [SEVERAL_PARTS_RULE, severalParts],
  [NAMED_PITCH_RULE, (request) => NAMED_PITCH.test(request)],
  [DURATION_RULE, (request) => DURATION.test(request.replace(DURATION_NOT, " "))],
  [MOVE_RULE, (request) => MOVE.test(request) && !MOVE_NOT.test(request)],
  [SIXTEENTHS_RULE, (request) => SIXTEENTHS.test(request) && !SIXTEENTHS_NOT.test(request)],
];

/** Les règles qu'un catalogue d'avant `pitch` remplace par celles de sa livraison. */
const BEFORE: ReadonlyMap<string, string> = new Map([
  [NAMED_PITCH_RULE, NAMED_PITCH_RULE_BEFORE_PITCH],
]);

/** `latest` : la dernière entrée de <history>. `current` : le catalogue du tour donne `pitch` à la cible ; sinon les règles de sa livraison. */
export function editRulesFor(request: string, latest: Latest, current = true): string[] {
  if (latest && REPEAT_IN_LANGUAGE.test(request)) return [latest === 'answer' ? REPEAT_RULE : REPEAT_EDIT_RULE];
  const rules = TRIGGERS.filter(([, fires]) => fires(request)).map(([rule]) => rule);
  return current ? rules : rules.map((rule) => BEFORE.get(rule) ?? rule);
}

/** Ce que l'export donne au service, qui le recopie au caractère près. */
export const editRulesExport = () => ({
  rules: {
    repeat: REPEAT_RULE,
    repeatEdit: REPEAT_EDIT_RULE,
    instrumentLanguage: INSTRUMENT_LANGUAGE_RULE,
    severalParts: SEVERAL_PARTS_RULE,
    namedPitch: NAMED_PITCH_RULE,
    namedPitchBeforePitch: NAMED_PITCH_RULE_BEFORE_PITCH,
    duration: DURATION_RULE,
    move: MOVE_RULE,
    sixteenths: SIXTEENTHS_RULE,
  },
  patterns: Object.fromEntries(
    Object.entries({
      repeat: REPEAT_IN_LANGUAGE,
      instrumentLanguage: INSTRUMENT_LANGUAGE,
      adding: ADDING,
      ...Object.fromEntries(Object.entries(INSTRUMENTS).map(([key, pattern]) => [`instrument.${key}`, pattern])),
      namedPitch: NAMED_PITCH,
      duration: DURATION,
      durationNot: DURATION_NOT,
      move: MOVE,
      moveNot: MOVE_NOT,
      sixteenths: SIXTEENTHS,
      sixteenthsNot: SIXTEENTHS_NOT,
    }).map(([key, pattern]) => [key, { source: pattern.source, flags: pattern.flags }]),
  ),
});
