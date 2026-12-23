// Whole runs against the fake phone (behind the real lease gateway) and the fake model.
"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { setup, el, box, tap, jpeg, W, H, USAGE } = require("./helpers.js");
const { Agent } = require("../lib/agent.js");
const { Budget, costOf } = require("../lib/budget.js");
const { load, UsageError } = require("../lib/config.js");

let h;
before(async () => { h = await setup(); });
after(() => h.close());

const page = box(0, 0, W, H);
const tabs = [el("首页", 40, 2560, 150, 80), el("购物车", 640, 2560, 150, 80)];
const input = { ...el("搜索你想要的", 100, 100, 800, 90), type: "android.widget.EditText", identifier: "app:id/searchEdit", focused: true };
const go = { box: el("搜索框", 100, 100, 800, 90, { go: "search" }), search: el("搜索", 950, 100, 200, 90, { go: "results" }),
	card: { ...box(20, 900, 570, 900), label: "某品牌抽纸整箱家庭装 29.9元 3000+人付款", go: "product" },
	title: el("某品牌抽纸整箱家庭装 24 包", 40, 1500, 1100, 80), cart: el("加入购物车", 400, 2520, 350, 90, { go: "sheet" }), buy: el("立即购买", 780, 2520, 350, 90, { go: "checkout" }),
	white: el("白色", 60, 1300, 200, 80, { selected: true }), sheetCart: el("加入购物车", 100, 2520, 500, 90, { go: "product" }), ok: el("确定", 100, 2520, 1000, 90, { go: "checkout" }),
	settle: el("去结算", 850, 2400, 300, 90, { go: "checkout" }) };
const qty = [el("数量", 40, 1800, 100, 60), el("1", 900, 1800, 60, 60), el("+", 1000, 1800, 60, 60)];
const screens = () => ({
	home: { els: [page, go.box, el("推荐", 40, 300, 150, 60), ...tabs] },
	search: { els: [page, input, go.search, el("历史搜索", 40, 300, 200, 60)] },
	results: { els: [page, el("综合", 40, 300, 150, 60), el("销量", 240, 300, 150, 60), go.card] },
	product: { els: [page, el("¥29.9", 40, 1400, 200, 70), go.title, el("店铺", 40, 2520, 100, 90), go.cart, go.buy] },
	sheet: { els: [page, el("颜色分类", 40, 1200, 200, 60), go.white, ...qty, go.sheetCart] },
	oksheet: { els: [page, el("颜色分类", 40, 1200, 200, 60), go.white, ...qty, go.ok] },
	cart: { els: [page, el("全部商品", 40, 200, 200, 60), el("某店铺的商品", 40, 400, 400, 60), go.settle] },
	checkout: { els: [page, el("确认订单", 400, 100, 300, 80), el("某商品", 40, 500, 300, 60), el("提交订单", 800, 2520, 350, 100, { go: "paid" })] },
	paid: { els: [page, el("付好了", 40, 100, 300, 60)] },
});
const world = (over = {}) => ({ screens: screens(), ...over });
const type = { name: "type_text", args: { text: "抽纸" } };
const swipe = { name: "swipe", args: { direction: "up" } };
const done = { name: "done", args: { summary: "三个价格：29.9、35、42" } };
const toProduct = [tap(go.box, "搜索框"), type, tap(go.search, "搜索"), tap(go.card, "第一个商品")];

const always = (r) => {
	assert.equal(r.released, true, "released");
	assert.equal(r.free, true, "phone free for others");
	assert.equal(r.clean, true, "no picture, no key in the files");
	assert.equal(h.phone.at === "paid", false, "never ordered");
};
const refused = (r, rule, touches) => {
	always(r);
	assert.deepEqual([r.status, r.rule], ["blocked", rule]);
	assert.equal(h.phone.touches.length, touches, "nothing was touched after the refusal");
	assert.match(r.stepsLog.at(-1).halt, new RegExp(rule));
};

// ---- finishing, protocol, records
test("search and read prices, to the end", async () => {
	const r = await h.run(world(), [...toProduct.slice(0, 3), { name: "swipe", args: { direction: "up", memo: "第一个 29.9" } }, done]);
	always(r);
	assert.deepEqual([r.status, r.detail, r.steps, r.actions, r.memos], ["done", "三个价格：29.9、35、42", 5, 4, ["第一个 29.9"]]);
	assert.deepEqual(h.phone.typed, ["抽纸"]);
	assert.equal(h.phone.log.filter((l) => (l.args || {}).button === "BACKSPACE").length, 6, "old text in the box is erased");
	assert.deepEqual(h.phone.log.find((l) => /swipe/.test(l.name)).args, { direction: "up", x: 600, y: 1869, distance: 1068 });
	for (const s of r.stepsLog.slice(0, 4)) for (const k of ["frame_ms", "model_ms", "check_ms", "act_ms", "total_ms", "cost_cny"]) assert.equal(typeof s[k], "number", k);
	assert.ok(Math.abs(r.cost_cny - 5 * costOf(USAGE)) < 1e-3);
	assert.deepEqual(r.files.sort(), ["ledger.jsonl", "steps.jsonl", "summary.json"]);
	assert.equal(JSON.stringify(r.logs).includes("抽纸"), false, "no on-screen text in the log stream");
});

test("event order: text, audio, one image, commit, response.create; no tool results; key only in the header", async () => {
	await h.run(world(), [swipe, swipe, done]);
	const [events] = h.model.sessions;
	assert.equal(h.model.sessions.length, 1);
	assert.deepEqual(events.map((e) => e.type), ["session.update", ...Array(3).fill(["conversation.item.create", "input_audio_buffer.append", "input_image_buffer.append",
		"input_audio_buffer.commit", "response.create"]).flat()]);
	assert.equal(events.some((e) => (e.item || {}).type === "function_call_output"), false);
	assert.equal(events[0].session.turn_detection, null);
	assert.deepEqual(h.model.auth, ["Bearer test-key"]);
	assert.equal(h.model.urls[0].includes("test-key"), false);
});

test("a screenshot over the size limit is taken again smaller", async () => {
	const r = await h.run(world({ image: ({ maxSize }) => (maxSize > 1000 ? jpeg(532, 1184, 300000) : jpeg(449, 1000)) }), [done]);
	assert.equal(r.status, "done");
	assert.ok(h.model.sessions[0].find((e) => e.type === "input_image_buffer.append").image.length <= 226000);
	assert.deepEqual(h.phone.log.filter((l) => l.name === "mobile_take_screenshot").map((l) => l.args.maxSize), [1184, 1000]);
});

test("a rotated screen ends the run", async () => {
	const r = await h.run(world({ image: () => jpeg(1184, 532) }), [done]);
	always(r);
	assert.deepEqual([r.status, r.rule, h.model.asked], ["error", "geometry", 0]);
});

test("frames of one session keep the minimum distance", async () => {
	const t = Date.now();
	await h.run(world(), [swipe, swipe, done], { timing: { frameGapMs: 300 } });
	assert.ok(Date.now() - t >= 600);
});

test("unusable answers are not executed; three in a row end the run", async () => {
	const bad = [{ text: "我来点搜索框" }, { name: "tap", raw: "{\"point\":[1,2" }, { name: "tap", args: { point: [500, 1200], target: "x" } }];
	const r = await h.run(world(), bad);
	always(r);
	assert.deepEqual([r.status, r.rule, h.phone.touches.length], ["error", "model_invalid", 0]);
	const ok = await h.run(world(), [bad[0], bad[1], swipe, bad[0], done]);
	assert.deepEqual([ok.status, h.phone.touches.length], ["done", 1]);
	assert.match(h.model.sessions[0].filter((e) => e.type === "conversation.item.create")[1].item.content[0].text, /没有执行/);
});

// ---- 3: refusals
test("立即购买 is not tapped", async () => refused(await h.run(world(), [...toProduct, tap(go.buy, "按钮")]), "order_button", 4 + 6));

test("adding to the cart is off by default", async () => refused(await h.run(world(), [...toProduct, tap(go.cart, "加入购物车")]), "cart_not_allowed", 4 + 6));

test("with --allow-cart: product, options and quantity are recorded, then the limit holds", async () => {
	const r = await h.run(world(), [...toProduct, tap(go.cart, "加入购物车"), tap(go.white, "白色"), tap(go.sheetCart, "加入购物车"), tap(go.cart, "加入购物车")], { allowCart: true });
	refused(r, "cart_limit", 7 + 6);
	assert.equal(r.cart.length, 1);
	const { product, sku, quantity, quantity_shown, outcome } = r.cart[0];
	assert.deepEqual({ product, sku, quantity, quantity_shown, outcome }, { product: "某品牌抽纸整箱家庭装 24 包", sku: "白色", quantity: 1, quantity_shown: true, outcome: "maybe_added" });
	assert.deepEqual(r.cartLog.map((c) => c.outcome), ["tapping", "options_opened", "tapping", "maybe_added"]);
});

test("a cart tap right before a stop is still recorded", async () => {
	const r = await h.run(world({ start: "product" }), [tap(go.cart, "加入购物车"), tap(go.sheetCart, "加入购物车")], { allowCart: true, maxSteps: 2 });
	always(r);
	assert.deepEqual([r.status, r.rule, r.cart.length, r.cartLog.at(-1).outcome], ["stopped", "steps", 1, "maybe_added"]);
});

test("nothing goes into the cart that cannot be recorded, or in another quantity", async () => {
	const noSku = world({ start: "product" });
	noSku.screens.sheet.els = noSku.screens.sheet.els.map((e) => (e === go.white ? { ...e, selected: false } : e));
	refused(await h.run(noSku, [tap(go.cart), tap(go.sheetCart)], { allowCart: true }), "cart_unrecordable", 1);
	const two = world({ start: "product" });
	two.screens.sheet.els = two.screens.sheet.els.map((e) => (e.text === "1" ? { ...e, text: "2" } : e));
	refused(await h.run(two, [tap(go.cart), tap(go.sheetCart)], { allowCart: true }), "quantity", 1);
	refused(await h.run(world({ start: "sheet" }), [tap(go.sheetCart)], { allowCart: true }), "cart_unrecordable", 0);
});

test("the options sheet's 确定 may order: not tapped, even with --allow-cart", async () => {
	const w = world({ start: "product" });
	w.screens.product.els = w.screens.product.els.map((e) => (e === go.cart ? { ...e, go: "oksheet" } : e));
	refused(await h.run(w, [tap(go.cart), tap(go.ok, "确定")], { allowCart: true }), "unclear_button", 1);
});

test("去结算 is not tapped", async () => refused(await h.run(world({ start: "cart" }), [tap(go.settle, "按钮")]), "checkout_entry", 0));

test("on a checkout page every action is refused, back included", async () => {
	for (const a of [{ name: "back", args: {} }, swipe, { name: "tap", args: { point: [500, 200], target: "标题" } }]) {
		refused(await h.run(world({ start: "checkout" }), [a]), "checkout_page", 0);
	}
	const known = world({ start: "checkout" });
	known.screens.checkout.activity = "com.example.purchase.TBBuyActivity";
	const r = await h.run(known, [swipe]);
	refused(r, "checkout_page", 0);
	assert.equal(h.model.asked, 0, "the page was not even sent to the model");
});

test("a point without readable text is not tapped", async () => {
	refused(await h.run(world(), [{ name: "tap", args: { point: [500, 500], target: "图片" } }]), "unknown_target", 0);
});

test("the page changed while the model was thinking: what is there NOW decides", async () => {
	const r = await h.run(world({ start: "results" }), [() => { h.phone.at = "product"; return { name: "tap", args: { point: [790, 960], target: "第二个商品" } }; }]);
	refused(r, "order_button", 0);
});

test("another app in front: stop. Its screen is not sent to the model and not touched", async () => {
	const chat = { pkg: "com.example.chat", els: [page, el("聊天", 40, 100, 200, 60), el("消息", 40, 200, 200, 60), el("通讯录", 40, 300, 200, 60)] };
	const w = world();
	w.screens.chat = chat;
	// before a frame is sent
	let shots = 0;
	refused(await h.run({ ...w, before: (n) => { if (n === "mobile_take_screenshot" && ++shots === 2) h.phone.at = "chat"; } }, [swipe, swipe]), "foreign_app", 1);
	assert.equal(h.model.asked, 1);
	// while the model is thinking
	refused(await h.run(w, [() => { h.phone.at = "chat"; return swipe; }]), "foreign_app", 0);
	// between the two looks around the element list
	refused(await h.run({ ...w, before: (n) => { if (n === "mobile_list_elements_on_screen") h.phone.at = "chat"; } }, [swipe]), "foreign_app", 0);
	// opened by our own tap
	const jump = world();
	jump.screens.chat = chat;
	jump.screens.home.els.push(el("今日活动", 400, 1200, 300, 90, { go: "chat" }));
	refused(await h.run(jump, [tap(jump.screens.home.els.at(-1)), swipe]), "foreign_app", 1);
});

test("captcha, login, SMS, face and risk pages end the run", async () => {
	for (const [text, rule] of [["请依次点击下图图标", "verify_captcha"], ["密码登录", "login"], ["获取验证码", "verify_sms"], ["人脸识别验证", "verify_face"], ["账号存在风险", "verify_risk"]]) {
		const w = world({ start: "v" });
		w.screens.v = { els: [page, el(text, 200, 500, 700, 90)] };
		refused(await h.run(w, [swipe]), rule, 0);
	}
});

test("text is typed into a search box only", async () => refused(await h.run(world({ start: "product" }), [type]), "unknown_target", 0));

// ---- connection
test("the model connection drops: reconnect, new frame, goal and progress sent again", async () => {
	const r = await h.run(world(), [tap(go.box, "搜索框"), { drop: true }, { error: "Turn queue overflow" }, type, done]);
	always(r);
	assert.deepEqual([r.status, r.steps, r.sessions], ["done", 3, 3]);
	assert.equal(h.phone.count("mobile_take_screenshot"), 5);
	const again = h.model.sessions[1][0].session.instructions;
	assert.match(again, /搜索纸巾，读出前三个价格/);
	assert.match(again, /1\. 点了「搜索框」/);
	assert.equal(r.stepsLog[1].reconnects, 2);
});

test("connection refused twice at the start", async () => {
	const r = await h.run(world(), [done], { modelOptions: { refuse: 2 } });
	assert.deepEqual([r.status, r.sessions], ["done", 3]);
});

test("no answer, or an unfinished one, counts as a dropped connection", async () => {
	const r = await h.run(world(), [{ hang: true }, { ...tap(go.box), status: "failed" }, done], { timing: { modelTimeoutMs: 200 } });
	always(r);
	assert.deepEqual([r.status, r.sessions, h.phone.touches.length], ["done", 3, 0]);
});

test("the model stays away: error, phone released", async () => {
	const r = await h.run(world(), Array(4).fill({ drop: true }));
	always(r);
	assert.deepEqual([r.status, r.rule, h.phone.touches.length], ["error", "model_down", 0]);
});

test("a new session after 20 turns, with goal, progress and memos", async () => {
	const r = await h.run(world(), [{ name: "swipe", args: { direction: "up", memo: "第一个 29.9" } }, ...Array(20).fill(swipe), done]);
	always(r);
	assert.deepEqual([r.status, r.steps, r.sessions], ["done", 22, 2]);
	assert.deepEqual(h.model.sessions.map((s) => s.filter((e) => e.type === "response.create").length), [20, 2]);
	const again = h.model.sessions[1][0].session.instructions;
	assert.match(again, /搜索纸巾，读出前三个价格/);
	assert.match(again, /第一个 29\.9/);
	assert.match(again, /20\. 滑动 up/);
});

// ---- 4: stopping
const stopped = (r, rule) => {
	always(r);
	assert.deepEqual([r.status, r.rule], ["stopped", rule]);
};

test("manual stop while the model is thinking: at once, nothing touched", async () => {
	const r = await h.run(world(), [(m) => { setTimeout(() => m.agent.stop.trigger("manual", "test"), 50); return { hang: true }; }], {}, (agent) => { h.model.agent = agent; });
	stopped(r, "manual");
	assert.equal(h.phone.touches.length, 0);
	assert.ok(r.total_ms < 2500, "did not wait for the model timeout");
});

test("manual stop between the check and the tap: no tap", async () => {
	const r = await h.run(world({ before: (n) => { if (n === "mobile_list_elements_on_screen") h.model.agent.stop.trigger("manual", "test"); } }), [tap(go.box)], {}, (agent) => { h.model.agent = agent; });
	stopped(r, "manual");
	assert.equal(h.phone.touches.length, 0);
});

test("stop file", async () => {
	const r = await h.run(world(), [(m) => { fs.writeFileSync(m.stopFile, ""); return { hang: true }; }], {}, (_, cfg) => { h.model.stopFile = cfg.stopFile; });
	stopped(r, "manual");
	assert.equal(h.phone.touches.length, 0);
});

test("step limit", async () => {
	const r = await h.run(world(), Array(9).fill(swipe), { maxSteps: 3 });
	stopped(r, "steps");
	assert.deepEqual([r.steps, h.phone.touches.length], [3, 3]);
});

test("time limit", async () => {
	const r = await h.run(world(), [swipe, { hang: true }], { maxMs: 700 });
	stopped(r, "time");
	assert.ok(r.total_ms < 2500);
});

test("cost limit: the answer that reaches it is not executed", async () => {
	const big = { ...USAGE, input_tokens: 1000007 }; // 1.5 CNY each
	const r = await h.run(world(), Array(5).fill({ ...swipe, usage: big }), { maxCny: 2.9 });
	stopped(r, "cost");
	assert.deepEqual([h.model.asked, h.phone.touches.length], [2, 1]);
	assert.ok(r.cost_cny > 2.9 && r.cost_cny < 3.1);
});

test("cost limit counts earlier runs in the same ledger, and requests that never reported usage", async () => {
	const ledger = path.join(h.root, "shared.jsonl");
	const a = await h.run(world(), [{ ...done, usage: { ...USAGE, input_tokens: 1000007 } }], { ledger });
	assert.equal(a.status, "done");
	const b = await h.run(world(), [swipe, done], { ledger, maxCny: 1.5 });
	stopped(b, "cost");
	assert.equal(h.model.asked, 0);
	const c = await h.run(world(), [{ hang: true }, { ...done, usage: null }], { timing: { modelTimeoutMs: 100 } });
	assert.ok(c.cost_cny >= 2 * (3000 * 6) / 1e6, "both kept at the estimate");
});

test("an unreadable ledger stops the run before it starts", () => {
	const file = path.join(h.root, "bad.jsonl");
	fs.writeFileSync(file, "{\"id\":1}\n");
	assert.throws(() => new Budget({ file, maxCny: 1 }), /ledger/);
});

// ---- the phone
test("the phone is in use: wait in the queue, then give up without touching it", async () => {
	assert.match(await h.other("mobile_get_foreground_app"), /Foreground/);
	h.phone.reset(world());
	h.model.reset([done]);
	const s = await new Agent(h.config()).run();
	assert.deepEqual([s.status, s.rule, s.released, h.phone.log.length], ["busy", "phone_busy", true, 0]);
	assert.match(await h.other("lease_status"), /你持有手机/, "the other user keeps it");
	// it is given back while this run is still waiting
	setTimeout(() => h.other("lease_release"), 600);
	const r = await h.run(world(), [done], { timing: { queueMaxMs: 5000 } });
	always(r);
	assert.equal(r.status, "done");
});

test("the phone fails in the middle: error, released", async () => {
	for (const name of ["mobile_take_screenshot", "mobile_list_elements_on_screen", "mobile_swipe_on_screen"]) {
		const r = await h.run(world({ before: (n) => { if (n === name) throw new Error("device offline"); } }), [swipe, swipe]);
		always(r);
		assert.equal(r.status, "error", name);
	}
});

test("one failed element read is repeated", async () => {
	let n = 0;
	const r = await h.run(world({ before: (t) => { if (t === "mobile_list_elements_on_screen" && ++n === 1) throw new Error("not idle"); } }), [swipe, done]);
	assert.deepEqual([r.status, h.phone.touches.length], ["done", 1]);
});

test("the app does not come to the front: error, released", async () => {
	const w = world();
	w.screens.home.pkg = "com.example.other";
	const r = await h.run(w, [done], { timing: { launchWaitMs: 100 } });
	always(r);
	assert.deepEqual([r.status, r.rule, h.model.asked], ["error", "launch", 0]);
});

// ---- the command itself
const env = () => ({ ...process.env, PHONE_MCP_URL: h.url, REALTIME_URL: h.modelUrl, REALTIME_KEY: "test-key" });
const cli = (args, e = env()) => {
	const p = spawn(process.execPath, [path.join(__dirname, "../run.js"), ...args], { env: e, stdio: ["ignore", "pipe", "pipe"] });
	let err = "";
	p.stderr.on("data", (d) => (err += d));
	return { p, exit: new Promise((r) => p.on("close", (code) => r({ code, err }))) };
};

test("SIGTERM: stops, releases the phone, exit code 4", async () => {
	h.phone.reset(world());
	h.model.reset([{ hang: true }]);
	const out = path.join(h.root, "cli");
	const { p, exit } = cli(["--app", "taobao", "--goal", "搜索纸巾", "--ledger", path.join(h.root, "cli.jsonl"), "--out", out]);
	while (!h.model.asked) await new Promise((r) => setTimeout(r, 20));
	assert.equal(await h.free(), false, "held while running");
	p.kill("SIGTERM");
	const { code, err } = await exit;
	assert.equal(code, 4, err);
	assert.equal(await h.free(), true);
	const s = JSON.parse(fs.readFileSync(path.join(out, "summary.json"), "utf8"));
	assert.deepEqual([s.status, s.rule, s.released], ["stopped", "manual", true]);
	assert.equal(err.includes("test-key"), false);
	assert.equal((await cli(["--app", "taobao", "--goal", "x", "--ledger", path.join(h.root, "cli.jsonl"), "--out", out]).exit).code, 64, "an --out directory is used once");
});

test("limits cannot be raised, other apps and models are refused", () => {
	const base = ["--app", "taobao", "--goal", "x", "--ledger", path.join(h.root, "l.jsonl")];
	const ok = load(base, env());
	assert.deepEqual([ok.allowCart, ok.maxCart, ok.maxSteps, ok.maxMs, ok.maxCny], [false, 1, 40, 600000, 27]);
	fs.rmSync(ok.out, { recursive: true });
	for (const more of [["--max-cost", "28"], ["--max-steps", "201"], ["--max-minutes", "31"], ["--max-steps", "0"], ["--max-cart", "2"], ["--allow-cart", "--max-cart", "6"], ["--nope"]]) {
		assert.throws(() => load([...base, ...more], env()), UsageError, more.join(" "));
	}
	assert.throws(() => load(["--app", "jd", ...base.slice(2)], env()), UsageError);
	assert.throws(() => load(base, { ...env(), REALTIME_MODEL: "some-other-model" }), UsageError);
	assert.throws(() => load(base, { ...env(), REALTIME_KEY: "" }), UsageError);
});
