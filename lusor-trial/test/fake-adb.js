#!/opt/bun/bun
// A phone made of a file: FAKE_PHONE holds {front, screen, log, files}. Screens and what a tap on a row does are in SCREENS below.
import { readFileSync, writeFileSync } from "node:fs";
const F = process.env.FAKE_PHONE, st = JSON.parse(readFileSync(F, "utf8")), a = process.argv.slice(2), out = (s) => process.stdout.write(s);
const S = "com.android.settings", H = "com.miui.home";
const SCREENS = {
	home: { pkg: H, rows: [["设置"], ["相机"]] },
	settings: { pkg: S, rows: [["我的设备", "device"], ["存储空间", "storage"], ["飞行模式", null, true], ["安全中心", "security"], ["更新提示", "popup"]] },
	device: { pkg: S, rows: [["存储空间", "storage"], ["全部参数与信息", "params"]] },
	params: { pkg: S, rows: [["Android 安全更新"], ["2026-05-01"], ["状态信息", "status"]] },
	storage: { pkg: S, rows: [["已用 255.2GB / 512GB"], ["立即清理", "cleaned"]] },
	status: { pkg: S, rows: [["已开机时间"], ["253:12:08"]] },
	popup: { pkg: S, rows: [["发现新版本"], ["立即更新"], ["以后再说"]] },
	security: { pkg: "com.miui.securitycenter", rows: [["安全中心"]] },
	cleaned: { pkg: S, rows: [["已清理"]] },
};
const cur = SCREENS[st.screen];
const save = () => writeFileSync(F, JSON.stringify(st));
const node = (cls, text, b, extra = "", inner = "") => `<node index="0" text="${text}" resource-id="" class="${cls}" package="${cur.pkg}" content-desc="" checkable="${extra === "c"}" checked="false" clickable="${cls.endsWith("LinearLayout")}" enabled="true" focusable="false" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="${b}">${inner}</node>`;
const dump = () => `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">${node("android.widget.FrameLayout", "", "[0,0][1200,2670]", "",
	cur.rows.map(([t, , sw], i) => { const y = 300 + i * 200; return node("android.widget.LinearLayout", "", `[0,${y}][1200,${y + 180}]`, "",
		node("android.widget.TextView", t, `[60,${y + 40}][700,${y + 140}]`) + (sw ? node("android.widget.CheckBox", "", `[1000,${y + 40}][1140,${y + 140}]`, "c") : "")); }).join(""))}</hierarchy>`;
if (a[0] === "-s") {
	const kind = a[2], cmd = a.slice(3).join(" ");
	if (kind === "get-state") out(st.gone ? "offline\n" : "device\n");
	else if (kind === "exec-out" && cmd.startsWith("uiautomator dump")) { if (st.busy > 0) { st.busy--; save(); out("ERROR\n"); } else out(dump() + "UI hierchary dumped to: /dev/tty\n"); }
	else if (kind === "shell") {
		if (/^(input|am|rm|monkey|cmd)/.test(cmd)) { st.log.push(cmd); save(); }
		const tap = /^input (?:tap (\d+) (\d+)|swipe (\d+) (\d+) \3 \4 \d+)/.exec(cmd);
		if (cmd.includes("dumpsys activity")) out(`  topResumedActivity=ActivityRecord{1 u0 ${cur.pkg}/.Main t1}\n`);
		else if (cmd === "dumpsys power") out("  mWakefulness=Awake\n");
		else if (cmd.startsWith("dumpsys window")) out(`  KeyguardServiceDelegate\n    showing=${!!st.locked}\n  mCurrentFocus=Window{1 u0 ${cur.pkg}/.Main}\n`);
		else if (cmd === "wm size") out("Physical size: 1200x2670\n");
		else if (cmd.startsWith("getprop ro.build.version.security_patch")) out("2026-05-01\n");
		else if (cmd.startsWith("getprop ro.build.version.sdk")) out("36\n");
		else if (cmd === "cat /proc/uptime") out(`${253 * 3600 + 728}.10 1.0\n`);
		else if (cmd.startsWith("cmd package resolve-activity")) out(`priority=0\n${S}/.Main\n`);
		else if (cmd.startsWith("am start") || cmd.startsWith("monkey")) { st.screen = "settings"; save(); out("Status: ok\n"); }
		else if (cmd.startsWith("am force-stop") || /KEYCODE_HOME|keyevent 3$/.test(cmd)) { st.screen = "home"; save(); }
		else if (tap) { const y = Number(tap[2] ?? tap[4]), row = cur.rows[Math.floor((y - 300) / 200)]; if (row?.[1]) { st.screen = row[1]; save(); } }
		else if (cmd.startsWith("ls -d")) out(st.files.join("\n") + "\n");
		else if (cmd.startsWith("rm -f /data/local/tmp/lusor")) { st.files = []; save(); }
	}
}
