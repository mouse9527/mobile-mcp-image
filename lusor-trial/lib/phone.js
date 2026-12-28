// The trial's own look at the phone, by adb: reads, plus HOME, WAKEUP and closing Settings between runs.
import { execFile } from "node:child_process";
import { ADB, HOME_PKGS, serial } from "./config.js";
import { SETTINGS, Stop } from "./rules.js";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const adb = (args, timeout = 15000) => new Promise((resolve) => execFile(ADB, args, { timeout, maxBuffer: 2e7 },
	(err, out, errOut) => resolve({ ok: !err, out: String(out || ""), err: String(errOut || err?.message || "") })));
const sh = (cmd, timeout) => adb(["-s", serial(), "shell", cmd], timeout);

export const connected = async () => (await adb(["-s", serial(), "get-state"], 5000)).out.trim() === "device";

export async function front() {
	const r = await sh("dumpsys activity activities | grep -m1 -E 'topResumedActivity=|mResumedActivity:'");
	return / u\d+ ([\w.]+)\//.exec(r.out)?.[1] || "";
}
export const home = () => sh("input keyevent KEYCODE_HOME");

async function awake() {
	if (/mWakefulness=Awake/.test((await sh("dumpsys power")).out)) return true;
	await sh("input keyevent KEYCODE_WAKEUP");
	await sleep(1500);
	return /mWakefulness=Awake/.test((await sh("dumpsys power")).out);
}
const locked = async () => /(mIsShowing|isStatusBarKeyguard|mShowingLockscreen|\bshowing)=true/.test((await sh("dumpsys window policy")).out);

// Only one program at a time can read the screen's elements: the phone service leaves a helper on the phone that holds this
// for a while after its last call. A read that works means nobody holds it.
export async function readable() {
	const r = await adb(["-s", serial(), "exec-out", "uiautomator", "dump", "/dev/tty"], 15000);
	return r.out.includes("</hierarchy>");
}

// not part of a run's time: Settings closed, home screen in front
export async function prepare({ waitS, first }) {
	if (!(await connected())) throw new Stop("phone_gone", "adb 连不上手机");
	if (!(await awake())) throw new Stop("screen", "屏幕没有亮起来，需要人看一眼");
	if (await locked()) throw new Stop("screen", "手机锁着，需要先解锁");
	const now = await front();
	if (first && now !== SETTINGS && !HOME_PKGS.includes(now)) throw new Stop("in_use", `开始前手机停在 ${now || "未知页面"}，请先回到桌面`);
	const end = Date.now() + waitS * 1000;
	while (!(await readable())) {
		if (Date.now() > end) throw new Stop("in_use", "有别的程序正在读手机界面，等不到空闲");
		await sleep(2000);
	}
	await sh(`am force-stop ${SETTINGS}`);
	await home();
	for (let i = 0; i < 20; i++) {
		if (HOME_PKGS.includes(await front())) { await sleep(1000); return; }
		await sleep(250);
	}
	throw new Stop("in_use", "回不到桌面");
}

export async function truth() {
	const patch = (await sh("getprop ro.build.version.security_patch")).out.trim();
	return { patch, uptimeHours: [await uptimeHours()] };
}
export const uptimeHours = async () => Math.floor(Number((await sh("cat /proc/uptime")).out.split(" ")[0]) / 3600);

const LEFT = "/data/local/tmp/lusor-* /data/local/tmp/.lusor-*";
export const leftovers = async () => (await sh(`ls -d ${LEFT} 2>/dev/null`)).out.split("\n").map((s) => s.trim()).filter(Boolean);
export async function cleanup() {
	const before = await leftovers();
	if (before.length) await sh(`rm -f ${LEFT}`);
	return { removed: before, left: await leftovers() };
}
