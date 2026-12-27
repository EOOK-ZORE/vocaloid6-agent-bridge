import { LANG_ID, SAFE_G2PA_PLACEHOLDER_PHONEME } from "../vpr/constants.js";
import { prepareChineseLyrics } from "./chinese.js";
import { prepareEnglishLyrics } from "./english.js";
import { prepareJapaneseLyrics, type PreparedLyricUnit } from "./japanese.js";

export type LyricLangMode = "ja" | "en" | "zh" | "mixed" | "auto";
export type MelismaMode = "none" | "extend_tail";

export interface UnifiedLyricOptions {
  lang?: LyricLangMode;
  readings?: Record<string, string>;
  customSyllables?: Record<string, string[]>;
  customPinyin?: Record<string, string>;
  explicitPhonemes?: Record<string, string>;
  phonemeOverridesByIndex?: Record<number, string>;
  sokuonPolicy?: "keep" | "sil_note" | "skip";
  lockNPhoneme?: boolean;
}

export interface UnifiedLyricResult {
  detectedLang: "ja" | "en" | "zh" | "mixed";
  langIDsUsed: number[];
  units: PreparedLyricUnit[];
  unconvertedKanji: string[];
  warnings: string[];
}

const INLINE_LANG_TAG_RE = /\[(ja|en|zh)\]/gi;
const HAS_KANA_RE = /[\u3040-\u30FF]/;
const HAS_HANZI_RE = /[\u4E00-\u9FFF\u3400-\u4DBF]/;
const HAS_LATIN_RE = /[A-Za-z]/;

function detectLanguage(text: string, hasJaReadings: boolean): "ja" | "en" | "zh" | "mixed" {
  if (INLINE_LANG_TAG_RE.test(text)) {
    INLINE_LANG_TAG_RE.lastIndex = 0;
    return "mixed";
  }
  const hasKana = HAS_KANA_RE.test(text);
  const hasHanzi = HAS_HANZI_RE.test(text);
  const hasLatin = HAS_LATIN_RE.test(text);

  if (hasKana && hasLatin) return "mixed";
  if (hasHanzi && hasLatin && !hasKana) return "mixed";
  if (hasKana || (hasHanzi && hasJaReadings)) return "ja";
  if (hasHanzi) return "zh";
  return "en";
}

function runSingleLang(
  segmentText: string,
  lang: "ja" | "en" | "zh",
  options?: UnifiedLyricOptions,
): { units: PreparedLyricUnit[]; unconvertedKanji: string[]; warnings: string[] } {
  if (lang === "en") {
    const enOpts: Parameters<typeof prepareEnglishLyrics>[1] = {};
    if (options?.customSyllables) enOpts.customSyllables = options.customSyllables;
    if (options?.explicitPhonemes) enOpts.explicitPhonemes = options.explicitPhonemes;
    const res = prepareEnglishLyrics(segmentText, enOpts);
    return { units: res.units, unconvertedKanji: [], warnings: res.warnings };
  }
  if (lang === "zh") {
    const zhOpts: Parameters<typeof prepareChineseLyrics>[1] = {};
    if (options?.customPinyin) zhOpts.customPinyin = options.customPinyin;
    if (options?.explicitPhonemes) zhOpts.explicitPhonemes = options.explicitPhonemes;
    const res = prepareChineseLyrics(segmentText, zhOpts);
    return { units: res.units, unconvertedKanji: [], warnings: res.warnings };
  }
  const jaOpts: Parameters<typeof prepareJapaneseLyrics>[1] = {};
  if (options?.readings) jaOpts.readings = options.readings;
  if (options?.explicitPhonemes) jaOpts.explicitPhonemes = options.explicitPhonemes;
  if (options?.sokuonPolicy) jaOpts.sokuonPolicy = options.sokuonPolicy;
  if (options?.lockNPhoneme !== undefined) jaOpts.lockNPhoneme = options.lockNPhoneme;
  const res = prepareJapaneseLyrics(segmentText, jaOpts);
  return {
    units: res.units,
    unconvertedKanji: res.unconvertedKanji,
    warnings: res.warnings,
  };
}

/**
 * 解析三语混唱文本：
 * 1) 若含显式标签 `[ja]... [en]... [zh]...`，严格按标签切换每段语种；
 * 2) 否则按连续脚本自动切分（假名段 → ja，英文单词段 → en，汉字段 → 若 readings 命中则 ja 否则 zh）。
 */
function prepareMixedLyrics(
  text: string,
  options?: UnifiedLyricOptions,
): { units: PreparedLyricUnit[]; unconvertedKanji: string[]; warnings: string[] } {
  const units: PreparedLyricUnit[] = [];
  const unconvertedKanji: string[] = [];
  const warnings: string[] = [];

  INLINE_LANG_TAG_RE.lastIndex = 0;
  if (INLINE_LANG_TAG_RE.test(text)) {
    INLINE_LANG_TAG_RE.lastIndex = 0;
    const segments: Array<{ lang: "ja" | "en" | "zh"; content: string }> = [];
    let currentLang: "ja" | "en" | "zh" = "ja";
    let lastPos = 0;
    let match: RegExpExecArray | null;

    while ((match = INLINE_LANG_TAG_RE.exec(text)) !== null) {
      const before = text.slice(lastPos, match.index).trim();
      if (before) {
        segments.push({ lang: currentLang, content: before });
      }
      currentLang = match[1]!.toLowerCase() as "ja" | "en" | "zh";
      lastPos = match.index + match[0].length;
    }
    const tail = text.slice(lastPos).trim();
    if (tail) {
      segments.push({ lang: currentLang, content: tail });
    }

    for (const seg of segments) {
      const r = runSingleLang(seg.content, seg.lang, options);
      units.push(...r.units);
      unconvertedKanji.push(...r.unconvertedKanji);
      warnings.push(...r.warnings);
    }
  } else {
    // 无显式标签时按连续字符脚本自动切分
    const hasJaReadings = Boolean(options?.readings && Object.keys(options.readings).length > 0);
    const tokenRe = /([\u3040-\u30FFー]+|[A-Za-z][A-Za-z'-]*|[\u4E00-\u9FFF\u3400-\u4DBF]+|[-~〜])/g;
    let m: RegExpExecArray | null;
    let lastLang: "ja" | "en" | "zh" = "ja";

    while ((m = tokenRe.exec(text)) !== null) {
      const tok = m[1]!;
      let segLang: "ja" | "en" | "zh";
      if (tok === "-" || tok === "~" || tok === "〜") {
        segLang = lastLang;
      } else if (HAS_KANA_RE.test(tok)) {
        segLang = "ja";
      } else if (HAS_LATIN_RE.test(tok)) {
        segLang = "en";
      } else {
        // 汉字段：若 readings 显式包含其中任意词/字则归 ja，否则归 zh
        const hitJa =
          hasJaReadings &&
          Object.keys(options!.readings!).some((k) => k.length > 0 && tok.includes(k));
        segLang = hitJa ? "ja" : "zh";
      }
      lastLang = segLang;
      const r = runSingleLang(tok, segLang, options);
      units.push(...r.units);
      unconvertedKanji.push(...r.unconvertedKanji);
      warnings.push(...r.warnings);
    }
  }

  return { units, unconvertedKanji: Array.from(new Set(unconvertedKanji)), warnings };
}

/**
 * 统一日/英/中/三语混唱词曲预处理入口。
 */
export function prepareLyricsUnified(
  text: string,
  options?: UnifiedLyricOptions,
): UnifiedLyricResult {
  const mode = options?.lang ?? "auto";
  const hasJaReadings = Boolean(options?.readings && Object.keys(options.readings).length > 0);
  const detectedLang = mode === "auto" ? detectLanguage(text, hasJaReadings) : mode;

  const raw =
    detectedLang === "mixed"
      ? prepareMixedLyrics(text, options)
      : runSingleLang(text, detectedLang, options);

  // 统一应用按最终 0-based 拍索引的 phonemeOverridesByIndex
  if (options?.phonemeOverridesByIndex) {
    for (const [rawIdx, ph] of Object.entries(options.phonemeOverridesByIndex)) {
      const idx = Number.parseInt(rawIdx, 10);
      const target = raw.units[idx];
      if (target && typeof ph === "string" && ph.trim().length > 0) {
        target.phoneme = ph.trim();
        target.isProtected = true;
      }
    }
  }

  const langIDsUsed = Array.from(new Set(raw.units.map((u) => u.langID))).sort((a, b) => a - b);

  return {
    detectedLang,
    langIDsUsed,
    units: raw.units,
    unconvertedKanji: raw.unconvertedKanji,
    warnings: raw.warnings,
  };
}

/**
 * 将预处理后的拍/音节序列对齐到目标音符数：
 * - 若 melismaMode="extend_tail" 且音符多于歌词拍数，多出的尾音符自动填 "-" 延音符；
 * - 英语 (langID=1) 与中文 (langID=4) 延音符显式锁定 phoneme="-" 防止 G2PA 退化。
 */
export function alignLyricUnitsToCount(
  units: PreparedLyricUnit[],
  targetNoteCount: number,
  melismaMode: MelismaMode = "none",
): PreparedLyricUnit[] {
  if (targetNoteCount <= 0 || units.length === 0) return [];
  if (units.length >= targetNoteCount) {
    return units.slice(0, targetNoteCount);
  }
  if (melismaMode === "extend_tail") {
    const lastLang = units[units.length - 1]?.langID ?? LANG_ID.JAPANESE;
    const lockDash = lastLang === LANG_ID.ENGLISH || lastLang === LANG_ID.CHINESE;
    const out = [...units];
    while (out.length < targetNoteCount) {
      out.push({
        lyric: "-",
        phoneme: lockDash ? "-" : SAFE_G2PA_PLACEHOLDER_PHONEME,
        isProtected: lockDash,
        langID: lastLang,
        needsReading: false,
      });
    }
    return out;
  }
  return [...units];
}
