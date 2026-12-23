// The loop: read, picture, read -> is this page allowed? -> model -> read again: still the same? -> rules -> one action. Every way out of it (finished, refused,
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
const { RealtimeSession, ModelDown, LimitError } = require("./model.js");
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
		this.phone = new Phone({ ...cfg.phone, holder: cfg.holder, timeoutMs: t.phoneTimeoutMs, heldTimeoutMs: t.heldTimeoutMs, stop: this.stop });
		Object.assign(this, { session: null, sessions: 0, steps: 0, actions: 0, history: [], memos: [], note: "", cart: [],
			seen: null, product: null, tapped: "", origin: "", inSheet: false });
	}

	write(file, obj) { fs.appendFileSync(path.join(this.cfg.out, file), JSON.stringify(obj) + "\n", { mode: 0o600 }); }

	refuse(rule, detail) { throw new Halt("blocked", rule, detail); }

	// reads the page; anything forbidden about it ends the run
	async readPage() {
		const obs = await this.phone.observe();
		const bad = rules.checkPage(obs, this.cfg.app.pkg);
		if (bad) this.refuse(bad.rule, bad.detail);
		this.track(obs);
		return obs;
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
				instructions: instructions({ appName: cfg.app.name, goal: cfg.goal, allowCart: cfg.allowCart }, this.progress()), tools: TOOLS });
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

	// A picture that goes to the model lies between two readings of the same, allowed page. A forbidden page in either ends
	// the run; if they differ (still loading, a popup coming or going) the picture is thrown away and taken again
	async picture() {
		const { frameTries, settleMs } = this.cfg.timing;
		let before = await this.readPage();
		for (let i = 0; i < frameTries; i++) {
			const image = await this.phone.frame();
			const after = await this.readPage();
			this.seen = after;
			if (rules.sameScreen(before, after)) return image;
			before = after;
			await this.stop.sleep(settleMs);
		}
		return this.refuse("screen_unstable", "页面一直在变，截图和读到的页面对不上");
	}

	// the page right now, which must still be the one in the picture the model answered to
	async sameAsSeen() {
		const obs = await this.readPage();
		if (!rules.sameScreen(this.seen, obs)) this.refuse("screen_changed", "模型思考时页面变了");
		return obs;
	}

	// a fresh frame for every try: after a reconnect the old one may be out of date
	async look(rec) {
		const { backoffMs } = this.cfg.timing;
		for (let failures = 0; ;) {
			let t = performance.now();
			let image;
			try { image = await this.picture(); } finally { rec.frame_ms = ms(t); }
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

	// ---- which product is this? Known only while it is certain, otherwise null. On a product page: worked out anew each time
	// from the tap that led there (origin). On the options sheet: the product of the page it was opened from
	track(obs) {
		const sheet = rules.sheetOpen(obs);
		if (!sheet) this.product = rules.isProductPage(obs) ? rules.productTitle(obs, this.origin) : null;
		else if (!this.inSheet && !rules.opensSheet(this.tapped)) this.product = null;
		this.inSheet = sheet;
	}

	// 加入购物车 only on the options sheet, where all three facts the owner needs for cleaning up can be read
	checkCart(obs) {
		const { cfg } = this;
		if (!cfg.allowCart) this.refuse("cart_not_allowed", "启动时没有打开加购");
		if (this.cart.length >= cfg.maxCart) this.refuse("cart_limit", "到加购件数上限");
		const d = rules.cartDetails(obs);
		if (!d.sheet) this.refuse("cart_unrecordable", "不在规格弹窗里，读不到规格和数量");
		if (!this.product) this.refuse("cart_unrecordable", "不能确定是哪件商品");
		if (!d.sku) this.refuse("cart_unrecordable", "读不到唯一的已选规格");
		if (d.quantity === null) this.refuse("cart_unrecordable", "读不到数量");
		if (d.quantity !== 1) this.refuse("quantity", "数量不是 1");
		return { t: new Date().toISOString(), step: this.steps, app: cfg.app.name, product: brief(this.product, 120), sku: brief(d.sku, 120), quantity: d.quantity };
	}

	// ---- one checked action. The reading that is judged is the last thing that happens before the change is sent
	async act(action, rec) {
		const { phone } = this;
		const verdict = (r) => { if (!r.ok) this.refuse(r.rule, r.detail); return r; };
		const t = performance.now();
		const judged = () => { rec.check_ms = ms(t); };
		let obs;
		try { obs = await this.sameAsSeen(); } finally { judged(); }
		const { w, h } = obs.screen;
		let did;
		if (action.name === "tap") {
			const p = { x: Math.min(w - 1, Math.round((action.point[0] / 1000) * w)), y: Math.min(h - 1, Math.round((action.point[1] / 1000) * h)) };
			rec.px = [p.x, p.y];
			const r = verdict(rules.judgeTap(obs, p, action.target));
			rec.landing = brief(r.text);
			if (!rules.sameSpot(this.seen, obs, p)) this.refuse("screen_changed", "落点上的元素和截图时不一样");
			if (r.kind === "cart") {
				// written down before the tap: from here on it may be in the cart, whatever happens next
				const cart = this.checkCart(obs);
				this.cart.push(cart);
				this.write("cart.jsonl", cart);
			}
			await phone.tap(p);
			did = `点了「${brief(r.text, 30)}」`;
			this.tapped = r.text;
			// closing something, or choosing options, stays with the same product; anything else may have led to another one
			if (!this.inSheet && !rules.opensSheet(r.text) && !rules.dismisses(r.text)) this.origin = r.text;
		} else if (action.name === "swipe") {
			if (rules.keyboardMayBeOpen(obs)) this.refuse("keyboard", "输入框有焦点，滑动可能划在键盘上");
			const vertical = action.direction === "up" || action.direction === "down";
			const from = { up: [0.5, 0.7], down: [0.5, 0.3], left: [0.8, 0.5], right: [0.2, 0.5] }[action.direction];
			await phone.swipe({ direction: action.direction, x: Math.round(from[0] * w), y: Math.round(from[1] * h), distance: Math.round(vertical ? 0.4 * h : 0.6 * w) });
			did = `滑动 ${action.direction}`;
		} else if (action.name === "type_text") {
			const seen = verdict(rules.judgeType(this.seen)).field;
			const { field } = verdict(rules.judgeType(obs));
			if (!rules.sameField(seen, field) || seen.raw !== field.raw) this.refuse("screen_changed", "输入框和截图时不一样");
			await this.type(action.text, field, obs.app.activity);
			did = `输入「${action.text}」`;
		} else {
			await phone.press("BACK");
			did = "按了返回";
			this.tapped = "";
			if (!this.inSheet) this.origin = "";
		}
		this.actions++;
		rec.act_ms = ms(t) - rec.check_ms;
		return did;
	}

	// Old text goes key by key, and before every key and the text itself the same field must still have the focus. (A field
	// showing its hint reads as empty.)
	async type(text, field, activity) {
		for (let n = 0; field.raw; n++) {
			if (n >= 40) this.refuse("unknown_target", "输入框里的旧文字删不完");
			await this.phone.press("BACKSPACE");
			const obs = await this.readPage();
			const r = rules.judgeType(obs);
			if (!r.ok) this.refuse(r.rule, r.detail);
			if (obs.app.activity !== activity || !rules.sameField(field, r.field) || !field.raw.startsWith(r.field.raw)) this.refuse("screen_changed", "删旧文字时焦点或内容变了");
			if (r.field.raw === field.raw) this.refuse("unknown_target", "输入框里的旧文字删不掉");
			field = r.field;
		}
		await this.phone.type(text);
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
			rec.screen = action.screen;
			// what the element list may not show, the model may see
			const seen = { verify: "verify_seen", login: "login_seen", checkout: "checkout_seen", unknown: "screen_unknown" }[action.screen];
			if (seen) this.refuse(seen, "模型看到验证、登录、结算页，或认不出这一页");
			rec.action = action.name;
			for (const k of ["point", "direction", "text"]) if (action[k]) rec[k] = action[k];
			if (action.target) rec.target = brief(action.target);
			if (action.memo) this.memos.push(action.memo);
			if (action.name === "done" || action.name === "give_up") await this.sameAsSeen();
			if (action.name === "done" && action.screen !== "normal") this.refuse("done_unclear", "还有弹窗盖着，不能算完成");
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
		this.dropSession();
		const { released, ms: release_ms, held } = await this.phone.release();
		this.stop.dispose();
		const summary = { ...end, released, ...(held ? { not_released_because: `${held} 没有确认执行完，手机由网关在空闲后自动释放` } : {}), release_ms, steps: this.steps, actions: this.actions, sessions: this.sessions, total_ms: ms(t),
			cost_cny: Number(this.budget.run().toFixed(4)), ledger_cny: Number(this.budget.total().toFixed(4)), memos: this.memos, cart: this.cart };
		fs.writeFileSync(path.join(this.cfg.out, "summary.json"), JSON.stringify(summary, null, 1) + "\n", { mode: 0o600 });
		return summary;
	}
}

module.exports = { Agent };
