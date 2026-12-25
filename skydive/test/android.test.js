// Runs in the container against a real Android (an emulator in CI), reached as a phone is: ANDROID_ADDRESS, ADB_KEY.
// Only the model is fake; it finds the texts it taps in the accessibility tree. The phone has to be set to Chinese.
"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync, execFileSync } = require("node:child_process");
const { Device } = require("../devices/android.js");
const { gray, same } = require("../lib/compare.js");
const { FakeModel } = require("./fake-model.js");

const OUT = process.env.OUT_DIR, PHONE = process.env.ANDROID_ADDRESS;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const adb = (...args) => execFileSync("adb", ["-s", PHONE, ...args], { encoding: args[0] === "exec-out" ? "buffer" : "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30000, maxBuffer: 5e7 });
const keep = (name, jpeg) => { fs.mkdirSync(path.dirname(path.join(OUT, name)), { recursive: true }); fs.writeFileSync(path.join(OUT, name), jpeg); };
const link = () => { execFileSync("adb", ["connect", PHONE]); adb("wait-for-device"); };
const model = new FakeModel();
let url;
before(async () => { url = await model.serve(); });
after(() => model.close());

// [{text, x, y}] of what can be read on the screen, places in 0-1000
function texts() {
	let xml = "";
	for (let i = 0; i < 3 && !xml.includes("<hierarchy"); i++) {
		xml = adb("shell", "uiautomator dump /data/local/tmp/ui.xml 2>&1; cat /data/local/tmp/ui.xml 2>&1; rm -f /data/local/tmp/ui.xml");
		if (!xml.includes("<hierarchy")) console.log(`uiautomator: ${xml.slice(0, 300)}`);
	}
	const [, W, H] = /(\d+)x(\d+)\s*$/.exec(adb("shell", "wm", "size"));
	return [...xml.matchAll(/ text="([^"]*)".*? bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/g)].filter((m) => m[1])
		.map(([, text, a, b, c, d]) => ({ text, x: Math.round(((+a + +c) / 2 / W) * 1000), y: Math.round(((+b + +d) / 2 / H) * 1000) }));
}
// the picture from the stream against a screenshot made by the phone itself, both small: is less than 3 % different?
async function alike(jpeg, png) {
	const small = (input) => execFileSync("ffmpeg", ["-v", "error", "-i", "-", "-vf", "scale=90:200", "-pix_fmt", "gray", "-f", "rawvideo", "-"], { input });
	const a = small(jpeg), b = small(png);
	let n = 0;
	for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > 24) n++;
	return n < 0.03 * a.length;
}
const front = () => (/ResumedActivity[^\n]*? ([\w.]+\/[\w.$]+)/.exec(adb("shell", "dumpsys", "activity", "activities")) || [])[1] || "";

test("without the key nothing starts", () => {
	const { status, stderr } = spawnSync(process.execPath, [path.join(__dirname, "../server.js")], { env: { ...process.env, REALTIME_URL: url, REALTIME_KEY: "test", OUT_DIR: path.join(OUT, "nokey"), HOME: "/tmp/nokey", DEVICE: "android", ADB_KEY: "/keys/missing" }, encoding: "utf8", timeout: 10000 });
	assert.equal(status, 1);
	assert.match(stderr, /ENOENT/);
});

// volume of all streams; what the keys did, in order; is the bar on the screen?
const volumes = () => [0, 1, 2, 3, 4, 5].map((s) => Number(/volume is (\d+)/.exec(adb("shell", "cmd", "media_session", "volume", "--stream", String(s), "--get"))[1]));
const presses = () => [...adb("shell", "dumpsys", "audio").matchAll(/adjust\w*Volume\([^)]*?(ADJUST_RAISE|ADJUST_LOWER)/g)].map((m) => m[1].slice(7));
const bar = () => /VolumeDialog/.test(adb("shell", "dumpsys", "window", "visible"));

test("start: screen on, volume up, volume down; the volume is as before, also at its highest; no volume bar in the first picture", async () => {
	link();
	const top = Number(/\.\.(\d+)\]/.exec(adb("shell", "cmd", "media_session", "volume", "--stream", "3", "--get"))[1]);
	for (const [name, level] of [["middle", 7], ["highest", top]]) {
		link();
		for (let i = 0, v; (v = volumes()[3]) !== level && i < 40; i++) adb("shell", "input", "keyevent", v < level ? "KEYCODE_VOLUME_UP" : "KEYCODE_VOLUME_DOWN");
		adb("shell", "input", "keyevent", "KEYCODE_SLEEP");
		await sleep(3000);
		const before = volumes(), old = presses().length, t0 = Date.now(), d = new Device();
		assert.equal(before[3], level);
		try {
			await d.start();
			const shown = bar();
			keep(`start/${name}.jpg`, d.latestFrame().jpeg);
			const pressed = presses().slice(old), after = volumes();
			console.log(`${name}: ready after ${Date.now() - t0} ms, keys ${pressed}, volume ${before} -> ${after}, bar: ${shown}`);
			assert.deepEqual(pressed.slice(0, 2), ["RAISE", "LOWER"]);
			assert.deepEqual(after, before);
			assert.equal(shown, false);
			// the same check does see a bar, and what the model does to the volume is undone as well
			for (let i = 0; i < 3; i++) { await d.key("volume_down"); await sleep(300); }
			const t1 = Date.now();
			assert.equal(bar(), true);
			keep(`start/${name}-bar.jpg`, d.latestFrame().jpeg);
			while (bar()) await sleep(100);
			console.log(`bar gone after ${Date.now() - t1 + 300} ms`);
			assert.notDeepEqual(volumes(), before);
		} finally { await d.stop(); }
		link();
		assert.deepEqual(volumes(), before);
	}
});

test("device: connects, streams, taps; text arrives, Chinese too", async () => {
	const d = new Device();
	const t0 = Date.now();
	await d.start();
	console.log(`connected in ${Date.now() - t0} ms, picture ${d.width}x${d.height}`);
	try {
		await sleep(1000);
		assert.ok(await alike(d.latestFrame().jpeg, adb("exec-out", "screencap", "-p")), "the picture is what the phone shows");
		let home = d.latestFrame(), still = false;
		assert.ok(home.height <= 1184 && home.width < home.height && home.jpeg.length * 4 / 3 < 226000);
		// a phone that has just started is still busy drawing; after that nothing may differ, not even by the video's noise
		for (let i = 0; i < 10 && !still; i++) {
			keep(`device/1-home-${i}.jpg`, home.jpeg);
			await sleep(2000);
			const now = d.latestFrame(), a = await gray(home.jpeg), b = await gray(now.jpeg);
			console.log(`idle: ${a.reduce((n, v, k) => n + (Math.abs(v - b[k]) > 32), 0)} pixels differ, new picture: ${now.jpeg !== home.jpeg}`);
			still = same(a, b);
			home = now;
		}
		assert.ok(still, "still while nothing happens");
		let n = 0, last = null;
		const count = setInterval(() => { if (d.jpeg !== last) { n++; last = d.jpeg; } }, 5);
		await d.swipe({ x: d.width / 2, y: d.height * 0.8 }, { x: d.width / 2, y: d.height * 0.2 }, 300);
		await sleep(1000);
		clearInterval(count);
		console.log(`${n} pictures during a swipe`);
		keep("device/2-after-swipe.jpg", d.latestFrame().jpeg);
		assert.ok(n >= 5, "a stream, not single pictures");
		assert.ok(!same(await gray(home.jpeg), await gray(d.latestFrame().jpeg)), "a swipe changes the picture");

		adb("shell", "am", "start", "-W", "-a", "android.intent.action.INSERT", "-t", "vnd.android.cursor.dir/contact");
		await sleep(3000);
		keep("device/3-form.jpg", d.latestFrame().jpeg);
		const field = texts().find((e) => /^(名字|姓名|名)$/.test(e.text));
		console.log(`form: ${front()} ${JSON.stringify(texts().map((e) => e.text))}`);
		if (field) {
			await d.tap(Math.round(field.x * d.width / 1000), Math.round(field.y * d.height / 1000));
			await sleep(1500);
			await d.type("Sky 12");
			await sleep(500);
			await d.type("设置显示");
			await sleep(1500);
			keep("device/4-typed.jpg", d.latestFrame().jpeg);
		}
		console.log(`typed: ${JSON.stringify(texts().map((e) => e.text))}`);
		assert.ok(texts().some((e) => e.text === "Sky 12设置显示"));
	} finally { await d.stop(); }
});

async function service(name) {
	const out = path.join(OUT, name);
	const p = spawn(process.execPath, [path.join(__dirname, "../server.js")], { env: { ...process.env, REALTIME_URL: url, REALTIME_KEY: "test", OUT_DIR: out, PORT: "0", DEVICE: "android" }, stdio: ["ignore", "pipe", "inherit"] });
	const port = await new Promise((r) => p.stdout.on("data", (d) => { const m = /"listening":(\d+)/.exec(d); if (m) r(m[1]); }));
	const call = async (method, where, body) => (await fetch(`http://127.0.0.1:${port}${where}`, { method, body: body && JSON.stringify(body) })).json();
	const finish = async (id) => { for (;;) { const t = await call("GET", `/tasks/${id}`); if (t.status !== "running") return t; await sleep(100); } };
	return { out, call, finish, close: () => new Promise((r) => { p.on("exit", r); p.kill("SIGTERM"); }) };
}
// after a task: nothing of ours runs on the phone, and the connection is closed
function gone() {
	assert.ok(!execFileSync("adb", ["devices"], { encoding: "utf8" }).includes(PHONE), "disconnected");
	link();
	assert.doesNotMatch(adb("shell", "ps", "-A", "-o", "ARGS"), /genymobile/);
	assert.doesNotMatch(adb("shell", "ls", "/data/local/tmp"), /skydive/);
}

test("demo task: settings -> display -> back, over HTTP", async () => {
	link();
	adb("shell", "am", "force-stop", "com.android.settings");
	const swipe = (from, to) => ({ name: "swipe", args: { from: [500, from], to: [500, to] } });
	const seen = []; // what each picture given to the model showed, as far as the phone still shows it now
	let been = false;
	// a slow emulator has not always drawn the page when the picture is taken; what counts is the picture, so then look again
	const look = async (image) => {
		link();
		const list = texts(), act = front();
		keep(`android/step-${seen.length + 1}.jpg`, image);
		const now = adb("exec-out", "screencap", "-p");
		const fresh = await alike(image, now);
		const page = !fresh ? "?" : act.endsWith("/.Settings") ? "settings" : act.endsWith("/.SubSettings") && list.some((e) => e.text === "深色主题") ? "display" : "other";
		seen.push(page);
		const tapOn = (text) => { const e = list.find((x) => x.text === text); return !e || e.y > 900 ? swipe(700, 400) : e.y < 220 ? swipe(400, 600) : { name: "tap", args: { point: [e.x, e.y], target: text } }; }; // 220: below the header, things scroll under it
		if (!fresh) return { name: "tap", args: { point: [500, 5], target: "状态栏空白处" } }; // does nothing
		if (page === "display") { been = true; return { name: "key", args: { name: "back" } }; }
		if (page === "settings") return been ? { name: "done", args: { seen: "进过显示，已返回设置", answer: "无" } } : tapOn("显示");
		return tapOn("设置");
	};
	model.reset(Array(20).fill(look));
	const s = await service("android");
	try {
		const { id } = await s.call("POST", "/tasks", { goal: "打开设置，进入「显示」，再返回", max_steps: 20 });
		const t = await s.finish(id);
		console.log(JSON.stringify({ seen, ...t }, null, 1));
		console.log(model.texts.join("\n"));
		assert.equal(t.status, "done");
		assert.match(seen.join(" "), /settings.* display.* settings$/);
		assert.ok(fs.statSync(path.join(s.out, id, "screen.mp4")).size > 10000, "there is a recording");
		gone();
	} finally { await s.close(); }
});

test("stop: in the middle of a task, and the phone is left alone", async () => {
	model.reset(Array(50).fill({ name: "swipe", args: { from: [500, 800], to: [500, 300] } }));
	const s = await service("android-stop");
	try {
		const { id } = await s.call("POST", "/tasks", { goal: "一直滑" });
		while ((await s.call("GET", `/tasks/${id}`)).steps.length < 3) await sleep(100);
		const t0 = Date.now();
		const t = await s.call("POST", `/tasks/${id}/stop`);
		console.log(`stopped and disconnected in ${Date.now() - t0} ms`, JSON.stringify(t.median));
		assert.equal(t.status, "stopped");
		const { asked } = model;
		await sleep(2500);
		assert.equal(model.asked, asked);
		gone();
	} finally { await s.close(); }
});

test("start: from another page of the home screen, and from an app opened there, to the first page", async () => {
	const d = new Device(), at = (e) => ({ x: Math.round((e.x * d.width) / 1000), y: Math.round((e.y * d.height) / 1000) });
	const icon = () => texts().find((e) => e.text === "图库");
	const settings = async () => { adb("shell", "am", "start", "-W", "-a", "android.settings.SETTINGS"); await sleep(2000); };
	const home = () => /launcher/.test(front());
	try {
		await d.start();
		// a second page: carry an icon of the first one over the right edge
		const from = at(icon()), middle = { x: d.width / 2, y: d.height / 2 }, edge = { x: d.width - 3, y: d.height / 2 };
		const move = async (a, b) => { for (let i = 1; i <= 20; i++) { d.touch(2, { x: Math.round(a.x + ((b.x - a.x) * i) / 20), y: Math.round(a.y + ((b.y - a.y) * i) / 20) }); await sleep(20); } };
		d.touch(0, from);
		await sleep(1500);
		await move(from, middle);
		await move(middle, edge);
		await sleep(2500);
		await move(edge, middle);
		await sleep(800);
		d.touch(1, middle);
		await sleep(2000);
		keep("home/1-second-page.jpg", d.latestFrame().jpeg);
		assert.ok(home() && icon(), "the icon is on the page that is shown");
		await settings();
		await d.key("home");
		await sleep(2500);
		keep("home/2-home-once.jpg", d.latestFrame().jpeg);
		assert.ok(home() && icon(), "once is not enough: this is the second page again");
	} finally { await d.stop(); }
	link();
	for (const [name, before] of [["from-app", settings], ["from-page", async () => { await d.swipe({ x: d.width * 0.8, y: d.height / 2 }, { x: d.width * 0.1, y: d.height / 2 }, 300); await sleep(1500); }]]) {
		if (name === "from-page") { await d.start(); await before(); assert.ok(icon(), "on the second page"); await d.stop(); link(); } else await before();
		try {
			await d.start();
			keep(`home/3-${name}.jpg`, d.latestFrame().jpeg);
			assert.ok(home() && !icon(), `${name}: the first page`);
			assert.ok(texts().length > 0);
		} finally { await d.stop(); }
		link();
	}
});
