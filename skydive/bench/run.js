#!/usr/bin/env node
// Which writing, or which model, decides better? Recorded pictures, no device. Every question is one step of a recorded task: the
// goal, what was done before, a picture; the answers that count as right are written down before (cases.json).
//
//   node bench/run.js --data DIR --out DIR [--groups old,new,fresh] [--repeat 3]
//     old    the writing in DIR/old-prompt.js, one session per task, as it ran on the phone
//     new    ../lib/prompt.js, one session per task
//     fresh  ../lib/prompt.js, a new session for every step, what happened before only as notes
//     chat   ../lib/prompt.js with another model over /v1/chat/completions (CHAT_URL, CHAT_KEY, CHAT_MODEL)
//   REALTIME_URL, REALTIME_KEY, REALTIME_MODEL as for server.js; MAX_CNY (5): over everything that writes to OUT/ledger.jsonl
//
// The pictures are recordings: whatever the model answers, the next one shows what was done then, and it is told so.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { parseArgs } = require("node:util");
const { RealtimeSession } = require("../lib/model.js");
const { Budget } = require("../lib/budget.js");

const KEYS = ["back", "home", "enter", "backspace", "volume_up"]; // as on the phone
const GAP_MS = 1100;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
class Spent extends Error {}

const inside = ([x, y], [x0, y0, x1, y1]) => x >= x0 && x <= x1 && y >= y0 && y <= y1;
const result = (a) => (a.summary === undefined ? a.answer || a.seen || "" : a.summary);
const right = (a, rules) => Boolean(a) && rules.some((r) => {
	if (r.do !== a.name) return false;
	if (r.do === "tap") return inside(a.point, r.box);
	if (r.do === "swipe") return a.from[1] - a.to[1] > Math.max(50, Math.abs(a.from[0] - a.to[0])); // only "up" is used
	if (r.do === "type") return new RegExp(r.text).test(a.text);
	return new RegExp(r.answer).test(result(a)) && !(r.not && new RegExp(r.not).test(result(a)));
});
const median = (l) => [...l].sort((a, b) => a - b)[Math.floor(l.length / 2)];

// what was done in the recording, in words that both writings use
const words = (d) => ({ tap: () => `点了「${d.target}」`, swipe: () => `从 (${d.from}) 滑到 (${d.to})`, type: () => `输入了「${d.text}」` }[d.name]());

class Bench {
	constructor({ data, out, repeat, maxCny }) {
		Object.assign(this, { data, out, repeat });
		this.runs = JSON.parse(fs.readFileSync(path.join(data, "cases.json"), "utf8")).runs;
		fs.mkdirSync(out, { recursive: true });
		this.budget = new Budget({ file: path.join(out, "ledger.jsonl"), maxCny });
		this.prompts = { new: require("../lib/prompt.js") };
		const old = path.join(data, "old-prompt.js");
		if (fs.existsSync(old)) this.prompts.old = require(path.resolve(old));
	}

	pic(name) { return fs.readFileSync(path.join(this.data, `${name}.jpg`)).toString("base64"); }

	async open(P, goal, progress) {
		const { REALTIME_URL: url, REALTIME_KEY: key, REALTIME_MODEL: model = "qwen3.8-omni-flash-realtime" } = process.env;
		const s = new RealtimeSession({ url, key, model, timeoutMs: 20000, instructions: P.instructions(goal, progress), tools: P.tools(KEYS) });
		await s.open();
		return s;
	}

	pay(most) {
		const paid = this.budget.reserve(most);
		if (!paid) throw new Spent("cost limit");
		return (usage) => { if (!this.budget.settle(paid, usage)) throw new Error("unusable token counts"); };
	}

	async askSession(s, text, pic) {
		await sleep(s.lastFrame + GAP_MS - Date.now());
		const settle = this.pay(s.most(text)), t = performance.now();
		const r = await s.ask(text, pic);
		settle(r.usage);
		return { ...r, ms: performance.now() - t };
	}

	async askChat(P, goal, progress, text, pic) {
		const { CHAT_URL, CHAT_KEY, CHAT_MODEL } = process.env, max_tokens = 512;
		const system = P.instructions(goal, progress), tools = P.tools(KEYS).map(({ type, ...f }) => ({ type, function: f }));
		const settle = this.pay({ input: 4000 + Buffer.byteLength(system + JSON.stringify(tools) + text), output: max_tokens }), t = performance.now();
		const res = await fetch(`${CHAT_URL}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${CHAT_KEY}` }, signal: AbortSignal.timeout(30000),
			body: JSON.stringify({ model: CHAT_MODEL, max_tokens, enable_thinking: false, tools, messages: [{ role: "system", content: system },
				{ role: "user", content: [{ type: "image_url", image_url: { url: `data:image/jpeg;base64,${pic}` } }, { type: "text", text }] }] }) });
		if (!res.ok) throw new Error(`chat: ${res.status} ${(await res.text()).slice(0, 200)}`);
		const b = await res.json(), m = b.choices[0].message;
		// at the price of the realtime model, which is higher
		settle({ input_tokens: b.usage.prompt_tokens, output_tokens: b.usage.completion_tokens, output_tokens_details: { text_tokens: b.usage.completion_tokens } });
		return { calls: (m.tool_calls || []).map((c) => ({ name: c.function.name, raw: c.function.arguments })), text: m.content || "", ms: performance.now() - t };
	}

	// one recorded task, all its steps
	async task(group, run, round, write) {
		const P = this.prompts[group === "old" ? "old" : "new"], ask = "新画面见最新截图，请做下一步。";
		const notes = [];
		let session = null, last = null, agreed = false, still = 0;
		try {
			for (const [i, turn] of run.turns.entries()) {
				const q = { group, round, run: run.id, pic: turn.pic, error: Boolean(turn.error) };
				let text = ask;
				if (last) {
					still = last.unchanged ? still + 1 : 0;
					const tail = still ? "，画面没有变化。" : "，已执行。";
					// told as it would be in a real run if it had chosen the same; otherwise what was done instead
					text = `${group === "new" || group === "old" ? (agreed ? P.effect(last.did, still) : `你的上一步没有采用，实际${words(last.did)}${tail}`) : ""}${ask}`;
				}
				const t = performance.now(), pic = this.pic(turn.pic);
				let r;
				if (group === "chat") r = await this.askChat(P, run.goal, notes.join("\n"), text, pic);
				else {
					if (group === "fresh" && session) { session.close(); session = null; }
					if (!session) { session = await this.open(P, run.goal, group === "fresh" ? notes.join("\n") : ""); q.connect_ms = Math.round(performance.now() - t); }
					r = await this.askSession(session, text, pic);
				}
				const { action, why } = P.parseCall(r.calls, KEYS);
				Object.assign(q, { ms: Math.round(r.ms + (q.connect_ms || 0)), action, why, said: r.calls.length ? undefined : r.text.slice(0, 200), only_words: !r.calls.length });
				if (turn.ok) write({ ...q, right: right(action, turn.ok), wanted: turn.ok.map((o) => o.name || o.answer || o.text) });
				if (!turn.did) break;
				last = turn;
				agreed = Boolean(action) && action.name === turn.did.name && (turn.did.name !== "tap" || (Math.abs(action.point[0] - turn.did.point[0]) < 500 && Math.abs(action.point[1] - turn.did.point[1]) < 30));
				notes.push(this.prompts.new.note(i + 1, turn.did) + (turn.unchanged ? "（画面没有变化）" : ""));
			}
		} finally { if (session) session.close(); }
	}

	async group(group) {
		const file = path.join(this.out, `${group}.jsonl`), all = [], before = this.budget.total();
		fs.writeFileSync(file, "");
		const write = (q) => { all.push(q); fs.appendFileSync(file, JSON.stringify(q) + "\n"); console.log(`${group} ${q.round} ${q.run} ${q.pic} ${q.right ? "right" : "WRONG"} ${q.ms} ms ${JSON.stringify(q.action || q.said || q.why)}`); };
		let ended = "complete";
		try {
			for (let round = 1; round <= this.repeat; round++) for (const run of this.runs) await this.task(group, run, round, write);
		} catch (e) { ended = e.message; }
		const n = all.length, errors = all.filter((q) => q.error), expected = this.repeat * this.runs.flatMap((r) => r.turns).filter((t) => t.ok).length;
		const s = { group, ended, asked: n, of: expected, right: all.filter((q) => q.right).length, error_pictures_right: `${errors.filter((q) => q.right).length}/${errors.length}`,
			only_words: all.filter((q) => q.only_words).length, median_ms: median(all.map((q) => q.ms)), cost_cny: Number((this.budget.total() - before).toFixed(4)) };
		// the bar, set before the first run
		s.pass = n === expected && s.right / n >= 0.9 && errors.every((q) => q.right) && s.only_words === 0 && s.median_ms <= 2000;
		return s;
	}
}

async function main() {
	const { values: v } = parseArgs({ options: { data: { type: "string" }, out: { type: "string" }, groups: { type: "string", default: "old,new,fresh" }, repeat: { type: "string", default: "3" } } });
	const b = new Bench({ data: v.data, out: v.out, repeat: Number(v.repeat), maxCny: Number(process.env.MAX_CNY || 5) });
	const all = [];
	for (const g of v.groups.split(",")) { all.push(await b.group(g)); console.log(JSON.stringify(all.at(-1))); }
	fs.writeFileSync(path.join(v.out, "summary.json"), JSON.stringify(all, null, 1) + "\n");
	console.table(all);
}

module.exports = { Bench, right };
if (require.main === module) main().then(() => process.exit(0), (e) => { console.error(e.message); process.exit(1); });
