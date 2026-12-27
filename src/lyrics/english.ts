import { LANG_ID, SAFE_G2PA_PLACEHOLDER_PHONEME } from "../vpr/constants.js";
import type { PreparedLyricUnit } from "./japanese.js";

/**
 * P1 英语词曲对齐与音节拆分引擎（清洁室独立 TypeScript 实现）。
 *
 * 依据本机 VOCALOID6 6.12.0.1 真机实测结论：
 * - 单音符填入英文多音节词（如 "hello"、"beautiful"）时，G2PA 会退化为 'u:'。
 * - 必须按音节拆词落到多个音符（如 "hel" + "lo" 或 "beau" + "ti" + "ful"），并结合 "-" 处理跨音符花腔延音。
 */

/** 高频流行/抒情英文歌词多音节精确切分词典（覆盖易误切词） */
const COMMON_ENGLISH_SYLLABLES: Record<string, string[]> = {
  about: ["a", "bout"],
  above: ["a", "bove"],
  across: ["a", "cross"],
  after: ["af", "ter"],
  again: ["a", "gain"],
  against: ["a", "gainst"],
  alive: ["a", "live"],
  almost: ["al", "most"],
  alone: ["a", "lone"],
  along: ["a", "long"],
  already: ["al", "read", "y"],
  always: ["al", "ways"],
  amazing: ["a", "maz", "ing"],
  angel: ["an", "gel"],
  another: ["an", "oth", "er"],
  answer: ["an", "swer"],
  anyone: ["an", "y", "one"],
  anything: ["an", "y", "thing"],
  anywhere: ["an", "y", "where"],
  around: ["a", "round"],
  asleep: ["a", "sleep"],
  awake: ["a", "wake"],
  away: ["a", "way"],
  baby: ["ba", "by"],
  beautiful: ["beau", "ti", "ful"],
  because: ["be", "cause"],
  become: ["be", "come"],
  before: ["be", "fore"],
  begin: ["be", "gin"],
  beginning: ["be", "gin", "ning"],
  behind: ["be", "hind"],
  believe: ["be", "lieve"],
  belong: ["be", "long"],
  beneath: ["be", "neath"],
  beside: ["be", "side"],
  better: ["bet", "ter"],
  between: ["be", "tween"],
  beyond: ["be", "yond"],
  bitter: ["bit", "ter"],
  blossom: ["blos", "som"],
  body: ["bod", "y"],
  broken: ["bro", "ken"],
  burning: ["burn", "ing"],
  calling: ["call", "ing"],
  candle: ["can", "dle"],
  cannot: ["can", "not"],
  carry: ["car", "ry"],
  catching: ["catch", "ing"],
  chasing: ["chas", "ing"],
  city: ["cit", "y"],
  closer: ["clos", "er"],
  color: ["col", "or"],
  colors: ["col", "ors"],
  coming: ["com", "ing"],
  crazy: ["cra", "zy"],
  crying: ["cry", "ing"],
  dancing: ["danc", "ing"],
  darkness: ["dark", "ness"],
  darling: ["dar", "ling"],
  daylight: ["day", "light"],
  deeper: ["deep", "er"],
  destiny: ["des", "ti", "ny"],
  different: ["dif", "fer", "ent"],
  distance: ["dis", "tance"],
  distant: ["dis", "tant"],
  dreamer: ["dream", "er"],
  dreaming: ["dream", "ing"],
  echo: ["ech", "o"],
  echoes: ["ech", "oes"],
  electric: ["e", "lec", "tric"],
  empty: ["emp", "ty"],
  ending: ["end", "ing"],
  endless: ["end", "less"],
  energy: ["en", "er", "gy"],
  enough: ["e", "nough"],
  escape: ["es", "cape"],
  eternal: ["e", "ter", "nal"],
  even: ["e", "ven"],
  evening: ["eve", "ning"],
  ever: ["ev", "er"],
  every: ["ev", "ery"],
  everybody: ["ev", "ery", "bod", "y"],
  everyday: ["ev", "ery", "day"],
  everyone: ["ev", "ery", "one"],
  everything: ["ev", "ery", "thing"],
  everywhere: ["ev", "ery", "where"],
  fading: ["fad", "ing"],
  falling: ["fall", "ing"],
  fantasy: ["fan", "ta", "sy"],
  faraway: ["far", "a", "way"],
  feeling: ["feel", "ing"],
  feelings: ["feel", "ings"],
  finally: ["fi", "nal", "ly"],
  firelight: ["fire", "light"],
  flower: ["flow", "er"],
  flowers: ["flow", "ers"],
  flying: ["fly", "ing"],
  follow: ["fol", "low"],
  forever: ["for", "ev", "er"],
  forget: ["for", "get"],
  forgive: ["for", "give"],
  freedom: ["free", "dom"],
  future: ["fu", "ture"],
  galaxy: ["gal", "ax", "y"],
  garden: ["gar", "den"],
  gentle: ["gen", "tle"],
  gently: ["gent", "ly"],
  glowing: ["glow", "ing"],
  going: ["go", "ing"],
  golden: ["gold", "en"],
  goodbye: ["good", "bye"],
  gravity: ["grav", "i", "ty"],
  happy: ["hap", "py"],
  harmony: ["har", "mo", "ny"],
  heartbeat: ["heart", "beat"],
  heaven: ["heav", "en"],
  heavy: ["heav", "y"],
  hello: ["hel", "lo"],
  hero: ["he", "ro"],
  hidden: ["hid", "den"],
  higher: ["high", "er"],
  holding: ["hold", "ing"],
  hollow: ["hol", "low"],
  horizon: ["ho", "ri", "zon"],
  human: ["hu", "man"],
  hurting: ["hurt", "ing"],
  imagine: ["i", "mag", "ine"],
  inside: ["in", "side"],
  into: ["in", "to"],
  island: ["is", "land"],
  journey: ["jour", "ney"],
  keeping: ["keep", "ing"],
  kisses: ["kiss", "es"],
  knowing: ["know", "ing"],
  lady: ["la", "dy"],
  later: ["la", "ter"],
  laughing: ["laugh", "ing"],
  leaving: ["leav", "ing"],
  letter: ["let", "ter"],
  lightning: ["light", "ning"],
  listen: ["lis", "ten"],
  little: ["lit", "tle"],
  living: ["liv", "ing"],
  lonely: ["lone", "ly"],
  longer: ["long", "er"],
  looking: ["look", "ing"],
  losing: ["los", "ing"],
  lover: ["lov", "er"],
  loving: ["lov", "ing"],
  magic: ["mag", "ic"],
  making: ["mak", "ing"],
  maybe: ["may", "be"],
  meaning: ["mean", "ing"],
  melody: ["mel", "o", "dy"],
  memories: ["mem", "o", "ries"],
  memory: ["mem", "o", "ry"],
  midnight: ["mid", "night"],
  million: ["mil", "lion"],
  miracle: ["mir", "a", "cle"],
  mirror: ["mir", "ror"],
  missing: ["miss", "ing"],
  moment: ["mo", "ment"],
  moments: ["mo", "ments"],
  moonlight: ["moon", "light"],
  morning: ["morn", "ing"],
  mother: ["moth", "er"],
  mountain: ["moun", "tain"],
  moving: ["mov", "ing"],
  music: ["mu", "sic"],
  myself: ["my", "self"],
  never: ["nev", "er"],
  nobody: ["no", "bod", "y"],
  nothing: ["noth", "ing"],
  nowhere: ["no", "where"],
  ocean: ["o", "cean"],
  only: ["on", "ly"],
  open: ["o", "pen"],
  other: ["oth", "er"],
  outside: ["out", "side"],
  over: ["o", "ver"],
  paper: ["pa", "per"],
  paradise: ["par", "a", "dise"],
  party: ["par", "ty"],
  passing: ["pass", "ing"],
  people: ["peo", "ple"],
  perfect: ["per", "fect"],
  petal: ["pet", "al"],
  petals: ["pet", "als"],
  picture: ["pic", "ture"],
  pieces: ["piec", "es"],
  planet: ["plan", "et"],
  playing: ["play", "ing"],
  power: ["pow", "er"],
  prayer: ["pray", "er"],
  pretty: ["pret", "ty"],
  promise: ["prom", "ise"],
  quiet: ["qui", "et"],
  rainbow: ["rain", "bow"],
  raining: ["rain", "ing"],
  reaching: ["reach", "ing"],
  ready: ["read", "y"],
  really: ["real", "ly"],
  reason: ["rea", "son"],
  remember: ["re", "mem", "ber"],
  return: ["re", "turn"],
  rhythm: ["rhy", "thm"],
  rising: ["ris", "ing"],
  river: ["riv", "er"],
  running: ["run", "ning"],
  sakura: ["sa", "ku", "ra"],
  saving: ["sav", "ing"],
  saying: ["say", "ing"],
  season: ["sea", "son"],
  seasons: ["sea", "sons"],
  second: ["sec", "ond"],
  secret: ["se", "cret"],
  secrets: ["se", "crets"],
  seeing: ["see", "ing"],
  shadow: ["shad", "ow"],
  shadows: ["shad", "ows"],
  shining: ["shin", "ing"],
  shooting: ["shoot", "ing"],
  shoulder: ["shoul", "der"],
  silence: ["si", "lence"],
  silent: ["si", "lent"],
  silver: ["sil", "ver"],
  simple: ["sim", "ple"],
  singing: ["sing", "ing"],
  sleeping: ["sleep", "ing"],
  slowly: ["slow", "ly"],
  smiling: ["smil", "ing"],
  snowing: ["snow", "ing"],
  softly: ["soft", "ly"],
  somebody: ["some", "bod", "y"],
  someday: ["some", "day"],
  someone: ["some", "one"],
  something: ["some", "thing"],
  sometimes: ["some", "times"],
  somewhere: ["some", "where"],
  sorry: ["sor", "ry"],
  sparkle: ["spar", "kle"],
  speaking: ["speak", "ing"],
  spinning: ["spin", "ning"],
  spirit: ["spir", "it"],
  standing: ["stand", "ing"],
  starlight: ["star", "light"],
  starting: ["start", "ing"],
  staying: ["stay", "ing"],
  story: ["sto", "ry"],
  stranger: ["stran", "ger"],
  stronger: ["stron", "ger"],
  summer: ["sum", "mer"],
  sunlight: ["sun", "light"],
  sunrise: ["sun", "rise"],
  sunset: ["sun", "set"],
  sunshine: ["sun", "shine"],
  sweetest: ["sweet", "est"],
  symphony: ["sym", "pho", "ny"],
  taking: ["tak", "ing"],
  talking: ["talk", "ing"],
  teardrop: ["tear", "drop"],
  teardrops: ["tear", "drops"],
  telling: ["tell", "ing"],
  tender: ["ten", "der"],
  thinking: ["think", "ing"],
  thousand: ["thou", "sand"],
  thunder: ["thun", "der"],
  tired: ["ti", "red"],
  today: ["to", "day"],
  together: ["to", "geth", "er"],
  tomorrow: ["to", "mor", "row"],
  tonight: ["to", "night"],
  touching: ["touch", "ing"],
  trying: ["try", "ing"],
  turning: ["turn", "ing"],
  twilight: ["twi", "light"],
  under: ["un", "der"],
  understand: ["un", "der", "stand"],
  universe: ["u", "ni", "verse"],
  until: ["un", "til"],
  voices: ["voic", "es"],
  waiting: ["wait", "ing"],
  waking: ["wak", "ing"],
  walking: ["walk", "ing"],
  wanting: ["want", "ing"],
  water: ["wa", "ter"],
  watching: ["watch", "ing"],
  weaker: ["weak", "er"],
  weather: ["weath", "er"],
  whisper: ["whis", "per"],
  whispers: ["whis", "pers"],
  window: ["win", "dow"],
  winter: ["win", "ter"],
  wishing: ["wish", "ing"],
  within: ["with", "in"],
  without: ["with", "out"],
  woman: ["wom", "an"],
  wonder: ["won", "der"],
  wonderful: ["won", "der", "ful"],
  wondering: ["won", "der", "ing"],
  working: ["work", "ing"],
  writing: ["writ", "ing"],
  yesterday: ["yes", "ter", "day"],
  yourself: ["your", "self"],
};

const ONSET_CLUSTERS = new Set([
  "bl", "br", "ch", "cl", "cr", "dr", "fl", "fr", "gh", "gl", "gr",
  "ph", "pl", "pr", "sc", "sh", "sk", "sl", "sm", "sn", "sp", "st",
  "sw", "th", "tr", "tw", "wh", "wr",
]);

function isVowel(ch: string): boolean {
  return /[aeiouy]/i.test(ch);
}

/**
 * 启发式英文单词音节切分（用于未命中词典的词）：
 * 1. 若用户已手动用连字符切分（如 "hel-lo"），直接尊重手动切分；
 * 2. 优先查内置歌词词典与 customSyllables；
 * 3. 回退到元音核 + VCV/VCCV 规则切分。
 */
export function splitEnglishWordToSyllables(
  rawWord: string,
  customSyllables?: Record<string, string[]>,
): string[] {
  const cleaned = rawWord.trim();
  if (!cleaned) return [];

  // 若显式含连字符（且不是独立 "-"），直接按连字符切分
  if (cleaned !== "-" && cleaned.includes("-")) {
    const parts = cleaned
      .split("-")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (parts.length > 0) return parts;
  }

  const lower = cleaned.toLowerCase().replace(/[^a-z']/g, "");
  if (!lower) return [cleaned];

  if (customSyllables) {
    const custom = customSyllables[lower] ?? customSyllables[cleaned];
    if (custom && custom.length > 0) {
      return [...custom];
    }
  }

  const dictHit = COMMON_ENGLISH_SYLLABLES[lower];
  if (dictHit) {
    return [...dictHit];
  }

  // 短词或单音节词（如 love, night, sky, dream）不拆
  if (lower.length <= 4) {
    return [lower];
  }

  // 找出所有元音核区间 [start, end)
  const nuclei: Array<{ start: number; end: number }> = [];
  let i = 0;
  while (i < lower.length) {
    if (isVowel(lower[i]!)) {
      const start = i;
      while (i < lower.length && isVowel(lower[i]!)) {
        i++;
      }
      nuclei.push({ start, end: i });
    } else {
      i++;
    }
  }

  // 处理词尾静音 e（如 make, shine, time，但保留 -le 如 table / gentle）
  if (
    nuclei.length > 1 &&
    lower.endsWith("e") &&
    !lower.endsWith("le") &&
    nuclei[nuclei.length - 1]!.start === lower.length - 1
  ) {
    nuclei.pop();
  }

  if (nuclei.length <= 1) {
    return [lower];
  }

  const cuts: number[] = [];
  for (let k = 0; k < nuclei.length - 1; k++) {
    const left = nuclei[k]!;
    const right = nuclei[k + 1]!;
    const betweenStart = left.end;
    const betweenEnd = right.start;
    const consLen = betweenEnd - betweenStart;

    if (consLen <= 0) {
      cuts.push(betweenStart);
    } else if (consLen === 1) {
      // VCV 规则：单个辅音归后一音节（如 o-pen）
      cuts.push(betweenStart);
    } else if (consLen === 2) {
      const pair = lower.slice(betweenStart, betweenEnd);
      if (ONSET_CLUSTERS.has(pair)) {
        cuts.push(betweenStart);
      } else {
        // VCCV 规则：两个辅音从中间切（如 hel-lo, sum-mer）
        cuts.push(betweenStart + 1);
      }
    } else {
      const lastTwo = lower.slice(betweenEnd - 2, betweenEnd);
      cuts.push(ONSET_CLUSTERS.has(lastTwo) ? betweenEnd - 2 : betweenStart + 1);
    }
  }

  const out: string[] = [];
  let prev = 0;
  for (const cut of cuts) {
    if (cut > prev && cut < lower.length) {
      out.push(lower.slice(prev, cut));
      prev = cut;
    }
  }
  out.push(lower.slice(prev));
  return out.filter((s) => s.length > 0);
}

export interface EnglishLyricUnit extends PreparedLyricUnit {
  sourceWord: string;
  syllableIndex: number;
  syllableCount: number;
}

export interface EnglishLyricPrepResult {
  units: EnglishLyricUnit[];
  warnings: string[];
}

export interface PrepareEnglishOptions {
  /** 自定义多音节拆分覆盖表，例如 { "vocoder": ["vo", "co", "der"] } */
  customSyllables?: Record<string, string[]>;
  /** 显式音素覆盖表（按音节文本或 0-based 音节索引匹配），命中自动设 isProtected=true */
  explicitPhonemes?: Record<string, string>;
  phonemeOverridesByIndex?: Record<number, string>;
}

/**
 * 将英文歌词按单词与音节拆分为可直接写入 VOCALOID6 AI 轨 (langID=1) 的拍序列。
 * 支持：
 * - 自动多音节拆分（避免单音符多音节词触发 G2PA 退化为 'u:'）
 * - 手动连字符分词（如 "hel-lo"）
 * - 独立 "-" 或 "~" 表示跨音符花腔延音
 */
export function prepareEnglishLyrics(
  text: string,
  options?: PrepareEnglishOptions,
): EnglishLyricPrepResult {
  const tokens = text
    .replace(/[,.!?;:"()[\]{}]/g, " ")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);

  const units: EnglishLyricUnit[] = [];
  const warnings: string[] = [];

  for (const token of tokens) {
    if (token === "-" || token === "~" || token === "ー") {
      // 真机实测发现：英语 langID=1 下 lyric="-" 若 isProtected=false 会被英文 G2PA 退化为 "u:"，
      // 必须显式写 phoneme="-" 且 isProtected=true 才能保持延音连唱
      units.push({
        lyric: "-",
        phoneme: "-",
        isProtected: true,
        langID: LANG_ID.ENGLISH,
        needsReading: false,
        sourceWord: "-",
        syllableIndex: 0,
        syllableCount: 1,
      });
      continue;
    }

    const syllables = splitEnglishWordToSyllables(token, options?.customSyllables);
    syllables.forEach((syl, idx) => {
      const unitIndex = units.length;
      const byIdx = options?.phonemeOverridesByIndex?.[unitIndex];
      const byText = options?.explicitPhonemes?.[syl] ?? options?.explicitPhonemes?.[syl.toLowerCase()];
      const explicitPh = byIdx ?? byText;

      units.push({
        lyric: syl,
        phoneme:
          explicitPh && explicitPh.trim().length > 0
            ? explicitPh.trim()
            : SAFE_G2PA_PLACEHOLDER_PHONEME,
        isProtected: Boolean(explicitPh && explicitPh.trim().length > 0),
        langID: LANG_ID.ENGLISH,
        needsReading: false,
        sourceWord: token,
        syllableIndex: idx,
        syllableCount: syllables.length,
      });
    });
  }

  return { units, warnings };
}
