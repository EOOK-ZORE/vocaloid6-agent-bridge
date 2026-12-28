import { execFileSync } from "node:child_process";
import fs from "node:fs";

const args = new Set(process.argv.slice(2));
const runHygiene = args.has("--hygiene") || args.size === 0;
const runDoctorSmoke = args.has("--smoke-doctor") || args.size === 0;

if (runHygiene) {
  const tracked = execFileSync("git", ["ls-files"], { encoding: "utf8" })
    .split(/\r?\n/)
    .filter(Boolean);

  // 1. 禁止误提交非 tests/fixtures/ 下的私人工程、音频、编译产物或本地运行态目录
  const forbidden = tracked.filter((file) => {
    if (file.startsWith(".v6-bridge/") || file.startsWith("dist/")) {
      return true;
    }
    if (/\.(vpr|vsqx|wav|mp3|flac)$/i.test(file)) {
      return !file.startsWith("tests/fixtures/");
    }
    return false;
  });

  if (forbidden.length > 0) {
    console.error("[hygiene] Found prohibited tracked files:", forbidden);
    process.exit(1);
  }

  // 2. 禁止 src/ 中硬编码私人本机绝对路径
  const srcFiles = tracked.filter((f) => f.startsWith("src/") && f.endsWith(".ts"));
  const leakPattern = /(?:[A-Za-z]:\\Users\\|E:\\VoiceDB)/;
  const leaks = [];
  for (const file of srcFiles) {
    if (!fs.existsSync(file)) continue;
    const content = fs.readFileSync(file, "utf8");
    if (leakPattern.test(content)) {
      leaks.push(file);
    }
  }
  if (leaks.length > 0) {
    console.error("[hygiene] Found hardcoded personal paths in src/:", leaks);
    process.exit(1);
  }

  // 3. 校验核心配置与文档文件存在且 JSON 合法
  for (const jsonFile of ["package.json", "tsconfig.json"]) {
    JSON.parse(fs.readFileSync(jsonFile, "utf8"));
  }
  for (const reqFile of [
    "LICENSE",
    "README.md",
    "README_CN.md",
    "CHANGELOG.md",
    "CONTRIBUTING.md",
    "docs/milestone-v1.0.0.md",
    "docs/ideas-and-deferred.md",
    "skills/vocaloid6-agent-bridge/SKILL.md",
  ]) {
    if (!fs.existsSync(reqFile)) {
      console.error("[hygiene] Missing required repository file:", reqFile);
      process.exit(1);
    }
  }

  console.log(`[hygiene] Passed (${tracked.length} tracked files verified).`);
}

if (runDoctorSmoke) {
  const out = execFileSync(process.execPath, ["dist/src/index.js", "--doctor", "--json"], {
    encoding: "utf8",
  });
  const parsed = JSON.parse(out);
  if (!parsed || parsed.ok !== true || !parsed.data || !parsed.data.bridge) {
    console.error("[smoke] Unexpected --doctor --json output:", out);
    process.exit(1);
  }
  console.log(
    `[smoke] Doctor CLI passed (${parsed.data.bridge.name} v${parsed.data.bridge.version}, Node ${parsed.data.bridge.nodeVersion}).`,
  );
}
