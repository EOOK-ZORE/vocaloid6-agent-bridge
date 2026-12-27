import { LANG_ID, SAFE_G2PA_PLACEHOLDER_PHONEME } from "../vpr/constants.js";

/**
 * P0 日文词曲预处理与 V6 G2PA 协同模块（清洁室独立 TypeScript 实现）。
 *
 * 依据本机 VOCALOID6 6.12.0.1 真机实测结论：
 * 1. 日文平/片假名只要填非空占位 phoneme（如 "a"）且 isProtected=false，V6 原生 G2PA 会自动算出精准 X-SAMPA。
 * 2. 日文汉字不会被 G2PA 解析（会退回 "a"），因此必须通过 readings 映射转为假名，或对未转汉字明确告警。
 * 3. 拗音小假名（ゃ/ゅ/ょ/ぁ/ぃ/ぅ/ぇ/ぉ）须与前一假名合并为一个唱拍（mora）。
 * 4. 长音延音符（ー / -）保留为独立拍以延续上一音节元音。
 */

const SMALL_COMBINING_KANA = new Set([
  "ゃ", "ゅ", "ょ", "ぁ", "ぃ", "ぅ", "ぇ", "ぉ", "ゎ",
  "ャ", "ュ", "ョ", "ァ", "ィ", "ゥ", "ェ", "ォ", "ヮ",
]);

const HIRAGANA_RE = /^[\u3041-\u3096]$/;
const KATAKANA_RE = /^[\u30A1-\u30FA]$/;
const KANJI_RE = /[\u4E00-\u9FFF\u3400-\u4DBF]/;
const PUNCT_OR_SPACE_RE = /^[\s、。，．！？!?,.\-‐‑–—―「」『』（）()【】\[\]・…~〜♪\r\n]+$/;

export interface PreparedLyricUnit {
  /** 写入 VPR note.lyric 的文本 */
  lyric: string;
  /** 写入 VPR note.phoneme 的非空值（常规为 "a" 触发 G2PA；显式锁定时填 X-SAMPA） */
  phoneme: string;
  /** false = 交给 V6 G2PA 自动计算；true = 锁定显式音素 */
  isProtected: boolean;
  /** VPR langID（0=日, 1=英, 4=中） */
  langID: number;
  /** 是否存在 G2PA 退化风险（如未转汉字） */
  needsReading: boolean;
  warning?: string;
}

export interface JapaneseLyricPrepResult {
  units: PreparedLyricUnit[];
  unconvertedKanji: string[];
  warnings: string[];
}

export function containsKanji(text: string): boolean {
  return KANJI_RE.test(text);
}

export function isJapaneseKanaChar(ch: string): boolean {
  return HIRAGANA_RE.test(ch) || KATAKANA_RE.test(ch);
}

/**
 * 将日文歌词预处理为拍（mora）序列：
 * - 先应用调用方提供的 `readings`（汉字词/字 → 假名）替换
 * - 再按假名合并拗音切分拍
 * - 标记促音（っ/ッ）和延音（ー/-）
 * - 检出仍残留的未转换汉字并告警
 */
export function prepareJapaneseLyrics(
  text: string,
  options?: {
    /** 汉字词或单字到假名的读音表，如 { "桜": "さくら", "夜": "よる" } */
    readings?: Record<string, string>;
    /** 显式音素覆盖表（按假名匹配），命中后设 isProtected=true */
    explicitPhonemes?: Record<string, string>;
    /** 按 0-based 拍索引覆盖显式 X-SAMPA 音素（命中自动设 isProtected=true） */
    phonemeOverridesByIndex?: Record<number, string>;
    /** 促音 っ/ッ 处理策略：keep/sil_note=写入独立 Sil 拍，skip=跳过 */
    sokuonPolicy?: "keep" | "sil_note" | "skip";
    /** 是否将拨音 ん/ン 显式锁定为 N\（默认 false，交给 V6 G2PA 上下文同化） */
    lockNPhoneme?: boolean;
  },
): JapaneseLyricPrepResult {
  let normalized = text;

  // 按键长降序替换汉字读音，避免短词抢先替换长词的一部分
  if (options?.readings) {
    const entries = Object.entries(options.readings)
      .filter(([k, v]) => k.length > 0 && v.length > 0)
      .sort((a, b) => b[0].length - a[0].length);
    for (const [kanji, kana] of entries) {
      normalized = normalized.split(kanji).join(kana);
    }
  }

  const chars = Array.from(normalized);
  const units: PreparedLyricUnit[] = [];
  const unconvertedKanjiSet = new Set<string>();
  const warnings: string[] = [];
  const sokuonPolicy = options?.sokuonPolicy ?? "keep";

  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (!ch) continue;

    // 显式长音延音符（ー / - / ~）
    if (ch === "ー" || ch === "-" || ch === "~" || ch === "〜") {
      units.push({
        lyric: "-",
        phoneme: SAFE_G2PA_PLACEHOLDER_PHONEME,
        isProtected: false,
        langID: LANG_ID.JAPANESE,
        needsReading: false,
      });
      continue;
    }

    // 跳过空白和纯标点
    if (PUNCT_OR_SPACE_RE.test(ch)) {
      continue;
    }

    // 小促音 っ / ッ
    if (ch === "っ" || ch === "ッ") {
      if (sokuonPolicy === "skip") {
        continue;
      }
      units.push({
        lyric: ch,
        phoneme: "Sil",
        isProtected: true,
        langID: LANG_ID.JAPANESE,
        needsReading: false,
      });
      continue;
    }

    // 平/片假名 + 合并后续拗音小假名（如 き + ゃ → きゃ）
    if (isJapaneseKanaChar(ch)) {
      let mora = ch;
      const next = chars[i + 1];
      if (next && SMALL_COMBINING_KANA.has(next)) {
        mora += next;
        i++;
      }
      const unitIndex = units.length;
      const explicitByIdx = options?.phonemeOverridesByIndex?.[unitIndex];
      const explicitByKana = options?.explicitPhonemes?.[mora];
      const nLock =
        options?.lockNPhoneme && (mora === "ん" || mora === "ン") ? "N\\" : undefined;
      const explicitPh = explicitByIdx ?? explicitByKana ?? nLock;

      units.push({
        lyric: mora,
        phoneme: explicitPh && explicitPh.trim().length > 0 ? explicitPh.trim() : SAFE_G2PA_PLACEHOLDER_PHONEME,
        isProtected: Boolean(explicitPh && explicitPh.trim().length > 0),
        langID: LANG_ID.JAPANESE,
        needsReading: false,
      });
      continue;
    }

    // 残留日文汉字：保留以不丢拍，但标明会退化为 G2PA 默认音 'a'
    if (KANJI_RE.test(ch)) {
      unconvertedKanjiSet.add(ch);
      units.push({
        lyric: ch,
        phoneme: SAFE_G2PA_PLACEHOLDER_PHONEME,
        isProtected: false,
        langID: LANG_ID.JAPANESE,
        needsReading: true,
        warning: `汉字「${ch}」未经 readings 转为假名，VOCALOID6 G2PA 将退化为默认音素 'a'。`,
      });
      continue;
    }

    // 其他拉丁/符号字符按独立单位保留
    if (/[A-Za-z]/.test(ch)) {
      let word = ch;
      while (i + 1 < chars.length && /[A-Za-z']/.test(chars[i + 1] ?? "")) {
        i++;
        word += chars[i] ?? "";
      }
      units.push({
        lyric: word,
        phoneme: SAFE_G2PA_PLACEHOLDER_PHONEME,
        isProtected: false,
        langID: LANG_ID.ENGLISH,
        needsReading: false,
      });
    }
  }

  const unconvertedKanji = Array.from(unconvertedKanjiSet);
  if (unconvertedKanji.length > 0) {
    warnings.push(
      `检测到 ${unconvertedKanji.length} 个未转换汉字（${unconvertedKanji.join("、")}），建议通过 readings 参数提供假名读音以防 V6 G2PA 退回 'a'。`,
    );
  }

  return {
    units,
    unconvertedKanji,
    warnings,
  };
}

/**
 * 粗略估算英文单词音节数，用于在静态预检中发现“单音符多音节英文词会退化为 'u:'”的实测陷阱。
 */
export function estimateEnglishSyllables(word: string): number {
  const cleaned = word.toLowerCase().replace(/[^a-z]/g, "");
  if (cleaned.length <= 3) return cleaned.length > 0 ? 1 : 0;
  const trimmed = cleaned.replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, "").replace(/^y/, "");
  // 连续元音团（包括三元音如 beau）视为同一个音节核
  const matches = trimmed.match(/[aeiouy]+/g);
  return Math.max(1, matches ? matches.length : 1);
}
