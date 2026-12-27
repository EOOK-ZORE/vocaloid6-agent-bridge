import { prepareLyricsUnified } from "../lyrics/align.js";
import { BridgeError } from "../types/protocol.js";
import type { VprNote } from "../types/vpr.js";
import { buildVprNote } from "../vpr/builder.js";
import { LANG_ID, SAFE_G2PA_PLACEHOLDER_PHONEME } from "../vpr/constants.js";
import {
  composeStructuredDraft,
  type ComposeDraftInput,
  type ComposeDraftOutput,
} from "./generator.js";

/**
 * 外部作曲引擎可插拔 Provider 标准接口。
 * 允许用户按需挂载独立部署的 MIDI-GPT 或任意 HTTP 旋律生成服务，
 * 同时保持 vocaloid6-agent-bridge 主包零 Python / PyTorch 依赖。
 */

export interface MelodyProvider {
  readonly id: string;
  readonly name: string;
  generate(input: ComposeDraftInput): Promise<ComposeDraftOutput>;
}

export interface ExternalProviderConfig {
  url: string;
  token?: string;
  timeoutMs?: number;
}

interface ExternalApiNote {
  pos: number;
  duration: number;
  number: number;
  velocity?: number;
  lyric?: string;
  phoneme?: string;
  isProtected?: boolean;
  langID?: number;
}

interface ExternalApiResponse {
  bpm?: number;
  notes?: ExternalApiNote[];
  warnings?: string[];
}

export class BuiltinStructuredProvider implements MelodyProvider {
  public readonly id = "builtin";
  public readonly name = "Built-in Pure-TS Structured Composer";

  async generate(input: ComposeDraftInput): Promise<ComposeDraftOutput> {
    return composeStructuredDraft(input);
  }
}

export class HttpExternalMelodyProvider implements MelodyProvider {
  public readonly id = "external_http";
  public readonly name: string;

  constructor(private readonly cfg: ExternalProviderConfig) {
    this.name = `External HTTP Composer (${cfg.url})`;
  }

  async generate(input: ComposeDraftInput): Promise<ComposeDraftOutput> {
    const prepOpts: Parameters<typeof prepareLyricsUnified>[1] = {};
    if (input.lang) prepOpts.lang = input.lang;
    if (input.readings) prepOpts.readings = input.readings;
    if (input.customSyllables) prepOpts.customSyllables = input.customSyllables;
    if (input.customPinyin) prepOpts.customPinyin = input.customPinyin;
    const prep = prepareLyricsUnified(input.lyrics, prepOpts);

    const controller = new AbortController();
    const timeoutMs = this.cfg.timeoutMs ?? 15_000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const headers: Record<string, string> = {
        "content-type": "application/json",
      };
      if (this.cfg.token) {
        headers.authorization = `Bearer ${this.cfg.token}`;
      }

      const resp = await fetch(this.cfg.url, {
        method: "POST",
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          lyrics: input.lyrics,
          units: prep.units.map((u) => ({ lyric: u.lyric, langID: u.langID })),
          key: input.key ?? "C",
          scale: input.scale ?? "major",
          tempo: input.tempo ?? 120,
          structure: input.structure ?? "pop",
          emotion: input.emotion ?? "default",
          seed: input.seed ?? 42,
        }),
      });

      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
      }

      const body = (await resp.json()) as ExternalApiResponse;
      if (!Array.isArray(body.notes) || body.notes.length === 0) {
        throw new Error("外部作曲服务返回了空的 notes 数组");
      }

      const notes: VprNote[] = body.notes.map((raw, idx) => {
        const fallbackUnit = prep.units[idx];
        const lyric =
          typeof raw.lyric === "string" && raw.lyric.trim().length > 0
            ? raw.lyric.trim()
            : fallbackUnit?.lyric ?? "ら";
        const phoneme =
          typeof raw.phoneme === "string" && raw.phoneme.trim().length > 0
            ? raw.phoneme.trim()
            : fallbackUnit?.phoneme ?? SAFE_G2PA_PLACEHOLDER_PHONEME;
        const isProtected =
          typeof raw.isProtected === "boolean"
            ? raw.isProtected
            : fallbackUnit?.isProtected ?? false;
        const langID =
          typeof raw.langID === "number"
            ? raw.langID
            : fallbackUnit?.langID ?? LANG_ID.JAPANESE;

        return buildVprNote({
          pos: Number(raw.pos) || 0,
          duration: Number(raw.duration) || 480,
          number: Number(raw.number) || 60,
          velocity: typeof raw.velocity === "number" ? raw.velocity : 72,
          lyric,
          phoneme,
          isProtected,
          langID,
          isAiTrack: true,
        });
      });

      return {
        notes,
        bpm:
          typeof body.bpm === "number" && body.bpm > 20 && body.bpm < 300
            ? body.bpm
            : input.tempo ?? 120,
        key: input.key ?? "C",
        scale: input.scale ?? "major",
        structure: input.structure ?? "pop",
        emotion: "default",
        warnings: [...prep.warnings, ...(body.warnings ?? [])],
        unconvertedKanji: prep.unconvertedKanji,
      };
    } catch (err) {
      throw new BridgeError(
        "INTERNAL_ERROR",
        `调用外部作曲服务失败 (${this.cfg.url}): ${(err as Error).message}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }
}

export interface GenerateWithProviderOptions {
  engine?: "auto" | "builtin" | "external";
  externalUrl?: string;
  externalToken?: string;
  timeoutMs?: number;
  fallbackToBuiltin?: boolean;
}

export async function generateDraftWithProvider(
  input: ComposeDraftInput,
  options?: GenerateWithProviderOptions,
): Promise<{
  draft: ComposeDraftOutput;
  providerUsed: string;
  fallbackApplied: boolean;
}> {
  const engine = options?.engine ?? "auto";
  const externalUrl = options?.externalUrl?.trim();
  const fallbackToBuiltin = options?.fallbackToBuiltin !== false;

  const shouldUseExternal =
    engine === "external" || (engine === "auto" && Boolean(externalUrl));

  if (shouldUseExternal) {
    if (!externalUrl) {
      if (engine === "external" && !fallbackToBuiltin) {
        throw new BridgeError(
          "INVALID_ARGS",
          "engine='external' 需要配置 V6MCP_EXTERNAL_COMPOSER_URL 或传入 providerUrl。",
        );
      }
    } else {
      const extCfg: ExternalProviderConfig = { url: externalUrl };
      if (options?.externalToken) extCfg.token = options.externalToken;
      if (options?.timeoutMs) extCfg.timeoutMs = options.timeoutMs;
      const extProvider = new HttpExternalMelodyProvider(extCfg);
      try {
        const draft = await extProvider.generate(input);
        return { draft, providerUsed: extProvider.id, fallbackApplied: false };
      } catch (err) {
        if (!fallbackToBuiltin) {
          throw err;
        }
        const builtin = new BuiltinStructuredProvider();
        const draft = await builtin.generate(input);
        draft.warnings.push(
          `外部作曲服务不可用，已自动降级为内置纯 TS 作曲引擎：${(err as Error).message}`,
        );
        return { draft, providerUsed: builtin.id, fallbackApplied: true };
      }
    }
  }

  const builtin = new BuiltinStructuredProvider();
  const draft = await builtin.generate(input);
  return { draft, providerUsed: builtin.id, fallbackApplied: false };
}
