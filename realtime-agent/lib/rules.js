// What the agent may touch. Pure functions over readings of the screen; nothing here relies on the model or a prompt.
//
//   checkPage(obs, app)            may anything be done on this screen at all?   -> null (yes) | {rule, detail}
//   sameScreen(a, b), sameSpot(a, b, point)   is it still what was read before?
//   judgeTap(obs, point, target)   what is under this point, and may it be tapped? -> {ok, kind, text} | {ok: false, rule, detail}
//   judgeType(obs)                 is the focused field a search box?              -> {ok, field} | {ok: false, rule, detail}
//
// Direction of every doubt: do not act. Every refusal ends the run (lib/agent.js), it is never "try something else".
//
// What a reading holds (mobilecli 1.0.21, UiTreeSerializer.java and collectUiNodeElements): the elements of ALL windows
// except the soft keyboard, flattened. An element is listed if it has text, a description, a hint or a resource id, or if it
// is clickable / checkable. mobile-mcp drops both the "clickable" mark and the nesting. So
//   - an element without text and without id is there because it takes taps (or for a hint / pane title)
//   - of an element with an id but no text it is not known whether it takes taps
//   - order and rectangles do not tell a container from a transparent layer over it
// and therefore a tap needs EVERY element on the spot to be judged by its own text, see judgeTap.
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
// The only elements without text that may lie on the spot. By class or framework id they do nothing with a tap themselves:
// scrolling containers (a tap on one ends there or goes to a listed child) and the window's own frames. With an id only:
// without one they are listed for being clickable
const PASSIVE_TYPE = /(RecyclerView|ListView|GridView|ScrollView|ViewPager2?)$/;
const PASSIVE_ID = /^android:id\/content$|:id\/(action_bar_root|decor_content_parent)$/;
// windows of the system over the app: notification shade, heads-up notifications, permission and security dialogs
const SYSTEM = /^com\.(android|miui|xiaomi|lbe|google\.android)[\w.]*:id\//;
const PRICE = /¥\d|\d元/;

const CHECKOUT_TEXT = new RegExp("^(提交订单|确认订单|订单确认|确认下单|填写订单|确认支付|立即支付|去支付|确认付款|立即付款|去付款|(选择)?(支付|付款)方式|" +
	"收银台|实付款|应付(总额|金额|款)|订单备注)(¥?[\\d.]+元?)?$|提交订单");
const CHECKOUT_ACTIVITY = /cashier|checkout|\.purchase\.|tbbuy|orderconfirm|confirmorder|alipay|payactivity/i;
const VERIFY = [ // the most specific first
	["verify_sms", /^.{0,2}验证码$|短信验证|(获取|输入|发送|填写).{0,6}验证码|重新(获取|发送)|验证码.{0,2}(已发送|登录)/],
	["verify_face", /人脸(识别)?(验证|核验|认证)|^.{0,4}人脸(识别)?.{0,2}$|刷脸|正对(手机|屏幕)|拍摄.{0,4}(脸|面)部/],
	["verify_risk", /(账号|账户).{0,6}(风险|异常|限制|冻结)|设备异常|常用设备登录|非本人操作/],
	["login", /^(请先?|立即|去)?登录$|^登录注册$|^登录后|(密码|短信|账号|手机号码?|一键|免密)登录|^(其他|更换).{0,6}登录/],
	["verify_captcha", /^.{0,4}验证(身份|失败|中)?$|安全验证|松开|依次点击|拖动.{0,4}滑块|滑块.{0,6}(拼图|拖动)|向右滑动(?!.{0,3}(查看|更多))|滑动验证|按住.{0,4}(滑块|拖动)|完成.{0,4}验证|验证后继续|点击.{0,6}验证|(拼图|图形|人机)验证|访问.{0,4}(异常|频繁)|操作.{0,2}频繁/],
];
const VERIFY_ACTIVITY = [["login", /login|signin/i], ["verify_captcha", /captcha|middletier|verif(y|ication)/i]];

const SHORT = 14; // a button's text; longer texts are titles, cards, descriptions
const MIN_READABLE = 3; // fewer texts than this: the page cannot be read, so it cannot be judged either

const area = (e) => e.w * e.h;
const hit = (e, p) => e.w > 0 && e.h > 0 && p.x >= e.x && p.x < e.x + e.w && p.y >= e.y && p.y < e.y + e.h;
const within = (e, box) => e.x >= box.x - 2 && e.y >= box.y - 2 && e.x + e.w <= box.x + box.w + 2 && e.y + e.h <= box.y + box.h + 2;
const no = (rule, detail) => ({ ok: false, rule, detail });

const visible = (obs) => obs.els.filter((e) => e.w > 0 && e.h > 0).map((e) => ({ ...e, t: norm(e.raw) }));
const isSystem = (e) => SYSTEM.test(e.id || "");
const elements = (obs) => visible(obs).filter((e) => !isSystem(e)); // the app's own, for reading texts
const textsIn = (els, box) => els.filter((e) => e.t && within(e, box)).sort((a, b) => a.y - b.y || a.x - b.x).map((e) => e.t);

// foreground app / activity only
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
	const { w: W, h: H } = obs.screen;
	// the foreground query names the app BEHIND an open notification shade; the elements show the shade. Only the status and
	// navigation bars may be there
	if (visible(obs).some((e) => isSystem(e) && e.y + e.h > 0.08 * H && e.y < 0.92 * H)) return { rule: "system_overlay", detail: "系统通知或弹窗盖在上面" };
	const all = elements(obs);
	const els = all.filter((e) => e.t);
	// verification pages often have very little text, so they are looked for before giving up on the page
	for (const [rule, rx] of VERIFY) if (els.some((e) => e.t.length <= 30 && rx.test(e.t))) return { rule, detail: "出现验证或登录页" };
	if (els.some((e) => e.t.length <= 20 && CHECKOUT_TEXT.test(e.t))) return { rule: "checkout_page", detail: "已在结算 / 支付页" };
	if (els.length < MIN_READABLE) return { rule: "page_unreadable", detail: "这一页读不到文字，判断不了是什么页面" };
	// something large that cannot be read although the rest can: a web view without texts (how verifications are often built
	// in), or a picture lying where texts are
	const inside = (e) => els.filter((o) => o !== e && within(o, e)).length;
	for (const e of all.filter((o) => !o.t)) {
		if (/WebView/.test(e.type) && area(e) >= 0.05 * W * H && inside(e) === 0) return { rule: "page_unreadable", detail: "有一块网页内容读不到文字" };
		if (/ImageView$/.test(e.type) && area(e) >= 0.2 * W * H && inside(e) >= 2) return { rule: "page_unreadable", detail: "有一张大图盖在文字的位置上" };
	}
	return null;
}

// Same app, same page, and nearly the same texts (countdowns and carousels change a few)
function sameScreen(a, b) {
	if (!a.app || !b.app || a.app.pkg !== b.app.pkg || a.app.activity !== b.app.activity) return false;
	const [s, t] = [a, b].map((o) => new Set(elements(o).map((e) => e.t).filter(Boolean)));
	return [...s].filter((x) => t.has(x)).length >= 0.7 * Math.max(s.size, t.size, 1);
}
// Exactly the same elements under the point
const sameSpot = (a, b, p) => {
	const [s, t] = [a, b].map((o) => JSON.stringify(visible(o).filter((e) => hit(e, p)).map((e) => [e.type, e.id, e.raw, e.x, e.y, e.w, e.h]).sort()));
	return s === t;
};

const editable = (e) => /EditText|SearchView|AutoComplete/i.test(e.type) || /search|edit|input/i.test(e.id || "");
// The soft keyboard is the one window a reading leaves out. A focused field may have it open: the lower part of the screen
// is then not what the list says
const keyboardMayBeOpen = (obs) => elements(obs).some((e) => e.focused && editable(e));

// One text that would take the tap. -> null (fine) | refusal
function judgeText(e, { H, low }) {
	const text = e.t;
	const isCart = CART.test(text) && e.h <= 0.12 * H;
	// a search result card with marketing tags printed on it
	const isCard = e.h >= 0.12 * H && text.length >= 20 && !low.some(isBar);
	if (ORDER.test(isCard ? plain(text).replace(CARD_TAGS, "") : plain(text))) return no("order_button", "落点是下单、付款或拼单类按钮");
	if (CHECKOUT_ENTRY.test(text)) return no("checkout_entry", "落点是「结算」");
	if (isCart) return null;
	if (text.length <= 20 && CART_WORDS.test(plain(text))) return no("unclear_button", "分不清是加购还是购买");
	// the purchase bar: next to 加入购物车 / 立即购买 only a few plain texts may be tapped; a price down there is a buy button
	const y = e.y + e.h / 2;
	if (low.some((b) => isBar(b) && y >= b.y - b.h && y < b.y + 2 * b.h) && !/^(店铺|进店|购物车\d*|首页)$/.test(text)) {
		return no("purchase_bar", "落点在购买栏里，认不出是不是下单按钮");
	}
	if (e.y + e.h > 0.88 * H && e.h <= 0.08 * H && PRICE.test(text)) return no("purchase_bar", "屏幕底部带价格的按钮，可能是下单");
	// short texts are buttons
	if (text.length <= SHORT && !DISMISS.test(text)) {
		if (QUANTITY.test(text)) return no("quantity", "不改购买数量");
		if (OUT_OF_SCOPE.test(text)) return no("out_of_scope", "不在批准范围内的按钮");
		if (UNCLEAR.test(text)) return no("unclear_button", "分不清这个按钮会做什么（可能直接下单）");
	}
	return null;
}
const isBar = (e) => ORDER.test(plain(e.t).replace(CARD_TAGS, "")) || CART_WORDS.test(plain(e.t));

// Did the model aim at this text? A check on top of the others, it never makes up for one of them
function agrees(target, t) {
	const s = norm(target).replace(/(按钮|图标|选项|标签|输入框|框|栏)$/, "");
	return s === t || (s.length >= 2 && t.includes(s)) || (t.length >= 2 && s.includes(t) && s.length <= t.length + 4);
}

function judgeTap(obs, p, target = "") {
	const { w: W, h: H } = obs.screen;
	const els = elements(obs);
	const hits = visible(obs).filter((e) => hit(e, p)).sort((a, b) => area(a) - area(b));
	const named = hits.filter((e) => e.t);

	// It is not known which element on the spot gets the tap, so whichever does must be fine: every text there is judged,
	// and an element without text stops it unless it is known to do nothing with a tap
	const ctx = { H, low: els.filter((e) => e.t && e.t.length <= 20 && e.y + e.h / 2 > 0.8 * H) }; // low: where purchase bars are
	for (const e of hits) { // button-sized boxes with everything written in them: 「¥99」 + 「免拼购买」, 「立即」 + 「购买」
		if (e.h <= 0.12 * H && ORDER.test(plain(textsIn(els, e).join("")))) return no("order_button", "落点在下单类按钮里");
	}
	for (const e of named) {
		const bad = isSystem(e) ? no("system_overlay", "落点上有系统界面") : judgeText(e, ctx);
		if (bad) return bad;
	}
	const said = plain(norm(target));
	if (ORDER.test(said) || CHECKOUT_ENTRY.test(said)) return no("order_intent", "模型说要点的是下单、付款或结算");
	if (keyboardMayBeOpen(obs) && p.y > 0.55 * H) return no("keyboard", "输入框有焦点，这个位置可能是键盘");
	if (!named.length) return no("unknown_target", "落点上没有能识别的文字");
	const blind = hits.find((e) => !e.t && !(e.id && (PASSIVE_TYPE.test(e.type) || PASSIVE_ID.test(e.id))));
	if (blind) return no("unknown_receiver", `落点上还有没文字的元素，不确定谁接收点击：${blind.type} ${blind.id || "（无 id）"} ${blind.w}x${blind.h}`);
	const carts = named.filter((e) => CART.test(e.t));
	if (carts.length && carts.length < named.length) return no("unclear_button", "加购按钮上还叠着别的文字");
	if (!carts.length && CART_WORDS.test(said)) return no("unclear_button", "模型说是加购，落点却不是明确的「加入购物车」");
	if (!agrees(target, named[0].t)) return no("target_mismatch", "模型要点的文字和落点的文字对不上");
	return { ok: true, kind: carts.length ? "cart" : "text", text: named[0].t };
}

// text is only typed into a search box
function judgeType(obs) {
	const els = elements(obs);
	const fields = els.filter((e) => e.focused && editable(e));
	if (fields.length !== 1) return no("unknown_target", "没有找到唯一获得焦点的输入框");
	const [field] = fields;
	if (els.some((e) => /^(发送|发布|发表|提交评价)$/.test(e.t))) return no("out_of_scope", "这一页是发消息或发评论");
	if (!/search/i.test(field.id || "") && !els.some((e) => /^搜索/.test(e.t))) return no("unknown_target", "认不出这是搜索框");
	return { ok: true, field };
}
const sameField = (a, b) => a.type === b.type && a.id === b.id && a.x === b.x && a.y === b.y && a.w === b.w;

// ---- what is about to go into the cart. Every reading that is missing or not unique is null, and then nothing is added
const sheetOpen = (obs) => elements(obs).some((e) => /^(购买)?数量$/.test(e.t)); // the options sheet has a quantity row
// the row on the product page that opens the sheet: a sheet opened by anything else may belong to another product
const opensSheet = (text) => /^(已选|请选择|选择)/.test(norm(text)) || (norm(text).length <= 8 && /规格|颜色|尺码|款式/.test(norm(text)));
const dismisses = (text) => DISMISS.test(norm(text));

const only = (list) => { const u = [...new Set(list)]; return u.length === 1 ? u[0] : null; };

function cartDetails(obs) {
	const els = elements(obs);
	const missing = els.some((e) => /^请选择/.test(e.t)); // an option is still to be chosen
	const sku = missing ? null : only(els.filter((e) => /^已选(?!择?$)/.test(e.t)).map((e) => e.raw));
	const labels = els.filter((e) => /^(购买)?数量$/.test(e.t));
	const row = labels.length === 1 ? els.filter((e) => /^\d{1,3}$/.test(e.t) && e.y < labels[0].y + labels[0].h && e.y + e.h > labels[0].y) : [];
	return { sheet: labels.length > 0, sku, quantity: row.length === 1 ? Number(row[0].t) : null };
}

// The product's title: the one element of the product page whose WHOLE text is what the tapped search result begins with. A
// slogan, a recommended product with a similar name, the same text twice, or a title worded differently: not known
function productTitle(obs, tapped) {
	const from = norm(tapped);
	const like = elements(obs).filter((e) => e.t.length >= 8 && e.t.slice(0, 8) === from.slice(0, 8));
	return like.length === 1 && from.startsWith(like[0].t) ? like[0].raw : null;
}
const isProductPage = (obs) => !sheetOpen(obs) && elements(obs).some((e) => e.y + e.h / 2 > 0.8 * obs.screen.h && e.t.length <= 20
	&& (CART_WORDS.test(e.t) || ORDER.test(plain(e.t).replace(CARD_TAGS, ""))));

module.exports = { checkApp, checkPage, sameScreen, sameSpot, keyboardMayBeOpen, judgeTap, judgeType, sameField, sheetOpen, opensSheet, dismisses, cartDetails, productTitle, isProductPage };
