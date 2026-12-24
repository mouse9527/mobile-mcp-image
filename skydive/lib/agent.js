// The loop: newest picture -> model -> one action -> wait -> the next picture, until the model says done or a limit ends it.
//
// A device is anything with
//   keys                            names key() understands
//   latestFrame()                   {jpeg, width, height, at} the newest picture of a running stream (at: ms), or null
//   tap(x, y)  swipe(from, to, ms)  type(text)  key(name)      in pixels of that picture
// server.js also needs start(), stop() (connect and leave, around every task) and record(file)
"use strict";
const { Halt, StopControl } = require("./stop.js");
const { RealtimeSession, ModelDown } = require("./model.js");
const { tools, instructions, parseCall, effect } = require("./prompt.js");
const { gray, same } = require("./compare.js");

const TURNS_PER_SESSION = 20; // as far as one session was ever tested
const SETTLE_MS = 700; // after an action, before the next picture
const FRAME_GAP_MS = 1100; // pictures closer than 1 s apart are dropped by the API
const FRAME_TIMEOUT_MS = 10000;
const MODEL_TIMEOUT_MS = 20000;
const MAX_IMAGE_B64 = 226000; // larger ones made the API close the connection
const BACKOFF_MS = [1000, 2000, 4000]; // reconnects in a row
const BAD_ANSWERS = 3; // unusable answers in a row
const SWIPE_MS = 300;

class Agent {
	// model: {url, key, model}; onStep(record) after every step
	constructor({ device, model, budget, goal, maxSteps, maxMs, onStep }) {
		Object.assign(this, { device, model, budget, goal, maxSteps, onStep, stop: new StopControl(maxMs), session: null, acted: 0, history: [], bad: 0,
			note: "", did: null, seen: null, still: 0 }); // did: the action just carried out; seen: the picture before it; still: actions in a row without a change
	}

	dropSession() {
		if (this.session) this.session.close();
		this.session = null;
	}

	// the first picture taken from now on
	async frame() {
		const since = Date.now();
		for (;;) {
			const f = this.device.latestFrame();
			if (f && f.at >= since) return f;
			if (Date.now() - since > FRAME_TIMEOUT_MS) throw new Halt("error", "no picture from the device");
			await this.stop.sleep(20);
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
		return r.calls;
	}

	// a fresh picture for every try: after a reconnect the old one may be out of date
	async look(rec, lap) {
		const { stop } = this;
		for (let failures = 0; ;) {
			try {
				if (this.session && this.session.turns >= TURNS_PER_SESSION) this.dropSession();
				await stop.sleep(Math.max(this.acted + SETTLE_MS, this.session ? this.session.lastFrame + FRAME_GAP_MS : 0) - Date.now());
				lap("wait_ms");
				if (!this.session) {
					this.session = new RealtimeSession({ ...this.model, timeoutMs: MODEL_TIMEOUT_MS, tools: tools(this.device.keys), instructions: instructions(this.goal, this.history.slice(-30).join("\n")) });
					await stop.race(this.session.open());
					lap("connect_ms");
				}
				const frame = await this.frame();
				lap("frame_ms");
				const seen = await stop.race(gray(frame.jpeg));
				const still = !this.did ? this.still : same(this.seen, seen) ? this.still + 1 : 0;
				lap("compare_ms");
				const calls = await this.ask(frame, this.did ? effect(this.did, still) : this.note);
				lap("model_ms");
				if (this.did && still) {
					rec.unchanged = still;
					this.history.push(`${this.history.pop()}（画面没有变化）`);
				}
				Object.assign(this, { seen, still, did: null });
				return { frame, calls };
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
			const { frame, calls } = await this.look(rec, lap);
			const { action, why } = parseCall(calls, this.device.keys);
			if (!action) {
				rec.invalid = why;
				if (++this.bad >= BAD_ANSWERS) throw new Halt("error", `model: unusable answers (${why})`);
				this.note = `上一步没有执行：${why}。`;
				return;
			}
			this.bad = 0;
			rec.action = action;
			if (action.name === "done") throw new Halt("done", action.summary);
			if (action.name === "give_up") throw new Halt("gave_up", action.reason);
			this.stop.check();
			from = performance.now();
			await this.act(action, frame);
			lap("act_ms");
			this.acted = Date.now();
			this.did = action;
			this.history.push(`${n}. ${JSON.stringify(action)}`);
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
