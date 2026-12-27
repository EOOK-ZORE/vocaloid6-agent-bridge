import { pinyin } from "pinyin-pro";
import { LANG_ID, SAFE_G2PA_PLACEHOLDER_PHONEME } from "../vpr/constants.js";
import type { PreparedLyricUnit } from "./japanese.js";

/**
 * P2 中文歌词转标准无调拼音引擎（用于 VOCALOID6 AI 中文 G2PA, langID=4）。
 *
 * 依据本机 VOCALOID6 6.12.0.1 真机实测结论：
 * - 中文汉字直接写入会被 V6 G2PA 退回默认音素 'a'；
 * - 写入无调汉语拼音（如 "ni", "hao", "yue", "guang"）并配 phoneme="a", isProtected=false，
 *   V6 原生中文 G2PA 会自动算出精准中文 X-SAMPA。
 */

const HANZI_RE = /^[\u4E00-\u9FFF\u3400-\u4DBF]$/;
const PUNCT_RE = /^[\s、。，．！？!?,.\u2018\u2019\u201C\u201D「」『』（）()【】\[\]・…♪\r\n]+$/;

export interface ChineseLyricUnit extends PreparedLyricUnit {
  sourceChar: string;
}

export interface ChineseLyricPrepResult {
  units: ChineseLyricUnit[];
  warnings: string[];
}

export interface PrepareChineseOptions {
  /** 自定义多音字/词组拼音覆盖表，如 { "重逢": "chong feng", "乐": "yue" } */
  customPinyin?: Record<string, string>;
  /** 按拼音文本覆盖显式 X-SAMPA（命中自动设 isProtected=true） */
  explicitPhonemes?: Record<string, string>;
  /** 按 0-based 拍索引覆盖显式 X-SAMPA */
  phonemeOverridesByIndex?: Record<number, string>;
}

/** 规范化拼音（小写、去音调数字、ü 规范化为 v 以便 V6 兼容） */
export function normalizeChinesePinyin(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/ü/g, "v")
    .replace(/u:/g, "v")
    .replace(/[1-5]/g, "")
    .replace(/[^a-z]/g, "");
}

/**
 * 将中文歌词转为可直接写入 VOCALOID6 AI 轨 (langID=4) 的拼音拍序列。
 * 优先级：customPinyin（按词长降序匹配）> pinyin-pro 词组多音字消歧 > 已有拉丁拼音直通。
 */
export function prepareChineseLyrics(
  text: string,
  options?: PrepareChineseOptions,
): ChineseLyricPrepResult {
  const units: ChineseLyricUnit[] = [];
  const warnings: string[] = [];

  // 预处理 customPinyin 词表（按长度降序，优先匹配多字词）
  const customEntries = options?.customPinyin
    ? Object.entries(options.customPinyin)
        .filter(([k, v]) => k.trim().length > 0 && v.trim().length > 0)
        .sort((a, b) => b[0].length - a[0].length)
    : [];

  // 先对全句跑一次 pinyin-pro 获取带上下文消歧的逐字符拼音数组
  const chars = Array.from(text);
  const autoPinyins = pinyin(text, {
    toneType: "none",
    type: "array",
    v: true,
    nonZh: "consecutive",
  });

  // 为精准对齐字符索引，逐段解析（优先匹配 customPinyin 词组，其余单汉字用上下文消歧结果）
  const perCharAuto = new Map<number, string>();
  {
    // 按仅汉字子串构建精确字符级上下文映射
    let idx = 0;
    while (idx < chars.length) {
      if (HANZI_RE.test(chars[idx]!)) {
        const start = idx;
        while (idx < chars.length && HANZI_RE.test(chars[idx]!)) {
          idx++;
        }
        const chunk = chars.slice(start, idx).join("");
        const arr = pinyin(chunk, { toneType: "none", type: "array", v: true });
        for (let k = 0; k < chunk.length; k++) {
          const py = arr[k];
          if (py) perCharAuto.set(start + k, normalizeChinesePinyin(py));
        }
      } else {
        idx++;
      }
    }
  }
  void autoPinyins;

  const pushUnit = (sourceChar: string, py: string) => {
    const unitIndex = units.length;
    const explicit =
      options?.phonemeOverridesByIndex?.[unitIndex] ??
      options?.explicitPhonemes?.[py] ??
      options?.explicitPhonemes?.[sourceChar];
    units.push({
      lyric: py,
      phoneme:
        explicit && explicit.trim().length > 0
          ? explicit.trim()
          : SAFE_G2PA_PLACEHOLDER_PHONEME,
      isProtected: Boolean(explicit && explicit.trim().length > 0),
      langID: LANG_ID.CHINESE,
      needsReading: false,
      sourceChar,
    });
  };

  let i = 0;
  while (i < chars.length) {
    const ch = chars[i]!;

    // 延音符：显式锁定 phoneme="-" 避免退化
    if (ch === "-" || ch === "~" || ch === "ー" || ch === "〜") {
      units.push({
        lyric: "-",
        phoneme: "-",
        isProtected: true,
        langID: LANG_ID.CHINESE,
        needsReading: false,
        sourceChar: ch,
      });
      i++;
      continue;
    }

    if (PUNCT_RE.test(ch)) {
      i++;
      continue;
    }

    // 优先匹配 customPinyin（支持词组或单字）
    let matchedCustom = false;
    for (const [key, val] of customEntries) {
      const keyChars = Array.from(key);
      if (i + keyChars.length <= chars.length) {
        const slice = chars.slice(i, i + keyChars.length).join("");
        if (slice === key) {
          const pyTokens = val
            .trim()
            .split(/\s+/)
            .map(normalizeChinesePinyin)
            .filter((p) => p.length > 0);
          pyTokens.forEach((py, k) => {
            pushUnit(keyChars[k] ?? key, py);
          });
          i += keyChars.length;
          matchedCustom = true;
          break;
        }
      }
    }
    if (matchedCustom) continue;

    // 单个汉字
    if (HANZI_RE.test(ch)) {
      const py = perCharAuto.get(i) ?? normalizeChinesePinyin(pinyin(ch, { toneType: "none", v: true }));
      if (py) {
        pushUnit(ch, py);
      } else {
        warnings.push(`未能解析汉字「${ch}」的拼音，已保留原字，建议通过 customPinyin 补充。`);
        units.push({
          lyric: ch,
          phoneme: SAFE_G2PA_PLACEHOLDER_PHONEME,
          isProtected: false,
          langID: LANG_ID.CHINESE,
          needsReading: true,
          sourceChar: ch,
          warning: `汉字「${ch}」缺少拼音映射`,
        });
      }
      i++;
      continue;
    }

    // 已经是拉丁拼音（如用户直接写了 "ni hao"）
    if (/[A-Za-z]/.test(ch)) {
      let token = ch;
      while (i + 1 < chars.length && /[A-Za-z0-9:]/.test(chars[i + 1]!)) {
        i++;
        token += chars[i]!;
      }
      const py = normalizeChinesePinyin(token);
      if (py) {
        pushUnit(token, py);
      }
      i++;
      continue;
    }

    i++;
  }

  return { units, warnings };
}
