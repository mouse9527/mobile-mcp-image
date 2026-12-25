// Runs inside the container, on the real virtual desktop; only the model is fake. Pictures and recordings go to OUT_DIR.
"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");
const { Device } = require("../devices/x11.js");
const { FakeModel } = require("./fake-model.js");

const OUT = process.env.OUT_DIR, W = 720, H = 1184;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const model = new FakeModel();
let url;
before(async () => { url = await model.serve(); });
after(() => model.close());

const keep = (name, jpeg) => { fs.mkdirSync(path.dirname(path.join(OUT, name)), { recursive: true }); fs.writeFileSync(path.join(OUT, name), jpeg); };
const gray = (jpeg) => execFileSync("ffmpeg", ["-v", "error", "-i", "-", "-vf", "scale=180:296", "-pix_fmt", "gray", "-f", "rawvideo", "-"], { input: jpeg });
// share of the picture that differs
function changed(a, b) {
	const x = gray(a), y = gray(b);
	let n = 0;
	for (let i = 0; i < x.length; i++) if (Math.abs(x[i] - y[i]) > 16) n++;
	return n / x.length;
}
// of the window in front; "" when there is none
const title = () => { try { return execFileSync("xdotool", ["getactivewindow", "getwindowname"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return ""; } };
const tap = ([x, y], target) => ({ name: "tap", args: { point: [Math.round((x / W) * 1000), Math.round((y / H) * 1000)], target } });

// the places the demo taps, in pixels
const MENU = [40, 13], SETTINGS = [40, 170], MANAGER = [220, 170], APPEARANCE = [302, 493], ALL = [503, 823];

test("device: a running stream of pictures; a tap changes the next one; text arrives; a swipe scrolls", async () => {
	const d = new Device();
	d.start();
	let term;
	const next = async (since = Date.now()) => { while (!d.latestFrame() || d.latestFrame().at < since) await sleep(20); return d.latestFrame(); };
	try {
		const seen = new Set();
		await next();
		for (const end = Date.now() + 5000; Date.now() < end; await sleep(50)) seen.add(d.latestFrame().at);
		assert.ok(seen.size >= 8, `${seen.size} pictures in 5 s`);

		const first = await next();
		const same = await next();
		keep("device/1-before.jpg", first.jpeg);
		assert.ok(changed(first.jpeg, same.jpeg) < 0.002, "still without a tap");
		await d.tap(...MENU);
		const opened = await next(Date.now() + 700);
		keep("device/2-after-tap.jpg", opened.jpeg);
		assert.ok(changed(first.jpeg, opened.jpeg) > 0.01, `a tap changes the picture: ${changed(first.jpeg, opened.jpeg)}`);
		await d.key("escape");

		const typed = path.join(OUT, "device/typed.txt"), text = "Skydive 设置 外观 123";
		term = spawn("xterm", ["-u8", "-fa", "WenQuanYi Zen Hei Mono", "-e", "sh", "-c", `find /usr/share | head -500; read -r l; printf %s "$l" > ${typed}`]);
		await sleep(2000);
		await d.type(text);
		const bottom = await next(Date.now() + 700);
		keep("device/3-typed.jpg", bottom.jpeg);
		await d.swipe({ x: 300, y: 150 }, { x: 300, y: 350 }, 300);
		const up = await next(Date.now() + 700);
		keep("device/4-after-swipe.jpg", up.jpeg);
		assert.ok(changed(bottom.jpeg, up.jpeg) > 0.005, `a swipe scrolls: ${changed(bottom.jpeg, up.jpeg)}`);
		await d.key("enter");
		await sleep(500);
		assert.equal(fs.readFileSync(typed, "utf8"), text);
	} finally { d.stop(); if (term) term.kill(); }
});

// starts the service as its own process
async function service(name, env = {}) {
	const out = path.join(OUT, name);
	const p = spawn(process.execPath, [path.join(__dirname, "../server.js")], { env: { ...process.env, REALTIME_URL: url, REALTIME_KEY: "test", OUT_DIR: out, PORT: "0", ...env }, stdio: ["ignore", "pipe", "inherit"] });
	const port = await new Promise((r) => p.stdout.on("data", (d) => { const m = /"listening":(\d+)/.exec(d); if (m) r(m[1]); }));
	const call = async (method, where, body) => {
		const res = await fetch(`http://127.0.0.1:${port}${where}`, { method, body: body && JSON.stringify(body) });
		return { code: res.status, ...(await res.json()) };
	};
	const finish = async (id) => { for (;;) { const t = await call("GET", `/tasks/${id}`); if (t.status !== "running") return t; await sleep(100); } };
	return { out, call, finish, close: () => new Promise((r) => { p.on("exit", r); p.kill("SIGTERM"); }) };
}
const seconds = (file) => Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], { encoding: "utf8" }));

test("demo task: settings manager -> appearance -> all settings, over HTTP", async () => {
	const titles = [];
	const see = (answer) => (image) => { titles.push(title()); keep(`demo/step-${titles.length}.jpg`, image); return answer; };
	// about as slow as the real model was measured
	model.reset([see(tap(MENU, "应用程序菜单")), see(tap(SETTINGS, "设置")), see(tap(MANAGER, "设置管理器")), see(tap(APPEARANCE, "外观")),
		see(tap(ALL, "全部设置")), ...Array(2).fill(see({ name: "done", args: { seen: "打开过外观，已回到全部设置", answer: "无" } }))], { delayMs: 1100 });
	const s = await service("demo");
	try {
		const { code, id } = await s.call("POST", "/tasks", { goal: "打开设置管理器，进入「外观」，再回到全部设置" });
		assert.equal(code, 201);
		assert.equal((await s.call("POST", "/tasks", { goal: "另一个" })).code, 409);
		await sleep(4000);
		const half = await s.call("GET", `/tasks/${id}`);
		assert.equal(half.status, "running");
		assert.ok(half.steps.length > 0, "progress can be read while it runs");
		const t = await s.finish(id);
		console.log(JSON.stringify({ titles, ...t }, null, 1));
		assert.equal(t.status, "done");
		assert.equal(t.steps.length, 7); // the last one checks "done"
		for (const r of t.steps.slice(0, 5)) for (const k of ["wait_ms", "frame_ms", "compare_ms", "model_ms", "act_ms", "total_ms"]) assert.ok(Number.isFinite(r[k]), `${k} in step ${r.step}`);
		assert.ok(seconds(path.join(s.out, id, "screen.mp4")) > 5, "there is a recording");
		assert.match(titles[3], /设置/);
		assert.match(titles[4], /外观/);
		assert.equal(titles[5], titles[3]);
		assert.ok(model.texts.every((x) => !x.includes("没有变化")), model.texts.join("\n"));
	} finally { await s.close(); }
});

test("the model is told when an action changed nothing, and only then", async () => {
	const blank = tap([360, 1000], "空白处");
	// the first tap may take the focus away from the window of the test before, which is a change
	model.reset([blank, blank, blank, tap(MENU, "应用程序菜单"), { name: "key", args: { name: "escape" } }, ...Array(2).fill({ name: "done", args: { seen: "", answer: "无" } })]);
	const s = await service("unchanged");
	try {
		const t = await s.finish((await s.call("POST", "/tasks", { goal: "点空白处，再打开菜单" })).id);
		console.log(model.texts.join("\n"));
		assert.equal(t.status, "done");
		const [first, , once, twice, menu, closed] = model.texts;
		assert.doesNotMatch(first, /上一步/);
		assert.match(once, /上一步点了「空白处」 \(500,845\)，画面没有变化。/);
		assert.match(twice, /画面没有变化。已经连续 [23] 次操作后画面没有变化。/);
		for (const x of [menu, closed]) assert.doesNotMatch(x, /没有变化/);
		assert.equal(t.steps[3].unchanged, t.steps[2].unchanged + 1);
	} finally { await s.close(); }
});

test("every icon of the bottom bar and the desktop does something", async () => {
	const d = new Device();
	d.start();
	const next = async (wait) => { const since = Date.now() + wait; while (!d.latestFrame() || d.latestFrame().at < since) await sleep(20); return gray(d.latestFrame().jpeg); };
	// not those of the panel (tooltips, menus): it does not survive that they are closed from outside
	const windows = () => execFileSync("xdotool", ["search", "--onlyvisible", "--name", "."], { encoding: "utf8" }).split("\n").filter((w) => {
		try { return w && execFileSync("xdotool", ["getwindowname", w], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() !== "xfce4-panel"; } catch { return false; }
	});
	try {
		const old = windows();
		// "show desktop" comes last: it hides the windows. It opens none, and the folder only a menu
		for (const [name, x, y] of [["terminal", 288, 1160], ["files", 336, 1160], ["browser", 384, 1160], ["finder", 432, 1160], ["folder", 488, 1160], ["home", 61, 68], ["disk", 61, 170], ["desktop", 232, 1160]]) {
			execFileSync("xdotool", ["mousemove", x, y].map(String)); // so that highlight and tooltip are there before
			const a = await next(1000);
			await d.tap(x, y);
			const b = await next(2000);
			keep(`icons/${name}.jpg`, d.latestFrame().jpeg);
			let n = 0;
			for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > 16) n++;
			console.log(`${name}: ${(100 * n / a.length).toFixed(1)} % of the picture changed`);
			const opened = windows().filter((w) => !old.includes(w));
			assert.ok(n / a.length > 0.01 && (opened.length > 0 || name === "desktop" || name === "folder"), `${name}: ${n} pixels, ${opened.length} windows`);
			await d.key("escape");
			for (const w of windows().filter((v) => !old.includes(v))) try { execFileSync("xdotool", ["windowclose", w], { stdio: "ignore" }); } catch { /* gone */ }
			await sleep(500);
		}
	} finally { d.stop(); }
});

test("stop: ends a running task at once, nothing is asked or done afterwards; a broken connection does not end it", async () => {
	model.reset([{ drop: true }, ...Array(50).fill(tap([360, 900], "空白处"))]);
	const s = await service("stop");
	try {
		const { id } = await s.call("POST", "/tasks", { goal: "一直点" });
		await sleep(7000);
		const t0 = Date.now();
		const t = await s.call("POST", `/tasks/${id}/stop`);
		assert.ok(Date.now() - t0 < 2000, `${Date.now() - t0} ms`);
		assert.equal(t.status, "stopped");
		assert.equal(model.sessions, 2, "reconnected");
		assert.ok(t.steps.filter((r) => r.act_ms !== undefined).length >= 2);
		const { asked } = model;
		await sleep(2500);
		assert.equal(model.asked, asked);
		assert.equal((await s.call("GET", `/tasks/${id}`)).steps.length, t.steps.length);
	} finally { await s.close(); }
});

test("limits: steps per task; cost over all tasks", async () => {
	const usage = { input_tokens: 60000, output_tokens: 30, input_tokens_details: {}, output_tokens_details: { text_tokens: 30 } }; // CNY 0.09
	model.reset(Array(50).fill({ name: "key", args: { name: "escape" } }), { usage });
	const s = await service("limits", { MAX_CNY: "1" });
	try {
		let t, tasks = 0, cost = 0;
		do {
			t = await s.finish((await s.call("POST", "/tasks", { goal: "按键", max_steps: 2 })).id);
			tasks++;
			cost += t.cost_cny;
			assert.equal(t.status, "stopped");
			assert.ok(t.steps.length <= 2);
		} while (t.reason === "step limit" && tasks < 20);
		assert.equal(t.reason, "cost limit");
		assert.ok(tasks > 1 && cost > 0 && cost <= 1, `${tasks} tasks, CNY ${cost}`);
	} finally { await s.close(); }
});

test("handshake.js", async () => {
	model.reset([]);
	const p = spawn(process.execPath, [path.join(__dirname, "../handshake.js")], { env: { ...process.env, REALTIME_URL: url, REALTIME_KEY: "test" }, stdio: "inherit" });
	assert.equal(await new Promise((r) => p.on("exit", r)), 0);
	assert.deepEqual([model.sessions, model.asked], [1, 0]);
});
