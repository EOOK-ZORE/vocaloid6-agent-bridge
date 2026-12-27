import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const BRIDGE_NAME = "vocaloid6-agent-bridge";
const FALLBACK_VERSION = "1.1.0";

function readPackageVersion(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(currentDir, "..", "package.json"),
    path.resolve(currentDir, "..", "..", "package.json"),
  ];

  for (const candidate of candidates) {
    try {
      const raw = fs.readFileSync(candidate, "utf8");
      const parsed = JSON.parse(raw) as { name?: unknown; version?: unknown };
      if (
        parsed.name === BRIDGE_NAME &&
        typeof parsed.version === "string" &&
        parsed.version.trim().length > 0
      ) {
        return parsed.version.trim();
      }
    } catch {
      // 尝试下一个候选路径（兼容 src/ 与 dist/src/ 目录层级）
    }
  }

  return FALLBACK_VERSION;
}

export const BRIDGE_VERSION = readPackageVersion();
