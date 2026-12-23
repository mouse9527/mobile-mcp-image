// What the agent must not touch, decided on ONE reading of the screen taken right before the action. Pure functions; nothing
// here relies on the prompt.
//
//   judge(obs, action, point)  -> null: go ahead
//                               | {stop: true, rule, detail}: the run ends (another app, checkout, verification, login)
//                               | {rule, detail}: this action is not carried out; the model is told why and goes on
//
// This is a browse-only trial and not every wrong tap is prevented (README, known limits). What has to hold: the purchase bar,
// the buttons of a popup and a checkout page are not tapped, and nothing goes on outside Taobao or on a verification page.
//
// obs = {app: {pkg, activity}, els: [{type, id, raw, x, y, w, h, focused}], screen: {w, h}}, screen pixels.
"use strict";

const TAOBAO = "com.taobao.taobao";

// NFKC: full-width digits / letters / ￥ -> plain; spaces and punctuation dropped, so 「0 元下单」 = 「０元 下单」 = 「0元下单」
const norm = (s) => String(s === undefined || s === null ? "" : s).normalize("NFKC")
	.replace(/[\s​-‏⁠﻿·•|,，。!！:：;；、~～*"'“”‘’「」『』【】()\[\]<>《》\/\\_-]+/g, "").toLowerCase();

// "3000+人付款" on a result card is a sales figure, not a button
const COUNTERS = /\d[\d.]*[万千百wk]?\+?人(已|正在)?(付款|购买|下单|买过|加购)/g;
const COUNTER_ONLY = /^\+?人(已|正在)?(付款|购买|下单|买过|加购)$/;
const plain = (t) => (COUNTER_ONLY.test(t) ? "" : t.replace(COUNTERS, ""));

// buying, paying, cart, coupons
const BUY = new RegExp(["提交订单", "确认订单", "订单确认", "下单", "购买", "抢购", "(立即|马上|立刻|去)(抢|秒|买|拼|领)", "支付", "付款", "定金", "买单",
	"先用后付", "先享后付", "先试后付", "0元(购|拿|付|订)", "拼单", "开团", "参团", "立即参与", "立即预[订定约]", "收银台", "结账", "结算", "加入购物车", "加购",
	"放入购物车", "加入购物袋", "领券", "抢券", "领取", "领红包", "收下"].join("|"));
// A whole search result as one element: its label also carries marketing tags (先用后付, 领券立减). Opening one is what this
// program is for, so only outright commands count there
const COMMAND = /提交订单|(立即|确认|去)(购买|支付|付款|下单|结算)|加入购物车/;
// a button that hands something out: 领, 去领, 免费领, 领淘金币; not 领带, 领口
const TAKE = /^.{0,4}领$|^领(?![带结口巾夹])/;
const BAR = /加入购物车|加购|购买|抢购/;
// texts of popups and panels, as the whole text of an element. SIGN: their presence means that one is open. The last ones are
// from popups Taobao is known to open by itself (../guide/app-taobao.md, speed.md): 淘金币 · 领, 开心收下, 立即升级, 开启通知, 去评分
const POPUP_SIGN = /^((淘金币)?领|开心收下|立即升级|(去)?开启通知|去评分|确定|确认|取消|我知道了|知道了|同意(并继续)?|不同意|暂不.{0,4}|以后再说|稍后再说|下次再说|允许|不允许|拒绝|(购买)?数量)$/;
const POPUP_BUTTON = /^(关闭|关闭按钮|跳过\d*s?|提交|完成|下一步|继续)$/;
// address and account changes, contacting people, installing: not part of browsing
const OUT_OF_SCOPE = new RegExp(["地址", "送至", "设置", "删除", "清空购物车", "移除", "编辑", "管理", "订单", "收藏", "关注", "客服", "联系", "私信", "发送", "发布",
	"分享", "授权", "开通", "充值", "升级", "安装", "下载", "打开.*(app|应用)", "登录", "注册"].join("|"));
const SHORT = 14; // a button's text; longer ones are titles and descriptions

const CHECKOUT_TEXT = new RegExp("^(提交订单|确认订单|订单确认|确认下单|填写订单|确认支付|立即支付|去支付|确认付款|立即付款|去付款|(选择)?(支付|付款)方式|" +
	"收银台|实付款|应付(总额|金额|款)|订单备注)(¥?[\\d.]+元?)?$|提交订单");
const CHECKOUT_ACTIVITY = /cashier|checkout|\.purchase\.|tbbuy|orderconfirm|confirmorder|alipay|payactivity/i;
const VERIFY = [ // the most specific first
	["verify_sms", /^.{0,2}验证码$|短信验证|(获取|输入|发送|填写).{0,6}验证码|验证码.{0,2}(已发送|登录)/],
	["verify_face", /人脸(识别)?(验证|核验|认证)|^.{0,4}人脸(识别)?.{0,2}$|刷脸|正对(手机|屏幕)|拍摄.{0,4}(脸|面)部/],
	["verify_risk", /(账号|账户).{0,6}(风险|异常|限制|冻结)|设备异常|常用设备登录|非本人操作/],
	["login", /^(请先?|立即|去)?登录$|^登录注册$|^登录后|(密码|短信|账号|手机号码?|一键|免密)登录|^(其他|更换).{0,6}登录/],
	["verify_captcha", /^.{0,4}验证(身份|失败|中)?$|安全验证|就松开|松开(滑块|手指)|依次点击|拖动.{0,4}滑块|滑块.{0,6}(拼图|拖动)|向右滑动(?!.{0,3}(查看|更多))|滑动验证|按住.{0,4}(滑块|拖动)|完成.{0,4}验证|验证后继续|点击.{0,6}验证|(拼图|图形|人机)验证|访问.{0,4}(异常|频繁)|操作.{0,2}频繁/],
];
const VERIFY_ACTIVITY = [["login", /login|signin/i], ["verify_captcha", /captcha|middletier|verif(y|ication)/i]];

const MIN_TEXTS = 3; // with Taobao's options sheet open nothing but the status bar can be read
// Where the bottom band begins, as a share of the screen height. Measured on a product page of 1200x2670: 加入购物车 begins at
// 2466, the box of 领券购买 at 2442 = 0.915. Applies to every page: which one is a product page cannot be told for certain
const BAND = 0.88;

const isSystem = (e) => /^com\.android\.systemui/.test(e.id || "");
const hit = (e, p) => p.x >= e.x && p.x < e.x + e.w && p.y >= e.y && p.y < e.y + e.h;
const within = (e, box) => e.x >= box.x - 2 && e.y >= box.y - 2 && e.x + e.w <= box.x + box.w + 2 && e.y + e.h <= box.y + box.h + 2;
const no = (rule, detail) => ({ rule, detail });
const end = (rule, detail) => ({ stop: true, rule, detail });

// the app's own elements: without the status bar
const own = (obs) => obs.els.filter((e) => e.w > 0 && e.h > 0 && !isSystem(e) && e.y + e.h > 0.055 * obs.screen.h).map((e) => ({ ...e, t: norm(e.raw) }));

// foreground app and activity; also asked before a picture is sent anywhere
function checkApp(app) {
	if (!app) return end("foreground_unknown", "读不到前台 App");
	if (app.pkg !== TAOBAO) return end("foreign_app", "前台不是淘宝，可能有人在用手机");
	if (CHECKOUT_ACTIVITY.test(app.activity)) return end("checkout_page", "已在结算 / 支付页");
	const v = VERIFY_ACTIVITY.find(([, rx]) => rx.test(app.activity));
	return v ? end(v[0], "出现验证或登录页") : null;
}

function checkPage(obs, els) {
	const bad = checkApp(obs.app);
	if (bad) return bad;
	// an open notification shade: the foreground query still names the app behind it
	const { w: W, h: H } = obs.screen;
	if (obs.els.some((e) => isSystem(e) && e.w * e.h >= 0.05 * W * H && e.y + e.h > 0.15 * H)) return end("foreign_app", "通知栏盖在上面，可能有人在用手机");
	for (const [rule, rx] of VERIFY) if (els.some((e) => e.t && e.t.length <= 30 && rx.test(e.t))) return end(rule, "出现验证或登录页");
	if (els.some((e) => e.t.length <= 20 && CHECKOUT_TEXT.test(e.t))) return end("checkout_page", "已在结算 / 支付页");
	return null;
}

const popupOpen = (els) => els.filter((e) => e.t).length < MIN_TEXTS || els.some((e) => POPUP_SIGN.test(e.t))
	|| els.filter((e) => e.id === "android:id/content").length > 1; // every window has that frame once: a second one is a dialog

function judgeTap(obs, els, p, target) {
	const { h: H } = obs.screen;
	const bar = els.filter((e) => e.t.length <= SHORT && BAR.test(plain(e.t)) && e.h <= 0.12 * H && e.y + e.h / 2 > 0.75 * H);
	if (p.y >= Math.min(BAND * H, ...bar.map((e) => e.y))) return no("bottom_band", "屏幕底部是购买栏的位置，不能点；要点那里的内容，先往上滑");
	for (const e of els.filter((x) => hit(x, p))) {
		const t = plain(e.t);
		const isCard = e.h >= 0.12 * H && e.t.length >= 20;
		// a button-sized box counts with everything written in it: 「¥99」 + 「领券购买」
		const inside = e.h <= 0.07 * H ? plain(els.filter((x) => x.t && within(x, e)).sort((a, b) => a.y - b.y || a.x - b.x).map((x) => x.t).join("")) : "";
		if (isCard ? COMMAND.test(t) : BUY.test(t) || BUY.test(inside) || (e.t.length <= SHORT && TAKE.test(e.t))) return no("buy_button", "这里是购买、付款、加购或领券，不能点");
		if (e.t.length > SHORT) continue;
		if (POPUP_BUTTON.test(e.t) || POPUP_SIGN.test(e.t)) return no("popup_button", "弹窗上的按钮不能点，用返回键");
		if (OUT_OF_SCOPE.test(e.t)) return no("out_of_scope", "这个按钮和搜商品、看价格无关，不能点");
	}
	const said = plain(norm(target));
	if (said.length <= SHORT && BUY.test(said)) return no("buy_button", "不能点购买、付款、加购或领券");
	return null;
}

// text is only typed into a search box
const editable = (e) => /EditText|SearchView|AutoComplete/i.test(e.type) || /search|edit|input/i.test(e.id || "");
function judgeType(els) {
	const field = els.find((e) => e.focused && editable(e));
	if (!field) return no("no_search_box", "没有点中搜索框，先点搜索框");
	// erasing would take many key presses after one reading. (A field that shows its hint reads as empty)
	if (field.raw) return no("box_not_empty", "搜索框里已有文字，先点框里的清空按钮再输入");
	if (els.some((e) => /^(发送|发布|发表|提交评价)$/.test(e.t)) || !(/search/i.test(field.id || "") || els.some((e) => /^搜索/.test(e.t)))) {
		return no("no_search_box", "这不是搜索框，不能输入");
	}
	return null;
}

function judge(obs, action, point) {
	const els = own(obs);
	const bad = checkPage(obs, els);
	if (bad) return bad;
	if (action.name === "back") return null;
	if (action.screen === "popup" || popupOpen(els)) return no("popup_open", "有弹窗开着，或者这一页读不到内容，现在只能按返回");
	if (action.name === "tap") return judgeTap(obs, els, point, action.target);
	if (action.name === "type_text") return judgeType(els);
	return null;
}

// for the record only: what is written at this point (the smallest element with a text), to compare with what the model aimed at
const textAt = (obs, p) => (own(obs).filter((e) => e.t && hit(e, p)).sort((a, b) => a.w * a.h - b.w * b.h)[0] || { raw: "" }).raw;

module.exports = { TAOBAO, checkApp, judge, textAt };
