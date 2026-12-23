// Whole runs against the fake phone (behind the real lease gateway) and the fake model.
"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { setup, el, box, root, tap, jpeg, W, H, USAGE } = require("./helpers.js");
const { Agent } = require("../lib/agent.js");
const { Budget, costOf } = require("../lib/budget.js");
const { load, UsageError } = require("../lib/config.js");

let h;
before(async () => { h = await setup(); });
after(() => h.close());

const page = root();
const tabs = [el("首页", 40, 2560, 150, 80), el("购物车", 640, 2560, 150, 80)];
const input = { ...el("搜索你想要的", 100, 100, 800, 90), type: "android.widget.EditText", identifier: "app:id/searchEdit", focused: true };
const go = { box: el("搜索框", 100, 100, 800, 90, { go: "search" }), search: el("搜索", 950, 100, 200, 90, { go: "results" }),
	card: { ...box(20, 900, 570, 900), label: "某品牌抽纸整箱家庭装 24 包 29.9元 3000+人付款", go: "product" },
	title: el("某品牌抽纸整箱家庭装 24 包", 40, 1500, 1100, 80), spec: el("选择规格", 60, 1700, 400, 70, { go: "sheet" }), cart: el("加入购物车", 400, 2520, 350, 90, { go: "sheet" }), buy: el("立即购买", 780, 2520, 350, 90, { go: "checkout" }),
	white: el("白色", 60, 1300, 200, 80, { selected: true }), chosen: el("已选：白色", 60, 1000, 400, 60), sheetCart: el("加入购物车", 100, 2520, 500, 90, { go: "product" }), ok: el("确定", 100, 2520, 1000, 90, { go: "checkout" }),
	settle: el("去结算", 850, 2400, 300, 90, { go: "checkout" }) };
const qty = [el("数量", 40, 1800, 100, 60), el("1", 900, 1800, 60, 60), el("+", 1000, 1800, 60, 60)];
const screens = () => ({
	home: { els: [page, go.box, el("推荐", 40, 300, 150, 60), ...tabs] },
	search: { els: [page, input, go.search, el("历史搜索", 40, 300, 200, 60), el("热门商品", 40, 900, 200, 60), el("大家都在看", 40, 1000, 200, 60)] },
	results: { els: [page, el("综合", 40, 300, 150, 60), el("销量", 240, 300, 150, 60), go.card] },
	product: { els: [page, el("¥29.9", 40, 1400, 200, 70), go.title, go.spec, el("店铺", 40, 2520, 100, 90), go.cart, go.buy] },
	sheet: { els: [page, go.chosen, el("颜色分类", 40, 1200, 200, 60), go.white, ...qty, go.sheetCart] },
	oksheet: { els: [page, go.chosen, el("颜色分类", 40, 1200, 200, 60), go.white, ...qty, go.ok] },
	cart: { els: [page, el("全部商品", 40, 200, 200, 60), el("某店铺的商品", 40, 400, 400, 60), go.settle] },
	checkout: { els: [page, el("确认订单", 400, 100, 300, 80), el("某商品", 40, 500, 300, 60), el("提交订单", 800, 2520, 350, 100, { go: "paid" })] },
	paid: { els: [page, el("付好了", 40, 100, 300, 60)] },
});
const world = (over = {}) => ({ screens: screens(), ...over });
const type = { name: "type_text", args: { text: "抽纸" } };
const swipe = { name: "swipe", args: { direction: "up" } };
const done = { name: "done", args: { summary: "三个价格：29.9、35、42" } };
const toProduct = [tap(go.box), type, tap(go.search), tap(go.card, "某品牌抽纸整箱家")];
const toSheet = [tap(go.card, "某品牌抽纸整箱家"), tap(go.spec)]; // from the results
const sleep = (t) => new Promise((r) => setTimeout(r, t));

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
	assert.deepEqual(h.phone.log.find((l) => /swipe/.test(l.name)).args, { device: "dev1", direction: "up", x: 600, y: 1869, distance: 1068 });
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
	assert.equal(events[0].session.max_tokens, 2048);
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

test("adding to the cart is off by default", async () => refused(await h.run(world({ start: "results" }), [...toSheet, tap(go.sheetCart)]), "cart_not_allowed", 2));

test("with --allow-cart: product, options and quantity are recorded, then the limit holds", async () => {
	const r = await h.run(world(), [...toProduct, tap(go.spec), tap(go.white), tap(go.sheetCart), tap(go.spec), tap(go.sheetCart)], { allowCart: true });
	refused(r, "cart_limit", 4 + 6 + 4);
	assert.equal(r.cart.length, 1);
	const { product, sku, quantity } = r.cart[0];
	assert.deepEqual({ product, sku, quantity }, { product: "某品牌抽纸整箱家庭装 24 包", sku: "已选：白色", quantity: 1 });
	assert.deepEqual(r.cartLog, r.cart);
});

test("加入购物车 on the product page itself is refused: options and quantity cannot be read there", async () => {
	refused(await h.run(world(), [...toProduct, tap(go.cart)], { allowCart: true }), "cart_unrecordable", 4 + 6);
});

test("a cart tap that a stop overtakes is still recorded", async () => {
	const r = await h.run(world({ start: "results", before: (n) => { if (n === "mobile_click_on_screen_at_coordinates" && h.phone.touches.length === 3) h.model.agent.stop.trigger("manual", "test"); } }),
		[...toSheet, tap(go.sheetCart)], { allowCart: true }, (agent) => { h.model.agent = agent; });
	always(r);
	assert.deepEqual([r.status, r.cart.length, r.cartLog.length], ["stopped", 1, 1]);
});

test("nothing goes into the cart when product, options or quantity are not certain", async () => {
	const variant = (screen, change) => { const w = world({ start: "results" }); w.screens[screen].els = change(w.screens[screen].els); return w; };
	const all = async (w, script, rule, touches) => {
		const r = await h.run(w, script, { allowCart: true });
		refused(r, rule, touches);
		assert.deepEqual([r.cart, r.cartLog], [[], []]);
	};
	const add = [...toSheet, tap(go.sheetCart)];
	await all(variant("sheet", (els) => els.filter((e) => e !== go.chosen)), add, "cart_unrecordable", 2);
	await all(variant("sheet", (els) => els.filter((e) => e.text !== "1")), add, "cart_unrecordable", 2);
	await all(variant("sheet", (els) => els.map((e) => (e.text === "1" ? { ...e, text: "2" } : e))), add, "quantity", 2);
	// the longest text of the page is a slogan, the title cannot be read: the slogan is not taken for the product
	await all(variant("product", (els) => els.map((e) => (e === go.title ? { ...e, text: "全场满减叠加补贴退货包运费假一赔十放心购" } : e))), add, "cart_unrecordable", 2);
	// opened from somewhere else than the product's own options row
	const other = el("猜你喜欢的搭配", 60, 1900, 500, 70, { go: "sheet" });
	await all(variant("product", (els) => [...els, other]), [toSheet[0], tap(other), tap(go.sheetCart)], "cart_unrecordable", 2);
	await all(world({ start: "sheet" }), [tap(go.sheetCart)], "cart_unrecordable", 0);
});

test("another product opened from the product page is not recorded under the first one's name", async () => {
	const w = world({ start: "results" });
	const second = el("另一个牌子的卷纸十二卷 家庭装", 40, 2000, 800, 80, { go: "product2" });
	w.screens.product.els = [...w.screens.product.els, second];
	w.screens.product2 = { els: w.screens.product.els.map((e) => (e === go.title ? el("另一个牌子的卷纸十二卷 家庭装", 40, 1500, 1100, 80) : e)).filter((e) => e !== second).concat(el("某品牌抽纸整箱家庭装 24 包", 40, 2100, 800, 80)) };
	const r = await h.run(w, [toSheet[0], tap(second, "另一个牌子的卷纸"), tap(go.spec), tap(go.sheetCart), done], { allowCart: true });
	always(r);
	assert.deepEqual([r.status, r.cart.map((c) => c.product)], ["done", ["另一个牌子的卷纸十二卷 家庭装"]]);
});

test("the options sheet's 确定 may order: not tapped, even with --allow-cart", async () => {
	const w = world({ start: "results" });
	w.screens.product.els = w.screens.product.els.map((e) => (e === go.spec ? { ...e, go: "oksheet" } : e));
	refused(await h.run(w, [...toSheet, tap(go.ok)], { allowCart: true }), "unclear_button", 2);
});

test("去结算 is not tapped", async () => refused(await h.run(world({ start: "cart" }), [tap(go.settle, "按钮")]), "checkout_entry", 0));

test("a checkout page: the picture is not sent, nothing is touched", async () => {
	for (const activity of ["com.example.MainActivity", "com.example.purchase.TBBuyActivity"]) {
		const w = world({ start: "checkout" });
		w.screens.checkout.activity = activity;
		refused(await h.run(w, [swipe]), "checkout_page", 0);
		assert.equal(h.model.asked, 0);
	}
});

test("a checkout page that comes up while the model is thinking: every action is refused, back and done included", async () => {
	for (const a of [{ name: "back", args: {} }, swipe, done, { name: "tap", args: { point: [500, 200], target: "某商品" } }]) {
		refused(await h.run(world(), [() => { h.phone.at = "checkout"; return a; }]), "checkout_page", 0);
	}
});

test("a point without readable text is not tapped", async () => {
	refused(await h.run(world(), [{ name: "tap", args: { point: [500, 500], target: "图片" } }]), "unknown_target", 0);
});

test("the page changed while the model was thinking: no tap, even where the new page would allow one", async () => {
	for (const to of ["product", "home"]) {
		refused(await h.run(world({ start: "results" }), [() => { h.phone.at = to; return tap(go.card, "某品牌抽纸整箱家"); }]), "screen_changed", 0);
	}
});

// runs hook() in the reading that is judged before the change (each step reads before the picture, after it, and before the
// change), between the look at the foreground app and the elements
const lastReading = (hook) => {
	let reads = 0;
	return (n) => { if (n === "mobile_list_elements_on_screen" && ++reads === 3) hook(); };
};

test("same app, same activity, something else on the spot: no tap", async () => {
	const change = (els) => () => { h.phone.screens.results.els = els(h.phone.screens.results.els); };
	const aim = tap(go.card, "某品牌抽纸整箱家");
	const cases = [
		[(els) => [...els, box(0, 800, W, 1200)], "unknown_receiver"], // a layer without text
		[(els) => [box(0, 0, W, H), ...els], "unknown_receiver"],
		[(els) => [...els, el("活动说明一二三四五六七八九十", 0, 800, W, 1200)], "screen_changed"], // a harmless text, but not what was seen
		[(els) => [...els, el("确认订单", 400, 100, 300, 80), el("提交订单", 800, 2520, 350, 100)], "checkout_page"],
		[(els) => els.map((e) => (e === go.card ? { ...e, coordinates: { ...e.coordinates, y: 700 } } : e)), "screen_changed"], // moved
	];
	for (const [els, rule] of cases) refused(await h.run(world({ start: "results", before: lastReading(change(els)) }), [aim]), rule, 0);
});

test("same page, the focus went to another field: nothing is typed or erased", async () => {
	const move = () => {
		h.phone.screens.search.els = h.phone.screens.search.els.map((e) => (e.focused ? { ...e, focused: false } : e))
			.concat({ ...input, text: "说点什么", identifier: "app:id/commentEdit", coordinates: { x: 100, y: 600, width: 800, height: 90 } });
	};
	refused(await h.run(world({ start: "search", before: lastReading(move) }), [type]), "screen_changed", 0);
	// in the middle of erasing
	refused(await h.run(world({ start: "search", before: (n) => { if (n === "mobile_press_button" && h.phone.touches.length === 2) move(); } }), [type]), "screen_changed", 2);
	const away = world({ start: "search", before: (n) => { if (n === "mobile_press_button" && h.phone.touches.length === 2) h.phone.at = "chat"; } });
	away.screens.chat = { pkg: "com.example.chat", els: [page, el("聊天", 40, 100, 200, 60)] };
	refused(await h.run(away, [type]), "foreign_app", 2);
});

test("with the keyboard possibly open: no swipe", async () => refused(await h.run(world({ start: "search" }), [swipe]), "keyboard", 0));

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
	refused(await h.run(w, [() => { h.phone.at = "chat"; return done; }]), "foreign_app", 0);
	// while the first reading is under way
	refused(await h.run({ ...w, before: (n) => { if (n === "mobile_list_elements_on_screen") h.phone.at = "chat"; } }, [swipe]), "foreign_app", 0);
	// opened by our own tap
	const jump = world();
	jump.screens.chat = chat;
	jump.screens.home.els.push(el("今日活动", 400, 1200, 300, 90, { go: "chat" }));
	refused(await h.run(jump, [tap(jump.screens.home.els.at(-1)), swipe]), "foreign_app", 1);
	assert.equal(h.model.asked, 1);
});

test("another app comes up between the last look at the foreground app and the elements: nothing is sent", async () => {
	const w = world();
	w.screens.chat = { pkg: "com.example.chat", els: [page, el("聊天", 40, 100, 200, 60), el("消息", 40, 200, 200, 60), el("通讯录", 40, 300, 200, 60)] };
	for (const a of [tap(go.box), swipe, { name: "back", args: {} }, done]) {
		refused(await h.run({ ...w, before: lastReading(() => { h.phone.at = "chat"; }) }, [a]), "screen_changed", 0);
	}
});

test("the notification shade is open: the foreground app is still ours, but nothing is sent or touched", async () => {
	const w = world();
	w.screens.home.els.push(el("一条通知", 0, 300, W, 200, { identifier: "com.android.systemui:id/notification" }));
	refused(await h.run(w, [swipe]), "system_overlay", 0);
	assert.equal(h.model.asked, 0);
});

// ---- the picture
const onShot = (hook) => { let n = 0; return (t) => { if (t === "mobile_take_screenshot") hook(++n); }; };

test("a forbidden page before the picture that is gone after it: the picture is not sent", async () => {
	const w = world({ start: "v", before: onShot(() => { h.phone.at = "results"; }) });
	w.screens.v = { els: [...w.screens.results.els, el("验证", 200, 500, 700, 90)] };
	refused(await h.run(w, [done]), "verify_captcha", 0);
	assert.equal(h.model.asked, 0);
});

test("the page changes while the picture is taken: that picture is thrown away", async () => {
	const r = await h.run(world({ before: onShot((n) => { if (n === 1) h.phone.at = "results"; }) }), [done]);
	assert.deepEqual([r.status, h.model.asked, h.phone.count("mobile_take_screenshot")], ["done", 1, 2]);
	const moving = await h.run(world({ before: onShot((n) => { h.phone.at = n % 2 ? "results" : "home"; }) }), [done]);
	refused(moving, "screen_unstable", 0);
	assert.equal(h.model.asked, 0);
});

test("what only the picture shows: the model has to say which kind of page it is, and only a normal one can be done", async () => {
	for (const [kind, rule] of [["verify", "verify_seen"], ["login", "login_seen"], ["checkout", "checkout_seen"], ["unknown", "screen_unknown"], ["popup", "done_unclear"]]) {
		refused(await h.run(world(), [{ name: "done", args: { screen: kind, summary: "好了" } }]), rule, 0);
	}
	refused(await h.run(world(), [{ name: "swipe", args: { screen: "verify", direction: "up" } }]), "verify_seen", 0);
	const r = await h.run(world(), Array(3).fill({ name: "done", args: { screen: "fine", summary: "好了" } }));
	always(r);
	assert.equal(r.rule, "model_invalid", "not saying it is no success either");
});

test("a button without text over a search result is not tapped", async () => {
	const w = world({ start: "results" });
	w.screens.results.els.push({ ...box(100, 1200, 400, 300, { go: "checkout" }), type: "android.widget.ImageView" });
	refused(await h.run(w, [tap(go.card, "某品牌抽纸整箱家")]), "unknown_receiver", 0);
});

test("captcha, login, SMS, face and risk pages: the picture is not sent, nothing is touched", async () => {
	for (const [text, rule] of [["请依次点击下图图标", "verify_captcha"], ["验证", "verify_captcha"], ["密码登录", "login"], ["获取验证码", "verify_sms"], ["人脸识别", "verify_face"], ["账号存在风险", "verify_risk"]]) {
		// over an ordinary page: same app, same activity, plenty of readable text underneath
		const w = world({ start: "results" });
		w.screens.results.els.push(el(text, 200, 500, 700, 90));
		refused(await h.run(w, [done]), rule, 0);
		assert.equal(h.model.asked, 0, text);
	}
});

test("a verification that comes up while the model is thinking: done is not success", async () => {
	for (const a of [done, { name: "give_up", args: { reason: "x" } }, swipe]) {
		const w = world({ start: "results" });
		w.screens.v = { els: [...w.screens.results.els, el("验证", 200, 500, 700, 90)] };
		refused(await h.run(w, [() => { h.phone.at = "v"; return a; }]), "verify_captcha", 0);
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
	const r = await h.run(world({ before: lastReading(() => h.model.agent.stop.trigger("manual", "test")) }), [tap(go.box)], {}, (agent) => { h.model.agent = agent; });
	stopped(r, "manual");
	assert.equal(h.phone.touches.length, 0);
});

test("a stop in the middle of typing: the key on its way is the last one", async () => {
	const slow = async (n) => { if (n === "mobile_press_button") { h.model.agent.stop.trigger("manual", "test"); await sleep(100); } };
	const r = await h.run(world({ start: "search", before: slow }), [type], {}, (agent) => { h.model.agent = agent; });
	stopped(r, "manual");
	assert.deepEqual([h.phone.touches.length, h.phone.typed], [1, []]);
});

test("a stop while a tap is on its way: nobody gets the phone before it has ended", async () => {
	const seen = [];
	const slow = async (n) => {
		if (n !== "mobile_swipe_on_screen") return;
		h.model.agent.stop.trigger("manual", "test");
		for (let i = 0; i < 4; i++) { await sleep(150); seen.push(await h.free()); }
	};
	const r = await h.run(world({ before: slow }), [swipe, swipe], {}, (agent) => { h.model.agent = agent; });
	stopped(r, "manual");
	assert.deepEqual(seen, [false, false, false, false]);
	assert.ok(r.release_ms >= 500, String(r.release_ms));
	assert.equal(h.phone.touches.length, 1);
});

test("a change that is never confirmed: the phone is not handed on, and the run says so", async () => {
	for (const stop of [true, false]) {
		const hang = async (n) => {
			if (n !== "mobile_swipe_on_screen") return;
			if (stop) h.model.agent.stop.trigger("manual", "test");
			await sleep(900);
		};
		const r = await h.run(world({ before: hang }), [swipe, swipe], { timing: { heldTimeoutMs: 400 } }, (agent) => { h.model.agent = agent; });
		assert.deepEqual([r.status, r.released, r.free, r.clean], [stop ? "stopped" : "error", false, false, true]);
		assert.match(r.not_released_because, /mobile_swipe_on_screen/);
		assert.equal(h.phone.touches.length, 1);
		await sleep(600); // let it end, then clear it away for the next test
		await h.as("agent-under-test")("lease_release");
		assert.equal(await h.free(), true);
	}
});

test("a stop while queueing: the phone is not taken afterwards", async () => {
	await h.other("mobile_get_foreground_app");
	setTimeout(() => h.other("lease_release"), 250);
	const r = await h.run(world(), [done], { timing: { queueMaxMs: 5000 } }, (agent) => setTimeout(() => agent.stop.trigger("manual", "test"), 100));
	stopped(r, "manual");
	assert.deepEqual([h.phone.touches.length, h.model.asked], [0, 0]);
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

const seeded = (name, cny) => {
	const ledger = path.join(h.root, name);
	fs.writeFileSync(ledger, JSON.stringify({ id: "earlier", cny }) + "\n");
	return ledger;
};

test("cost limit: a request whose upper bound does not fit is not sent", async () => {
	// 0.28 CNY, within its bound; the next one would have to carry it all again
	const r = await h.run(world(), Array(5).fill({ ...swipe, usage: { ...USAGE, input_tokens: 8000, output_tokens: 60000 } }), { maxCny: 0.6 });
	stopped(r, "cost");
	assert.deepEqual([h.model.asked, h.phone.touches.length], [1, 1]);
	assert.ok(r.ledger_cny < 0.6);
	// across runs, right below the limit
	const near = await h.run(world(), [done], { ledger: seeded("near.jsonl", 26.99) });
	stopped(near, "cost");
	assert.deepEqual([h.model.asked, near.ledger_cny], [0, 26.99]);
	assert.equal((await h.run(world(), [done], { ledger: seeded("far.jsonl", 26) })).status, "done");
});

test("the bound of a request holds for the longest answer there is; usage above it ends everything", async () => {
	const longest = { ...USAGE, input_tokens: 3000, output_tokens: 65536 }; // reported at the end only, without any delta before
	assert.equal((await h.run(world(), [{ ...done, usage: longest }])).status, "done");
	const r = await h.run(world(), [{ ...swipe, usage: { ...USAGE, output_tokens: 200000 } }, done]);
	always(r);
	assert.deepEqual([r.status, r.rule, h.model.asked, h.phone.touches.length], ["error", "cost_bound", 1, 0]);
	assert.ok(r.cost_cny > 0.9, "booked as reported");
});

test("the server does not confirm the output limit or text-only output: nothing is asked", async () => {
	for (const echo of [() => undefined, (s) => ({ ...s, max_tokens: 16384 }), (s) => ({ ...s, modalities: ["text", "audio"] })]) {
		const r = await h.run(world(), [done], { modelOptions: { echo } });
		always(r);
		assert.deepEqual([r.status, r.rule, h.model.asked], ["error", "model_config", 0]);
	}
});

test("requests that never reported usage stay in the ledger at the most they can cost", async () => {
	const r = await h.run(world(), [{ hang: true }, { ...done, usage: null }], { timing: { modelTimeoutMs: 100 } });
	const lines = fs.readFileSync(r.cfg.ledger, "utf8").trim().split("\n").map((l) => JSON.parse(l));
	assert.deepEqual(lines.map((l) => l.estimate), [true, true]);
	assert.ok(r.cost_cny > 0.59 && Math.abs(r.cost_cny - lines[0].cny - lines[1].cny) < 1e-3);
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

test("the phone fails in the middle: error. After a failed read it is released, after a failed action it is not", async () => {
	for (const name of ["mobile_take_screenshot", "mobile_list_elements_on_screen", "mobile_swipe_on_screen"]) {
		const r = await h.run(world({ before: (n) => { if (n === name) throw new Error("device offline"); } }), [swipe, swipe]);
		assert.equal(r.status, "error", name);
		if (name === "mobile_swipe_on_screen") assert.deepEqual([r.released, r.free], [false, false]); // may still be on its way
		else always(r);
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
	while (!h.model.asked) await sleep(20);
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
