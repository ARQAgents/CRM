// Word lists for the name check: a capitalized word that is an ordinary English or Tagalog word is not a name.
// Words that are ALSO brands/people (config brand_words) stay checked; the caller handles that.
import { createRequire } from "node:module";

const ENGLISH = new Set(createRequire(import.meta.url)("an-array-of-english-words/index.json"));
export const isEnglishWord = (w) => ENGLISH.has(w);

// Function and common words, always Tagalog (kept in step with tts/taglish.mjs, expanded for news vocabulary).
const TL = new Set(`ang ng mga sa na ay at pa po ba may lang din rin daw raw kasi pero para naman talaga yung iyong ito iyan yan iyon yun dito diyan doon noon
ngayon bukas kahapon taon araw buwan linggo balita bansa pera trabaho manggagawa gobyerno presyo kuryente negosyo tao ano sino saan kailan bakit paano
kaya dahil kung kapag habang hanggang tungkol mula lahat bawat isa dalawa tatlo apat lima anim pito walo siyam sampu marami ilan konti mas pinaka sobra
siya sila tayo kami kayo ako ikaw ka ko mo niya nila natin namin ninyo atin amin inyo kanila kanya akin iyo si ni kay kina sina nina
hindi wala walang meron mayroon puwede pwede dapat gusto kailangan baka siguro sana muna pala nga magandang maganda umaga hapon gabi salamat opo oo
ayon sinabi sabi ibig sabihin nito niyan niyon ganito ganyan ganoon gayon kaya't pati bukod samantala noong matapos bago upang ngunit subalit
kumpanya kompanya kostumer customer tindahan maliliit maliit malaki malaking bagong bago luma lumang unang huli susunod ibang iba lang
mismo talaga halos higit kulang sapat lalo lalong medyo parang tulad gaya nasa nandito nandoon narito naririto
sa'yo sayo kanino ilang ilan bilang tulad kapwa kapuwa sarili aming namin ating kanilang kanyang inyong iyong
dagdag bawas tama mali totoo hindi tiyak marahil aba naku hay sige tara`.split(/\s+/).filter(Boolean));

// True if the sentence starting at `from` has 2+ Tagalog function words (so it is Taglish prose, not an English headline).
export function tagalogSentence(text, from) {
  const s = text.slice(from).split(/[.!?]/)[0];
  return (s.toLowerCase().match(/[a-zñ]+/g) ?? []).filter((w) => TL.has(w)).length >= 2;
}

// Tagalog roots that verbs and nouns are built from (yari -> nangyari, lunsad -> inilunsad).
const ROOTS = new Set(`yari labas lunsad bigay sabi kita gawa usap basa sulat bili benta tulong hanap simula tapos laki taas baba handa ayos pasok alis dating balik
tanggap tanggi ulat sunod hintay hatid dala kuha bayad utang ipon gastos tipid mura mahal bilis bagal dami hirap dali lakas hina tiwala takot galit saya lungkot
alam isip unawa intindi turo aral laro bantay protekta tanong sagot paalala babala banta panganib ligtas gamit gamitin gumagamit lagay lapag ilagay taya
balita bukas sara bukas hawak hiling hingi kuwento kwento tawag tawid tatag tibay lawak lalim haba ikli init lamig linis dumi ganda pangit bait sama
unlad asenso angat bagsak tumaas taas pataas pababa dagdag bawas baguhin palit pagbabago kapalit tanggal pasa hatid pila kuha labas pasok punta dating dalaw
sumali sali lahok kasapi tipon samahan kasama usap pahayag pahayag sabi ulat ipaalam alam bahagi hati tulad pareho iba hawig layunin plano balak
simulan tapusin tuloy tigil hinto hinto ayaw gusto nais asa pag-asa asahan inaasahan inaasahang hula tantiya bilang bilangin kuwenta kwenta
sulit halaga bayaran bayad singil singilin presyo palakasin pahina ulitin ulit minsan madalas bihira laging palagi
ginagawa ginawa gagawin nangyayari mangyayari kakayahan kaya kakayanan tiyak sigurado siguraduhin sinisiguro tiwala tiyaga sipag
pinahayag inanunsyo anunsyo anunsiyo ipinahayag inilunsad ilunsad ilulunsad nagbigay magbibigay nagsabi nagsasabi sinasabi`.split(/\s+/).filter((w) => w.length >= 3));

const PREFIXES = ["pinagka", "pinag", "pinaka", "pinapa", "pina", "ipinag", "ipinapa", "ipinan", "ipina", "ipinag", "ipag", "ipa", "nakaka", "nakapag", "naka", "makapag", "maka", "pagka", "pag", "mag", "nag", "mang", "nang", "pang", "ika", "ma", "na", "pa", "ka", "i"];
const SUFFIXES = ["han", "hin", "an", "in", "on", "ng"];

function derived(w, depth) {
  if (ROOTS.has(w)) return true;
  if (depth >= 3 || w.length < 5) return false;
  for (const p of PREFIXES) {
    if (w.startsWith(p) && w.length - p.length >= 3 && derivedRest(w.slice(p.length), depth + 1)) return true;
  }
  // infixes after the first consonant (-um-, -in-) or the "in"/"um" prefix of an already-prefixed verb (inilunsad = in + ilunsad)
  const m = w.match(/^([^aeiou])(um|in)(.+)$/);
  if (m && derivedRest(m[1] + m[3], depth + 1)) return true;
  const m2 = w.match(/^(?:in|um)(.+)$/);
  if (m2 && derivedRest(m2[1], depth + 1)) return true;
  return false;
}
function derivedRest(r, depth) {
  if (derived(r, depth)) return true;
  if (r.length > 4 && r.slice(2).startsWith(r.slice(0, 2)) && derived(r.slice(2), depth)) return true; // babalita -> balita
  for (const s of SUFFIXES) if (r.endsWith(s) && r.length - s.length >= 3 && derived(r.slice(0, -s.length), depth)) return true;
  return false;
}

// True only for lowercase-dictionary-looking Tagalog: a known word or a known root with Tagalog affixes.
// Capitalized names (Marcos, Duterte) match nothing here, so they still have to appear in the source.
export function isTagalogWord(w) {
  if (!/^[a-zñ'’-]+$/.test(w)) return false;
  return TL.has(w) || derivedRest(w, 0) || tagalogMorphology(w);
}

// Long verb forms whose root is not in the list: mag-/nag-/pag- + long stem (Magpapakilala), or an -in-/-um- infix with
// reduplication (Sinusuportahan, kumakain). Length floors keep short foreign names (Nagoya, Singapore, Binance) out.
function tagalogMorphology(w) {
  if (w.length >= 10 && /^(?:mag|nag|pag|pinag|ipag|ipina|pina|magpa|nagpa|makapag|nakapag|nakipag|makipag|mapag|napag)[a-zñ]{5,}$/.test(w) && !/[cfjqvxz]/.test(w)) return true;
  return w.length >= 8 && /^[^aeiou](?:um|in)([aeiou])[^aeiou]\1[a-zñ]{2,}$/.test(w);
}

// Tagalog affixes that stand alone before a hyphen: "Nag-sign", "Mag-aral", "I-label".
export const TL_HYPHEN_AFFIXES = new Set("mag nag pag pinag ipag ipa ipina pina magpa nagpa ma na i ika mang nang pang maki naki paki mapag napag um in pa ka".split(" "));

// Acronym <-> expansion: the source using either form licenses the other (lowercase, normalized).
export const ACRONYMS = {
  CEO: ["chief executive officer"], CFO: ["chief financial officer"], CTO: ["chief technology officer"], COO: ["chief operating officer"],
  AI: ["artificial intelligence"], US: ["united states", "u.s."], EU: ["european union"], UK: ["united kingdom"], UN: ["united nations"],
  PH: ["philippines", "pilipinas"], BSP: ["bangko sentral ng pilipinas"], DICT: ["department of information and communications technology"],
  DTI: ["department of trade and industry"], SEC: ["securities and exchange commission"], NPC: ["national privacy commission"],
  DOE: ["department of energy"], ERC: ["energy regulatory commission"], PEZA: ["philippine economic zone authority"],
  DOST: ["department of science and technology"], BOI: ["board of investments"], GDP: ["gross domestic product"],
  BPO: ["business process outsourcing"], IPO: ["initial public offering"], SME: ["small and medium enterprises"],
  MSME: ["micro, small and medium enterprises"], FTC: ["federal trade commission"], DOJ: ["department of justice"], IT: ["information technology"],
};
