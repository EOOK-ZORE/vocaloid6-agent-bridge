import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { BridgeError, type VoicebankEntry } from "../types/protocol.js";
import type { VprVocalPart } from "../types/vpr.js";
import { readVprArchive } from "../vpr/archive.js";
import { LANG_ID, TRACK_TYPE } from "../vpr/constants.js";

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

interface LocalVoicebankCacheFile {
  updatedAt: string;
  entries: VoicebankEntry[];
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

export async function readLocalVoicebankCache(cachePath: string): Promise<VoicebankEntry[]> {
  try {
    const raw = await fs.readFile(cachePath, "utf8");
    const parsed = JSON.parse(raw) as LocalVoicebankCacheFile;
    return Array.isArray(parsed.entries) ? parsed.entries : [];
  } catch {
    return [];
  }
}

/**
 * 通道 2：从用户在 VOCALOID6 创建的模板 .vpr 中采集真实 compID / name / langIDs，合并进本地缓存。
 */
export async function importVoicebanksFromTemplateVpr(
  templateVprPath: string,
  cachePath: string,
): Promise<{ imported: VoicebankEntry[]; totalCached: number; cachePath: string }> {
  const archive = await readVprArchive(templateVprPath);
  const seq = archive.sequence;

  const langMap = new Map<string, Set<number>>();
  for (const track of seq.tracks) {
    if (track.type === TRACK_TYPE.AUDIO) continue;
    for (const rawPart of track.parts) {
      const part = rawPart as VprVocalPart;
      if (part.aiVoice?.compID) {
        const set = langMap.get(part.aiVoice.compID) ?? new Set<number>();
        for (const item of part.aiVoice.langIDs ?? []) {
          set.add(item.langID);
        }
        langMap.set(part.aiVoice.compID, set);
      } else if (part.voice?.compID) {
        const set = langMap.get(part.voice.compID) ?? new Set<number>();
        set.add(part.voice.langID);
        langMap.set(part.voice.compID, set);
      }
    }
  }

  const imported: VoicebankEntry[] = [];
  for (const v of seq.voices ?? []) {
    if (!v.compID) continue;
    const langs = Array.from(langMap.get(v.compID) ?? [LANG_ID.JAPANESE]).sort((a, b) => a - b);
    imported.push({
      compID: v.compID,
      name: v.name || v.compID,
      kind: "template_vpr",
      usable: true,
      langIDs: langs,
      source: "template_cache",
    });
  }

  const existing = await readLocalVoicebankCache(cachePath);
  const merged = new Map<string, VoicebankEntry>();
  for (const e of existing) {
    merged.set(e.compID, e);
  }
  for (const e of imported) {
    merged.set(e.compID, e);
  }

  const entries = Array.from(merged.values());
  await fs.mkdir(path.dirname(cachePath), { recursive: true });
  const payload: LocalVoicebankCacheFile = {
    updatedAt: new Date().toISOString(),
    entries,
  };
  await fs.writeFile(cachePath, JSON.stringify(payload, null, 2), "utf8");

  return {
    imported,
    totalCached: entries.length,
    cachePath,
  };
}

/**
 * 双通道声库发现：Windows 注册表 + 本地模板 .vpr 缓存 + 内置未采集提示。
 */
export async function discoverVoicebanks(
  cachePath: string,
  options?: { includeUnindexedBuiltins?: boolean },
): Promise<VoicebankEntry[]> {
  const [registryEntries, cachedEntries] = await Promise.all([
    scanWindowsRegistryVoicebanks(),
    readLocalVoicebankCache(cachePath),
  ]);

  const byCompID = new Map<string, VoicebankEntry>();
  for (const e of registryEntries) {
    byCompID.set(e.compID, e);
  }
  for (const e of cachedEntries) {
    const prev = byCompID.get(e.compID);
    if (prev) {
      // 合并模板里采集到的精确 langIDs
      const langSet = new Set<number>([...prev.langIDs, ...e.langIDs]);
      prev.langIDs = Array.from(langSet).sort((a, b) => a - b);
    } else {
      byCompID.set(e.compID, e);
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
        result.push({
          compID: "",
          name: builtin.name,
          kind: "builtin_unindexed",
          usable: false,
          langIDs: [LANG_ID.JAPANESE, LANG_ID.ENGLISH, LANG_ID.CHINESE],
          source: "builtin_catalog",
          hint: builtin.hint,
        });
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
