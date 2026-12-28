// Stops the trial now; returns once the phone has been let go.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OUT } from "./lib/config.js";
writeFileSync(join(OUT, "STOP"), "");
for (let i = 0; i < 300 && !existsSync(join(OUT, "RELEASED")); i++) await new Promise((r) => setTimeout(r, 100));
const ok = existsSync(join(OUT, "RELEASED"));
console.log(ok ? "已停止，手机已放开" : "30 秒内没有停下：请直接删除 Job");
process.exit(ok ? 0 : 1);
