// The loop: newest frame -> model -> read the screen again -> rules -> one action. Every way out of it (finished, refused,
// stopped, failed) goes through the same `finally`, which closes the model session and releases the phone.
//
// Files in cfg.out (0600): steps.jsonl (one line per step), cart.jsonl (what may now be in the cart), summary.json.
// Screenshots are never written to disk. The three files contain on-screen text (product names, button texts).
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { Halt, StopControl } = require("./stop.js");
const { Budget } = require("./budget.js");
const { Phone } = require("./phone.js");
const { RealtimeSession, ModelDown } = require("./model.js");
const { TOOLS, instructions, parseCall } = require("./prompt.js");
const rules = require("./rules.js");

const BAD_ANSWERS = 3; // unusable answers in a row
const ms = (t) => Math.round(performance.now() - t);
// on-screen text kept in the record: short, long digit runs (phone / order numbers) masked
const brief = (s, n = 60) => String(s || "").replace(/\d{7,}/g, "…").slice(0, n);

class Agent {
	constructor(cfg, { log = () => {}, stop } = {}) {
		const t = cfg.timing;
		this.cfg = cfg;
		this.log = log;
		this.stop = stop || new StopControl({ maxMs: cfg.maxMs, stopFile: cfg.stopFile, pollMs: t.stopPollMs });
		this.budget = new Budget({ file: cfg.ledger, maxCny: cfg.maxCny });
		this.phone = new Phone({ ...cfg.phone, holder: cfg.holder, timeoutMs: t.phoneTimeoutMs, stop: this.stop });
		Object.assign(this, { session: null, sessions: 0, steps: 0, actions: 0, history: [], memos: [], note: "", product: null, cart: [], pendingCart: null });
	}

	write(file, obj) { fs.appendFileSync(path.join(this.cfg.out, file), JSON.stringify(obj) + "\n", { mode: 0o600 }); }

	refuse(rule, detail) { throw new Halt("blocked", rule, detail); }
	mustBeApp(app) {
		const bad = rules.checkApp(app, this.cfg.app.pkg);
		if (bad) this.refuse(bad.rule, bad.detail);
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
		if (budget.reached()) { stop.trigger("cost", "到费用上限"); stop.check(); }
		if (this.session && this.session.turns >= cfg.turnsPerSession) this.dropSession();
		if (!this.session) {
			this.session = new RealtimeSession({ ...cfg.model, timeoutMs: cfg.timing.modelTimeoutMs, frameGapMs: cfg.timing.frameGapMs,
				instructions: instructions({ appName: cfg.app.name, goal: cfg.goal, allowCart: cfg.allowCart }, this.progress()), tools: TOOLS });
			this.sessions++;
			await stop.race(this.session.open());
		}
		const first = this.session.turns === 0;
		const paid = budget.reserve(this.session.lastInput);
		const r = await stop.race(this.session.ask(`${this.note || (first ? "开始。" : "上一步已执行。")}新画面见最新截图，请做下一步。`, image));
		budget.settle(paid, r.usage);
		if (budget.reached()) { stop.trigger("cost", "到费用上限"); stop.check(); }
		if (r.status && r.status !== "completed") throw new ModelDown(`response ${r.status}`);
		return r;
	}

	// a fresh frame for every try: after a reconnect the old one may be out of date
	async look(rec) {
		const { backoffMs } = this.cfg.timing;
		for (let failures = 0; ;) {
			let t = performance.now();
			const { image, app } = await this.phone.frame();
			rec.frame_ms = ms(t);
			this.mustBeApp(app); // not our app (or a checkout / login page): the frame goes nowhere
			t = performance.now();
			try {
				const r = await this.ask(image);
				rec.model_ms = ms(t);
				return r;
			} catch (e) {
				if (!(e instanceof ModelDown)) throw e;
				this.dropSession();
				rec.reconnects = failures + 1;
				this.log({ event: "model_down", step: this.steps, reason: e.message });
				if (failures >= backoffMs.length) throw new Halt("error", "model_down", "模型连不上");
				await this.stop.sleep(backoffMs[failures++]);
			}
		}
	}

	// ---- cart
	settleCart(obs) {
		const c = this.pendingCart;
		if (!c) return;
		this.pendingCart = null;
		// the first 加入购物车 usually only opens the options sheet
		c.outcome = obs && !c.sheet && rules.sheetOpen(obs) ? "options_opened" : "maybe_added";
		if (c.outcome === "maybe_added") this.cart.push(c);
		this.write("cart.jsonl", c);
	}

	checkCart(obs) {
		const { cfg } = this;
		if (!cfg.allowCart) this.refuse("cart_not_allowed", "启动时没有打开加购");
		if (this.cart.length >= cfg.maxCart) this.refuse("cart_limit", "到加购件数上限");
		const d = rules.cartDetails(obs);
		if (!this.product) this.refuse("cart_unrecordable", "不知道是哪件商品，无法记录");
		if (d.sheet && !d.sku) this.refuse("cart_unrecordable", "读不到选中的规格，无法记录");
		if (d.sheet && d.quantity === null) this.refuse("cart_unrecordable", "读不到数量，无法记录");
		if (d.quantity !== null && d.quantity !== 1) this.refuse("quantity", "数量不是 1");
		return { t: new Date().toISOString(), step: this.steps, app: cfg.app.name, product: brief(this.product, 120), sku: d.sku ? brief(d.sku, 120) : "页面没有显示规格",
			quantity: d.quantity || 1, quantity_shown: d.quantity !== null, sheet: d.sheet };
	}

	// ---- one checked action
	async act(action, rec) {
		const { phone } = this;
		let t = performance.now();
		const obs = await phone.observe();
		this.settleCart(obs);
		const { w, h } = obs.screen;
		let run, did, cart = null;
		const verdict = (r) => { if (!r.ok) this.refuse(r.rule, r.detail); return r; };
		try {
			const bad = rules.checkPage(obs, this.cfg.app.pkg);
			if (bad) this.refuse(bad.rule, bad.detail);
			// the options sheet does not show the title: it belongs to the product page seen just before, and to no other
			if (!rules.sheetOpen(obs)) this.product = rules.isProductPage(obs) ? rules.productTitle(obs) : null;
			if (action.name === "tap") {
				const p = { x: Math.min(w - 1, Math.round((action.point[0] / 1000) * w)), y: Math.min(h - 1, Math.round((action.point[1] / 1000) * h)) };
				rec.px = [p.x, p.y];
				const r = verdict(rules.judgeTap(obs, p, action.target));
				rec.landing = brief(r.text);
				if (r.kind === "cart") cart = this.checkCart(obs);
				run = () => phone.tap(p);
				did = `点了「${brief(r.text, 30)}」`;
			} else if (action.name === "swipe") {
				const vertical = action.direction === "up" || action.direction === "down";
				const from = { up: [0.5, 0.7], down: [0.5, 0.3], left: [0.8, 0.5], right: [0.2, 0.5] }[action.direction];
				run = () => phone.swipe({ direction: action.direction, x: Math.round(from[0] * w), y: Math.round(from[1] * h), distance: Math.round(vertical ? 0.4 * h : 0.6 * w) });
				did = `滑动 ${action.direction}`;
			} else if (action.name === "type_text") {
				const { field } = verdict(rules.judgeType(obs));
				run = () => phone.type(action.text, Math.min(field.raw.length, 40)); // hint text or old text: erasing is harmless either way
				did = `输入「${action.text}」`;
			} else {
				run = () => phone.back();
				did = "按了返回";
			}
		} finally { rec.check_ms = ms(t); }
		t = performance.now();
		// written down before the tap: from here on it may be in the cart, whatever happens next
		if (cart) { this.pendingCart = cart; this.write("cart.jsonl", { ...cart, outcome: "tapping" }); }
		const app = await run();
		this.actions++;
		rec.act_ms = ms(t);
		this.mustBeApp(app);
		return did;
	}

	async step() {
		const rec = { step: this.steps };
		const t = performance.now();
		try {
			const answer = parseCall((await this.look(rec)).calls);
			if (!answer.ok) {
				rec.invalid = answer.why;
				if (++this.bad >= BAD_ANSWERS) throw new Halt("error", "model_invalid", "模型连续给不出可用的动作");
				this.note = `上一步没有执行：${answer.why}。`;
				return null;
			}
			this.bad = 0;
			this.note = "";
			const { action } = answer;
			rec.action = action.name;
			for (const k of ["point", "direction", "text"]) if (action[k]) rec[k] = action[k];
			if (action.target) rec.target = brief(action.target);
			if (action.memo) this.memos.push(action.memo);
			if (action.name === "done") return { status: "done", detail: action.summary };
			if (action.name === "give_up") return { status: "gave_up", detail: action.reason };
			const did = await this.act(action, rec);
			this.history.push(`${this.steps}. ${did}`);
			await this.stop.sleep(this.cfg.timing.settleMs);
			return null;
		} catch (e) {
			if (e instanceof Halt) rec.halt = `${e.status}: ${e.rule}`;
			throw e;
		} finally {
			rec.total_ms = ms(t);
			rec.session = this.sessions;
			rec.cost_cny = Number(this.budget.run().toFixed(5));
			this.write("steps.jsonl", rec);
			const { landing, target, text, ...safe } = rec; // stderr ends up in container logs: no on-screen text there
			this.log({ event: "step", ...safe });
		}
	}

	async drive() {
		const { cfg, stop, phone } = this;
		await stop.race(phone.connect());
		await phone.acquire(cfg.timing);
		await phone.launch(cfg.app.pkg, cfg.timing.launchWaitMs);
		await stop.sleep(cfg.timing.settleMs);
		for (this.bad = 0; ;) {
			if (++this.steps > cfg.maxSteps) { this.steps--; stop.trigger("steps", "到步数上限"); stop.check(); }
			const end = await this.step();
			if (end) return end;
		}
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
		const stopped = performance.now();
		this.dropSession();
		const released = await this.phone.release();
		const release_ms = ms(stopped);
		this.stop.dispose();
		this.settleCart(null);
		const summary = { ...end, released, release_ms, steps: this.steps, actions: this.actions, sessions: this.sessions, total_ms: ms(t),
			cost_cny: Number(this.budget.run().toFixed(4)), ledger_cny: Number(this.budget.total().toFixed(4)), memos: this.memos, cart: this.cart };
		fs.writeFileSync(path.join(this.cfg.out, "summary.json"), JSON.stringify(summary, null, 1) + "\n", { mode: 0o600 });
		return summary;
	}
}

module.exports = { Agent };
