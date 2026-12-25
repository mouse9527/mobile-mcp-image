// ../bench against the fake model, on pictures drawn here: does it ask, count and stop as it should?
"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawn } = require("node:child_process");
const { Bench } = require("../bench/run.js");
const { FakeModel } = require("./fake-model.js");

const model = new FakeModel(), dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-"));
const tap = (y) => ({ name: "tap", args: { seen: "首页", point: [500, y], target: "入口" } }), done = (answer) => ({ name: "done", args: { seen: "一页", answer } });
before(async () => {
	Object.assign(process.env, { REALTIME_URL: await model.serve(), REALTIME_KEY: "test" });
	for (const [n, c] of [["a", "white"], ["b", "gray"]]) execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `color=${c}:s=532x1184`, "-frames:v", "1", path.join(dir, `${n}.jpg`)]);
	fs.writeFileSync(path.join(dir, "cases.json"), JSON.stringify({ runs: [{ id: "r", goal: "说出数字", turns: [
		{ pic: "a", ok: [{ do: "tap", box: [0, 300, 1000, 400] }], did: { name: "tap", point: [500, 350], target: "入口", seen: "首页" } },
		{ pic: "b", error: true, ok: [{ do: "done", answer: "255", not: "528" }] }] }] }));
	fs.writeFileSync(path.join(dir, "old-prompt.js"), `module.exports = require(${JSON.stringify(path.join(__dirname, "../lib/prompt.js"))});`);
});
after(() => model.close());
const bench = (name, maxCny = 5) => new Bench({ data: dir, out: path.join(dir, name), repeat: 2, maxCny });

test("all right: passes; a session per task, or one per step with notes", async () => {
	const b = bench("right");
	model.reset([tap(350), done("255 GB"), tap(350), done("255 GB")]);
	const s = await b.group("new");
	assert.deepEqual([s.pass, s.asked, s.right, s.error_pictures_right, s.only_words, model.sessions], [true, 4, 4, "2/2", 0, 2]);
	assert.match(model.texts[1], /^上一步已执行。/);
	model.reset([tap(350), done("255 GB"), tap(350), done("255 GB")]);
	assert.equal((await b.group("fresh")).pass, true);
	assert.equal(model.sessions, 4);
	assert.match(model.prompts[1], /1\. 看到：首页；点了「入口」/);
});

test("wrong place, wrong answer, only words: counted, told what was done instead, and it does not pass", async () => {
	model.reset([tap(900), done("255 / 528"), { text: "点击入口" }, done("255")]);
	const s = await bench("wrong").group("old");
	assert.deepEqual([s.pass, s.asked, s.right, s.error_pictures_right, s.only_words], [false, 4, 1, "1/2", 1]);
	assert.match(model.texts[1], /你的上一步没有采用，实际点了「入口」，已执行。/);
});

test("the cost limit ends it, and what is not complete does not pass", async () => {
	model.reset(Array(20).fill(done("255")), { usage: { input_tokens: 100000, output_tokens: 10, input_tokens_details: {}, output_tokens_details: { text_tokens: 10 } } });
	const s = await bench("cost", 0.6).group("new");
	assert.deepEqual([s.ended, s.pass], ["cost limit", false]);
	assert.ok(s.asked < 4 && s.cost_cny <= 0.6, JSON.stringify(s));
});

test("probes: results sent back for 12 steps; several pictures, one question", async () => {
	const out = path.join(dir, "probe"), report = { name: "report", args: { number: 1 } };
	model.reset([...Array(12).fill([report, { text: "好" }]).flat(), ...Array(6).fill(report)]);
	const p = spawn(process.execPath, [path.join(__dirname, "../bench/probe.js"), "--out", out, "order", "frames"], { stdio: "inherit" });
	assert.equal(await new Promise((r) => p.on("exit", r)), 0);
	const order = JSON.parse(fs.readFileSync(path.join(out, "probe-order.json"))), frames = JSON.parse(fs.readFileSync(path.join(out, "probe-frames.json")));
	assert.deepEqual([order.steps, order.stopped, order.out[0].after_result, frames.of], [12, null, "好", 6]);
	assert.equal(fs.readFileSync(path.join(out, "ledger.jsonl"), "utf8").trim().split("\n").length, 2 * 30, "every question booked and settled");
});
