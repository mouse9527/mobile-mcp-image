// By itself, after a trial that was cut off: removes what Lusor may have left on the phone. Starts its own adb with the same key.
import { copyFileSync, chmodSync, existsSync, mkdirSync } from "node:fs";
import { serial } from "./lib/config.js";
import { adb, cleanup, connected } from "./lib/phone.js";
const dir = `${process.env.HOME}/.android`, key = `${process.env.ADB_KEY_DIR}/adbkey`;
if (existsSync(key)) { mkdirSync(dir, { recursive: true, mode: 0o700 }); copyFileSync(key, `${dir}/adbkey`); chmodSync(`${dir}/adbkey`, 0o600); }
await adb(["connect", serial()]);
if (!(await connected())) { console.log("adb 连不上手机，没有清理"); process.exit(1); }
const r = await cleanup();
console.log(`清掉 ${r.removed.length} 个，还剩 ${r.left.length} 个`);
await adb(["disconnect"]);
await adb(["kill-server"]);
process.exit(r.left.length ? 1 : 0);
