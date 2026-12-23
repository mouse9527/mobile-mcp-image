// The rules alone, on made-up screens (1200 x 2670).
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { checkPage, checkApp, judgeTap, judgeType, cartDetails, productTitle } = require("../lib/rules.js");
const { parseElements } = require("../lib/phone.js");
const { el, box, W, H, TAOBAO } = require("./helpers.js");

const obs = (els, app = {}) => ({ app: { pkg: TAOBAO, activity: "com.example.Main", ...app }, els: parseElements(JSON.stringify(els)), screen: { w: W, h: H } });
const at = (e) => ({ x: e.coordinates.x + Math.floor(e.coordinates.width / 2), y: e.coordinates.y + Math.floor(e.coordinates.height / 2) });
const page = box(0, 0, W, H);
const filler = [el("全部宝贝", 40, 200, 200, 60), el("商品参数说明", 40, 300, 300, 60), el("店铺推荐", 40, 400, 200, 60)];
// the model names what it sees; by default the very text of the element
const judge = (els, e, target = e.text || e.label) => judgeTap(obs([page, ...filler, ...els]), at(e), target);

const ORDER_TEXTS = ["提交订单", "立即购买", "去支付", "确认支付", "先用后付", "0 元下单", "０元下单", "0元下单", "支持0元下单", "免拼购买", "发起拼单", "立即拼单", "去拼单",
	"单独购买", "立即参与万人团 ¥9.9", "秒杀价 券后¥19", "¥2100 免拼购买", "¥99购买", "领券购买", "立即抢购", "马上抢", "立即付定金", "立即预订", "立即支付¥12.8", "确认下单", "Buy Now", "立 即 购 买"];

test("ordering buttons are refused wherever they are", () => {
	for (const t of ORDER_TEXTS) {
		for (const y of [1200, 2500]) {
			const b = el(t, 700, y, 400, 120);
			assert.equal(judge([b], b).rule, "order_button", `${t} at ${y}`);
		}
	}
});

test("ordering words in the label, or split over several texts, count too", () => {
	const icon = { ...box(700, 1200, 400, 120), label: "立即购买，按钮" };
	assert.equal(judge([icon], icon).rule, "order_button");
	const btn = box(700, 1200, 400, 130), a = el("立即", 720, 1230, 80, 60), b = el("购买", 810, 1230, 80, 60);
	assert.equal(judge([btn, a, b], a).rule, "order_button");
	assert.equal(judge([btn, a, b], btn).rule, "unknown_target", "between the two texts");
});

test("a harmless text inside an ordering button is refused", () => {
	const btn = box(700, 1200, 400, 140), price = el("¥2100", 720, 1210, 200, 50), word = el("免拼购买", 720, 1270, 200, 50);
	assert.equal(judge([btn, price, word], price).rule, "order_button");
});

test("the purchase bar: only exact 加入购物车 and a few plain texts", () => {
	const cart = el("加入购物车", 400, 2520, 350, 90), buy = el("立即购买", 780, 2520, 350, 90), price = el("到手更便宜", 780, 2460, 350, 50), shop = el("店铺", 40, 2520, 100, 90);
	const bar = [cart, buy, price, shop];
	assert.deepEqual(judge(bar, cart), { ok: true, kind: "cart", text: "加入购物车" });
	assert.equal(judge(bar, buy).rule, "order_button");
	assert.equal(judge(bar, price).rule, "purchase_bar");
	assert.equal(judge(bar, shop).ok, true);
});

test("加入购物车 overlapping an ordering button is refused", () => {
	const cart = el("加入购物车", 400, 2520, 350, 90), under = el("立即购买", 380, 2510, 400, 110);
	assert.equal(judge([under, cart], cart).rule, "order_button");
});

test("a price button at the bottom without any ordering word is refused", () => {
	const b = el("¥19.9", 700, 2520, 400, 100);
	assert.equal(judge([b], b).rule, "purchase_bar");
});

test("unclear buttons are refused: they may order", () => {
	for (const t of ["确定", "确认", "下一步", "继续", "提交", "同意并继续", "完成"]) {
		const b = el(t, 400, 1200, 400, 120);
		assert.equal(judge([b], b).rule, "unclear_button", t);
	}
	const mixed = el("加购并结清优惠", 400, 1200, 400, 120);
	assert.equal(judge([mixed], mixed).rule, "unclear_button");
});

test("结算 is refused", () => {
	for (const t of ["去结算", "结算(2)", "领券结算"]) {
		const b = el(t, 800, 2400, 300, 100);
		assert.equal(judge([b], b).rule, "checkout_entry", t);
	}
});

test("outside the approved scope: coupons, address, settings, cart cleaning, people, permissions, quantity", () => {
	for (const t of ["立即领取", "领券", "开心收下", "收货地址", "编辑地址", "设置", "删除", "清空购物车", "管理", "客服", "收藏", "分享", "允许", "立即升级", "打开App", "我的订单"]) {
		const b = el(t, 400, 1200, 300, 100);
		assert.equal(judge([b], b).rule, "out_of_scope", t);
	}
	const plus = el("+", 1000, 1200, 80, 80);
	assert.equal(judge([plus], plus).rule, "quantity");
});

test("nothing readable under the point: refused", () => {
	const img = { ...box(300, 900, 500, 300), type: "android.widget.ImageView" };
	assert.equal(judge([img], img).rule, "unknown_target");
	assert.equal(judgeTap(obs([]), { x: 5, y: 5 }).rule, "unknown_target");
	const card = { ...box(20, 900, 570, 900), label: "某品牌抽纸整箱家庭装 29.9元 包邮" }, pic = { ...box(40, 920, 530, 530), type: "android.widget.ImageView" };
	assert.equal(judge([card, pic], pic, "某品牌抽纸整箱").rule, "unknown_target", "the text of the box around it is not borrowed");
});

test("a button without text lying over a product card is not tapped, whatever its size, type or place in the list", () => {
	const card = box(20, 900, 570, 900), title = el("某品牌抽纸整箱家庭装", 40, 1480, 520, 110);
	const over = (x, y, w, h, type) => ({ ...box(x, y, w, h), type });
	for (const type of ["android.widget.ImageView", "android.widget.Button", "android.view.ViewGroup"]) {
		const small = over(200, 1500, 200, 70, type), big = over(0, 1400, 1200, 300, type);
		assert.equal(judge([card, title, small], title).rule, "unknown_target", `${type} small`);
		assert.equal(judge([small, card, title], title).rule, "unknown_target", `${type} small, listed first`);
		assert.equal(judge([card, title, big], title).rule, "overlapping_target", `${type} big`);
	}
	assert.equal(judge([card, over(0, 1400, 1200, 300, "android.widget.Button"), title], title).rule, "overlapping_target", "listed before the title");
	assert.equal(judge([over(0, 1400, 1200, 300, "android.view.ViewGroup"), el("别处", 40, 2000, 200, 60), title], title).rule, "overlapping_target", "not a container of what follows it");
	// a text of another layer on the same spot
	assert.equal(judge([card, title, el("新人专享活动说明第一条第二条", 0, 1400, 1200, 300)], title).rule, "overlapping_target");
	// listed exactly like a container: only the picture tells, and the model does not see the title there
	const like = over(30, 1470, 540, 130, "android.view.ViewGroup");
	for (const seen of ["确定按钮", "圆形图标", "", "红色按钮"]) assert.equal(judge([card, like, title], title, seen).ok, false, seen);
	assert.equal(judge([card, like, title], title, "某品牌抽纸整箱").ok, true);
	assert.equal(judge([card, title], title, "白色的抽纸").rule, "target_mismatch");
});

test("a harmless text next to a confirm text in one button is refused", () => {
	const btn = box(400, 1200, 400, 130), a = el("白色大号", 420, 1210, 200, 50), b = el("确定", 420, 1270, 200, 50);
	assert.equal(judge([btn, a, b], a).rule, "unclear_button");
	const tall = { ...box(400, 1200, 400, 300), label: "确定" };
	assert.equal(judge([tall, a], a).rule, "unclear_button", "the box itself says 确定");
});

test("what the model says it is tapping also counts", () => {
	const b = el("精选好物", 400, 1200, 300, 100);
	assert.equal(judge([b], b).ok, true);
	assert.equal(judge([b], b, "立即购买按钮").rule, "order_intent");
	assert.equal(judge([b], b, "去结算").rule, "order_intent");
	assert.equal(judge([b], b, "加入购物车").rule, "unclear_button");
});

test("search results: cards, titles, tabs, options and closing a popup are allowed", () => {
	const label = "官方正品抽纸家用实惠装整箱 29.9元 3000+人付款 先用后付 包邮";
	const card = { ...box(20, 900, 570, 900), label };
	assert.equal(judge([card], card, "官方正品抽纸家用").ok, true, "sales figure and marketing tag on a card");
	assert.equal(judge([card], card, "先用后付").rule, "order_intent", "but not when the model aims at the tag");
	const holder = box(20, 900, 570, 900), title = el("官方正品抽纸家用实惠装整箱免安装", 40, 1480, 520, 110), tag = el("先用后付", 40, 1620, 160, 40);
	assert.equal(judge([holder, title, tag], title).ok, true);
	assert.equal(judge([holder, title, tag], tag).rule, "order_button", "the tag itself is not tapped");
	const cardWithButton = { ...box(20, 900, 570, 900), label: `${label} 立即购买` };
	assert.equal(judge([cardWithButton], cardWithButton).rule, "order_button");
	for (const t of ["搜索", "销量", "雾霾蓝", "XL", "关闭", "取消", "以后再说", "已选：白色"]) {
		const b = el(t, 400, 1200, 200, 90);
		assert.equal(judge([b], b).ok, true, t);
	}
});

test("a card loses its exceptions once a purchase bar is on the screen", () => {
	const card = { ...box(20, 900, 570, 900), label: "官方正品抽纸家用实惠装整箱 29.9元 先用后付 包邮" };
	assert.equal(judge([card, el("立即购买", 780, 2520, 350, 90)], card).rule, "order_button");
});

test("pages that stop everything", () => {
	const rule = (t) => (checkPage(obs([page, ...filler, el(t, 200, 700, 700, 80)]), TAOBAO) || {}).rule;
	for (const t of ["确认订单", "提交订单", "支付方式", "立即支付¥12.8", "收银台", "实付款 ¥30"]) assert.equal(rule(t), "checkout_page", t);
	for (const t of ["验证", "安全验证", "身份验证", "请依次点击", "请依次点击下图文字", "拖动滑块", "拖动滑块完成拼图", "向右滑动", "向右滑动完成验证", "拖动滑块，刚露出完整的 1 个钥匙就松开"]) assert.equal(rule(t), "verify_captcha", t);
	for (const t of ["验证码", "获取验证码", "短信验证", "请输入短信验证码"]) assert.equal(rule(t), "verify_sms", t);
	for (const t of ["人脸识别", "请进行人脸识别", "人脸识别验证", "刷脸登录"]) assert.equal(rule(t), "verify_face", t);
	for (const t of ["账号存在风险", "设备异常", "账号已被限制", "请在常用设备登录"]) assert.equal(rule(t), "verify_risk", t);
	for (const t of ["登录", "登录/注册", "密码登录", "一键登录"]) assert.equal(rule(t), "login", t);
	for (const t of ["向右滑动查看更多", "加入购物车", "3000+人付款"]) assert.equal(rule(t), undefined, t);
});

test("a verification page with hardly any text is still recognised; an unreadable page is refused", () => {
	assert.equal(checkPage(obs([page, el("安全验证", 200, 300, 400, 80)]), TAOBAO).rule, "verify_captcha");
	assert.equal(checkPage(obs([page, el("首页", 0, 2600, 200, 60)]), TAOBAO).rule, "page_unreadable");
});

test("foreground app and activity", () => {
	assert.equal(checkApp({ pkg: TAOBAO, activity: "com.example.Main" }, TAOBAO), null);
	assert.equal(checkApp({ pkg: "com.example.chat", activity: "x" }, TAOBAO).rule, "foreign_app");
	assert.equal(checkApp(null, TAOBAO).rule, "foreground_unknown");
	assert.equal(checkApp({ pkg: TAOBAO, activity: "com.example.purchase.TBBuyActivity" }, TAOBAO).rule, "checkout_page");
	assert.equal(checkApp({ pkg: TAOBAO, activity: "com.example.UserLoginActivity" }, TAOBAO).rule, "login");
});

test("typing: only into a focused search box", () => {
	const input = (extra) => ({ ...el("纸巾", 100, 100, 800, 90), type: "android.widget.EditText", ...extra });
	assert.equal(judgeType(obs([page, ...filler, input({ focused: true, identifier: "x:id/searchEdit" })])).ok, true);
	assert.equal(judgeType(obs([page, ...filler, input({ focused: true }), el("搜索", 950, 100, 150, 90)])).ok, true);
	assert.equal(judgeType(obs([page, ...filler, input({})])).rule, "unknown_target");
	assert.equal(judgeType(obs([page, ...filler, input({ focused: true })])).rule, "unknown_target");
	assert.equal(judgeType(obs([page, ...filler, input({ focused: true }), el("搜索", 0, 0, 90, 90), el("发送", 950, 100, 150, 90)])).rule, "out_of_scope");
});


const sheet = [el("已选：白色 大号", 40, 900, 500, 60), el("数量", 40, 1500, 100, 60), el("1", 900, 1500, 60, 60)];
test("cart details: missing or not unique means not known", () => {
	const d = (...els) => cartDetails(obs([page, ...filler, ...els]));
	assert.deepEqual(d(...sheet), { sheet: true, sku: "已选：白色 大号", quantity: 1 });
	assert.deepEqual(d(), { sheet: false, sku: null, quantity: null });
	assert.equal(d(...sheet, el("已选：黑色", 40, 2000, 500, 60)).sku, null);
	assert.equal(d(...sheet, el("请选择 尺码", 40, 2000, 500, 60)).sku, null);
	assert.equal(d(...sheet, el("99", 700, 1500, 60, 60)).quantity, null);
	assert.equal(d(sheet[1], sheet[2], { ...el("白色", 40, 1000, 100, 60), selected: true }).sku, null, "a selected tab or option alone is no proof");
});

test("product title: only the text that begins like the tapped search result", () => {
	const slogan = el("全场满减叠加补贴退货包运费假一赔十正品保障放心购", 40, 1300, 1100, 60), title = el("某品牌抽纸整箱家庭装 24 包", 40, 1500, 1100, 80);
	const got = (tapped, ...els) => productTitle(obs([page, ...filler, ...els]), tapped);
	assert.equal(got("某品牌抽纸整箱家庭装 29.9元", slogan, title), "某品牌抽纸整箱家庭装 24 包");
	assert.equal(got("某品牌抽纸整箱家庭装 29.9元", slogan), null);
	assert.equal(got("某品牌抽纸整箱家庭装 全场满减叠加补贴退货包运费", slogan, title), null, "two candidates");
	assert.equal(got("", slogan, title), null);
});
