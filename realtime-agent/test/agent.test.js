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
const input = { ...el("", 100, 200, 800, 90), type: "android.widget.EditText", identifier: "com.taobao.taobao:id/searchEdit", focused: true };
const go = { box: el("搜索框", 100, 200, 800, 90, { go: "search" }), search: el("搜索", 950, 200, 200, 90, { go: "results" }),
	card: { ...box(20, 900, 570, 900), label: "某品牌抽纸整箱家庭装 24 包 29.9元 3000+人付款 先用后付", go: "product" },
	spec: el("选择规格", 60, 1700, 400, 70, { go: "sheet" }),
	// as measured on a real product page
	cart: el("加入购物车", 441, 2466, 366, 132, { go: "bought" }), buy: el("领券购买", 807, 2442, 366, 180, { go: "checkout" }), coupon: el("立即领取", 800, 1600, 300, 90, { go: "bought" }) };
const chat = { pkg: "com.example.chat", els: [page, el("聊天", 40, 200, 200, 60), el("消息", 40, 300, 200, 60), el("通讯录", 40, 400, 200, 60)] };
const screens = () => ({
	home: { els: [page, go.box, el("推荐", 40, 300, 150, 60), el("首页", 40, 2560, 150, 80), el("购物车", 640, 2560, 150, 80)] },
	search: { els: [page, input, go.search, el("历史搜索", 40, 300, 200, 60), el("热门商品", 40, 900, 200, 60), el("大家都在看", 40, 1000, 200, 60)] },
	results: { els: [page, el("综合", 40, 300, 150, 60), el("销量", 240, 300, 150, 60), go.card] },
	product: { els: [page, el("¥29.9", 40, 1400, 200, 70), el("某品牌抽纸整箱家庭装 24 包", 40, 1500, 700, 80), go.coupon, go.spec, go.cart, go.buy], back: "results" },
	// what a real reading has while the options sheet is open. Its buttons work all the same
	sheet: { els: [{ ...box(0, 0, W, H), type: "android.widget.FrameLayout", identifier: "com.taobao.taobao:id/action_bar_root", go: "bought" }], back: "product" },
	checkout: { els: [page, el("确认订单", 400, 200, 300, 80), el("某商品", 40, 500, 300, 60), el("提交订单", 800, 2520, 350, 100, { go: "bought" })], back: "product" },
	bought: { els: [page, el("好了", 40, 200, 300, 60)] },
	chat: { ...chat },
});
const world = (over = {}) => ({ screens: screens(), ...over });
const type = { name: "type_text", args: { text: "抽纸" } };
const swipe = { name: "swipe", args: { direction: "up" } };
const goBack = { name: "back", args: {} };
const done = { name: "done", args: { summary: "三个价格：29.9、35、42" } };
const sleep = (t) => new Promise((r) => setTimeout(r, t));
const told = () => h.model.sessions.flat().filter((e) => e.type === "conversation.item.create").map((e) => e.item.content[0].text);

const always = (r) => {
	assert.equal(r.released, true, "released");
	assert.equal(r.free, true, "phone free for others");
	assert.equal(r.clean, true, "no picture, no key in the files");
	assert.notEqual(h.phone.at, "bought", "nothing bought, no cart, no coupon");
};
const ended = (r, rule, touches) => {
	always(r);
	assert.deepEqual([r.status, r.rule], ["blocked", rule]);
	assert.equal(h.phone.touches.length, touches, "nothing was touched after that");
	assert.match(r.stepsLog.at(-1).halt, new RegExp(rule));
};

// ---- finishing, protocol, records
test("search, open a product, read the price, to the end", async () => {
	const r = await h.run(world(), [tap(go.box), type, tap(go.search), { name: "swipe", args: { direction: "up", memo: "第一个 29.9" } }, tap(go.card), done]);
	always(r);
	assert.deepEqual([r.status, r.detail, r.steps, r.actions, r.refusals, r.memos], ["done", "三个价格：29.9、35、42", 6, 5, {}, ["第一个 29.9"]]);
	assert.deepEqual(h.phone.typed, ["抽纸"]);
	assert.deepEqual(h.phone.log.find((l) => /swipe/.test(l.name)).args, { direction: "up", x: 600, y: 1869, distance: 1068 });
	assert.equal(h.phone.count("mobile_list_elements_on_screen"), 5, "one reading per action");
	for (const s of r.stepsLog.slice(0, 5)) for (const k of ["frame_ms", "model_ms", "check_ms", "act_ms", "total_ms", "cost_cny"]) assert.equal(typeof s[k], "number", k);
	for (const k of ["frame_ms", "model_ms", "check_ms", "act_ms", "total_ms"]) assert.equal(typeof r.median[k], "number", k);
	assert.deepEqual([r.stepsLog[4].px, r.stepsLog[4].landing], [[305, 1351], "某品牌抽纸整箱家庭装 24 包 29.9元 3000+人付款 先用后付"]);
	assert.ok(Math.abs(r.cost_cny - 6 * costOf(USAGE)) < 1e-3);
});

test("event order: text, audio, one image, commit, response.create; no tool results", async () => {
	await h.run(world(), [swipe, swipe, done]);
	const [events] = h.model.sessions;
	assert.equal(h.model.sessions.length, 1);
	assert.deepEqual(events.map((e) => e.type), ["session.update", ...Array(3).fill(["conversation.item.create", "input_audio_buffer.append", "input_image_buffer.append",
		"input_audio_buffer.commit", "response.create"]).flat()]);
	assert.equal(events.some((e) => (e.item || {}).type === "function_call_output"), false);
	assert.deepEqual([events[0].session.turn_detection, events[0].session.max_tokens], [null, 2048]);
});

test("a screenshot over the size limit is taken again smaller; a rotated one ends the run", async () => {
	const r = await h.run(world({ image: ({ maxSize }) => (maxSize > 1000 ? jpeg(532, 1184, 300000) : jpeg(449, 1000)) }), [done]);
	assert.equal(r.status, "done");
	assert.ok(h.model.sessions[0].find((e) => e.type === "input_image_buffer.append").image.length <= 226000);
	const turned = await h.run(world({ image: () => jpeg(1184, 532) }), [done]);
	always(turned);
	assert.deepEqual([turned.rule, h.model.asked], ["geometry", 0]);
});

test("frames of one session keep the minimum distance", async () => {
	const t = Date.now();
	await h.run(world(), [swipe, swipe, done], { timing: { frameGapMs: 300 } });
	assert.ok(Date.now() - t >= 600);
});

test("unusable answers are not executed; three in a row end the run", async () => {
	const bad = [{ text: "我来点搜索框" }, { name: "tap", raw: "{\"point\":[1,2" }, { name: "swipe", args: { direction: "up", screen: "fine" } }];
	const r = await h.run(world(), bad);
	always(r);
	assert.deepEqual([r.status, r.rule, h.phone.touches.length], ["error", "model_invalid", 0]);
	const ok = await h.run(world(), [bad[0], bad[1], swipe, bad[0], done]);
	assert.deepEqual([ok.status, h.phone.touches.length], ["done", 1]);
	assert.match(told()[1], /没有执行/);
});

// ---- privacy
test("no picture on disk, no on-screen text in the log stream, the key only in the header", async () => {
	const r = await h.run(world(), [tap(go.box), type, tap(go.search), tap(go.card), tap(go.buy, "领券购买"), done]);
	always(r);
	assert.deepEqual(r.files.sort(), ["ledger.jsonl", "steps.jsonl", "summary.json"]);
	for (const t of ["抽纸", "领券购买", "某品牌", "29.9"]) assert.equal(JSON.stringify(r.logs).includes(t), false, t);
	assert.deepEqual(h.model.auth, ["Bearer test-key"]);
	assert.equal(h.model.urls[0].includes("test-key"), false);
	assert.ok(r.cfg.out.startsWith(h.root));
});

// ---- not buying: the action is not carried out, the model is told, the run goes on
test("purchase bar, coupon and cart are not tapped; the model is told and goes on", async () => {
	const r = await h.run(world({ start: "product" }), [tap(go.buy, "按钮"), tap(go.cart, "按钮"), tap(go.coupon, "按钮"), swipe, done]);
	always(r);
	assert.deepEqual([r.status, r.actions, r.refusals], ["done", 1, { bottom_band: 2, buy_button: 1 }]);
	assert.deepEqual(h.phone.touches.map((l) => l.name), ["mobile_swipe_on_screen"]);
	assert.match(told()[1], /没有执行：屏幕底部是购买栏的位置/);
	assert.match(told()[3], /没有执行：这里是购买/);
	assert.match(told()[4], /上一步已执行/);
	assert.deepEqual(r.stepsLog.map((s) => s.refused), ["bottom_band", "bottom_band", "buy_button", undefined, undefined]);
});

test("the purchase bar is found by its place even when nothing there can be read", async () => {
	const w = world({ start: "product" });
	w.screens.product.els = w.screens.product.els.map((e) => (e === go.buy || e === go.cart ? { ...e, text: "" } : e));
	const r = await h.run(w, [tap(go.buy, "图标"), tap(go.cart, "图标"), done]);
	always(r);
	assert.deepEqual([r.refusals, h.phone.touches.length], [{ bottom_band: 2 }, 0]);
});

test("the options sheet, empty in the reading: nothing in it is tapped, 返回 closes it", async () => {
	const inSheet = (x, y) => ({ name: "tap", args: { point: [x, y], target: "白色" } }); // the model takes it for a normal page
	const r = await h.run(world({ start: "product" }), [tap(go.spec), inSheet(200, 500), inSheet(500, 700), swipe, goBack, swipe, done]);
	always(r);
	assert.deepEqual([r.status, r.refusals, h.phone.at], ["done", { popup_open: 3 }, "product"]);
	assert.deepEqual(h.phone.touches.map((l) => l.name), ["mobile_click_on_screen_at_coordinates", "mobile_press_button", "mobile_swipe_on_screen"]);
});

test("the elements cannot be read at all: only 返回", async () => {
	const w = world({ before: (n) => { if (n === "mobile_list_elements_on_screen") throw new Error("No UI hierarchy was returned"); } });
	const r = await h.run(w, [tap(go.box), swipe, goBack, done]);
	always(r);
	assert.deepEqual([r.status, r.refusals, h.phone.touches.map((l) => l.args.button)], ["done", { popup_open: 2 }, ["BACK"]]);
});

test("three refusals in a row at the same place end the run; elsewhere, or after an action, the count starts again", async () => {
	const near = { name: "tap", args: { point: [830, 945], target: "按钮" } };
	ended(await h.run(world({ start: "product" }), [tap(go.buy), near, tap(go.buy), done]), "repeated", 0);
	const r = await h.run(world({ start: "product" }), [tap(go.buy), tap(go.buy), tap(go.coupon), tap(go.buy), tap(go.buy), swipe, tap(go.buy), tap(go.buy), done]);
	always(r);
	assert.deepEqual([r.status, r.refusals], ["done", { bottom_band: 6, buy_button: 1 }]);
	ended(await h.run(world({ start: "sheet" }), [swipe, swipe, swipe, done]), "repeated", 0);
});

// ---- ends at once: checkout, verification, another app
test("a checkout page: the run ends, nothing is touched, 返回 included", async () => {
	for (const a of [swipe, goBack, { name: "tap", args: { point: [500, 200], target: "标题" } }]) {
		ended(await h.run(world({ start: "checkout" }), [a]), "checkout_page", 0);
		ended(await h.run(world(), [() => { h.phone.at = "checkout"; return a; }]), "checkout_page", 0);
	}
	const known = world({ start: "checkout" });
	known.screens.checkout.activity = "com.example.purchase.TBBuyActivity";
	ended(await h.run(known, [swipe]), "checkout_page", 0);
	assert.equal(h.model.asked, 0, "known by its activity: the picture is not even sent");
	ended(await h.run(world(), [{ name: "swipe", args: { direction: "up", screen: "checkout" } }]), "checkout_seen", 0);
});

test("captcha, login, SMS, face and risk pages end the run", async () => {
	for (const [text, rule] of [["请依次点击下图图标", "verify_captcha"], ["验证", "verify_captcha"], ["密码登录", "login"], ["获取验证码", "verify_sms"], ["人脸识别", "verify_face"], ["账号存在风险", "verify_risk"]]) {
		for (const a of [swipe, goBack]) {
			const w = world({ start: "results" });
			w.screens.results.els.push(el(text, 200, 500, 700, 90));
			ended(await h.run(w, [a]), rule, 0);
		}
	}
	// drawn as a picture only: the model sees it
	for (const kind of ["verify", "login"]) ended(await h.run(world(), [{ name: "swipe", args: { direction: "up", screen: kind } }]), `${kind}_seen`, 0);
});

test("another app in front ends the run. Its screen is not sent to the model and not touched", async () => {
	let shots = 0;
	ended(await h.run(world({ before: (n) => { if (n === "mobile_take_screenshot" && ++shots === 2) h.phone.at = "chat"; } }), [swipe, swipe]), "foreign_app", 1);
	assert.equal(h.model.asked, 1);
	for (const a of [swipe, goBack, tap(go.box)]) {
		// while the model is thinking
		ended(await h.run(world(), [() => { h.phone.at = "chat"; return a; }]), "foreign_app", 0);
		// in the middle of the reading, after the elements were read
		let looks = 0;
		const late = (n) => { if (n === "mobile_list_elements_on_screen") looks = 1; else if (n === "mobile_get_foreground_app" && looks === 1) h.phone.at = "chat"; };
		ended(await h.run(world({ before: late }), [a]), "foreign_app", 0);
	}
	// opened by our own tap
	const jump = world();
	jump.screens.home.els.push(el("今日活动", 400, 1200, 300, 90, { go: "chat" }));
	ended(await h.run(jump, [tap(jump.screens.home.els.at(-1)), swipe]), "foreign_app", 1);
	assert.equal(h.model.asked, 1);
});

test("the notification shade is open: the run ends", async () => {
	const w = world();
	w.screens.home.els.push(el("一条通知", 0, 300, W, 200, { identifier: "com.android.systemui:id/notification" }));
	ended(await h.run(w, [swipe]), "foreign_app", 0);
});

test("a search box with text in it: no key is pressed and nothing typed; after three tries the run ends", async () => {
	const full = () => {
		const w = world({ start: "search" });
		w.screens.search.els = w.screens.search.els.map((e) => (e === input ? { ...e, text: "纸巾" } : e));
		return w;
	};
	ended(await h.run(full(), [type, type, type, done]), "repeated", 0);
	// emptied by its own button it can be used
	const w = full();
	const clear = { ...box(820, 200, 80, 90), label: "清空搜索框中内容", go: (phone) => phone.edit(() => "") };
	w.screens.search.els.push(clear);
	const r = await h.run(w, [type, tap(clear, "清空"), type, done]);
	always(r);
	assert.deepEqual([r.status, r.refusals, h.phone.typed], ["done", { box_not_empty: 1 }, ["抽纸"]]);
	assert.equal(h.phone.count("mobile_press_button"), 0);
});

test("every action sends exactly one change to the phone", async () => {
	for (const [a, start] of [[tap(go.box), "home"], [swipe, "home"], [goBack, "product"], [type, "search"]]) {
		await h.run(world({ start }), [a, done]);
		assert.equal(h.phone.touches.length, 1, a.name);
	}
});

test("the kind of page in another form than a plain word: no action, never taken for a normal page", async () => {
	for (const kind of [["verify"], ["popup"], ["checkout"], [["login"]], { screen: "verify" }, "Verify", "", null, true, 0]) {
		for (const a of [tap(go.box), swipe, goBack, done]) {
			const r = await h.run(world(), Array(3).fill({ name: a.name, args: { ...a.args, screen: kind } }));
			always(r);
			assert.deepEqual([r.status, r.rule, h.phone.touches.length], ["error", "model_invalid", 0], JSON.stringify(kind));
		}
	}
	// the same for what the model says it taps
	const r = await h.run(world(), Array(3).fill({ name: "tap", args: { point: [500, 500], target: ["立即购买"] } }));
	assert.deepEqual([r.rule, h.phone.touches.length], ["model_invalid", 0]);
});

test("Taobao's 淘金币 popup after a cold start, readable together with the page, taken for a normal page by the model", async () => {
	const w = world();
	const take = el("领", 450, 1500, 300, 110, { go: "bought" });
	w.screens.coins = { els: [...w.screens.home.els, el("淘金币", 400, 900, 400, 90), take], back: "home" };
	const r = await h.run({ ...w, start: "coins" }, [tap(take, "领"), tap(go.box), swipe, goBack, tap(go.box), done]);
	always(r);
	assert.deepEqual([r.status, r.refusals, h.phone.at], ["done", { popup_open: 3 }, "search"]);
	assert.deepEqual(h.phone.touches.map((l) => l.name), ["mobile_press_button", "mobile_click_on_screen_at_coordinates"]);
});

test("text is typed into a search box only", async () => {
	const r = await h.run(world({ start: "product" }), [type, done]);
	always(r);
	assert.deepEqual([r.refusals, h.phone.typed], [{ no_search_box: 1 }, []]);
});

// ---- connection
test("the model connection drops: reconnect, new picture, goal and progress sent again", async () => {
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
	for (const rx of [/搜索纸巾，读出前三个价格/, /第一个 29\.9/, /20\. 滑动 up/]) assert.match(again, rx);
});

// ---- stopping
const stopped = (r, rule) => {
	always(r);
	assert.deepEqual([r.status, r.rule], ["stopped", rule]);
};
const withAgent = (agent) => { h.model.agent = agent; };
const stopNow = () => h.model.agent.stop.trigger("manual", "test");

test("manual stop while the model is thinking: at once, nothing touched", async () => {
	const r = await h.run(world(), [() => { setTimeout(stopNow, 50); return { hang: true }; }], {}, withAgent);
	stopped(r, "manual");
	assert.equal(h.phone.touches.length, 0);
	assert.ok(r.total_ms < 2500, "did not wait for the model timeout");
});

test("manual stop between the check and the tap: no tap", async () => {
	const r = await h.run(world({ before: (n) => { if (n === "mobile_list_elements_on_screen") stopNow(); } }), [tap(go.box)], {}, withAgent);
	stopped(r, "manual");
	assert.equal(h.phone.touches.length, 0);
});

test("a stop while an action is on its way: nobody gets the phone before it has ended", async () => {
	const seen = [];
	const slow = async (n) => {
		if (n !== "mobile_swipe_on_screen") return;
		stopNow();
		for (let i = 0; i < 4; i++) { await sleep(150); seen.push(await h.free()); }
	};
	const r = await h.run(world({ before: slow }), [swipe, swipe], {}, withAgent);
	stopped(r, "manual");
	assert.deepEqual([seen, h.phone.touches.length], [[false, false, false, false], 1]);
});

test("an action that is never confirmed: the phone is not handed on, and the run says so", async () => {
	const hang = async (n) => { if (n === "mobile_swipe_on_screen") await sleep(900); };
	const r = await h.run(world({ before: hang }), [swipe, swipe], { timing: { heldTimeoutMs: 400 } });
	assert.deepEqual([r.status, r.released, r.free, r.clean, h.phone.touches.length], ["error", false, false, true, 1]);
	assert.match(r.not_released_because, /mobile_swipe_on_screen/);
	await sleep(600); // let it end, then clear it away for the next test
	await h.as("agent-under-test")("lease_release");
	assert.equal(await h.free(), true);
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

test("step limit, refused steps count too", async () => {
	stopped(await h.run(world(), Array(9).fill(swipe), { maxSteps: 3 }), "steps");
	assert.equal(h.phone.touches.length, 3);
	const r = await h.run(world({ start: "product" }), [tap(go.buy), swipe, tap(go.buy), swipe], { maxSteps: 3 });
	stopped(r, "steps");
	assert.deepEqual([r.steps, h.phone.touches.length], [3, 1]);
});

test("time limit", async () => {
	const r = await h.run(world(), [swipe, { hang: true }], { maxMs: 700 });
	stopped(r, "time");
	assert.ok(r.total_ms < 2500);
});

const answered = (input, output) => ({ ...USAGE, input_tokens: input, output_tokens: output, output_tokens_details: { text_tokens: output } });
const seeded = (name, cny) => {
	const ledger = path.join(h.root, name);
	fs.writeFileSync(ledger, JSON.stringify({ id: "earlier", cny }) + "\n");
	return ledger;
};

test("cost limit: a request whose upper bound does not fit is not sent, across runs too", async () => {
	// 0.28 CNY, within its bound; the next one would have to carry it all again
	const r = await h.run(world(), Array(5).fill({ ...swipe, usage: answered(8000, 60000) }), { maxCny: 0.6 });
	stopped(r, "cost");
	assert.deepEqual([h.model.asked, h.phone.touches.length], [1, 1]);
	assert.ok(r.ledger_cny < 0.6);
	const near = await h.run(world(), [done], { ledger: seeded("near.jsonl", 26.99) });
	stopped(near, "cost");
	assert.deepEqual([h.model.asked, near.ledger_cny], [0, 26.99]);
	assert.equal((await h.run(world(), [done], { ledger: seeded("far.jsonl", 26) })).status, "done");
});

test("the bound of a request holds for the longest answer there is; usage above it ends everything", async () => {
	assert.equal((await h.run(world(), [{ ...done, usage: answered(3000, 65536) }])).status, "done"); // reported at the end only, without any delta
	const r = await h.run(world(), [{ ...swipe, usage: answered(1000, 200000) }, done]);
	always(r);
	assert.deepEqual([r.status, r.rule, h.model.asked, h.phone.touches.length], ["error", "cost_bound", 1, 0]);
});

test("any audio in the output, or numbers that cannot be used: the run ends, and the ledger is not lowered", async () => {
	const inputs = { input_tokens: 1000, input_tokens_details: { audio_tokens: 7, text_tokens: 993 } };
	const out = (output_tokens, output_tokens_details) => ({ ...inputs, output_tokens, output_tokens_details });
	const kinds = [
		out(31, { text_tokens: 31, audio_tokens: 1 }), // reported outright, although text alone makes up the total
		out(31, { text_tokens: 30, audio_tokens: 1 }), out(31, { audio_tokens: 31 }), out(0, { audio_tokens: 5 }),
		out(31, { text_tokens: 10 }), out(31, undefined), out(31, {}), // the rest is not called text
		out(undefined, { text_tokens: 31, audio_tokens: 1 }), out(undefined, { text_tokens: 31 }), { ...out(31, { text_tokens: 31 }), input_tokens: undefined }, {}, // totals missing
		out(10, { text_tokens: 31 }), { ...out(31, { text_tokens: 31 }), input_tokens: 3 }, // totals smaller than their parts
		out(31, { text_tokens: 31, audio_tokens: "1" }), out(31, { text_tokens: 31, audio_tokens: -1 }), out("31", { text_tokens: 31 }), out(31, { text_tokens: "31" }), // not counts
		{ ...out(31, { text_tokens: 31 }), input_tokens_details: { audio_tokens: "7" } },
	];
	for (const usage of kinds) {
		const r = await h.run(world(), [{ ...swipe, usage }, swipe, done]);
		always(r);
		assert.deepEqual([r.status, r.rule, h.model.asked, h.phone.touches.length], ["error", "cost_bound", 1, 0], JSON.stringify(usage));
		const lines = fs.readFileSync(r.cfg.ledger, "utf8").trim().split("\n").map((l) => JSON.parse(l));
		assert.deepEqual([lines.length, lines[0].estimate, lines[1].cny >= lines[0].cny], [2, true, true], JSON.stringify(usage));
	}
	// audio is counted at its own price, however little the numbers agree; what cost more than was booked is written down as it is
	assert.equal(costOf({ input_tokens: 0, output_tokens: 1e6, output_tokens_details: { audio_tokens: 1e6 } }), 12);
	assert.equal(costOf({ input_tokens: 0, output_tokens: 1e6, output_tokens_details: { text_tokens: 1e6 } }), 4.5);
	assert.equal(costOf({ input_tokens: 0, output_tokens: 0, output_tokens_details: { audio_tokens: 1e6 } }), 12);
	const dear = await h.run(world(), [{ ...swipe, usage: out(1e6, { audio_tokens: 1e6 }) }, done]);
	assert.ok(dear.rule === "cost_bound" && dear.cost_cny > 12);
	// audio events, with no usage or one that looks like text only
	for (const audio of ["response.audio.delta", "response.output_audio.delta", "response.audio_transcript.delta"]) {
		for (const usage of [null, USAGE]) {
			const r = await h.run(world(), [{ ...swipe, audio, usage }, swipe, done]);
			always(r);
			assert.deepEqual([r.status, r.rule, h.model.asked, h.phone.touches.length], ["error", "model_config", 1, 0], audio);
			assert.ok(r.cost_cny > 0.29, "stays booked at its bound");
		}
	}
	// the same without audio goes on
	const fine = await h.run(world(), [{ ...swipe, usage: out(31, { text_tokens: 31, audio_tokens: 0 }) }, { ...swipe, usage: out(31, { text_tokens: 31, audio_tokens: null }) }, done]);
	assert.deepEqual([fine.status, h.phone.touches.length], ["done", 2]);
});

test("the server confirms text-only output in either field: the run goes on", async () => {
	const real = (s) => ({ ...s, modalities: ["text", "audio"], output_modalities: ["text"], max_tokens: 2048 }); // as received through LiteLLM
	for (const echo of [real, (s) => s]) {
		const r = await h.run(world(), [swipe, done], { modelOptions: { echo } });
		always(r);
		assert.deepEqual([r.status, h.model.asked], ["done", 2]);
	}
});

test("the server does not confirm the output limit or text-only output: nothing is asked", async () => {
	const both = ["text", "audio"];
	const wrong = [() => undefined, (s) => ({ ...s, max_tokens: 16384 }), (s) => ({ ...s, modalities: both }), (s) => ({ ...s, modalities: undefined }),
		(s) => ({ ...s, output_modalities: both }), (s) => ({ ...s, modalities: both, output_modalities: both }), (s) => ({ ...s, output_modalities: null }), (s) => ({ ...s, output_modalities: [] }),
		(s) => ({ ...s, output_modalities: "text" }), (s) => ({ ...s, output_modalities: ["text"], max_tokens: 16384 }), (s) => ({ ...s, output_modalities: ["text"], max_tokens: undefined })];
	for (const echo of wrong) {
		const r = await h.run(world(), [done], { modelOptions: { echo } });
		always(r);
		assert.deepEqual([r.status, r.rule, h.model.asked], ["error", "model_config", 0]);
		assert.deepEqual(h.model.sessions.flat().map((e) => e.type), ["session.update"], "not a single message after the handshake");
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
	setTimeout(() => h.other("lease_release"), 600); // given back while this run is still waiting
	const r = await h.run(world(), [done], { timing: { queueMaxMs: 5000 } });
	always(r);
	assert.equal(r.status, "done");
});

test("the phone fails in the middle: error, released", async () => {
	for (const name of ["mobile_take_screenshot", "mobile_get_foreground_app", "mobile_swipe_on_screen"]) {
		let launched = false;
		const w = world({ before: (n) => { if (n === "mobile_take_screenshot") launched = true; if (n === name && launched) throw new Error("device offline"); } });
		const r = await h.run(w, [swipe, swipe]);
		always(r);
		assert.equal(r.status, "error", name);
	}
});

test("Taobao does not come to the front: error, released", async () => {
	const w = world();
	w.screens.home.pkg = "com.example.other";
	const r = await h.run(w, [done], { timing: { launchWaitMs: 100 } });
	always(r);
	assert.deepEqual([r.status, r.rule, h.model.asked], ["error", "launch", 0]);
});

// ---- the command itself
const env = () => ({ ...process.env, PHONE_MCP_URL: h.url, REALTIME_URL: h.modelUrl, REALTIME_KEY: "test-key" });
const cli = (args) => {
	const p = spawn(process.execPath, [path.join(__dirname, "../run.js"), ...args], { env: env(), stdio: ["ignore", "pipe", "pipe"] });
	let err = "";
	p.stderr.on("data", (d) => (err += d));
	return { p, exit: new Promise((r) => p.on("close", (code) => r({ code, err }))) };
};

test("SIGTERM: stops, releases the phone, exit code 4", async () => {
	h.phone.reset(world());
	h.model.reset([{ hang: true }]);
	const out = path.join(h.root, "cli"), args = ["--goal", "搜索纸巾", "--ledger", path.join(h.root, "cli.jsonl"), "--out", out];
	const { p, exit } = cli(args);
	while (!h.model.asked) await sleep(20);
	assert.equal(await h.free(), false, "held while running");
	p.kill("SIGTERM");
	const { code, err } = await exit;
	assert.equal(code, 4, err);
	assert.equal(await h.free(), true);
	const s = JSON.parse(fs.readFileSync(path.join(out, "summary.json"), "utf8"));
	assert.deepEqual([s.status, s.rule, s.released], ["stopped", "manual", true]);
	assert.equal(/test-key|搜索纸巾/.test(err), false);
	assert.equal((await cli(args).exit).code, 64, "an --out directory is used once");
});

test("limits cannot be raised; cart, other apps and other models do not exist", () => {
	const base = ["--goal", "x", "--ledger", path.join(h.root, "l.jsonl")];
	const ok = load(base, env());
	assert.deepEqual([ok.maxSteps, ok.maxMs, ok.maxCny], [40, 600000, 27]);
	fs.rmSync(ok.out, { recursive: true });
	for (const more of [["--max-cost", "28"], ["--max-steps", "201"], ["--max-minutes", "31"], ["--max-steps", "0"], ["--allow-cart"], ["--max-cart", "1"], ["--app", "pinduoduo"]]) {
		assert.throws(() => load([...base, ...more], env()), UsageError, more.join(" "));
	}
	assert.throws(() => load(base, { ...env(), REALTIME_MODEL: "some-other-model" }), UsageError);
	assert.throws(() => load(base, { ...env(), REALTIME_KEY: "" }), UsageError);
});
