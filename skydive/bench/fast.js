#!/usr/bin/env node
// Pictures faster than one a second: does the realtime model see newer ones, and does it still hit what it aims at?
// The pictures are made here: a number that belongs to one moment, and a blue button that is somewhere else on every one.
//
//   node bench/fast.js --out DIR [rates|replace|two ...]        all three if none is named; about 4 minutes, about CNY 0.35
//     rates    one connection, every picture committed by itself, 1, 2 or 4 a second; asked at a moment that fits no picture.
//              Which one does it see, how old is that, how many arrived?
//     replace  the page changes 0.25 or 0.5 s after a picture was sent. Now: wait until 1.1 s are over, then send the new one.
//              At once: cancel the answer and send it. How long after the change is there an answer to the new page?
//     two      ten steps on one connection, on two that take turns (each at most one picture in 1.1 s), and on two that are told
//              what was on the picture before. Time per step, does it know the step before, cost.
//   REALTIME_URL, REALTIME_KEY, REALTIME_MODEL as for server.js; MAX_CNY (0.5), counted in DIR/ledger.jsonl
//
// DIR/events.jsonl: everything sent and received, with times, without the pictures. DIR/result.json: every single question and the
// summary. Nothing in there is secret or private.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { parseArgs } = require("node:util");
const { Budget } = require("../lib/budget.js");

const W = 532, H = 1184, GAP_MS = 1100, CHANGE_MS = 250;
const FONT = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf";
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
const median = (l) => { const s = l.filter(Number.isFinite).sort((a, b) => a - b); return s.length ? s[s.length >> 1] : null; };
const silence = (ms) => Buffer.alloc(32 * ms).toString("base64");
class Spent extends Error {}

// n pictures: {code, box (0-1000), b64}
const used = new Set(), made = new Map(); // made: picture -> what is on it, for a fake model in the test
function screens(n) {
	return Array.from({ length: n }, () => {
		let code;
		do code = 100 + Math.floor(Math.random() * 900); while (used.has(code));
		used.add(code);
		const w = 150, h = 70, x = 20 + Math.floor(Math.random() * (W - w - 40)), y = 500 + Math.floor(Math.random() * 550);
		const b64 = execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `color=white:s=${W}x${H},drawtext=fontfile=${FONT}:text=${code}:fontsize=130:x=(w-tw)/2:y=180,drawbox=x=${x}:y=${y}:w=${w}:h=${h}:c=blue:t=fill`,
			"-frames:v", "1", "-c:v", "mjpeg", "-q:v", "4", "-f", "image2pipe", "-"]).toString("base64");
		const s = { code, b64, box: [x / W, y / H, (x + w) / W, (y + h) / H].map((v) => Math.round(v * 1000)) };
		made.set(b64, s);
		return s;
	});
}

const TOOL = { type: "function", name: "tap", description: "点蓝色按钮", parameters: { type: "object", required: ["number", "point", "previous"], properties: {
	number: { type: "integer", description: "这张画面上的数字" },
	point: { type: "array", items: { type: "integer" }, minItems: 2, maxItems: 2, description: "蓝色按钮的中心，[x, y]，0–1000 归一化坐标" },
	previous: { type: "integer", description: "上一步画面上的数字，不知道就写 0" } } } };
const RULES = "你在操作一台设备的屏幕。每次请你做下一步，就看最新的画面，调用一次 tap：写出画面上的数字，点画面上的蓝色按钮。不要说话。";

// one connection, manual mode, text only
class Link {
	constructor(budget, log, name) { Object.assign(this, { budget, log, name, events: [], held: null, dead: null, tokens: 1500, last: 0 }); }

	async open() {
		const { REALTIME_URL: url, REALTIME_KEY: key, REALTIME_MODEL: model = "qwen3.8-omni-flash-realtime" } = process.env;
		this.ws = new WebSocket(`${url}?model=${encodeURIComponent(model)}`, { headers: { Authorization: `Bearer ${key}` } });
		this.ws.binaryType = "arraybuffer";
		this.ws.onclose = (e) => { this.dead = this.dead || `closed (${e.code})`; };
		this.ws.onerror = () => { this.dead = this.dead || "connection failed"; };
		this.ws.onmessage = (m) => {
			const ev = JSON.parse(typeof m.data === "string" ? m.data : Buffer.from(m.data).toString()), at = Date.now();
			this.events.push({ ...ev, at });
			if (!/delta$/.test(ev.type)) this.log({ at, link: this.name, got: ev.type, ...(ev.type === "session.updated" ? {} : { event: ev }) });
			if (ev.type === "session.created") this.send({ type: "session.update", session: { modalities: ["text"], turn_detection: null, max_tokens: 200, instructions: RULES, tools: [TOOL] } });
		};
		if (!await this.until((e) => e.type === "session.updated")) throw new Error(`no session: ${this.dead || "timeout"}`);
		return this;
	}

	send(ev, note = {}) {
		if (this.dead) return;
		this.ws.send(JSON.stringify(ev));
		if (ev.type !== "input_audio_buffer.append") this.log({ at: Date.now(), link: this.name, sent: ev.type, ...note });
	}

	// a picture as an entry of its own
	picture(s, text) {
		if (text) this.send({ type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text }] } }, { text });
		this.send({ type: "input_audio_buffer.append", audio: silence(100) });
		this.send({ type: "input_image_buffer.append", image: s.b64 }, { code: s.code });
		this.last = Date.now();
		this.send({ type: "input_audio_buffer.commit" });
		this.tokens += 700;
		return this.last;
	}

	ask() {
		if (this.dead) return 0;
		this.held = this.budget.reserve({ input: this.tokens, output: 200 });
		if (!this.held) throw new Spent("cost limit");
		this.from = this.events.length;
		this.send({ type: "response.create" });
		return Date.now();
	}

	async until(fits, ms = 15000, from = this.events.length) {
		for (const end = Date.now() + ms; ;) {
			const e = this.events.slice(from).find(fits);
			if (e) return e;
			if (this.dead || Date.now() > end) return null;
			await sleep(5);
		}
	}

	// {number, point, previous, words, at, usage}; at: when the call was complete
	async answer() {
		if (this.dead) return { stopped: this.dead };
		const done = await this.until((e) => e.type === "response.done" || e.type === "error", 15000, this.from);
		if (!done) return { stopped: this.dead || "no answer" };
		if (done.type === "error") return { stopped: `error: ${(done.error || {}).message}` }; // stays booked at the most it can cost
		const { usage } = done.response || {};
		if (!this.budget.settle(this.held, usage)) this.dead = "unusable token counts";
		if (usage && usage.input_tokens) this.tokens = usage.input_tokens + (usage.output_tokens || 0) + 300;
		const got = this.events.slice(this.from), call = got.find((e) => e.type === "response.function_call_arguments.done");
		let a = {};
		try { a = JSON.parse(call.arguments); } catch { /* words, or broken */ }
		return { number: a.number, point: a.point, previous: a.previous, words: call ? undefined : (got.find((e) => /^response\.(output_)?text\.done$/.test(e.type)) || {}).text, at: (call || done).at, usage };
	}

	// a cancelled answer reports no usage: booked at what was in the conversation and the longest answer, at the list price
	async cancel() {
		this.send({ type: "response.cancel" });
		const done = await this.until((e) => e.type === "response.done" || e.type === "error", 1500, this.from), tokens = this.tokens;
		const usage = (done && done.response && done.response.usage) || { input_tokens: tokens, output_tokens: 200, output_tokens_details: { text_tokens: 200 } };
		this.budget.settle(this.held, usage);
		return done && done.type === "error" ? `error: ${(done.error || {}).message}` : null;
	}

	close() { try { this.ws.close(); } catch { /* gone */ } }
}

// pictures that were paid for, 592 tokens each at this size: the others never got to the model. null: not reported
const counted = (u) => { const d = (u && u.input_tokens_details) || {}, n = d.video_tokens || d.image_tokens; return n ? Math.round(n / 592) : null; };
const hits = (a, s) => Boolean(s && Array.isArray(a.point) && a.point[0] >= s.box[0] && a.point[0] <= s.box[2] && a.point[1] >= s.box[1] && a.point[1] <= s.box[3]);

const parts = {
	async rates({ link, repeat }, out) {
		for (let round = 1; round <= repeat; round++) for (const rate of [1, 2, 4]) {
			// the same moments for every rate, spread evenly over a second
			const step = rate === 1 ? 1050 : 1000 / rate, ask = 2500 + Math.round(((round - 0.5) / repeat) * 1000), list = screens(Math.ceil(ask / CHANGE_MS) + 1);
			const l = await link(`rate ${rate} #${round}`), sent = [], start = Date.now();
			for (let k = 0; k * step < ask; k++) { // the screen shows another number every 0.25 s; what is sent is what it shows then
				await sleep(start + k * step - Date.now());
				const s = list[Math.floor((Date.now() - start) / CHANGE_MS)] || list.at(-1);
				sent.push({ s, at: l.picture(s) });
			}
			await sleep(start + ask - Date.now());
			const asked = l.ask(), a = await l.answer(), i = sent.findIndex((x) => x.s.code === a.number);
			out.push({ part: "rates", kind: String(rate), round, sent: sent.map((x) => x.s.code), read: a.number ?? null, which: i + 1, of: sent.length, newest: i === sent.length - 1, hit: hits(a, sent[i] && sent[i].s),
				age_ms: i < 0 ? null : asked - sent[i].at, answer_ms: a.at - asked, committed: l.events.filter((e) => e.type === "input_audio_buffer.committed").length, counted: counted(a.usage), usage: a.usage, words: a.words, stopped: a.stopped });
			l.close();
		}
	},

	async replace({ link, repeat }, out) {
		for (let round = 1; round <= repeat; round++) for (const [kind, change] of [["now", 500], ["at once, 0.5 s", 500], ["at once, 0.25 s", 250]]) {
			const [old, fresh] = screens(2), l = await link(`replace ${kind} #${round}`), first = l.picture(old);
			l.ask();
			await sleep(first + change - Date.now());
			const changed = Date.now();
			let early = null, refused = null;
			if (kind === "now") { await l.answer(); await sleep(first + GAP_MS - Date.now()); } else {
				early = l.events.slice(l.from).some((e) => e.type === "response.done"); // it had answered already
				if (early) await l.answer(); else refused = await l.cancel();
			}
			l.picture(fresh);
			l.ask();
			const a = await l.answer();
			out.push({ part: "replace", kind, round, old: old.code, fresh: fresh.code, read: a.number ?? null, newest: a.number === fresh.code, hit: hits(a, fresh), after_change_ms: a.at - changed, answered_before: early, cancel_refused: refused, usage: a.usage, words: a.words, stopped: a.stopped });
			l.close();
		}
	},

	async two({ link, steps, budget }, out) {
		for (const kind of ["one", "two", "two, told"]) {
			const list = screens(steps), before = budget.total(), links = [];
			for (let i = 0; i < (kind === "one" ? 1 : 2); i++) links.push(await link(`${kind} ${i + 1}`));
			let last = Date.now();
			for (const [k, s] of list.entries()) {
				const l = links[k % links.length];
				await sleep(l.last + GAP_MS - Date.now());
				l.picture(s, kind === "two, told" && k ? `上一步画面上的数字是 ${list[k - 1].code}。` : "");
				const asked = l.ask(), a = await l.answer();
				out.push({ part: "two", kind, step: k + 1, shown: s.code, read: a.number ?? null, newest: a.number === s.code, hit: hits(a, s), previous: k ? a.previous === list[k - 1].code : null, answer_ms: a.at - asked, step_ms: a.at - last, usage: a.usage, words: a.words, stopped: a.stopped });
				last = a.at || Date.now();
				if (a.stopped) break;
			}
			for (const l of links) l.close();
			out.push({ part: "two", kind, cost_cny: Number((budget.total() - before).toFixed(5)) });
		}
	},
};

// the bar, fixed before the first run: newer or sooner by at least 0.1 s, the newest picture seen in 4 of 5, and no fewer buttons hit;
// for "rates" also: in 4 of 5 no picture was dropped
function sum(all, repeat, steps) {
	const rows = [], of = (part, kind) => all.filter((x) => x.part === part && x.kind === kind && x.cost_cny === undefined);
	const row = (part, kind, time, base) => {
		const l = of(part, kind), share = (f) => l.filter(f).length / (l.length || 1);
		const r = { part, kind, questions: l.length, newest: `${l.filter((x) => x.newest).length}/${l.length}`, hit: `${l.filter((x) => x.hit).length}/${l.length}`, [time]: median(l.map((x) => x[time])), only_words: l.filter((x) => x.words !== undefined).length };
		r.share = [share((x) => x.newest), share((x) => x.hit)];
		if (base) r.useful = l.length >= (part === "two" ? steps : repeat) && base.questions >= l.length && r[time] !== null && r[time] <= base[time] - 100 && r.share[0] >= 0.8 && r.share[1] >= base.share[1]
			&& (part !== "rates" || share((x) => x.counted === null || x.counted >= x.of) >= 0.8);
		rows.push(r);
		return r;
	};
	const one = row("rates", "1", "age_ms");
	for (const k of ["2", "4"]) Object.assign(row("rates", k, "age_ms", one), { counted: of("rates", k).map((x) => `${x.counted}/${x.of}`).join(" ") });
	const now = row("replace", "now", "after_change_ms");
	for (const k of ["at once, 0.5 s", "at once, 0.25 s"]) row("replace", k, "after_change_ms", now);
	let base = null;
	for (const k of ["one", "two", "two, told"]) {
		const r = row("two", k, "step_ms", base), l = of("two", k).filter((x) => x.previous !== null);
		Object.assign(r, { knows_previous: `${l.filter((x) => x.previous).length}/${l.length}`, cost_cny: (all.find((x) => x.part === "two" && x.kind === k && x.cost_cny !== undefined) || {}).cost_cny });
		base = base || r;
	}
	for (const r of rows) delete r.share;
	return rows.filter((r) => r.questions);
}

async function fast({ out, names = Object.keys(parts), repeat = 5, steps = 10, maxCny }) {
	fs.mkdirSync(out, { recursive: true });
	const budget = new Budget({ file: path.join(out, "ledger.jsonl"), maxCny }), file = path.join(out, "events.jsonl"), all = [];
	const link = (name) => new Link(budget, (o) => fs.appendFileSync(file, JSON.stringify(o) + "\n"), name).open();
	const ended = {};
	for (const name of names) {
		try { await parts[name]({ link, repeat, steps, budget }, all); ended[name] = "complete"; } catch (e) { ended[name] = e.message; }
		if (ended[name] === "cost limit") break;
	}
	const result = { ended, cost_cny: Number(budget.total().toFixed(4)), summary: sum(all, repeat, steps), questions: all };
	fs.writeFileSync(path.join(out, "result.json"), JSON.stringify(result, null, 1) + "\n");
	return result;
}

async function main() {
	const { values: v, positionals } = parseArgs({ allowPositionals: true, options: { out: { type: "string" } } });
	const r = await fast({ out: v.out, names: positionals.length ? positionals : undefined, maxCny: Number(process.env.MAX_CNY || 0.5) });
	for (const part of Object.keys(parts)) { const l = r.summary.filter((x) => x.part === part); if (l.length) console.table(l); }
	console.log(JSON.stringify({ ended: r.ended, cost_cny: r.cost_cny }));
}

module.exports = { fast, made };
if (require.main === module) main().then(() => process.exit(0), (e) => { console.error(e.message); process.exit(1); });
