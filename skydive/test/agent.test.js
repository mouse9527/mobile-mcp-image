// The loop alone, on a device that exists only here: a white picture with a black square that a tap makes slide to another
// place, the way a phone opens a page, while a small icon in the corner goes on rolling for a while. Only the model is fake otherwise.
"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const compare = require("../lib/compare.js"), decode = compare.gray;
let slow = 0; // ms that decoding takes longer, as on a busy machine
compare.gray = async (jpeg) => { const g = await decode(jpeg); if (slow) await new Promise((r) => setTimeout(r, slow)); return g; };
const { Agent } = require("../lib/agent.js");
const { Budget } = require("../lib/budget.js");
const { gray } = require("../lib/compare.js");
const { FakeModel } = require("./fake-model.js");

const W = 540, H = 1200, STEPS = 12;
const draw = (x, icon = 0) => execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `color=white:s=${W}x${H},drawbox=x=${x}:y=100:w=60:h=60:c=black:t=fill,drawbox=x=90:y=${20 + icon}:w=15:h=15:c=black:t=fill`, "-frames:v", "1", "-c:v", "mjpeg", "-f", "image2pipe", "-"]);
const slide = Array.from({ length: STEPS + 1 }, (_, i) => draw(400 - 30 * i)); // from x = 400 to 40
const rolling = [2, 4, 6, 8].map((y) => draw(40, y));
const model = new FakeModel();
let url;
before(async () => { url = await model.serve(); });
after(() => model.close());

// a tap on the left half starts the slide after 0.4 s, and it takes 0.9 s: measured on a real phone. Elsewhere nothing happens
class Phone {
	constructor({ restless = false } = {}) { Object.assign(this, { keys: ["back"], t0: null, taps: [], restless }); }
	latestFrame() {
		const p = this.t0 === null ? 0 : Math.min(1, Math.max(0, (Date.now() - this.t0 - 400) / 900));
		const i = this.restless ? Math.floor(Date.now() / 100) % STEPS : Math.round(p * STEPS);
		const over = this.t0 === null ? 0 : Date.now() - this.t0 - 1300; // the icon rolls for 0.4 s after the slide
		if (!this.restless && over > 0 && over < 400) return { jpeg: rolling[Math.floor(over / 100)], width: W, height: H, at: Date.now() };
		return { jpeg: slide[i], width: W, height: H, at: Date.now() };
	}
	async tap(x) { this.taps.push(x); if (x < W / 2 && this.t0 === null) this.t0 = Date.now(); }
}
async function run(script, { phone = new Phone(), delayMs = 300, ...options } = {}) {
	const pictures = [], steps = [];
	model.reset(script.map((a) => (image) => { pictures.push(image); return a; }), { delayMs });
	const budget = new Budget({ file: path.join(fs.mkdtempSync(path.join(os.tmpdir(), "agent-")), "ledger.jsonl"), maxCny: 5 });
	const end = await new Agent({ device: phone, model: { url, key: "test", model: "fake" }, budget, goal: "把方块移到左边", maxSteps: 20, maxMs: 60000, onStep: (r) => steps.push(r), ...options }).run();
	console.log(JSON.stringify({ end, texts: model.texts, steps }));
	return { end, pictures, steps, phone, cost: budget.total() };
}
const hit = { name: "tap", args: { point: [200, 100], target: "方块" } }, miss = { name: "tap", args: { seen: "一个方块", point: [800, 100], target: "空白处" } };
const done = { name: "done", args: { seen: "方块在左边", answer: "无" } };

test("the model gets the picture after a slide, not one out of the middle; a tap that hits nothing is reported", async () => {
	const { end, pictures, steps } = await run([hit, miss, miss, done, done]);
	assert.equal(end.status, "done");
	assert.ok(pictures[0].equals(slide[0]));
	assert.ok([slide[STEPS], ...rolling].some((p) => pictures[1].equals(p)), "the page is at rest");
	assert.match(model.texts[1], /^上一步已执行。/);
	assert.match(model.texts[2], /^上一步点了「空白处」 \(800,100\)，画面没有变化。/);
	assert.match(model.texts[3], /已经连续 2 次/);
	assert.deepEqual(steps.map((r) => r.unchanged), [undefined, undefined, 1, 2, undefined]);
	assert.ok(steps[1].wait_ms + steps[1].frame_ms < 1700, `the slide ends after 1.3 s, 0.2 s later it is clear: ${steps[1].wait_ms + steps[1].frame_ms} ms`);
	assert.ok(steps[2].total_ms < 1400, `nothing moves, no longer wait: ${steps[2].total_ms} ms`);
});

test("a screen that never rests does not stop the loop", async () => {
	const { end, steps } = await run([miss, done, done], { phone: new Phone({ restless: true }) });
	assert.equal(end.status, "done");
	assert.ok(steps[1].total_ms < 5000, `${steps[1].total_ms} ms`);
});

test("done too early: asked again in a new session, and it goes on", async () => {
	const { end, steps, phone } = await run([miss, done, hit, done, done]);
	assert.deepEqual([end.status, steps.length, model.asked, phone.taps.length], ["done", 5, 5, 2]);
	assert.match(model.texts[2], /报告任务已完成，结果是「方块在左边」。请核对/);
	assert.doesNotMatch(model.texts[3], /核对/);
	assert.match(model.texts[4], /报告任务已完成，结果是「方块在左边」。请核对/);
	assert.equal(model.sessions, 3);
});

test("really done: one more question, then it ends", async () => {
	const { end, steps } = await run([hit, done, done]);
	assert.deepEqual([end.status, end.reason, steps.length, model.asked], ["done", "方块在左边", 3, 3]);
});

test("what was read is in the result; a wrong reading does not get through", async () => {
	const say = (answer, seen = "一页内容") => ({ name: "done", args: { seen, answer } });
	const plain = await run([hit, say("最高 9℃，最低 -3℃", "天气页，明天 -3° / 9°")]);
	assert.deepEqual([plain.end.status, plain.end.reason, model.asked], ["done", "最高 9℃，最低 -3℃", 2], "written on the picture: no second question");
	const right = await run([hit, say("明天 3~9℃"), say("明天最高 9℃，最低 3℃")]);
	assert.deepEqual([right.end.status, right.end.reason, model.asked], ["done", "明天最高 9℃，最低 3℃", 3]);
	assert.equal(right.steps.at(-1).action.answer, right.end.reason);
	assert.match(model.texts[2], /结果是「明天 3~9℃」。请核对/);
	const wrong = await run([hit, say("已用 218 GB"), say("已用 128 GB"), say("已用 128 GB")]);
	assert.deepEqual([wrong.end.status, wrong.end.reason, model.asked], ["done", "已用 128 GB", 4]);
	const never = await run([hit, say("1"), say("2"), say("3"), say("4"), say("5")]);
	assert.deepEqual([never.end.status, model.asked], ["gave_up", 5]);
});

test("an answer without an action is kept in the record", async () => {
	const { end, steps } = await run([{ text: "已经好了" }, done, done]);
	assert.equal(end.status, "done");
	assert.deepEqual([steps[0].invalid, steps[0].said], ["没有调用工具", "已经好了"]);
});

// a slow machine: decoding takes longer than STEADY_MS, and meanwhile the page moves on
test("a page that is still moving is not taken for one at rest, however long decoding takes", async () => {
	const child = require("node:child_process"), { spawn } = child, busy = [];
	for (let i = 0; i < 2 * os.cpus().length; i++) busy.push(spawn(process.execPath, ["-e", "for (;;);"]));
	try {
		const { pictures, steps } = await run([hit, done, done]);
		assert.ok([slide[STEPS], ...rolling].some((p) => pictures[1].equals(p)), `at rest, ${JSON.stringify(steps[1])}`);
	} finally { for (const p of busy) p.kill("SIGKILL"); }
});

test("a screen that answers late is waited for before it is called unchanged", async () => {
	class Late extends Phone { async tap(x) { await super.tap(x); if (this.t0 !== null) this.t0 += 300; } } // begins to move after 0.7 s
	const { pictures } = await run([hit, done, done], { phone: new Late() });
	assert.match(model.texts[1], /^上一步已执行。/);
	assert.ok([slide[STEPS], ...rolling].some((p) => pictures[1].equals(p)));
});

// What went wrong on a real phone: decoding took longer than usual, the page came late, and the picture from before the tap was sent
// as "nothing has changed", 0.9 s having passed by the time it was decoded. The model tapped the same place again, on the new page.
// The stream repeats a picture that stays the same as new data, and the model takes a second to answer, both as there
class Slow extends Phone {
	constructor(start) { super(); this.start = start; }
	async tap(x) { await super.tap(x); if (this.t0 !== null && this.start) { this.t0 += this.start - 400; this.start = 0; } }
	latestFrame() {
		const f = super.latestFrame(), n = Math.floor(Date.now() / 100);
		if (this.n !== n || !this.last.equals(f.jpeg)) Object.assign(this, { n, last: Buffer.from(f.jpeg) });
		return { ...f, jpeg: this.last };
	}
}
for (const start of [750, 1150]) {
	test(`slow decoding, and the page comes after ${start} ms: the picture from before the tap is not sent as unchanged`, async () => {
		slow = 320;
		try {
			const { pictures, steps, phone } = await run([hit, done, done], { phone: new Slow(start), delayMs: 1000 });
			assert.ok(!pictures[1].equals(slide[0]), `not the old picture, ${JSON.stringify(steps[1])}`);
			assert.ok([slide[STEPS], ...rolling].some((p) => pictures[1].equals(p)), "the new page, at rest");
			assert.match(model.texts[1], /^上一步已执行。/);
			assert.equal(phone.taps.length, 1);
		} finally { slow = 0; }
	});
}

test("slow decoding, and really nothing changes: it is said, and not waited for without end", async () => {
	slow = 320;
	try {
		for (const phone of [new Phone(), new Slow(0)]) {
			const { steps } = await run([miss, done, done], { phone, delayMs: 1000 });
			assert.match(model.texts[1], /画面没有变化。/);
			const waited = steps[1].wait_ms + steps[1].frame_ms;
			assert.ok(waited >= 850 && waited < 2600, `${waited} ms`);
		}
	} finally { slow = 0; }
});

test("only words: said more plainly, then a new session, and it goes on from there", async () => {
	const words = { text: "点击“方块”。" };
	const { end, steps, phone } = await run([miss, words, words, hit, done, done]);
	assert.deepEqual([end.status, steps.length, phone.taps.length, model.asked], ["done", 6, 2, 6]);
	assert.match(model.texts[2], /只说「点击“方块”。」没有任何效果。现在看最新画面，直接调用工具/);
	assert.match(model.texts[3], /^新画面/, "a fresh start");
	assert.equal(model.sessions, 3, "the second is for the question after two answers in words, the third checks done");
	assert.match(model.prompts[1], /已经做过的[^]*1\. 看到：一个方块；点了「空白处」/, "the new session knows what was seen and done");
});

test("only words, always: it ends, says so, and every question is paid for", async () => {
	const { end, steps, phone, cost } = await run(Array(10).fill({ text: "点击“方块”。" }));
	assert.deepEqual([end.status, steps.length, model.asked, model.sessions, phone.taps.length], ["gave_up", 4, 4, 3, 0]);
	assert.deepEqual(model.texts.map((x) => /直接调用工具/.test(x)), [false, true, false, true]);
	assert.match(end.reason, /连续 4 次没有给出能执行的动作（没有调用工具），最后说的是「点击“方块”。」/);
	const one = (1000 * 1.5 + 7 * 4.5 + 30 * 4.5) / 1e6; // the usage the fake model reports, at the list price
	assert.ok(Math.abs(cost - 4 * one) < 1e-6, `CNY ${cost}`);
});

test("time to decode a picture", async () => {
	const times = [];
	for (let i = 0; i < 8; i++) {
		const t = performance.now();
		await gray(slide[i]);
		times.push(Math.round(performance.now() - t));
		await new Promise((r) => setTimeout(r, 400));
	}
	console.log(`decode: ${times} ms; the first ones may include starting ffmpeg`);
});
