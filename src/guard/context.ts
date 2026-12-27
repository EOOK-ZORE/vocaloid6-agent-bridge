import { acquireLock } from "./lock.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  BridgeError,
  type ContextMode,
  type ContextTokenPayload,
} from "../types/protocol.js";
import { computeFileSha256 } from "../vpr/archive.js";

/**
 * 乐观锁状态指纹管理器：
 * - readOnly 模式签发的 contextId 不可用于授权写入
 * - writeIntent 模式签发的 contextId 绑定磁盘文件的 SHA-256
 * - 写入前强制重算磁盘当前 SHA-256；一旦用户在 V6 中保存了新改动，立即 Fail-Closed 拦截
 * - 可选 persistPath：把 writeIntent 指纹落盘，使 CLI 等多进程调用也能跨进程使用 contextId
 *   （落盘只解决“跨进程找得到令牌”，写前 SHA-256 重算校验不变，因此不会削弱防覆写保护）
 */
export interface ContextGuardOptions {
  /** 指纹持久化 JSON 文件路径；省略则仅保存在进程内存（MCP 长驻进程默认行为） */
  persistPath?: string;
  /** 已落盘指纹的有效期（毫秒），默认 12 小时 */
  persistTtlMs?: number;
}

interface PersistedContextFile {
  version: 1;
  tokens: ContextTokenPayload[];
}

export const DEFAULT_PERSISTED_CONTEXT_TTL_MS = 12 * 60 * 60 * 1000;

export class ContextGuard {
  private readonly tokens = new Map<string, ContextTokenPayload>();
  private readonly maxTokens = 200;
  private readonly persistPath: string | undefined;
  private readonly persistTtlMs: number;

  constructor(options: ContextGuardOptions = {}) {
    this.persistPath = options.persistPath ? path.resolve(options.persistPath) : undefined;
    this.persistTtlMs =
      options.persistTtlMs !== undefined && options.persistTtlMs > 0
        ? options.persistTtlMs
        : DEFAULT_PERSISTED_CONTEXT_TTL_MS;
  }

  get isPersistent(): boolean {
    return this.persistPath !== undefined;
  }

  private isExpired(token: ContextTokenPayload, now: number = Date.now()): boolean {
    const issued = Date.parse(token.issuedAt);
    return !Number.isFinite(issued) || now - issued >= this.persistTtlMs;
  }

  private readPersisted(): ContextTokenPayload[] {
    if (!this.persistPath) return [];
    try {
      const raw = fs.readFileSync(this.persistPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedContextFile>;
      if (!parsed || !Array.isArray(parsed.tokens)) return [];
      const now = Date.now();
      return parsed.tokens.filter(
        (t): t is ContextTokenPayload =>
          !!t &&
          typeof t.contextId === "string" &&
          typeof t.projectPath === "string" &&
          typeof t.fileSha256 === "string" &&
          t.mode === "writeIntent" &&
          !this.isExpired(t, now),
      );
    } catch (err) {
      if (!(err instanceof SyntaxError) && (err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      // 文件不存在或损坏：视为空表（Fail-Closed：找不到令牌即拒绝写入）
      return [];
    }
  }

  private writePersisted(tokens: ContextTokenPayload[]): void {
    if (!this.persistPath) return;
    const trimmed = tokens.slice(-this.maxTokens);
    const payload: PersistedContextFile = { version: 1, tokens: trimmed };
    fs.mkdirSync(path.dirname(this.persistPath), { recursive: true });
    const tmp = `${this.persistPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload), "utf8");
    fs.renameSync(tmp, this.persistPath);
  }

  private updatePersisted(change: (tokens: ContextTokenPayload[]) => ContextTokenPayload[]): void {
    if (!this.persistPath) return;
    const release = acquireLock(`${this.persistPath}.lock`, 1000);
    try {
      this.writePersisted(change(this.readPersisted()));
    } finally {
      release();
    }
  }

  private lookup(contextId: string): ContextTokenPayload | undefined {
    const inMemory = this.tokens.get(contextId);
    if (!this.persistPath || inMemory?.mode === "readOnly") return inMemory;
    return this.readPersisted().find((t) => t.contextId === contextId);
  }

  issueContext(params: {
    projectPath: string;
    fileSha256: string;
    sliceDigest: string;
    mode: ContextMode;
    action: string;
  }): ContextTokenPayload {
    const absPath = path.resolve(params.projectPath);
    const shortHash = params.fileSha256.slice(0, 12);
    const rand = crypto.randomBytes(6).toString("hex");
    const prefix = params.mode === "writeIntent" ? "v6w" : "v6r";
    const contextId = `${prefix}_${shortHash}_${params.sliceDigest.slice(0, 8)}_${rand}`;

    const payload: ContextTokenPayload = {
      contextId,
      projectPath: absPath,
      fileSha256: params.fileSha256,
      sliceDigest: params.sliceDigest,
      mode: params.mode,
      action: params.action,
      issuedAt: new Date().toISOString(),
    };

    if (this.persistPath && payload.mode === "writeIntent") {
      this.updatePersisted(tokens => [...tokens, payload]);
      return payload;
    }
    this.tokens.set(contextId, payload);
    if (this.tokens.size > this.maxTokens) {
      const oldestKey = this.tokens.keys().next().value;
      if (oldestKey) {
        this.tokens.delete(oldestKey);
      }
    }
    return payload;
  }

  /**
   * 写入前校验 contextId 的合法性、写意图权限以及磁盘文件 SHA-256 一致性。
   */
  async verifyWriteContext(
    contextId: string | undefined,
    projectPath: string,
  ): Promise<ContextTokenPayload> {
    if (!contextId) {
      throw new BridgeError(
        "CONTEXT_REQUIRED",
        "修改已有 .vpr 工程前必须提供有效的 writeIntent contextId。",
        {
          details: { projectPath: path.resolve(projectPath) },
          recoveryHint:
            '请先调用 v6_query(..., contextMode="writeIntent") 读取目标切片并获取最新 contextId。',
        },
      );
    }

    const token = this.lookup(contextId);
    if (!token && contextId.startsWith("v6r_")) {
      throw new BridgeError(
        "CONTEXT_READONLY",
        `contextId (${contextId}) 为 readOnly 只读上下文，不能用于授权写入。`,
        {
          details: { contextId, mode: "readOnly" },
          recoveryHint: '请改用 contextMode="writeIntent" 重新查询后再执行写入命令。',
        },
      );
    }
    if (!token) {
      throw new BridgeError(
        "STALE_CONTEXT",
        `未找到或已过期的 contextId: ${contextId}`,
        {
          details: { contextId, projectPath: path.resolve(projectPath) },
          recoveryHint: '请重新调用 v6_query(..., contextMode="writeIntent") 获取新指纹。',
        },
      );
    }

    if (token.mode !== "writeIntent") {
      throw new BridgeError(
        "CONTEXT_READONLY",
        `contextId (${contextId}) 为 readOnly 只读上下文，不能用于授权写入。`,
        {
          details: { contextId, mode: token.mode },
          recoveryHint: '请改用 contextMode="writeIntent" 重新查询后再执行写入命令。',
        },
      );
    }

    const absPath = path.resolve(projectPath);
    if (token.projectPath.toLowerCase() !== absPath.toLowerCase()) {
      throw new BridgeError(
        "STALE_CONTEXT",
        "contextId 绑定的工程路径与当前写入目标不一致。",
        {
          details: {
            tokenProjectPath: token.projectPath,
            targetProjectPath: absPath,
          },
          recoveryHint: "请针对当前目标工程重新执行 v6_query(writeIntent)。",
        },
      );
    }

    let currentSha256: string;
    try {
      currentSha256 = await computeFileSha256(absPath);
    } catch {
      throw new BridgeError("PROJECT_NOT_FOUND", `目标工程文件不存在: ${absPath}`, {
        details: { projectPath: absPath },
      });
    }

    if (currentSha256 !== token.fileSha256) {
      throw new BridgeError(
        "STALE_CONTEXT",
        "检测到磁盘上的 .vpr 文件已发生变化（可能刚在 VOCALOID6 中执行了保存或被其他命令修改），已拒绝使用旧上下文写入以防止覆盖。",
        {
          details: {
            expectedSha256: token.fileSha256,
            actualSha256: currentSha256,
            projectPath: absPath,
          },
          recoveryHint:
            '请重新调用 v6_query(..., contextMode="writeIntent") 读取最新版本并基于最新状态重试写入。',
        },
      );
    }

    return token;
  }

  /**
   * 写成功后自动吊销已被消费的旧写上下文，防止同一旧指纹重复盲写。
   */
  consumeContext(contextId: string): void {
    this.tokens.delete(contextId);
    this.updatePersisted(tokens => tokens.filter(t => t.contextId !== contextId));
  }
}
