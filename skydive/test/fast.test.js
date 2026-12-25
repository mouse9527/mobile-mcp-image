// ../bench/fast.js against a fake model: one that takes every picture, and one that drops those less than a second apart
"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { fast, made } = require("../bench/fast.js");
const { FakeModel } = require("./fake-model.js");

const model = new FakeModel(), dir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-"));
before(async () => Object.assign(process.env, { REALTIME_URL: await model.serve(), REALTIME_KEY: "test-key" }));
after(() => model.close());
let last = 0;
// reads the picture it was given and hits the button; "previous" is what this fake saw before, on any connection
const look = (image) => { const s = made.get(image.toString("base64")), previous = last; last = s.code; return { name: "tap", args: { number: s.code, point: [(s.box[0] + s.box[2]) >> 1, (s.box[1] + s.box[3]) >> 1], previous } }; };
const go = (name, options, model_) => { model.reset(Array(200).fill(look), { delayMs: 600, ...model_ }); return fast({ out: path.join(dir, name), repeat: 2, steps: 4, maxCny: 0.5, ...options }); };
const row = (r, part, kind) => r.summary.find((x) => x.part === part && x.kind === kind);

test("every picture is taken: faster is newer, replacing is sooner, two connections are quicker", async () => {
	const r = await go("all", {});
	console.table(r.summary);
	assert.deepEqual(r.ended, { rates: "complete", replace: "complete", two: "complete" });
	for (const [p, k] of [["rates", "4"], ["replace", "at once, 0.5 s"], ["replace", "at once, 0.25 s"], ["two", "two"], ["two", "two, told"]]) assert.equal(row(r, p, k).useful, true, `${p} ${k}`);
	assert.deepEqual([row(r, "rates", "4").newest, row(r, "rates", "4").hit, row(r, "two", "one").knows_previous], ["2/2", "2/2", "3/3"]);
	assert.equal(model.texts.length, 3, "told the step before, but not at the first step");
	assert.ok(r.cost_cny > 0 && r.cost_cny < 0.5);
	const raw = fs.readFileSync(path.join(dir, "all", "events.jsonl"), "utf8"), files = raw + fs.readFileSync(path.join(dir, "all", "result.json"), "utf8");
	assert.ok(!files.includes("test-key") && !files.includes([...made.keys()][0].slice(100, 200)), "no key, no pictures");
	for (const type of ["input_image_buffer.append", "input_audio_buffer.committed", "response.cancel", "response.done"]) assert.ok(raw.includes(`"${type}"`), type);
});

test("pictures less than a second apart are dropped: found out, and not called useful", async () => {
	const r = await go("drop", { names: ["rates", "replace"] }, { dropMs: 1000 });
	console.table(r.summary);
	for (const k of ["2", "4"]) assert.equal(row(r, "rates", k).useful, false);
	assert.ok(r.questions.filter((x) => x.kind === "4").every((x) => x.counted < x.of / 2), "most were dropped");
	const l = r.questions.filter((x) => x.kind === "at once, 0.5 s");
	assert.ok(l.every((x) => x.read === x.old), "sees the page from before");
	assert.equal(row(r, "replace", "at once, 0.5 s").useful, false);
	assert.equal(row(r, "replace", "now").newest, "2/2");
});

test("a server that refuses to cancel: noted, the rest goes on", async () => {
	const r = await go("refuse", { names: ["replace"], repeat: 1 }, { noCancel: true });
	const l = r.questions.filter((x) => x.kind !== "now");
	assert.deepEqual(l.map((x) => x.cancel_refused), Array(2).fill("error: cancel is not possible"));
	assert.equal(r.ended.replace, "complete");
	assert.equal(row(r, "replace", "now").newest, "1/1");
});

test("the limit ends it, and what is there is kept", async () => {
	const r = await go("limit", { maxCny: 0.05 });
	assert.equal(r.ended.rates, "cost limit");
	assert.equal(r.ended.two, undefined);
	assert.ok(r.cost_cny <= 0.05 && r.questions.length > 0);
	assert.ok(r.summary.every((x) => !x.useful));
});
