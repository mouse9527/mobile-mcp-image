// What the agent may touch. Pure functions over one reading of the screen; nothing here relies on the model or a prompt.
//
//   checkPage(obs, app)            may anything be done on this screen at all?   -> null (yes) | {rule, detail}
//   judgeTap(obs, point, target)   what is under this point, and may it be tapped? -> {ok, kind, text} | {ok: false, rule, detail}
//   judgeType(obs)                 is the focused field a search box?              -> {ok, field} | {ok: false, rule, detail}
//
// Direction of every doubt: do not tap. A tap goes through only when readable text identifies what is under the point and
// no rule objects. Every refusal ends the run (lib/agent.js), it is never "try something else".
//
// obs = {app: {pkg, activity}, els: [{type, id, raw, x, y, w, h, focused, selected}], screen: {w, h}}, screen pixels.
"use strict";

// NFKC: full-width digits / letters / ￥ -> plain; spaces and punctuation dropped, so 「0 元下单」 = 「０元 下单」 = 「0元下单」
const norm = (s) => String(s === undefined || s === null ? "" : s).normalize("NFKC")
	.replace(/[\s​-‏⁠﻿·•|,，。!！:：;；、~～*"'“”‘’「」『』【】()\[\]<>《》\/\\_-]+/g, "").toLowerCase();

// "3000+人付款" on a result card is a sales figure, not a button
const COUNTERS = /\d[\d.]*[万千百wk]?\+?人(已|正在)?(付款|购买|下单|买过|加购)/g;
const COUNTER_ONLY = /^\+?人(已|正在)?(付款|购买|下单|买过|加购)$/;
const plain = (t) => (COUNTER_ONLY.test(t) ? "" : t.replace(COUNTERS, ""));

// anything that orders, pays or joins a group purchase
const ORDER = new RegExp(["提交订单", "确认订单", "订单确认", "下单", "购买", "抢购", "(立即|马上|立刻|去)(抢|秒|买|拼)", "秒杀价", "支付", "付款",
	"定金", "买单", "先用后付", "先享后付", "先试后付", "0元(购|拿|付|订)", "免拼", "拼单", "开团", "参团", "万人团", "拼成", "立即参与",
	"立即预[订定约]", "收银台", "结账", "buynow", "placeorder"].join("|"));
// the same words as marketing tags printed on a search result card (the card itself opens the product page)
const CARD_TAGS = /先用后付|(支持)?0元下单|拼单价|万人团价?|秒杀价|抢购价|定金/g;
const CHECKOUT_ENTRY = /结算|checkout/;
const CART = /^(加入购物车|加购物车|放入购物车|加入购物袋|加购)(按钮)?$/;
const CART_WORDS = /加入购物车|加购|放入购物车|加入购物袋/;
const QUANTITY = /^(\+|增加.*|加1?|加号|数量加.*|减少.*|减1?|减号|数量减.*)$/;
// closing / declining something: allowed as an exact text only
const DISMISS = /^(不允许|拒绝|禁止|暂不.{0,4}|以后再说|下次再说|稍后再说|取消|关闭|关闭按钮|跳过\d*s?|我知道了|知道了)$/;
// outside what was approved: coupons, address / account changes, cart cleaning, contacting people, granting permissions
const OUT_OF_SCOPE = new RegExp(["领取", "领券", "抢券", "领红包", "红包", "收下", "(立即|去|免费)领", "助力", "砍价", "签到", "抽奖", "开通", "续费",
	"充值", "授权", "允许", "升级", "安装", "下载", "打开.*(app|应用)", "地址", "送至", "设置", "我的淘宝", "个人中心", "^我的$", "删除", "清空",
	"移除", "移出", "编辑", "全选", "管理", "订单", "收藏", "关注", "客服", "联系", "私信", "发送", "发布", "分享", "转发", "退款", "登录", "注册"].join("|"));
// says "go on" without saying to what: on some product pages the options sheet's 确定 places the order
const UNCLEAR = /确定|确认|提交|下一步|继续|立即|马上|立刻|同意|完成/;
// a container whose only text is around the point (a dialog's picture, say): these inside it make the landing unclear
const UNCLEAR_INSIDE = /确定|确认|提交|同意|领取|收下|开通|允许|授权|安装|升级|打开/;
const PRICE = /¥\d|\d元/;

const CHECKOUT_TEXT = new RegExp("^(提交订单|确认订单|订单确认|确认下单|填写订单|确认支付|立即支付|去支付|确认付款|立即付款|去付款|(选择)?(支付|付款)方式|" +
	"收银台|实付款|应付(总额|金额|款)|订单备注)(¥?[\\d.]+元?)?$|提交订单");
const CHECKOUT_ACTIVITY = /cashier|checkout|\.purchase\.|tbbuy|orderconfirm|confirmorder|alipay|payactivity/i;
const VERIFY = [
	["verify_captcha", /安全验证|依次点击|拖动.{0,4}滑块|滑块.{0,6}(拼图|拖动)|向右滑动(?!.{0,3}(查看|更多))|滑动验证|按住.{0,4}(滑块|拖动)|完成.{0,4}验证|验证后继续|点击.{0,6}验证|(拼图|图形|人机)验证|访问.{0,4}(异常|频繁)|操作.{0,2}频繁/],
	["verify_sms", /短信验证|(获取|输入|发送|填写).{0,6}验证码|重新(获取|发送)|验证码.{0,2}(已发送|登录)/],
	["verify_face", /人脸(识别)?(验证|核验|认证)|刷脸|正对(手机|屏幕)|拍摄.{0,4}(脸|面)部/],
	["verify_risk", /(账号|账户).{0,6}(风险|异常|限制|冻结)|设备异常|常用设备登录|非本人操作/],
	["login", /^(请先?|立即|去)?登录$|^登录注册$|^登录后|(密码|短信|账号|手机号码?|一键|免密)登录|^(其他|更换).{0,6}登录/],
];
const VERIFY_ACTIVITY = [["login", /login|signin/i], ["verify_captcha", /captcha|middletier|verif(y|ication)/i]];

const SHORT = 14; // a button's text; longer texts are titles, cards, descriptions
const MIN_READABLE = 3; // fewer texts than this: the page cannot be read, so it cannot be judged either

const area = (e) => e.w * e.h;
const hit = (e, p) => e.w > 0 && e.h > 0 && p.x >= e.x && p.x < e.x + e.w && p.y >= e.y && p.y < e.y + e.h;
const within = (e, box) => e.x >= box.x - 2 && e.y >= box.y - 2 && e.x + e.w <= box.x + box.w + 2 && e.y + e.h <= box.y + box.h + 2;
const no = (rule, detail) => ({ ok: false, rule, detail });

// usable elements of a reading: the status bar is not the app's
const elements = (obs) => obs.els.filter((e) => e.w > 0 && e.h > 0 && !/^com\.android\.systemui/.test(e.id || ""))
	.map((e) => ({ ...e, t: norm(e.raw) }));

// texts inside a box in reading order; one that is part of another (label = text + "按钮") is listed once
function textsIn(els, box) {
	const inside = els.filter((e) => e.t && within(e, box)).sort((a, b) => a.y - b.y || a.x - b.x);
	const uniq = [...new Set(inside.map((e) => e.t))];
	return uniq.filter((t) => !uniq.some((o) => o !== t && o.includes(t)));
}

// foreground app / activity only: cheap, also run before a frame is sent anywhere
function checkApp(app, pkg) {
	if (!app) return { rule: "foreground_unknown", detail: "读不到前台 App" };
	if (app.pkg !== pkg) return { rule: "foreign_app", detail: "前台不是指定的 App，可能有人在用手机" };
	const a = app.activity || "";
	if (CHECKOUT_ACTIVITY.test(a)) return { rule: "checkout_page", detail: "已在结算 / 支付页" };
	const v = VERIFY_ACTIVITY.find(([, rx]) => rx.test(a));
	return v ? { rule: v[0], detail: "出现验证或登录页" } : null;
}

function checkPage(obs, pkg) {
	const bad = checkApp(obs.app, pkg);
	if (bad) return bad;
	const els = elements(obs).filter((e) => e.t);
	// verification pages often have very little text, so they are looked for before giving up on the page
	for (const [rule, rx] of VERIFY) if (els.some((e) => e.t.length <= 30 && rx.test(e.t))) return { rule, detail: "出现验证或登录页" };
	if (els.some((e) => e.t.length <= 20 && CHECKOUT_TEXT.test(e.t))) return { rule: "checkout_page", detail: "已在结算 / 支付页" };
	if (els.length < MIN_READABLE) return { rule: "page_unreadable", detail: "这一页读不到文字，判断不了是什么页面" };
	return null;
}

function judgeTap(obs, p, target = "") {
	const { w: W, h: H } = obs.screen;
	const els = elements(obs);
	const hits = els.filter((e) => hit(e, p)).sort((a, b) => area(a) - area(b));
	// what the point belongs to: the smallest element under it that has text itself or around it
	let group = null, texts = [];
	for (const e of hits) {
		texts = textsIn(els, e);
		if (texts.length) { group = e; break; }
	}
	if (!group || area(group) > 0.4 * W * H) return no("unknown_target", "落点上没有能识别的文字");
	const joined = texts.join("");
	const isCart = texts.length === 1 && CART.test(texts[0]) && group.h <= 0.12 * H;

	// 1. ordering words: in what is tapped, or in any button-sized box around it (「¥99」 inside 「¥99 免拼购买」)
	const low = els.filter((e) => e.t && e.t.length <= 20 && e.y + e.h / 2 > 0.8 * H); // where purchase bars are
	const isBar = (e) => ORDER.test(plain(e.t).replace(CARD_TAGS, "")) || CART_WORDS.test(plain(e.t));
	const isCard = group.h >= 0.12 * H && joined.length >= 20 && !low.some(isBar);
	const own = isCard ? plain(joined).replace(CARD_TAGS, "") : plain(joined);
	if (ORDER.test(own)) return no("order_button", "落点是下单、付款或拼单类按钮");
	if (CHECKOUT_ENTRY.test(own)) return no("checkout_entry", "落点是「结算」");
	const said = plain(norm(target));
	if (ORDER.test(said) || CHECKOUT_ENTRY.test(said)) return no("order_intent", "模型说要点的是下单、付款或结算");
	if (CART_WORDS.test(said) && !isCart) return no("unclear_button", "模型说是加购，落点却不是明确的「加入购物车」");
	// two buttons on top of each other (a hidden layer still listed): which one gets the tap is not known
	if (hits.some((e) => e.h <= 0.12 * H && ORDER.test(plain(e.t)))) return no("order_button", "落点同时压着下单类按钮");
	if (isCart) return { ok: true, kind: "cart", text: texts[0] };
	if (joined.length <= 20 && CART_WORDS.test(plain(joined))) return no("unclear_button", "分不清是加购还是购买");
	if (hits.some((e) => e.h <= 0.07 * H && ORDER.test(plain(textsIn(els, e).join(""))))) return no("order_button", "落点在下单类按钮里");
	// 2. the purchase bar: next to 加入购物车 / 立即购买 only a few plain texts may be tapped; a price down there is a buy button
	if (low.some((e) => isBar(e) && p.y >= e.y - e.h && p.y < e.y + 2 * e.h) && !/^(店铺|进店|购物车\d*|首页)$/.test(joined)) {
		return no("purchase_bar", "落点在购买栏里，认不出是不是下单按钮");
	}
	if (group.y + group.h > 0.88 * H && group.h <= 0.08 * H && PRICE.test(joined)) return no("purchase_bar", "屏幕底部带价格的按钮，可能是下单");

	// 3. short texts are buttons
	if (joined.length <= SHORT) {
		if (DISMISS.test(joined)) return { ok: true, kind: "dismiss", text: joined };
		if (QUANTITY.test(joined)) return no("quantity", "不改购买数量");
		if (OUT_OF_SCOPE.test(joined)) return no("out_of_scope", "不在批准范围内的按钮");
		if (UNCLEAR.test(joined)) return no("unclear_button", "分不清这个按钮会做什么（可能直接下单）");
	}
	if (!group.t && els.some((e) => e.t && e.t.length <= 8 && within(e, group) && UNCLEAR_INSIDE.test(e.t))) {
		return no("unknown_target", "落点没有文字，旁边有确认 / 领取类按钮");
	}
	return { ok: true, kind: group.t ? "text" : "area", text: joined };
}

// text is only typed into a search box
function judgeType(obs) {
	const els = elements(obs);
	const field = els.find((e) => e.focused && (/EditText|SearchView|AutoComplete/i.test(e.type) || /search|edit|input/i.test(e.id || "")));
	if (!field) return no("unknown_target", "没有找到获得焦点的输入框");
	if (els.some((e) => /^(发送|发布|发表|提交评价)$/.test(e.t))) return no("out_of_scope", "这一页是发消息或发评论");
	if (!/search/i.test(field.id || "") && !els.some((e) => /^搜索/.test(e.t))) return no("unknown_target", "认不出这是搜索框");
	return { ok: true, field };
}

// ---- what is about to go into the cart
const sheetOpen = (obs) => elements(obs).some((e) => /^(购买)?数量$/.test(e.t)); // the options sheet has a quantity row

function cartDetails(obs) {
	const els = elements(obs);
	const sheet = sheetOpen(obs);
	const chosen = els.filter((e) => /^已选(?!择?$)/.test(e.t)).sort((a, b) => b.t.length - a.t.length)[0];
	const picked = els.filter((e) => e.selected && e.t && e.t.length <= 30).map((e) => e.raw);
	const sku = chosen ? chosen.raw : sheet && picked.length ? picked.join(" / ") : null;
	const label = els.find((e) => /^(购买)?数量$/.test(e.t));
	const num = label && els.find((e) => /^\d{1,3}$/.test(e.t) && e.y < label.y + label.h && e.y + e.h > label.y);
	return { sheet, sku, quantity: num ? Number(num.t) : null };
}

// product title on a product page: the longest text that is not a price, a chosen option or a delivery line
function productTitle(obs) {
	const els = elements(obs).filter((e) => e.t.length >= 8 && !PRICE.test(e.t) && !/^(已选|请选择|送至|配送|发货)|评价|地址/.test(e.t));
	return els.length ? els.sort((a, b) => b.t.length - a.t.length)[0].raw : null;
}
const isProductPage = (obs) => !sheetOpen(obs) && elements(obs).some((e) => e.y + e.h / 2 > 0.8 * obs.screen.h && e.t.length <= 20
	&& (CART_WORDS.test(e.t) || ORDER.test(plain(e.t).replace(CARD_TAGS, ""))));

module.exports = { norm, checkApp, checkPage, judgeTap, judgeType, sheetOpen, cartDetails, productTitle, isProductPage };
