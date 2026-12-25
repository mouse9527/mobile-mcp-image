#!/usr/bin/env node
// Three small experiments with the realtime API, on pictures that show nothing but a number. Not part of the service.
//
//   node bench/probe.js --out DIR [--speech FILE.pcm] order|frames|duplex ...
//     order   results of tool calls the official way: function_call_output, response.create at once, the next picture in the next
//             turn; 12 steps. Does it get past the 9th, and does it read the newest picture?
//     frames  several pictures, 1.1 s apart, then one commit and one response.create: which one does it see?
//     duplex  voice detection on: one spoken instruction (--speech, 16 kHz mono pcm16), then pictures all the time, results of
//             calls sent back, response.create when nothing comes. How many steps does it take, and which of them by itself?
//   Environment as for run.js, and the same ledger if --out is the same
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { parseArgs } = require("node:util");
const { Budget } = require("../lib/budget.js");

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
const FONT = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf";
const picture = (n) => execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `color=white:s=532x1184,drawtext=fontfile=${FONT}:text=${n}:fontsize=150:x=(w-tw)/2:y=(h-th)/2`, "-frames:v", "1", "-c:v", "mjpeg", "-q:v", "4", "-f", "image2pipe", "-"]).toString("base64");
const silence = (ms) => Buffer.alloc(32 * ms).toString("base64");
const TOOL = { type: "function", name: "report", description: "报告画面上现在的数字", parameters: { type: "object", properties: { number: { type: "integer" } }, required: ["number"] } };
const numbers = (n) => { const s = new Set(); while (s.size < n) s.add(100 + Math.floor(Math.random() * 900)); return [...s]; };

class Session {
	constructor(budget, log) { Object.assign(this, { budget, log, t0: Date.now(), events: [], held: null, dead: null, tokens: 3000 }); }

	open(session) {
		const { REALTIME_URL: url, REALTIME_KEY: key, REALTIME_MODEL: model = "qwen3.8-omni-flash-realtime" } = process.env;
		this.ws = new WebSocket(`${url}?model=${encodeURIComponent(model)}`, { headers: { Authorization: `Bearer ${key}` } });
		this.ws.binaryType = "arraybuffer";
		this.ws.onclose = (e) => { this.dead = this.dead || `closed (${e.code})`; };
		this.ws.onerror = () => { this.dead = this.dead || "connection failed"; };
		this.ws.onmessage = (m) => {
			const ev = JSON.parse(typeof m.data === "string" ? m.data : Buffer.from(m.data).toString());
			ev.at = Date.now() - this.t0;
			if (ev.type === "session.created") this.send({ type: "session.update", session: { modalities: ["text"], max_tokens: 512, ...session } });
			if (ev.type === "response.created" && !this.held) this.reserve(); // one that voice detection started
			if (ev.type === "response.done") this.settle((ev.response || {}).usage);
			if (ev.type === "error") this.dead = `error: ${(ev.error || {}).message}`;
			this.events.push(ev);
			if (!/delta$/.test(ev.type)) this.log({ got: ev.type, at: ev.at, ...(ev.arguments ? { arguments: ev.arguments } : {}), ...(ev.text ? { text: ev.text } : {}), ...(ev.error ? { error: ev.error.message } : {}) });
		};
		return this.until((e) => e.type === "session.updated");
	}

	send(ev) { if (!this.dead) this.ws.send(JSON.stringify(ev)); }
	reserve() {
		this.held = this.budget.reserve({ input: this.tokens + 3000, output: 512 });
		if (!this.held) { this.dead = "cost limit"; this.ws.close(); }
	}
	settle(usage) {
		if (this.held && !this.budget.settle(this.held, usage)) this.dead = "unusable token counts";
		this.held = null;
		if (usage && usage.input_tokens) this.tokens = usage.input_tokens + (usage.output_tokens || 0);
	}

	create() { this.reserve(); this.send({ type: "response.create" }); }
	text(text) { this.send({ type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text }] } }); }
	audio(b64) { this.send({ type: "input_audio_buffer.append", audio: b64 }); }
	image(b64) { this.send({ type: "input_image_buffer.append", image: b64 }); }
	output(call_id) { this.send({ type: "conversation.item.create", item: { type: "function_call_output", call_id, output: "已收到，数字会变，继续看。" } }); }

	// the first event from now on that fits; null after ms or when the session is gone
	async until(fits, ms = 20000) {
		const from = this.events.length, end = Date.now() + ms;
		for (;;) {
			const e = this.events.slice(from).find(fits);
			if (e) return e;
			if (this.dead || Date.now() > end) return null;
			await sleep(10);
		}
	}
	// {call, number, text}, once the response is done; null: nothing came
	async answer(ms) {
		const from = this.events.length, done = await this.until((e) => e.type === "response.done", ms);
		if (!done) return null;
		const got = this.events.slice(from), call = got.find((e) => e.type === "response.function_call_arguments.done");
		let number = null;
		try { number = JSON.parse(call.arguments).number; } catch { /* no call, or broken */ }
		return { call, number, text: (got.find((e) => /^response\.(output_)?text\.done$/.test(e.type)) || {}).text };
	}
	close() { try { this.ws.close(); } catch { /* gone */ } }
}

const probes = {
	async order({ make }) {
		const s = make(), list = numbers(12), out = [];
		await s.open({ turn_detection: null, instructions: "每次给你一张画面，你调用 report 报告上面的数字。收到工具结果后只回一个字：好。", tools: [TOOL] });
		for (const n of list) {
			const t = Date.now();
			s.text("新画面。");
			s.audio(silence(200));
			s.image(picture(n));
			s.send({ type: "input_audio_buffer.commit" });
			s.create();
			const a = await s.answer();
			const step = { shown: n, read: a && a.number, words: a && a.text, ms: Date.now() - t };
			out.push(step);
			if (s.dead || !a) { step.stopped = s.dead || "no answer"; break; }
			if (a.call) {
				s.output(a.call.call_id);
				s.create();
				const b = await s.answer();
				Object.assign(step, { after_result: b && (b.text || b.number), total_ms: Date.now() - t });
				if (s.dead || !b) { step.stopped = s.dead || "no answer to the result"; break; }
			}
			await sleep(t + 1100 - Date.now());
		}
		s.close();
		return { steps: out.length, stopped: out.at(-1).stopped || null, right: out.filter((x) => x.read === x.shown).length, out };
	},

	async frames({ make }) {
		const out = [];
		for (let round = 0; round < 3; round++) for (const count of [2, 4]) {
			const s = make(), list = numbers(count);
			await s.open({ turn_detection: null, instructions: "你调用 report 报告最新画面上的数字。", tools: [TOOL] });
			for (const n of list) { s.audio(silence(200)); s.image(picture(n)); await sleep(1100); }
			s.send({ type: "input_audio_buffer.commit" });
			s.create();
			const a = await s.answer();
			out.push({ shown: list, read: a && a.number, which: a && a.number !== null ? list.indexOf(a.number) + 1 : null, of: count, words: a && a.text, stopped: s.dead });
			s.close();
		}
		return { saw_the_last: out.filter((x) => x.which === x.of).length, of: out.length, out };
	},

	async duplex({ make, speech }) {
		if (!speech) throw new Error("duplex needs --speech");
		const out = [];
		for (const type of ["server_vad", "semantic_vad"]) {
			const s = make(), list = numbers(8), calls = [];
			await s.open({ turn_detection: { type }, instructions: "用户说了要做的事以后，你一直看着画面做下去，不用等用户再说话。", tools: [TOOL] });
			let shown = 0, over = false;
			const pics = list.map(picture), sound = fs.readFileSync(speech), changed = [Date.now()];
			// sound without a gap, as from a microphone: the instruction, then silence; one picture a second
			const stream = (async () => { for (let i = 0, t = Date.now(); !over && !s.dead; i++) { const part = sound.subarray(i * 3200, (i + 1) * 3200); s.audio(part.length === 3200 ? part.toString("base64") : silence(100)); await sleep(t + (i + 1) * 100 - Date.now()); } })();
			const watch = (async () => { while (!over && !s.dead) { await sleep(1100); s.image(pics[shown]); } })();
			for (const end = Date.now() + 45000; Date.now() < end && !s.dead && shown < list.length - 1;) {
				let a = await s.answer(calls.length ? 3000 : sound.length / 32 + 6000), pushed = false;
				if (!a && !s.dead) { pushed = true; s.create(); a = await s.answer(); }
				if (!a) continue;
				calls.push({ shown: list[shown], read: a.number, words: a.text, by_itself: !pushed, ms: Date.now() - changed.at(-1) });
				if (a.call) s.output(a.call.call_id); // and no response.create: does it go on by itself?
				if (a.number === list[shown]) { shown++; changed.push(Date.now()); }
			}
			over = true;
			await Promise.all([stream, watch]);
			s.close();
			out.push({ type, right: calls.filter((c) => c.read === c.shown).length, by_itself: calls.filter((c) => c.by_itself && c.read === c.shown).length, stopped: s.dead, calls });
		}
		return { out };
	},
};

async function main() {
	const { values: v, positionals } = parseArgs({ allowPositionals: true, options: { out: { type: "string" }, speech: { type: "string" } } });
	fs.mkdirSync(v.out, { recursive: true });
	const budget = new Budget({ file: path.join(v.out, "ledger.jsonl"), maxCny: Number(process.env.MAX_CNY || 5) });
	for (const name of positionals) {
		const file = path.join(v.out, `probe-${name}.jsonl`), before = budget.total();
		fs.writeFileSync(file, "");
		const make = () => new Session(budget, (o) => fs.appendFileSync(file, JSON.stringify(o) + "\n"));
		const r = await probes[name]({ make, speech: v.speech }).catch((e) => ({ failed: e.message }));
		Object.assign(r, { cost_cny: Number((budget.total() - before).toFixed(4)) });
		fs.writeFileSync(path.join(v.out, `probe-${name}.json`), JSON.stringify(r, null, 1) + "\n");
		console.log(name, JSON.stringify(r));
	}
}

main().then(() => process.exit(0), (e) => { console.error(e.message); process.exit(1); });
