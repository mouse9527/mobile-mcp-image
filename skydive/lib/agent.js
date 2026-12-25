// The loop: newest picture -> model -> one action -> wait -> the next picture, until the model says done or a limit ends it.
//
// A device is anything with
//   keys                            names key() understands
//   latestFrame()                   {jpeg, width, height, at, since} the newest picture of a running stream, or null. at: when the
//                                   screen looked like that (ms); since: when it began to, if the device knows
//   tap(x, y)  swipe(from, to, ms)  type(text)  key(name)      in pixels of that picture
// server.js also needs start(), stop() (connect and leave, around every task) and record(file)
"use strict";
const { Halt, StopControl } = require("./stop.js");
const { RealtimeSession, ModelDown } = require("./model.js");
const { tools, instructions, parseCall, note, effect, check, retry } = require("./prompt.js");
const { gray, same } = require("./compare.js");

const TURNS_PER_SESSION = 20; // as far as one session was ever tested
// Measured on a phone (28 actions): the screen begins to move 0 to 0.45 s after the action, comes to rest after 1.0 s (median; a
// list after a swipe up to 2.8 s), and has no pause longer than 0.1 s in between
const SETTLE_MS = 500; // after an action, before the next picture
const LATE_MS = 900; // the same, as long as nothing has changed at all
const STEADY_MS = 200; // the picture has to stay the same this long: what is sliding in is not where it will be
const STEADY_SHARE = 0.002; // of the picture may still differ: icons that roll in a corner. A page that moves by a few pixels is far more
const MOVING_MS = 3000; // what never stops moving is taken as it is after so much more
const POLL_MS = 100;
const FRAME_GAP_MS = 1100; // pictures closer than 1 s apart are dropped by the API
const FRAME_TIMEOUT_MS = 10000;
const MODEL_TIMEOUT_MS = 20000;
const MAX_IMAGE_B64 = 226000; // larger ones made the API close the connection
const BACKOFF_MS = [1000, 2000, 4000]; // reconnects in a row
const BAD_ANSWERS = 4; // answers in a row that are not an action
const SWIPE_MS = 300;
const MAX_CHECKS = 3; // of one "done"

// what can be compared in two sentences that say the same: "3~9 度" and "最高 9，最低 3" -> "3,9"
const numbers = (s) => [...new Set(s.match(/(?<![\d.])-?\d+(?:\.\d+)?/g))].sort();
// is the answer also in what it says is written on the picture?
const written = ({ answer, seen }) => answer !== "" && (seen.includes(answer) || (numbers(answer).length > 0 && numbers(answer).every((n) => numbers(seen).includes(n))));

class Agent {
	// model: {url, key, model}; onStep(record) after every step
	constructor({ device, model, budget, goal, maxSteps, maxMs, onStep }) {
		Object.assign(this, { device, model, budget, goal, maxSteps, onStep, stop: new StopControl(maxMs), session: null, acted: 0, history: [], bad: 0,
			note: "", did: null, before: null, still: 0, claimed: null, checks: 0 }); // did: the action just carried out; before: the picture before it; still: actions in a row without a change; claimed: the result when it said "done"
	}

	dropSession() {
		if (this.session) this.session.close();
		this.session = null;
	}

	// the first picture from `due` on in which nothing has moved for STEADY_MS; if nothing has changed since the action, not before LATE_MS
	async steady(due, lap) {
		const { stop, device } = this, start = Math.max(due, Date.now());
		await stop.sleep(due - STEADY_MS - Date.now());
		let frame = null, seen = null, since = 0; // since: when this picture, or one like it, began to be shown
		for (let waited = false; ;) {
			const f = device.latestFrame();
			if (f && (!frame || f.jpeg !== frame.jpeg)) {
				const now = await stop.race(gray(f.jpeg));
				if (!seen || !same(seen, now, STEADY_SHARE)) since = f.since || f.at;
				seen = now;
			}
			frame = f || frame;
			const now = Date.now();
			if (!waited && now >= due) { waited = true; lap("wait_ms"); }
			// f.at everywhere, not the time now: decoding takes a while, and the screen may have moved on meanwhile
			if (waited && f && f.at >= due) {
				if (f.at > start + MOVING_MS) return { frame, seen };
				if (f.at - since >= STEADY_MS) {
					if (!this.did || !same(await stop.race(this.before), seen)) return { frame, seen };
					// "unchanged" only if no newer picture has come in; a screen that sends them all the time is believed after twice as long
					const newest = device.latestFrame(), late = this.acted + LATE_MS;
					if (f.at >= late && ((newest && newest.jpeg === f.jpeg) || f.at >= late + LATE_MS)) return { frame, seen };
				}
			}
			if (now > start + FRAME_TIMEOUT_MS) throw new Halt("error", "no picture from the device");
			await stop.sleep(waited ? POLL_MS / 2 : Math.min(POLL_MS, due - now));
		}
	}

	async ask(frame, note) {
		const { stop, budget, session } = this;
		const image = frame.jpeg.toString("base64");
		if (image.length > MAX_IMAGE_B64) throw new Halt("error", "picture too large for the model");
		const text = `${note}新画面见最新截图，请做下一步。`;
		const paid = budget.reserve(session.most(text));
		if (!paid) throw new Halt("stopped", "cost limit");
		const r = await stop.race(session.ask(text, image));
		if (!budget.settle(paid, r.usage)) throw new Halt("error", "unusable token counts: the cost limit cannot be kept");
		if (r.status && r.status !== "completed") throw new ModelDown(`response ${r.status}`);
		return r;
	}

	// a fresh picture for every try: after a reconnect the old one may be out of date
	async look(rec, lap) {
		const { stop } = this;
		for (let failures = 0; ;) {
			try {
				if (this.session && this.session.turns >= TURNS_PER_SESSION) this.dropSession();
				if (!this.session) {
					this.session = new RealtimeSession({ ...this.model, timeoutMs: MODEL_TIMEOUT_MS, tools: tools(this.device.keys), instructions: instructions(this.goal, this.history.slice(-30).join("\n")) });
					await stop.race(this.session.open());
					lap("connect_ms");
				}
				const { frame, seen } = await this.steady(Math.max(this.acted + SETTLE_MS, this.session.lastFrame + FRAME_GAP_MS), lap);
				lap("frame_ms");
				const still = !this.did ? this.still : same(await stop.race(this.before), seen) ? this.still + 1 : 0;
				lap("compare_ms");
				const { calls, text } = await this.ask(frame, this.did ? effect(this.did, still) : this.note);
				lap("model_ms");
				if (this.did && still) {
					rec.unchanged = still;
					this.history.push(`${this.history.pop()}（画面没有变化）`);
				}
				Object.assign(this, { still, did: null });
				if (!calls.length) rec.said = text.slice(0, 300);
				return { frame, seen, calls };
			} catch (e) {
				if (!(e instanceof ModelDown)) throw e;
				lap("model_ms");
				this.dropSession();
				if (failures >= BACKOFF_MS.length) throw new Halt("error", `model: ${e.message}`);
				await stop.sleep(BACKOFF_MS[failures++]);
				rec.reconnects = failures;
				lap("wait_ms");
			}
		}
	}

	async act(action, { width, height }) {
		const { device } = this;
		const px = ([x, y]) => ({ x: Math.min(width - 1, Math.round((x / 1000) * width)), y: Math.min(height - 1, Math.round((y / 1000) * height)) });
		if (action.name === "tap") { const p = px(action.point); await device.tap(p.x, p.y); }
		if (action.name === "swipe") await device.swipe(px(action.from), px(action.to), SWIPE_MS);
		if (action.name === "type") await device.type(action.text);
		if (action.name === "key") await device.key(action.key);
	}

	async step(n) {
		const t = performance.now(), rec = { step: n };
		let from = t;
		const lap = (k) => { const now = performance.now(); rec[k] = Math.round((rec[k] || 0) + now - from); from = now; };
		try {
			const { frame, seen, calls } = await this.look(rec, lap);
			const { action, why } = parseCall(calls, this.device.keys);
			if (!action) {
				rec.invalid = why;
				if (++this.bad >= BAD_ANSWERS) throw new Halt("gave_up", `模型连续 ${this.bad} 次没有给出能执行的动作（${why}）${rec.said ? `，最后说的是「${rec.said}」` : ""}`);
				// never the same question twice: told plainly; then a new session that knows nothing of it, as this one goes on repeating
				// itself; then another one, told plainly
				if (this.bad > 1) this.dropSession();
				this.note = `${this.bad === 2 ? "" : retry(why, rec.said)}${this.claimed !== null ? check(this.claimed) : ""}`;
				return;
			}
			this.bad = 0;
			rec.action = action;
			// An answer that is written on the picture in front of it ends the task. Any other "done" has to be said twice with the same
			// numbers: the second time in a new session, which has not talked itself into it
			if (action.name === "done") {
				const result = action.answer || action.seen;
				if (written(action) || (this.claimed !== null && numbers(this.claimed).join() === numbers(result).join())) throw new Halt("done", result);
				if (++this.checks > MAX_CHECKS) throw new Halt("gave_up", `核对了几次，结果都对不上：${this.claimed} / ${result}`);
				this.dropSession();
				Object.assign(this, { claimed: result, note: check(result) });
				return;
			}
			Object.assign(this, { claimed: null, checks: 0 });
			if (action.name === "give_up") throw new Halt("gave_up", action.reason);
			this.stop.check();
			from = performance.now();
			const last = this.device.latestFrame(); // the screen may have changed since the model's picture was taken
			this.before = !last || last.jpeg === frame.jpeg ? Promise.resolve(seen) : gray(last.jpeg);
			this.before.catch(() => {}); // reported when it is used
			await this.act(action, frame);
			lap("act_ms");
			this.acted = Date.now();
			this.did = action;
			this.history.push(note(n, action));
		} finally {
			rec.total_ms = Math.round(performance.now() - t);
			this.onStep(rec);
		}
	}

	// -> {status, reason}
	async run() {
		try {
			for (let n = 1; n <= this.maxSteps; n++) await this.step(n);
			return { status: "stopped", reason: "step limit" };
		} catch (e) {
			return e instanceof Halt ? { status: e.status, reason: e.reason } : { status: "error", reason: String(e.message).slice(0, 300) };
		} finally {
			this.dropSession();
			this.stop.dispose();
		}
	}
}

module.exports = { Agent };
