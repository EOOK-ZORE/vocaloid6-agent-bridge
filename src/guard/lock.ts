import fs from "node:fs";
import path from "node:path";
import { BridgeError } from "../types/protocol.js";

// Exclusive creation works across CLI and MCP processes. Never steal a lock
// by age: packing audio can take arbitrarily long.
export function acquireLock(file: string, waitMs = 0): () => void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: "wx" });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      if (Date.now() >= deadline) {
        throw new BridgeError("BRIDGE_BUSY", `Bridge 正在写入，锁文件为 ${file}`, {
          recoveryHint: "等待写入结束后重新查询。异常退出时，请核实锁文件内的 PID 已退出再清理锁。",
        });
      }
      // Only the short synchronous contexts.json transaction uses a bounded wait.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  return () => {
    try {
      fs.unlinkSync(file);
    } catch (err) {
      console.error(`无法释放锁 ${file}: ${String(err)}`);
    }
  };
}
