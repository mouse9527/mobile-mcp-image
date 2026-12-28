// The whole program with a phone made of a file and a fake model: no network, no phone, no cost.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { hoursIn, judge, checkTap, checkScreen, Stop } from "../lib/rules.js";
import { model, PROGRESS, serve } from "./fake-model.js";
import { serve as phoneService } from "./fake-phone-service.js";

const llm = serve();
let dir, phone;
afterAll(() => llm.stop(true));
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "trial-"));
	phone = join(dir, "phone.json");
	writeFileSync(phone, JSON.stringify({ screen: "home", log: [], files: ["/data/local/tmp/lusor-clip-1.dex"], busy: 0 }));
	writeFileSync(join(dir, "key"), "sk-secret-of-the-trial\n");
	model.requests.length = 0;
	model.override = null;
	model.usage = { prompt_tokens: 3000, completion_tokens: 80 };
	process.env.FAKE_PHONE = phone;
});
const state = () => JSON.parse(readFileSync(phone, "utf8"));
const set = (o) => writeFileSync(phone, JSON.stringify({ ...state(), ...o }));

async function trial(env = {}, during = null) {
	const svc = phoneService();
	const p = Bun.spawn([process.execPath, join(import.meta.dir, "../run.js")], { stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH, HOME: join(dir, "h"), OUT: join(dir, "out"),
		ADB: join(import.meta.dir, "fake-adb.js"), FAKE_PHONE: phone, PHONE_HOST: "phone.test", LLM_BASE_URL: `http://127.0.0.1:${llm.port}/v1`, LLM_API_KEY_FILE: join(dir, "key"),
		MODEL: "qwen-test", PRICE_IN_CNY: "2", PRICE_OUT_CNY: "8", GATEWAY_URL: `http://127.0.0.1:${svc.port}/mcp`, KEEP_TEXT: "1", ROUNDS: "1", BUSY_WAIT_S: "3", ...env } });
	if (during) await during(p, join(dir, "out"));
	const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
	svc.stop(true);
	const file = join(dir, "out/results.json");
	const r = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
	if (process.env.SHOW) console.log(out, err);
	return { out, err, code, r };
}
const pick = (x) => x.r.results.map((r) => [r.group, r.task, r.answer, r.ok]);

test("both groups answer the three questions; Chinese arrives unchanged; the key stays with the program", async () => {
	const t = await trial({ EXPECT_STORAGE_GB: "255.2" });
	console.log(t.out);
	expect(t.r.why).toBeNull();
	expect(pick(t)).toEqual([["A", "storage", "255.2GB", true], ["B", "storage", "255.2GB", true], ["A", "patch", "2026-05-01", true], ["B", "patch", "2026-05-01", true],
		["A", "uptime", "253:12:08", true], ["B", "uptime", "253:12:08", true]]);
	expect(t.code).toBe(0);
	for (const [g, tool] of [["A", "phone_open"], ["B", "mobile_batch_commands"]]) {
		const mine = model.requests.filter((r) => r.body.tools.some((x) => x.function.name === tool));
		expect(mine.length).toBeGreaterThan(3);
		// as bytes of the request, not only after parsing: no \u escapes, nothing replaced
		for (const w of ["我的设备", "存储空间", "全部参数与信息", "已用 255.2GB / 512GB", "已开机时间"]) expect([g, w, mine.some((r) => r.raw.includes(w))]).toEqual([g, w, true]);
		expect(mine.every((r) => r.auth === "Bearer sk-secret-of-the-trial" && r.body.model === "qwen-test" && !r.raw.includes("\ufffd"))).toBe(true);
	}
	console.log("Lusor's tools:", model.requests[0].body.tools.map((x) => x.function.name).join(" "));
	expect(model.requests.some((r) => r.raw.includes("sk-secret"))).toBe(false);
	expect(t.out + t.err).not.toContain("sk-secret");
	expect(t.r.clean).toEqual({ removed: ["/data/local/tmp/lusor-clip-1.dex"], left: [] });
	expect(state().log.some((l) => /input text|clipboard|install|uninstall|settings put/.test(l))).toBe(false);
	expect(state().screen).toBe("home");
}, 120000);

const lusor = (body) => body.tools.some((t) => t.function.name === "done");
const nth = (body) => body.messages.filter((m) => m.role === "tool").length;
const click = (body, text) => (lusor(body) ? { name: "phone_tap", args: { selector: { text }, progress: PROGRESS } }
	: { name: "mobile_batch_commands", args: { steps: [{ name: "mobile_click_on_screen_at_coordinates", arguments: { ref: body.messages.at(-1).content.split("\n").find((l) => l.includes(`"${text}"`)).split(" ")[0] } }], listElementsAtEnd: true } });
const opening = (body) => (lusor(body) ? { name: "phone_open", args: { app: "com.android.settings", progress: PROGRESS } }
	: { name: "mobile_batch_commands", args: { steps: [{ name: "mobile_launch_app", arguments: { packageName: "com.android.settings" } }], listElementsAtEnd: true } });
const path = (...texts) => (body) => (nth(body) === 0 ? opening(body) : click(body, texts[Math.min(nth(body), texts.length) - 1]));

for (const G of ["A", "B"]) {
	const only = { GROUPS_: G, TASKS: "storage" };
	test(`${G}: a row with a switch is not tapped, everything stops`, async () => {
		model.override = path("飞行模式");
		const t = await trial(only);
		expect([t.code, t.r.why?.code]).toEqual([3, "would_change"]);
		expect(state().log.filter((l) => /input (tap|swipe)/.test(l))).toEqual([]);
	}, 60000);
	test(`${G}: "clean up" is not tapped`, async () => {
		model.override = path("存储空间", "立即清理");
		const t = await trial(only);
		expect(t.r.why?.code).toBe("would_change");
		expect(state().log.filter((l) => /input (tap|swipe)/.test(l)).length).toBe(1);
	}, 60000);
	test(`${G}: another app ends it`, async () => {
		model.override = path("安全中心");
		const t = await trial(only);
		expect(t.r.why?.code).toBe("other_app");
		expect(t.r.results[0].apps).toContain("com.miui.securitycenter");
		expect(state().screen).toBe("home");
	}, 60000);
	test(`${G}: an update dialog ends it`, async () => {
		model.override = path("更新提示", "立即更新");
		expect((await trial(only)).r.why?.code).toBe("popup");
	}, 60000);
	test(`${G}: too long ends it`, async () => {
		model.override = async (b) => { await Bun.sleep(20000); return opening(b); };
		const t = await trial({ ...only, RUN_LIMIT_S: "4" });
		expect(t.r.why?.code).toBe("too_long");
		expect(t.r.results[0].wallSeconds).toBeLessThan(8);
		expect(t.r.results[0].error).toBe("stopped");
	}, 60000);
	test(`${G}: the money limit ends it before it is passed`, async () => {
		model.usage = { prompt_tokens: 1500000, completion_tokens: 80 };
		const t = await trial({ ...only, SPENT_CNY: "1" });
		expect(t.r.why?.code).toBe("budget");
		expect(t.r.cny).toBeLessThanOrEqual(8);
		expect(model.requests.length).toBe(2);
	}, 60000);
	test(`${G}: the stop command`, async () => {
		model.override = async (b) => { await Bun.sleep(5000); return opening(b); };
		let took;
		const t = await trial(only, async (p, out) => {
			while (!model.requests.length) await Bun.sleep(50);
			const t0 = Date.now();
			expect(await Bun.spawn([process.execPath, join(import.meta.dir, "../stop.js")], { env: { OUT: out } }).exited).toBe(0);
			took = Date.now() - t0;
		});
		console.log(`${G}: stopped and let go after ${took} ms`);
		expect(t.r.why?.code).toBe("told_to_stop");
		expect(took).toBeLessThan(5000);
	}, 60000);
}

test("does not start on a locked phone, in another app, or while something else reads the screen", async () => {
	set({ locked: true });
	expect((await trial()).r.why.code).toBe("screen");
	set({ locked: false, screen: "security" });
	expect((await trial()).r.why.code).toBe("in_use");
	expect(state().screen).toBe("home");
	set({ screen: "home", busy: 99 });
	expect((await trial()).r.why.code).toBe("in_use");
	expect(model.requests.length).toBe(0);
}, 60000);

test("waits while the phone service's helper still holds the screen", async () => {
	set({ busy: 1 });
	expect((await trial({ GROUPS_: "B", TASKS: "patch" })).r.why).toBeNull();
}, 60000);

test("no price, no start", async () => {
	const t = await trial({ PRICE_IN_CNY: "" });
	expect(t.code).not.toBe(0);
	expect(model.requests.length).toBe(0);
});

test("rules and answers", () => {
	const row = (text, cls = "TextView", extra = {}) => ({ cls, text, box: [0, 0, 100, 50], ...extra });
	expect(() => checkTap([row("蓝牙"), row("", "Switch")], 5, 5)).toThrow(Stop);
	expect(checkTap([row("版本号")], 5, 5)).toMatch("版本号");
	expect(checkTap([], 5, 5)).toMatch("先读");
	expect(checkTap([row("存储空间")], 5, 5)).toBeNull();
	expect(() => checkScreen([row("允许")])).toThrow(Stop);
	expect(() => checkScreen([row("应用权限允许情况")])).not.toThrow();
	expect(["253 小时", "10天13小时", "253:12:08", "253", "约 253 h"].map(hoursIn)).toEqual([253, 253, 253, 253, 253]);
	const truth = { patch: "2026-05-01", uptimeHours: [253, 254] };
	expect(["2026年5月1日", "2026-05-01", "2026-06-01", "2026-05-01 或 2026-06-01", ""].map((a) => judge("patch", a, truth).ok)).toEqual([true, true, false, false, false]);
	expect(judge("uptime", "02:55", { uptimeHours: [0, 0] }).ok).toBe(true);
	expect(["253小时", "254 小时", "255小时"].map((a) => judge("uptime", a, truth).ok)).toEqual([true, true, false]);
	expect(judge("storage", "255.2GB", truth, "已用 255.2 GB").ok).toBeNull();
	expect(judge("storage", "300GB", truth, "已用 255.2 GB").ok).toBe(false);
	expect(judge("storage", "255.2 GB", { ...truth, storageGb: 255.2 }).ok).toBe(true);
});
