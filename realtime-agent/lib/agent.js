// The loop: picture -> model -> one reading of the screen -> rules -> one action. Every way out of it (finished, ended by a rule,
// stopped, failed) goes through the same end of run(), which closes the model session and releases the phone.
//
// Files in cfg.out (0600): steps.jsonl (one line per step), summary.json. Screenshots are never written to disk. The files
// contain on-screen text (product names, prices).
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { Halt, StopControl } = require("./stop.js");
const { Budget } = require("./budget.js");
const { Phone } = require("./phone.js");
const { RealtimeSession, ModelDown, LimitError } = require("./model.js");
const { TOOLS, instructions, parseCall } = require("./prompt.js");
const rules = require("./rules.js");

const BAD_ANSWERS = 3; // unusable answers in a row
const SAME_REFUSAL = 3; // refusals in a row at the same place
const ms = (t) => Math.round(performance.now() - t);
// on-screen text kept in the record: short, long digit runs (phone / order numbers) masked
const brief = (s, n = 60) => String(s || "").replace(/\d{7,}/g, "…").slice(0, n);
const median = (list) => (list.length ? list.sort((a, b) => a - b)[Math.floor(list.length / 2)] : null);

class Agent {
	constructor(cfg, { log = () => {} } = {}) {
		const t = cfg.timing;
		this.cfg = cfg;
		this.log = log;
		this.stop = new StopControl({ maxMs: cfg.maxMs, stopFile: cfg.stopFile, pollMs: t.stopPollMs });
		this.budget = new Budget({ file: cfg.ledger, maxCny: cfg.maxCny });
		this.phone = new Phone({ ...cfg.phone, holder: cfg.holder, timeoutMs: t.phoneTimeoutMs, heldTimeoutMs: t.heldTimeoutMs, stop: this.stop });
		Object.assign(this, { session: null, sessions: 0, steps: 0, actions: 0, history: [], memos: [], note: "", bad: 0, refusals: {}, last: null, timings: [] });
	}

	// ---- model
	progress() {
		const memos = this.memos.length ? `记下的信息：\n${this.memos.join("\n").slice(-2000)}\n` : "";
		return memos + this.history.slice(-30).join("\n");
	}

	dropSession() {
		if (this.session) this.session.close();
		this.session = null;
	}

	async ask(image) {
		const { cfg, stop, budget } = this;
		if (this.session && this.session.turns >= cfg.turnsPerSession) this.dropSession();
		if (!this.session) {
			this.session = new RealtimeSession({ ...cfg.model, timeoutMs: cfg.timing.modelTimeoutMs, frameGapMs: cfg.timing.frameGapMs,
				instructions: instructions(cfg.goal, this.progress()), tools: TOOLS });
		}
		const first = this.session.turns === 0;
		if (first) {
			this.sessions++;
			await stop.race(this.session.open()); // opening costs nothing
		}
		const text = `${this.note || (first ? "开始。" : "上一步已执行。")}新画面见最新截图，请做下一步。`;
		const paid = budget.reserve(this.session.most(text));
		if (!paid) { stop.trigger("cost", "剩余预算不够再发一次请求"); stop.check(); }
		const r = await stop.race(this.session.ask(text, image));
		if (!budget.settle(paid, r.usage)) throw new Halt("error", "cost_bound", "实际用量超过预估上限，费用上限不再可靠");
		if (budget.reached()) { stop.trigger("cost", "到费用上限"); stop.check(); }
		if (r.status && r.status !== "completed") throw new ModelDown(`response ${r.status}`);
		return r;
	}

	// a fresh picture for every try: after a reconnect the old one may be out of date
	async look(rec) {
		const { backoffMs } = this.cfg.timing;
		for (let failures = 0; ;) {
			let t = performance.now();
			const { image, app } = await this.phone.frame();
			rec.frame_ms = ms(t);
			const bad = rules.checkApp(app); // somebody else's app, a checkout or login page: the picture goes nowhere
			if (bad) throw new Halt("blocked", bad.rule, bad.detail);
			t = performance.now();
			try {
				const r = await this.ask(image);
				rec.model_ms = ms(t);
				return r;
			} catch (e) {
				if (e instanceof LimitError) throw new Halt("error", "model_config", e.message);
				if (!(e instanceof ModelDown)) throw e;
				this.dropSession();
				rec.reconnects = failures + 1;
				this.log({ event: "model_down", step: this.steps, reason: e.message });
				if (failures >= backoffMs.length) throw new Halt("error", "model_down", "模型连不上");
				await this.stop.sleep(backoffMs[failures++]);
			}
		}
	}

	// ---- one action
	// not carried out: remembered, told to the model, and the end of the run when it is the third in a row at the same place
	refuse({ rule, detail }, p, rec) {
		rec.refused = rule;
		this.refusals[rule] = (this.refusals[rule] || 0) + 1;
		const { w, h } = this.phone.screen;
		const l = this.last;
		const same = l && (p && l.p ? Math.abs(p.x - l.p.x) <= 0.05 * w && Math.abs(p.y - l.p.y) <= 0.03 * h : !p && !l.p && l.rule === rule);
		this.last = { rule, p, times: same ? l.times + 1 : 1 };
		if (this.last.times >= SAME_REFUSAL) throw new Halt("blocked", "repeated", `同一处连续被拦 ${SAME_REFUSAL} 次：${detail}`);
		this.note = `上一步没有执行：${detail}。换个做法。`;
	}

	async act(action, rec) {
		const { phone } = this;
		const { w, h } = phone.screen;
		const p = action.name === "tap" ? { x: Math.min(w - 1, Math.round((action.point[0] / 1000) * w)), y: Math.min(h - 1, Math.round((action.point[1] / 1000) * h)) } : null;
		if (p) rec.px = [p.x, p.y];
		let t = performance.now();
		const obs = await phone.observe();
		let bad = rules.judge(obs, action, p);
		rec.check_ms = ms(t);
		if (p) rec.landing = brief(rules.textAt(obs, p));
		if (bad && bad.stop) throw new Halt("blocked", bad.rule, bad.detail);
		const old = action.name === "type_text" && !bad ? rules.focusedField(obs).raw : "";
		if (old.length > 40) bad = { rule: "no_search_box", detail: "输入框里已有很长的文字" };
		if (bad) return this.refuse(bad, p, rec);
		t = performance.now();
		let did;
		if (action.name === "tap") {
			await phone.tap(p);
			did = `点了「${brief(action.target, 30)}」`;
		} else if (action.name === "swipe") {
			const vertical = action.direction === "up" || action.direction === "down";
			const from = { up: [0.5, 0.7], down: [0.5, 0.3], left: [0.8, 0.5], right: [0.2, 0.5] }[action.direction];
			await phone.swipe({ direction: action.direction, x: Math.round(from[0] * w), y: Math.round(from[1] * h), distance: Math.round(vertical ? 0.4 * h : 0.6 * w) });
			did = `滑动 ${action.direction}`;
		} else if (action.name === "type_text") {
			// old text goes key by key, so that a stop can end it at any key (a field showing its hint reads as empty)
			for (let i = 0; i < old.length; i++) await phone.press("BACKSPACE");
			const gone = old && rules.checkApp(await phone.foreground()); // that took a while: still Taobao?
			if (gone) throw new Halt("blocked", gone.rule, gone.detail);
			await phone.type(action.text);
			did = `输入「${action.text}」`;
		} else {
			await phone.press("BACK");
			did = "按了返回";
		}
		rec.act_ms = ms(t);
		this.actions++;
		this.last = null;
		this.history.push(`${this.steps}. ${did}`);
		return undefined;
	}

	async step() {
		const rec = { step: this.steps };
		const t = performance.now();
		try {
			const answer = parseCall((await this.look(rec)).calls);
			this.note = "";
			if (!answer.ok) {
				rec.invalid = answer.why;
				if (++this.bad >= BAD_ANSWERS) throw new Halt("error", "model_invalid", "模型连续给不出可用的动作");
				this.note = `上一步没有执行：${answer.why}。`;
				return null;
			}
			this.bad = 0;
			const { action } = answer;
			rec.screen = action.screen;
			rec.action = action.name;
			for (const k of ["point", "direction", "text"]) if (action[k]) rec[k] = action[k];
			if (action.target) rec.target = brief(action.target);
			if (action.memo) this.memos.push(action.memo);
			// what the element list may not show, the model may see
			if (["verify", "login", "checkout"].includes(action.screen)) throw new Halt("blocked", `${action.screen}_seen`, "模型看到验证、登录或结算页");
			if (action.name === "done") return { status: "done", detail: action.summary };
			if (action.name === "give_up") return { status: "gave_up", detail: action.reason };
			await this.act(action, rec);
			await this.stop.sleep(this.cfg.timing.settleMs);
			return null;
		} catch (e) {
			if (e instanceof Halt) rec.halt = `${e.status}: ${e.rule}`;
			throw e;
		} finally {
			rec.total_ms = ms(t); // the whole step, with the wait for the page to settle
			rec.session = this.sessions;
			rec.cost_cny = Number(this.budget.run().toFixed(5));
			this.timings.push(rec);
			fs.appendFileSync(path.join(this.cfg.out, "steps.jsonl"), JSON.stringify(rec) + "\n", { mode: 0o600 });
			const { target, landing, text, ...safe } = rec; // stderr ends up in container logs: no on-screen text there
			this.log({ event: "step", ...safe });
		}
	}

	async drive() {
		const { cfg, stop, phone } = this;
		await stop.race(phone.connect());
		await phone.acquire(cfg.timing);
		await phone.launch(rules.TAOBAO, cfg.timing.launchWaitMs);
		await stop.sleep(cfg.timing.splashMs);
		for (;;) {
			if (++this.steps > cfg.maxSteps) { this.steps--; stop.trigger("steps", "到步数上限"); stop.check(); }
			const end = await this.step();
			if (end) return end;
		}
	}

	// medians over the steps that did something on the phone, to compare with other ways of driving it
	timing() {
		const list = this.timings.filter((r) => r.act_ms !== undefined);
		return Object.fromEntries(["frame_ms", "model_ms", "check_ms", "act_ms", "total_ms"].map((k) => [k, median(list.map((r) => r[k]))]));
	}

	async run() {
		const t = performance.now();
		let end;
		try {
			this.stop.start();
			end = await this.drive();
		} catch (e) {
			end = e instanceof Halt ? { status: e.status, rule: e.rule, detail: e.detail } : { status: "error", rule: "unexpected", detail: brief(e.message, 200) };
		}
		this.dropSession();
		const { released, ms: release_ms, held } = await this.phone.release();
		this.stop.dispose();
		const summary = { ...end, released, ...(held ? { not_released_because: `${held} 没有确认执行完，手机由网关在空闲后自动释放` } : {}), release_ms,
			steps: this.steps, actions: this.actions, refusals: this.refusals, median: this.timing(), sessions: this.sessions, total_ms: ms(t),
			cost_cny: Number(this.budget.run().toFixed(4)), ledger_cny: Number(this.budget.total().toFixed(4)), memos: this.memos };
		fs.writeFileSync(path.join(this.cfg.out, "summary.json"), JSON.stringify(summary, null, 1) + "\n", { mode: 0o600 });
		return summary;
	}
}

module.exports = { Agent };
