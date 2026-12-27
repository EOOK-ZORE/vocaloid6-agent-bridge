import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
  BridgeError,
  type StylePresetEntry,
  type VoicebankComfortRange,
  type VoicebankEntry,
} from "../types/protocol.js";
import type { VprMidiEffect, VprVocalPart } from "../types/vpr.js";
import { readVprArchive } from "../vpr/archive.js";
import { LANG_ID, midiToNoteName, TRACK_TYPE } from "../vpr/constants.js";

const execFileAsync = promisify(execFile);

const V6_BUILTIN_CATALOG: Array<{ name: string; hint: string }> = [
  { name: "HARUKA", hint: "V6 内置 AI 声库（.vtb2），请通过模板 .vpr 采集 compID 后启用" },
  { name: "AKITO", hint: "V6 内置 AI 声库（.vtb2），请通过模板 .vpr 采集 compID 后启用" },
  { name: "SARAH", hint: "V6 内置 AI 声库（.vtb2），请通过模板 .vpr 采集 compID 后启用" },
  { name: "ALLEN", hint: "V6 内置 AI 声库（.vtb2），请通过模板 .vpr 采集 compID 后启用" },
  { name: "Amy", hint: "V6 内置标准声库，请通过模板 .vpr 采集 compID 后启用" },
  { name: "Chris", hint: "V6 内置标准声库，请通过模板 .vpr 采集 compID 后启用" },
  { name: "Kaori", hint: "V6 内置标准声库，请通过模板 .vpr 采集 compID 后启用" },
  { name: "Ken", hint: "V6 内置标准声库，请通过模板 .vpr 采集 compID 后启用" },
];

/**
 * 常见 VOCALOID6 声库默认建议舒适音域档案（可被 voicebanks.local.json 中的用户配置覆盖）。
 */
const DEFAULT_VOICEBANK_COMFORT_PROFILES: Array<{
  pattern: RegExp;
  minPitch: number;
  maxPitch: number;
}> = [
  { pattern: /nurserobot|typet/i, minPitch: 53, maxPitch: 81 }, // F3..A5
  { pattern: /\b(haruka|sarah|kaori|amy)\b/i, minPitch: 53, maxPitch: 79 }, // F3..G5
  { pattern: /\b(akito|allen|ken|chris)\b/i, minPitch: 48, maxPitch: 72 }, // C3..C5
  { pattern: /\basa\b/i, minPitch: 52, maxPitch: 79 }, // E3..G5
];

const IGNORED_SCAN_DIRS = new Set([
  ".git",
  "node_modules",
  ".v6-bridge",
  "dist",
  ".svn",
  "$RECYCLE.BIN",
]);

export interface LocalVoicebankCacheFile {
  version?: number;
  updatedAt: string;
  entries: VoicebankEntry[];
  stylePresets?: StylePresetEntry[];
}

const NOTE_NAME_OFFSETS: Record<string, number> = {
  C: 0,
  D: 2,
  E: 4,
  F: 5,
  G: 7,
  A: 9,
  B: 11,
};

/**
 * 解析 MIDI 音高输入：支持 0..127 整数或音名字符串（如 "F3"、"C#4"、"Bb5"）。
 */
export function parsePitchInput(value: number | string, fieldLabel = "pitch"): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    const rounded = Math.round(value);
    if (rounded < 0 || rounded > 127) {
      throw new BridgeError("INVALID_ARGS", `${fieldLabel} 超出 MIDI 合法范围 [0, 127]: ${value}`);
    }
    return rounded;
  }
  if (typeof value === "string") {
    const s = value.trim();
    if (/^\d+$/.test(s)) {
      return parsePitchInput(Number.parseInt(s, 10), fieldLabel);
    }
    const m = /^([A-Ga-g])([#b]?)(-?\d+)$/.exec(s);
    if (m) {
      const letter = m[1]!.toUpperCase();
      const accidental = m[2] === "#" ? 1 : m[2] === "b" ? -1 : 0;
      const octave = Number.parseInt(m[3]!, 10);
      const midi = (octave + 1) * 12 + NOTE_NAME_OFFSETS[letter]! + accidental;
      if (midi >= 0 && midi <= 127) {
        return midi;
      }
    }
  }
  throw new BridgeError(
    "INVALID_ARGS",
    `无效的 ${fieldLabel} 值 "${String(value)}"，请传入 0..127 整数或标准音名（如 F3 / A5 / C#4）。`,
  );
}

export function normalizeComfortRange(
  minPitch: number,
  maxPitch: number,
  source: VoicebankComfortRange["source"] = "user_cache",
): VoicebankComfortRange {
  const lo = Math.max(0, Math.min(127, Math.round(minPitch)));
  const hi = Math.max(0, Math.min(127, Math.round(maxPitch)));
  if (lo >= hi) {
    throw new BridgeError(
      "INVALID_ARGS",
      `声库舒适音域下限 (${lo}) 必须严格低于上限 (${hi})。`,
    );
  }
  return {
    minPitch: lo,
    maxPitch: hi,
    minNoteName: midiToNoteName(lo),
    maxNoteName: midiToNoteName(hi),
    source,
  };
}

export function getDefaultVoicebankComfortRange(voiceName: string): VoicebankComfortRange | undefined {
  for (const prof of DEFAULT_VOICEBANK_COMFORT_PROFILES) {
    if (prof.pattern.test(voiceName)) {
      return normalizeComfortRange(prof.minPitch, prof.maxPitch, "voicebank_profile");
    }
  }
  return undefined;
}

/**
 * 解析 `reg query HKLM\SOFTWARE\VOCALOID6\Voice\Components /s` 输出，提取已安装扩展 AI 声库。
 */
export function parseWindowsVoiceRegistryOutput(stdout: string): VoicebankEntry[] {
  const entries: VoicebankEntry[] = [];
  const lines = stdout.split(/\r?\n/);

  let currentCompID: string | null = null;
  let currentName: string | null = null;
  let currentPath: string | undefined;

  const flush = () => {
    if (currentCompID) {
      const entry: VoicebankEntry = {
        compID: currentCompID,
        name: currentName || currentCompID,
        kind: "ai_registry",
        usable: true,
        langIDs: [LANG_ID.JAPANESE, LANG_ID.ENGLISH, LANG_ID.CHINESE],
        source: "windows_registry",
      };
      if (currentPath) {
        entry.installPath = currentPath;
      }
      entries.push(entry);
    }
    currentCompID = null;
    currentName = null;
    currentPath = undefined;
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith("HKEY_LOCAL_MACHINE\\SOFTWARE\\VOCALOID6\\Voice\\Components\\")) {
      flush();
      const parts = line.split("\\");
      const last = parts[parts.length - 1] ?? "";
      if (/^[A-Za-z0-9]{16}$/.test(last)) {
        currentCompID = last;
      }
      continue;
    }

    if (!currentCompID) continue;

    const match = /^(\S+)\s+REG_\w+\s+(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1];
    const value = (match[2] ?? "").trim();
    if (key === "Name" && value) {
      currentName = value;
    } else if (key === "Path" && value) {
      currentPath = value;
    }
  }

  flush();
  return entries;
}

async function scanWindowsRegistryVoicebanks(): Promise<VoicebankEntry[]> {
  if (process.platform !== "win32") {
    return [];
  }
  try {
    const { stdout } = await execFileAsync(
      "reg.exe",
      ["query", "HKLM\\SOFTWARE\\VOCALOID6\\Voice\\Components", "/s"],
      { windowsHide: true, timeout: 5000 },
    );
    return parseWindowsVoiceRegistryOutput(stdout);
  } catch {
    return [];
  }
}

export async function readLocalVoicebankCacheFile(
  cachePath: string,
): Promise<LocalVoicebankCacheFile> {
  try {
    const raw = await fs.readFile(cachePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<LocalVoicebankCacheFile>;
    return {
      version: typeof parsed.version === "number" ? parsed.version : 2,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
      entries: Array.isArray(parsed.entries) ? parsed.entries : [],
      stylePresets: Array.isArray(parsed.stylePresets) ? parsed.stylePresets : [],
    };
  } catch {
    return {
      version: 2,
      updatedAt: "",
      entries: [],
      stylePresets: [],
    };
  }
}

async function writeLocalVoicebankCacheFile(
  cachePath: string,
  cache: { entries: VoicebankEntry[]; stylePresets: StylePresetEntry[] },
): Promise<void> {
  await fs.mkdir(path.dirname(cachePath), { recursive: true });
  const payload: LocalVoicebankCacheFile = {
    version: 2,
    updatedAt: new Date().toISOString(),
    entries: cache.entries,
    stylePresets: cache.stylePresets,
  };
  await fs.writeFile(cachePath, JSON.stringify(payload, null, 2), "utf8");
}

export async function readLocalVoicebankCache(cachePath: string): Promise<VoicebankEntry[]> {
  const file = await readLocalVoicebankCacheFile(cachePath);
  return file.entries;
}

export async function readLocalStylePresets(cachePath: string): Promise<StylePresetEntry[]> {
  const file = await readLocalVoicebankCacheFile(cachePath);
  return file.stylePresets ?? [];
}

async function collectVprFilesFromTarget(
  targetPath: string,
  options?: { recursive?: boolean; maxDepth?: number },
): Promise<string[]> {
  const absTarget = path.resolve(targetPath);
  let stat;
  try {
    stat = await fs.stat(absTarget);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new BridgeError("TARGET_NOT_FOUND", `模板路径不存在: ${absTarget}`, {
        details: { templatePath: absTarget },
      });
    }
    throw new BridgeError("PROJECT_PARSE_ERROR", `访问模板路径失败: ${(err as Error).message}`, {
      details: { templatePath: absTarget },
    });
  }

  if (stat.isFile()) {
    return [absTarget];
  }

  if (!stat.isDirectory()) {
    throw new BridgeError("INVALID_ARGS", `模板路径既不是文件也不是目录: ${absTarget}`);
  }

  const recursive = options?.recursive !== false;
  const maxDepth = options?.maxDepth ?? 6;
  const found: string[] = [];

  const walk = async (dir: string, depth: number): Promise<void> => {
    const items = await fs.readdir(dir, { withFileTypes: true });
    items.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of items) {
      const full = path.join(dir, ent.name);
      if (ent.isFile() && ent.name.toLowerCase().endsWith(".vpr")) {
        found.push(full);
      } else if (
        recursive &&
        ent.isDirectory() &&
        depth < maxDepth &&
        !IGNORED_SCAN_DIRS.has(ent.name) &&
        !ent.name.startsWith(".")
      ) {
        await walk(full, depth + 1);
      }
    }
  };

  await walk(absTarget, 0);
  if (found.length === 0) {
    throw new BridgeError(
      "TARGET_NOT_FOUND",
      `目录 ${absTarget} 下未发现任何 .vpr 工程文件。`,
      { details: { templatePath: absTarget, recursive } },
    );
  }
  return found;
}

function mergeStylePreset(
  prev: StylePresetEntry | undefined,
  incoming: StylePresetEntry,
): StylePresetEntry {
  if (!prev) {
    return incoming;
  }
  const merged: StylePresetEntry = {
    styleName: incoming.styleName || prev.styleName,
    stylePresetID: prev.stylePresetID,
    source: prev.source === "template_cache" ? "template_cache" : incoming.source,
  };
  const compID = incoming.voiceCompID || prev.voiceCompID;
  if (compID) merged.voiceCompID = compID;
  const vName = incoming.voiceName || prev.voiceName;
  if (vName) merged.voiceName = vName;
  const effects =
    incoming.midiEffects && incoming.midiEffects.length > 0
      ? incoming.midiEffects
      : prev.midiEffects;
  if (effects && effects.length > 0) {
    merged.midiEffects = structuredClone(effects);
  }
  if (prev.aliases || incoming.aliases) {
    merged.aliases = Array.from(new Set([...(prev.aliases ?? []), ...(incoming.aliases ?? [])]));
  }
  return merged;
}

/**
 * 通道 2：从单个模板 .vpr 或工程目录批量采集真实声库 compID / name / langIDs，
 * 并同步采集 Part 级 styleName / stylePresetID / midiEffects 预设字典写入本地缓存。
 */
export async function importVoicebanksFromTemplateVpr(
  templatePath: string,
  cachePath: string,
  options?: { recursive?: boolean; maxDepth?: number },
): Promise<{
  scannedFiles: string[];
  skippedFiles: Array<{ path: string; reason: string }>;
  imported: VoicebankEntry[];
  importedStyles: StylePresetEntry[];
  totalCached: number;
  totalCachedStyles: number;
  cachePath: string;
}> {
  const vprFiles = await collectVprFilesFromTarget(templatePath, options);
  const singleFileMode = vprFiles.length === 1 && path.resolve(templatePath) === vprFiles[0];

  const scannedFiles: string[] = [];
  const skippedFiles: Array<{ path: string; reason: string }> = [];
  const importedByComp = new Map<string, VoicebankEntry>();
  const importedStyleById = new Map<string, StylePresetEntry>();

  for (const vprFile of vprFiles) {
    let archive;
    try {
      archive = await readVprArchive(vprFile);
    } catch (err) {
      if (singleFileMode) {
        throw err;
      }
      skippedFiles.push({
        path: vprFile,
        reason: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    scannedFiles.push(vprFile);
    const seq = archive.sequence;

    const voiceNameByComp = new Map<string, string>();
    for (const v of seq.voices ?? []) {
      if (v.compID) {
        voiceNameByComp.set(v.compID, v.name || v.compID);
      }
    }

    const langMap = new Map<string, Set<number>>();
    for (const track of seq.tracks) {
      if (track.type === TRACK_TYPE.AUDIO) continue;
      for (const rawPart of track.parts) {
        const part = rawPart as VprVocalPart;
        let partCompID = "";
        if (part.aiVoice?.compID) {
          partCompID = part.aiVoice.compID;
          const set = langMap.get(partCompID) ?? new Set<number>();
          for (const item of part.aiVoice.langIDs ?? []) {
            set.add(item.langID);
          }
          langMap.set(partCompID, set);
        } else if (part.voice?.compID) {
          partCompID = part.voice.compID;
          const set = langMap.get(partCompID) ?? new Set<number>();
          set.add(part.voice.langID);
          langMap.set(partCompID, set);
        }

        // 采集 Part 级 Style 预设映射表（styleName / stylePresetID / midiEffects）
        const styleName = typeof part.styleName === "string" ? part.styleName.trim() : "";
        const stylePresetID =
          typeof part.stylePresetID === "string" ? part.stylePresetID.trim() : "";
        if (styleName && stylePresetID) {
          const styleEntry: StylePresetEntry = {
            styleName,
            stylePresetID,
            source: "template_cache",
          };
          if (partCompID) {
            styleEntry.voiceCompID = partCompID;
            const vName = voiceNameByComp.get(partCompID);
            if (vName) styleEntry.voiceName = vName;
          }
          if (Array.isArray(part.midiEffects) && part.midiEffects.length > 0) {
            styleEntry.midiEffects = structuredClone(part.midiEffects) as VprMidiEffect[];
          }
          const key = stylePresetID.toLowerCase();
          importedStyleById.set(key, mergeStylePreset(importedStyleById.get(key), styleEntry));
        }
      }
    }

    // 合并 sequence.voices 以及仅在 Part 中出现的 compID
    const allCompIDs = new Set<string>([
      ...voiceNameByComp.keys(),
      ...langMap.keys(),
    ]);
    for (const compID of allCompIDs) {
      if (!compID) continue;
      const langs = Array.from(langMap.get(compID) ?? [LANG_ID.JAPANESE]).sort((a, b) => a - b);
      const prev = importedByComp.get(compID);
      if (prev) {
        const langSet = new Set<number>([...prev.langIDs, ...langs]);
        prev.langIDs = Array.from(langSet).sort((a, b) => a - b);
        const betterName = voiceNameByComp.get(compID);
        if (betterName && prev.name === prev.compID) {
          prev.name = betterName;
        }
      } else {
        importedByComp.set(compID, {
          compID,
          name: voiceNameByComp.get(compID) || compID,
          kind: "template_vpr",
          usable: true,
          langIDs: langs,
          source: "template_cache",
        });
      }
    }
  }

  const existingFile = await readLocalVoicebankCacheFile(cachePath);
  const mergedVoices = new Map<string, VoicebankEntry>();
  for (const e of existingFile.entries) {
    mergedVoices.set(e.compID, e);
  }
  const imported = Array.from(importedByComp.values());
  for (const e of imported) {
    const prev = mergedVoices.get(e.compID);
    if (prev) {
      const langSet = new Set<number>([...prev.langIDs, ...e.langIDs]);
      const updated: VoicebankEntry = {
        ...prev,
        ...e,
        name: e.name !== e.compID ? e.name : prev.name,
        langIDs: Array.from(langSet).sort((a, b) => a - b),
      };
      // 保留用户此前配置的分声库舒适音域
      if (prev.comfortRange) {
        updated.comfortRange = prev.comfortRange;
      }
      mergedVoices.set(e.compID, updated);
    } else {
      mergedVoices.set(e.compID, e);
    }
  }

  const mergedStyles = new Map<string, StylePresetEntry>();
  for (const s of existingFile.stylePresets ?? []) {
    mergedStyles.set(s.stylePresetID.toLowerCase(), s);
  }
  const importedStyles = Array.from(importedStyleById.values());
  for (const s of importedStyles) {
    const key = s.stylePresetID.toLowerCase();
    mergedStyles.set(key, mergeStylePreset(mergedStyles.get(key), s));
  }

  const entries = Array.from(mergedVoices.values());
  const stylePresets = Array.from(mergedStyles.values());
  await writeLocalVoicebankCacheFile(cachePath, { entries, stylePresets });

  return {
    scannedFiles,
    skippedFiles,
    imported,
    importedStyles,
    totalCached: entries.length,
    totalCachedStyles: stylePresets.length,
    cachePath,
  };
}

/**
 * 为指定声库在本地缓存中配置建议舒适音域（用于 preflight 分声库音域预检）。
 */
export async function setVoicebankComfortRange(
  cachePath: string,
  params: {
    voice: string;
    minPitch: number | string;
    maxPitch: number | string;
    name?: string;
  },
): Promise<{
  compID: string;
  name: string;
  comfortRange: VoicebankComfortRange;
  cachePath: string;
}> {
  const minMidi = parsePitchInput(params.minPitch, "minPitch");
  const maxMidi = parsePitchInput(params.maxPitch, "maxPitch");
  const comfortRange = normalizeComfortRange(minMidi, maxMidi, "user_cache");

  const discovered = await discoverVoicebanks(cachePath, { includeUnindexedBuiltins: false });
  let resolved: { compID: string; name: string; langIDs: number[] };
  try {
    resolved = resolveVoicebank(discovered, params.voice);
  } catch (err) {
    // 若用户直接传入 16 位 compID（尚未在注册表/缓存出现），仍允许提前登记
    const q = params.voice.trim();
    if (/^[A-Za-z0-9]{16}$/.test(q)) {
      resolved = {
        compID: q.toUpperCase(),
        name: params.name?.trim() || q.toUpperCase(),
        langIDs: [LANG_ID.JAPANESE, LANG_ID.ENGLISH, LANG_ID.CHINESE],
      };
    } else {
      throw err;
    }
  }

  const cacheFile = await readLocalVoicebankCacheFile(cachePath);
  const existingIdx = cacheFile.entries.findIndex(
    (e) => e.compID.toLowerCase() === resolved.compID.toLowerCase(),
  );
  const finalName = params.name?.trim() || resolved.name;

  if (existingIdx >= 0) {
    cacheFile.entries[existingIdx] = {
      ...cacheFile.entries[existingIdx]!,
      name: finalName,
      comfortRange,
    };
  } else {
    cacheFile.entries.push({
      compID: resolved.compID,
      name: finalName,
      kind: "template_vpr",
      usable: true,
      langIDs: resolved.langIDs,
      source: "template_cache",
      comfortRange,
    });
  }

  await writeLocalVoicebankCacheFile(cachePath, {
    entries: cacheFile.entries,
    stylePresets: cacheFile.stylePresets ?? [],
  });

  return {
    compID: resolved.compID,
    name: finalName,
    comfortRange,
    cachePath,
  };
}

/**
 * 双通道声库发现：Windows 注册表 + 本地模板 .vpr 缓存（含 Style 映射与舒适音域） + 内置未采集提示。
 */
export async function discoverVoicebanks(
  cachePath: string,
  options?: { includeUnindexedBuiltins?: boolean },
): Promise<VoicebankEntry[]> {
  const [registryEntries, cacheFile] = await Promise.all([
    scanWindowsRegistryVoicebanks(),
    readLocalVoicebankCacheFile(cachePath),
  ]);

  const byCompID = new Map<string, VoicebankEntry>();
  for (const e of registryEntries) {
    byCompID.set(e.compID, { ...e });
  }
  for (const e of cacheFile.entries) {
    const prev = byCompID.get(e.compID);
    if (prev) {
      // 合并模板里采集到的精确 langIDs 与用户配置的舒适音域
      const langSet = new Set<number>([...prev.langIDs, ...e.langIDs]);
      prev.langIDs = Array.from(langSet).sort((a, b) => a - b);
      if (e.comfortRange) {
        prev.comfortRange = normalizeComfortRange(
          e.comfortRange.minPitch,
          e.comfortRange.maxPitch,
          e.comfortRange.source ?? "user_cache",
        );
      }
    } else {
      const cloned: VoicebankEntry = { ...e };
      if (e.comfortRange) {
        cloned.comfortRange = normalizeComfortRange(
          e.comfortRange.minPitch,
          e.comfortRange.maxPitch,
          e.comfortRange.source ?? "user_cache",
        );
      }
      byCompID.set(e.compID, cloned);
    }
  }

  // 将本地缓存中采集的 Style 映射与默认舒适音域档案附加到对应声库条目
  const stylesByComp = new Map<
    string,
    Array<{ styleName: string; stylePresetID: string; hasMidiEffects: boolean }>
  >();
  for (const s of cacheFile.stylePresets ?? []) {
    if (!s.voiceCompID) continue;
    const list = stylesByComp.get(s.voiceCompID) ?? [];
    if (!list.some((item) => item.stylePresetID.toLowerCase() === s.stylePresetID.toLowerCase())) {
      list.push({
        styleName: s.styleName,
        stylePresetID: s.stylePresetID,
        hasMidiEffects: Boolean(s.midiEffects && s.midiEffects.length > 0),
      });
    }
    stylesByComp.set(s.voiceCompID, list);
  }

  for (const entry of byCompID.values()) {
    const cachedStyles = stylesByComp.get(entry.compID);
    if (cachedStyles && cachedStyles.length > 0) {
      entry.styles = cachedStyles;
    }
    if (!entry.comfortRange) {
      const defRange = getDefaultVoicebankComfortRange(entry.name);
      if (defRange) {
        entry.comfortRange = defRange;
      }
    }
  }

  const result = Array.from(byCompID.values());

  if (options?.includeUnindexedBuiltins !== false) {
    const knownLowerNames = new Set(result.map((r) => r.name.toLowerCase()));
    for (const builtin of V6_BUILTIN_CATALOG) {
      const alreadyIndexed = Array.from(knownLowerNames).some((n) =>
        n.includes(builtin.name.toLowerCase()),
      );
      if (!alreadyIndexed) {
        const builtinEntry: VoicebankEntry = {
          compID: "",
          name: builtin.name,
          kind: "builtin_unindexed",
          usable: false,
          langIDs: [LANG_ID.JAPANESE, LANG_ID.ENGLISH, LANG_ID.CHINESE],
          source: "builtin_catalog",
          hint: builtin.hint,
        };
        const defRange = getDefaultVoicebankComfortRange(builtin.name);
        if (defRange) {
          builtinEntry.comfortRange = defRange;
        }
        result.push(builtinEntry);
      }
    }
  }

  return result;
}

/**
 * 解析目标声库：显式 compID / 名称模糊匹配 / 缺省取第一个可用真实声库。
 */
export function resolveVoicebank(
  voicebanks: VoicebankEntry[],
  voiceQuery?: string,
): { compID: string; name: string; langIDs: number[] } {
  const usable = voicebanks.filter((v) => v.usable && v.compID.length > 0);

  if (voiceQuery && voiceQuery.trim().length > 0) {
    const q = voiceQuery.trim();
    const qLower = q.toLowerCase();

    const exactComp = usable.find((v) => v.compID.toLowerCase() === qLower);
    if (exactComp) {
      return { compID: exactComp.compID, name: exactComp.name, langIDs: exactComp.langIDs };
    }

    const exactName = usable.find((v) => v.name.toLowerCase() === qLower);
    if (exactName) {
      return { compID: exactName.compID, name: exactName.name, langIDs: exactName.langIDs };
    }

    const partial = usable.find(
      (v) => v.name.toLowerCase().includes(qLower) || qLower.includes(v.name.toLowerCase()),
    );
    if (partial) {
      return { compID: partial.compID, name: partial.name, langIDs: partial.langIDs };
    }

    // 允许高级用户直接传入合法的 16 位 compID（即使未在本机注册表发现）
    if (/^[A-Za-z0-9]{16}$/.test(q)) {
      return {
        compID: q.toUpperCase(),
        name: q.toUpperCase(),
        langIDs: [LANG_ID.JAPANESE, LANG_ID.ENGLISH, LANG_ID.CHINESE],
      };
    }

    throw new BridgeError("VOICEBANK_NOT_FOUND", `未找到可用声库: ${voiceQuery}`, {
      details: {
        requested: voiceQuery,
        availableUsable: usable.map((v) => ({ compID: v.compID, name: v.name })),
      },
      recoveryHint:
        "请通过 v6_status 查看本机可用声库；若需使用内置 .vtb2 声库，请先调用 import_template_voicebanks 采集模板 .vpr。",
    });
  }

  const first = usable[0];
  if (first) {
    return { compID: first.compID, name: first.name, langIDs: first.langIDs };
  }

  throw new BridgeError(
    "VOICEBANK_NOT_FOUND",
    "本机未发现可用 VOCALOID6 声库，且未显式提供 16 位 compID。",
    {
      recoveryHint:
        "请确认已安装 VOCALOID6 声库，或在 V6 中保存一份空白模板 .vpr 后执行 import_template_voicebanks。",
    },
  );
}
