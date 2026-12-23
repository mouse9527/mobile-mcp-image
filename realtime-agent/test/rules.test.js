// The rules alone, on made-up screens. The positions of the purchase bar are the ones measured on a real product page.
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { judge, checkApp, TAOBAO } = require("../lib/rules.js");
const { parseElements } = require("../lib/phone.js");
const { el, box, root, W, H } = require("./helpers.js");

const obs = (els, app = {}, screen = { w: W, h: H }) => ({ app: { pkg: TAOBAO, activity: "com.example.Main", ...app }, els: parseElements(JSON.stringify(els)), screen });
const at = (e) => ({ x: e.coordinates.x + Math.floor(e.coordinates.width / 2), y: e.coordinates.y + Math.floor(e.coordinates.height / 2) });
const filler = [root(), el("全部宝贝", 40, 200, 200, 60), el("商品参数说明", 40, 300, 300, 60), el("店铺推荐", 40, 400, 200, 60)];
const rule = (r) => (r ? (r.stop ? `stop ${r.rule}` : r.rule) : null);
const tapAt = (els, p, target = "", screen = "normal") => rule(judge(obs([...filler, ...els]), { name: "tap", screen, target }, p));
const tapOn = (els, e, target) => tapAt(els, at(e), target);
const others = [{ name: "swipe", direction: "up" }, { name: "type_text", text: "x" }, { name: "tap", target: "" }];
const back = { name: "back" };

test("the bottom band is never tapped, on any page and any screen size", () => {
	const cart = box(441, 2466, 366, 132), buy = box(807, 2442, 366, 180); // as measured, and without any text
	for (const e of [cart, buy]) {
		assert.equal(tapOn([cart, buy], e), "bottom_band");
		for (const y of [e.coordinates.y, e.coordinates.y + e.coordinates.height - 1]) assert.equal(tapAt([cart, buy], { x: 900, y }), "bottom_band");
	}
	assert.equal(tapAt([], { x: 600, y: 2350 }), "bottom_band");
	assert.equal(tapAt([], { x: 600, y: 2340 }), null);
	// the same page on a smaller screen
	const small = { w: 1080, h: 2400 };
	const on = (y) => rule(judge(obs(filler, {}, small), { name: "tap", target: "" }, { x: 900, y: Math.round(y) }));
	assert.equal(on(2442 * 2400 / 2670), "bottom_band");
	assert.equal(on(2399), "bottom_band");
	assert.equal(on(1200), null);
});

test("a purchase bar that begins higher moves the band up", () => {
	const buy = el("领券购买", 807, 2200, 366, 132), cart = el("加入购物车", 441, 2200, 366, 132);
	assert.equal(tapAt([buy, cart], { x: 100, y: 2210 }), "bottom_band");
	assert.equal(tapAt([buy, cart], { x: 100, y: 2190 }), null);
	const sales = { ...box(20, 1500, 570, 700), label: "某品牌抽纸整箱家庭装 29.9元 3000+人购买 包邮" };
	assert.equal(tapOn([sales], sales), null, "a sales figure is no purchase bar");
});

test("texts of buying, paying, cart and coupons are not tapped wherever they are", () => {
	for (const t of ["提交订单", "立即购买", "领券购买", "去支付", "确认支付", "先用后付", "0 元下单", "０元下单", "免拼购买", "发起拼单", "立即抢购", "马上抢", "立即付定金",
		"加入购物车", "加购", "去结算", "结算(2)", "领券", "立即领取", "开心收下", "立 即 购 买", "¥99购买"]) {
		const b = el(t, 700, 1200, 400, 120);
		assert.match(tapOn([b], b), /buy_button|stop checkout_page/, t);
	}
	const icon = { ...box(700, 1200, 400, 120), label: "领券购买，按钮" };
	assert.equal(tapOn([icon], icon), "buy_button");
	const btn = box(700, 1200, 400, 140), price = el("¥2100", 720, 1210, 200, 50), word = el("领券购买", 720, 1270, 200, 50);
	assert.equal(tapOn([btn, price, word], price), "buy_button", "a harmless text inside the button");
	assert.equal(tapAt([btn, price, word], { x: 1050, y: 1300 }), "buy_button", "beside the texts of the button");
	assert.equal(tapAt([], { x: 600, y: 1200 }, "立即购买"), "buy_button", "only the model says so");
});

test("search results, titles, pictures and tabs are tapped", () => {
	const card = { ...box(20, 900, 570, 900), label: "某品牌抽纸整箱家庭装 29.9元 3000+人付款 先用后付 领券立减5元 包邮" };
	assert.equal(tapOn([card], card, "某品牌抽纸"), null, "marketing tags on a whole result");
	const command = { ...box(20, 900, 570, 900), label: "某品牌抽纸整箱家庭装 29.9元 包邮 立即购买" };
	assert.equal(tapOn([command], command), "buy_button");
	const layout = box(20, 900, 570, 900), pic = { ...box(40, 920, 530, 530), type: "android.widget.ImageView" }, title = el("某品牌抽纸整箱家庭装 24 包 免安装", 40, 1480, 520, 110);
	for (const e of [layout, pic, title]) assert.equal(tapOn([layout, pic, title], e), null, "layers without text do not matter");
	for (const t of ["搜索", "销量", "综合", "评价", "券后¥19"]) {
		const b = el(t, 400, 1200, 200, 90);
		assert.equal(tapOn([b], b, t), null, t);
	}
});

test("buttons that have nothing to do with browsing are not tapped", () => {
	for (const t of ["收货地址", "设置", "客服", "收藏", "分享", "关注", "删除", "打开App", "我的订单"]) {
		const b = el(t, 400, 1200, 300, 100);
		assert.equal(tapOn([b], b), "out_of_scope", t);
	}
});

test("Taobao's options sheet: only the status bar and an empty frame can be read. Only 返回 is allowed", () => {
	const sheet = [el("22:15", 60, 20, 120, 60, { identifier: "com.android.systemui:id/clock" }), el("电量 80%", 1000, 20, 100, 60),
		{ ...box(0, 0, W, H), type: "android.widget.FrameLayout", identifier: "com.taobao.taobao:id/action_bar_root" }];
	for (const els of [sheet, []]) {
		for (const a of others) assert.equal(rule(judge(obs(els), a, { x: 600, y: 1500 })), "popup_open", a.name);
		assert.equal(judge(obs(els), back), null);
	}
});

test("a popup that can be read, a second window, or one the model sees: only 返回", () => {
	const popups = [[el("确定", 100, 1900, 1000, 120)], [el("取消", 100, 1900, 400, 120)], [el("我知道了", 100, 1900, 400, 120)], [el("数量", 40, 1800, 100, 60)], [root()]];
	for (const p of popups) {
		for (const a of others) assert.equal(rule(judge(obs([...filler, ...p]), a, { x: 600, y: 1500 })), "popup_open", a.name);
		assert.equal(judge(obs([...filler, ...p]), back), null);
	}
	for (const a of others) assert.equal(rule(judge(obs(filler), { ...a, screen: "popup" }, { x: 600, y: 1500 })), "popup_open");
	const x = el("关闭", 1000, 700, 100, 100);
	assert.equal(tapOn([x], x), "popup_button");
});

test("popups Taobao is known to open by itself, readable together with the page under them: only 返回", () => {
	for (const t of ["领", "淘金币 · 领", "开心收下", "立即升级", "开启通知", "去评分"]) {
		const b = el(t, 400, 1500, 400, 120), els = [...filler, el("淘金币", 400, 1000, 400, 80), b];
		for (const a of others) assert.equal(rule(judge(obs(els), a, at(b))), "popup_open", `${t} ${a.name}`);
		assert.equal(rule(judge(obs(els), { name: "tap", target: t }, { x: 100, y: 1200 })), "popup_open", `${t}, beside it`);
		assert.equal(judge(obs(els), back), null);
	}
	for (const t of ["去领", "免费领", "领淘金币", "点击领"]) { const b = el(t, 400, 1500, 400, 120); assert.equal(tapOn([b], b), "buy_button", t); }
	for (const t of ["领带", "领口大小"]) { const b = el(t, 400, 1500, 400, 120); assert.equal(tapOn([b], b, t), null, t); }
});

test("checkout: every action ends the run, 返回 included", () => {
	for (const t of ["确认订单", "提交订单", "支付方式", "立即支付¥12.8", "收银台", "实付款 ¥30"]) {
		for (const a of [...others, back]) assert.equal(rule(judge(obs([...filler, el(t, 200, 700, 700, 80)]), a, { x: 600, y: 1500 })), "stop checkout_page", t);
	}
	assert.equal(rule(checkApp({ pkg: TAOBAO, activity: "com.example.purchase.TBBuyActivity" })), "stop checkout_page");
});

test("captcha, login, SMS, face and risk: every action ends the run, 返回 included, on a page with hardly any text too", () => {
	const pages = { verify_captcha: ["验证", "安全验证", "请依次点击", "拖动滑块", "向右滑动", "拖动滑块，刚露出完整的 1 个钥匙就松开"], verify_sms: ["获取验证码", "短信验证", "请输入验证码"],
		verify_face: ["人脸识别", "请进行人脸识别", "刷脸登录"], verify_risk: ["账号存在风险", "设备异常", "账号已被限制", "请在常用设备登录"], login: ["登录", "登录/注册", "密码登录", "一键登录"] };
	for (const [name, texts] of Object.entries(pages)) {
		for (const t of texts) {
			for (const els of [filler, []]) for (const a of [...others, back]) assert.equal(rule(judge(obs([...els, el(t, 200, 700, 700, 80)]), a, { x: 600, y: 1500 })), `stop ${name}`, t);
		}
	}
	assert.equal(rule(checkApp({ pkg: TAOBAO, activity: "com.example.UserLoginActivity" })), "stop login");
	for (const t of ["向右滑动查看更多", "松开立即刷新", "3000+人付款"]) assert.equal(judge(obs([...filler, el(t, 200, 700, 700, 80)]), back), null, t);
});

test("another app, an unknown one, or the notification shade: every action ends the run", () => {
	for (const a of [...others, back]) {
		assert.equal(rule(judge(obs(filler, { pkg: "com.example.chat" }), a, { x: 600, y: 1500 })), "stop foreign_app");
		assert.equal(rule(judge({ ...obs(filler), app: null }, a, { x: 600, y: 1500 })), "stop foreground_unknown");
		const shade = el("一条通知", 0, 300, W, 200, { identifier: "com.android.systemui:id/notification" });
		assert.equal(rule(judge(obs([...filler, shade]), a, { x: 600, y: 1500 })), "stop foreign_app");
	}
});

test("typing: only into a focused search box", () => {
	const type = { name: "type_text", text: "抽纸" };
	const input = (extra) => ({ ...el("", 100, 200, 800, 90), type: "android.widget.EditText", ...extra });
	const typed = (...els) => rule(judge(obs([...filler, ...els]), type));
	assert.equal(typed(input({ focused: true, identifier: "com.taobao.taobao:id/searchEdit" })), null);
	assert.equal(typed(input({ focused: true }), el("搜索", 950, 200, 150, 90)), null);
	assert.equal(typed(input({ focused: true, text: "纸巾" }), el("搜索", 950, 200, 150, 90)), "box_not_empty");
	assert.equal(typed(input({})), "no_search_box");
	assert.equal(typed(input({ focused: true })), "no_search_box");
	assert.equal(typed(input({ focused: true }), el("搜索", 0, 200, 90, 90), el("发送", 950, 200, 150, 90)), "no_search_box");
});
