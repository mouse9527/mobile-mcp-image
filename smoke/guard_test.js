// phone_screen / phone_act (guard.js, PHONE_GUARD=1) through the real gateway.js, with a fake phone: stand-ins for adb and
// mobilecli (fake_adb.js, fake_mobilecli.js) and, in this file, for mobile-mcp. No phone and no image needed.
"use strict";
const assert = require("node:assert");
const { execFile, spawn } = require("node:child_process");
const fs = require("node:fs");
const crypto = require("node:crypto");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "guard-test-"));
const STATE = path.join(dir, "phone.json");
const CLI = path.join(__dirname, "fake_mobilecli.js");
const ENV = { ...process.env, FAKE_PHONE_STATE: STATE, WAKE_ADB: path.join(__dirname, "fake_adb.js"), MOBILECLI_PATH: CLI,
	WAKE_SETTLE_MS: "1", WAKE_CONFIRM_MS: "1", LEASE_HOST: "127.0.0.1", LEASE_WAIT_S: "0.3", LEASE_IDLE_S: "2", LEASE_SESSION_FIRST_IDLE_S: "2" };
const UP = 18942, ON = 18943, OFF = 18944, AUTH = 18945;
const DEV = "phone.lan:5555", APP = "com.shop.app", PAGE = "com.shop.app.MainActivity", FOCUS = `${APP}/${PAGE}`;
const FULL_SCREEN = [0, 0, 1200, 2670];
const SECRET = "一段界面文字";
const kids = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- the fake mobile-mcp: real tool names, actions go to the fake mobilecli like the real one's do
const UP_TOOLS = ["mobile_list_available_devices", "mobile_list_elements_on_screen", "mobile_click_on_screen_at_coordinates", "mobile_swipe_on_screen",
	"mobile_type_keys", "mobile_press_button", "mobile_set_orientation", "mobile_clipboard"].map((name) => ({ name, description: `up ${name}`, inputSchema: { type: "object", properties: { device: { type: "string" } } } }));
const LIST = "One element per line: @ref Type text= label=\n@e1 TextView text=\"x\" at=0,0 size=10x10";
const upstream = http.createServer((req, res) => {
	let body = "";
	req.on("data", (c) => (body += c));
	req.on("end", () => {
		const { id, method, params } = JSON.parse(body);
		const reply = (result) => { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result })}\n\n`); };
		const say = (text, isError) => reply({ content: [{ type: "text", text }], ...(isError ? { isError } : {}) });
		if (method === "tools/list") return reply({ tools: UP_TOOLS });
		const a = params.arguments;
		const io = { mobile_click_on_screen_at_coordinates: ["tap", `${a.x},${a.y}`], mobile_swipe_on_screen: ["swipe", a.direction, `${a.x},${a.y}`, `${a.distance}`],
			mobile_type_keys: ["text", a.text], mobile_press_button: ["button", a.button],
			mobile_set_orientation: ["orientation", a.orientation], mobile_clipboard: ["clipboard", a.text] }[params.name];
		if (io) return execFile(process.execPath, [CLI, "io", ...io, "--device", a.device], { env: ENV }, (e) => say(e ? "Error: device went away" : "ok", !!e));
		if (params.name === "mobile_list_elements_on_screen") return say(LIST);
		if (params.name === "mobile_list_available_devices") return say("devices");
		return say(`Tool ${params.name} not found`, true);
	});
});

// ---- the client
async function post(port, method, params, { holder = "me", headers = {}, signal } = {}) {
	const r = await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", signal, body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }), headers: {
		"content-type": "application/json", accept: "application/json, text/event-stream", ...(holder ? { "x-phone-holder": holder } : {}), ...headers } });
	const raw = await r.text();
	const m = raw.match(/^data: (.*)$/m);
	return { status: r.status, raw, msg: JSON.parse(m ? m[1] : raw) };
}
const call = (name, args, o = {}) => post(o.port || ON, "tools/call", { name, arguments: args }, o);
const json = (r) => ({ ...JSON.parse(r.msg.result.content[0].text), isError: !!r.msg.result.isError });
const state = () => JSON.parse(fs.readFileSync(STATE, "utf8"));
const acted = () => state().calls.filter((c) => c.startsWith("cli io "));
const setPhone = (roots, more = {}) => fs.writeFileSync(STATE, JSON.stringify({ wake: "Awake", focus: FOCUS, roots, calls: [], ...more }));
const MARK = { text: "店铺首页" }; // tells the page
const EXPECT = { app: APP, activity: PAGE, elements: [MARK] };
const act = async (args, o) => json(await call("phone_act", { device: DEV, expect: EXPECT, ...args }, o));

// ---- the fake screen, in the shape mobilecli prints (every flag present, children null when there are none)
const node = (cls, rect, props = {}, children = null) => ({ class: `android.widget.${cls}`, text: "", hint: "", "content-desc": "", "resource-id": "", focused: false,
	enabled: true, checked: false, checkable: false, clickable: false, selected: false, visible: true, range: null, editable: false, "pane-title": "",
	rect: { x: rect[0], y: rect[1], width: rect[2], height: rect[3] }, ...props, children });
const root = (children) => node("FrameLayout", [0, 0, 1200, 2670], {}, [node("TextView", [900, 120, 280, 90], MARK), ...children]);
const TITLE = { text: "无线耳机 第三代", id: `${APP}:id/title` };
const title = () => node("TextView", [40, 700, 500, 60], { text: TITLE.text, "resource-id": TITLE.id });
const card = (children) => node("FrameLayout", [20, 300, 560, 600], { clickable: true }, children || [node("ImageView", [20, 300, 560, 380]), title()]);
const buy = (props) => node("Button", [600, 2400, 400, 120], { text: "加入购物车", clickable: true, ...props });
const field = (props) => node("EditText", [100, 120, 700, 90], { text: "旧词", "resource-id": `${APP}:id/search`, clickable: true, editable: true, focused: true, ...props });
const page = (...extra) => root([field({ focused: false }), node("RecyclerView", [0, 250, 1200, 2100], {}, [card()]), buy(), ...extra]);
const CARD = { type: "android.widget.FrameLayout", rect: [20, 300, 560, 600] };
const LISTVIEW = { type: "android.widget.RecyclerView", rect: [0, 250, 1200, 2100] };
const BUY = { text: "加入购物车" };

async function refused(name, reason, args, o) {
	const r = await act(args, o);
	assert.strictEqual(r.outcome, "refused", `${name}: ${JSON.stringify(r).slice(0, 300)}`);
	assert.strictEqual(r.reason, reason, `${name}: ${r.reason} ${r.detail}`);
	assert.ok(r.isError && r.detail, `${name}: an MCP error with a detail`);
	assert.deepStrictEqual(acted(), [], `${name}: nothing sent to the phone`);
	return r;
}
const ok = (s) => console.log("ok: " + s);

function gateway(port, env) {
	const p = spawn(process.execPath, [path.join(__dirname, "..", "gateway.js")], { env: { ...ENV, LEASE_PORT: String(port), LEASE_UPSTREAM: `http://127.0.0.1:${UP}/mcp`, ...env },
		stdio: ["ignore", "ignore", "pipe"] });
	const g = { log: "" };
	p.stderr.on("data", (c) => (g.log += c));
	kids.push(p);
	return g;
}

async function main() {
	await new Promise((r) => upstream.listen(UP, "127.0.0.1", r));
	setPhone([page()]);
	const on = gateway(ON, { PHONE_GUARD: "1", PHONE_WAKE: "1" });
	const off = gateway(OFF, {});
	const auth = gateway(AUTH, { PHONE_GUARD: "1", MOBILEMCP_AUTH: "right" });
	for (let i = 0; [on, off, auth].some((g) => !g.log.includes('"listening"')); i++) { assert.ok(i < 100, `gateways did not start: ${on.log}${off.log}${auth.log}`); await sleep(50); }

	// ---- switched off: as before
	const listOff = (await post(OFF, "tools/list", {})).msg.result.tools;
	assert.deepStrictEqual(listOff.slice(0, UP_TOOLS.length), UP_TOOLS, "off: mobile-mcp's tools untouched");
	assert.deepStrictEqual(listOff.slice(UP_TOOLS.length).map((t) => t.name), ["phone_guide", "lease_status", "lease_hold", "lease_release"], "off: no new tool");
	await call("phone_guide", {}, { port: OFF }); // so that no guide is appended to what follows
	const elementsOff = await call("mobile_list_elements_on_screen", { device: DEV }, { port: OFF });
	assert.strictEqual(elementsOff.raw, `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 7, result: { content: [{ type: "text", text: LIST }] } })}\n\n`, "off: reply passed through byte for byte");
	assert.match((await call("phone_act", { device: DEV }, { port: OFF })).msg.result.content[0].text, /^Tool phone_act not found/, "off: phone_act does not exist");
	assert.ok(!state().calls.length, "off: the gateway reads nothing");
	ok("PHONE_GUARD unset: tool list and replies as before, no new tool");

	// ---- switched on: two more tools, the others the same
	const listOn = (await post(ON, "tools/list", {})).msg.result.tools;
	assert.deepStrictEqual(listOn.filter((t) => !["phone_screen", "phone_act"].includes(t.name)), listOff, "on: the other tools are the same");
	assert.strictEqual(listOn.length, listOff.length + 2, "on: two more");

	// ---- the usage guide still comes with the first call, after the JSON
	const first = await call("phone_screen", { device: DEV });
	assert.strictEqual(first.msg.result.content.length, 2, "guide appended to the first call");
	assert.match(first.msg.result.content[1].text, /手机使用说明/);
	assert.strictEqual((await call("phone_screen", { device: DEV })).msg.result.content.length, 1, "guide only once");
	assert.strictEqual((await call("mobile_list_elements_on_screen", { device: DEV })).raw, elementsOff.raw, "on: an existing tool answers the same");
	ok("PHONE_GUARD=1: two more tools, existing ones unchanged, usage guide still appended once");

	// ---- structure
	const keyboard = node("FrameLayout", [0, 1700, 1200, 970], {}, [node("Button", [0, 1800, 100, 100], { text: "q", clickable: true })]);
	setPhone([keyboard, page(node("View", [0, 0, 1200, 2670], { visible: false, enabled: false }))]);
	const s = json(await call("phone_screen", { device: DEV }));
	assert.strictEqual(s.outcome, "done");
	assert.deepStrictEqual(s.screen.app, { package: APP, activity: PAGE, window: `Window{1a2b3c u0 ${FOCUS}}` });
	assert.strictEqual(s.screen.stable, true);
	const els = s.screen.elements;
	assert.deepStrictEqual(els.map((e) => e.i), els.map((_, i) => i), "i = position");
	const t = els.find((e) => e.text === TITLE.text);
	assert.deepStrictEqual(t, { i: t.i, parent: t.parent, window: 1, type: "android.widget.TextView", rect: [40, 700, 500, 60], text: TITLE.text, id: TITLE.id }, "a text: id, position, no clickable");
	const c = els[t.parent];
	assert.deepStrictEqual([c.type, c.clickable, c.text], ["android.widget.FrameLayout", true, undefined], "its container: clickable, without text");
	assert.strictEqual(els[c.parent].type, "android.widget.RecyclerView");
	assert.strictEqual(els[els[c.parent].parent].parent, null, "the window's root has no parent");
	assert.deepStrictEqual([els[0].window, els[1].text, els[1].window], [0, "q", 0], "the keyboard is the window on top");
	assert.deepStrictEqual([els.at(-1).visible, els.at(-1).enabled], [false, false]);
	assert.ok(state().calls.includes(`cli dump ui --format raw --full --device ${DEV}`));
	assert.ok(Number.isInteger(s.timing.read_ms) && Number.isInteger(s.timing.total_ms));
	ok("phone_screen: clickable, container, window order, texts, ids, positions, states");

	// ---- tap: only when everything is as expected
	setPhone([page()], { afterAct: { focus: `${APP}/.CartActivity`, roots: [node("TextView", [0, 0, 100, 100], { text: "购物车" })] } });
	let r = await act({ action: "tap", target: BUY });
	assert.strictEqual(r.outcome, "done", JSON.stringify(r).slice(0, 300));
	assert.ok(!r.isError);
	assert.deepStrictEqual(acted(), [`cli io tap 800,2460 --device ${DEV}`], "one tap, in the middle of the target");
	assert.deepStrictEqual([r.target.text, r.receiver.text, r.point], ["加入购物车", "加入购物车", [800, 2460]]);
	assert.deepStrictEqual([r.screen.app.activity, r.screen.elements[0].text], [`${APP}.CartActivity`, "购物车"], "the screen after the tap comes with it");
	for (const k of ["read_ms", "check_ms", "act_ms", "read_after_ms", "total_ms"]) assert.ok(Number.isInteger(r.timing[k]), k);
	assert.strictEqual(state().calls.filter((x) => x.startsWith("cli dump")).length, 2, "two readings per tap");
	setPhone([page()]);
	r = await act({ action: "tap", target: BUY, x: 610, y: 2410, read_after: false });
	assert.deepStrictEqual([r.outcome, r.screen, acted()], ["done", undefined, [`cli io tap 610,2410 --device ${DEV}`]], "own point, no reading afterwards");
	assert.strictEqual(state().calls.filter((x) => x.startsWith("cli dump")).length, 1);
	ok("tap: checked, sent once, screen afterwards and timings returned");

	// a text inside a clickable card: the card takes the tap, and the caller has to say so
	setPhone([page()]);
	r = await refused("card not named", "receiver_mismatch", { action: "tap", target: TITLE });
	assert.deepStrictEqual(r.screen.elements[r.about[0]].rect, CARD.rect, "says which element takes the tap");
	await refused("another card named", "receiver_mismatch", { action: "tap", target: TITLE, receiver: { ...CARD, rect: [20, 300, 560, 601] } });
	r = await act({ action: "tap", target: TITLE, receiver: CARD });
	assert.deepStrictEqual([r.outcome, r.receiver.rect, acted().length], ["done", CARD.rect, 1]);
	ok("tap on a text in a clickable card: only with the card named as receiver");

	// ---- app or page changed
	const tapBuy = { action: "tap", target: BUY };
	for (const [name, reason, more] of [
		["another app", "app_changed", { focus: "com.other.app/com.other.app.Main" }],
		["another page", "page_changed", { focus: `${APP}/.PayActivity` }],
		["notification shade", "focus_not_app", { focus: "NotificationShade" }],
		["popup window", "focus_not_app", { focus: "PopupWindow:5c7" }],
		["not responding dialog", "focus_not_app", { focus: `Application Not Responding: ${APP}` }],
		["page changed while reading", "screen_changing", { afterDump: { focus: `${APP}/.PayActivity` } }],
		["app changed while reading", "screen_changing", { afterDump: { focus: "com.other.app/com.other.app.Main" } }],
		["no window with focus", "focus_not_app", { focus: "" }],
	]) {
		setPhone([page()], more);
		r = await refused(name, reason, tapBuy);
		assert.ok(r.screen.elements.length > 0, `${name}: the screen comes with the refusal`);
		if (name.includes("changed while")) continue;
		for (const other of [{ action: "swipe", direction: "up", target: LISTVIEW, x: 600, y: 1500 }, { action: "key", key: "BACK" }]) {
			setPhone([page()], more);
			await refused(`${name}, ${other.action}`, reason, other);
		}
		setPhone([page(field())], more);
		await refused(`${name}, type`, reason, { action: "type", target: { id: `${APP}:id/search`, rect: [100, 120, 700, 90] }, text: "新词" });
	}
	setPhone([page()]);
	await refused("page element missing", "page_changed", { ...tapBuy, expect: { ...EXPECT, elements: [MARK, { text: "已选：黑色" }] } });
	setPhone([page()], { focus: `${APP}/.MainActivity` });
	assert.strictEqual((await act({ ...tapBuy, expect: { app: APP, activity: ".MainActivity", elements: [TITLE] } })).outcome, "done", "short and full activity names are the same page");
	ok("app, page, page element or focused window not as expected, also while reading: nothing sent (tap, swipe, back, type)");

	// ---- target changed
	setPhone([page()]);
	await refused("text changed", "target_not_found", { action: "tap", target: { text: "立即购买" } });
	await refused("moved", "target_not_found", { action: "tap", target: { ...BUY, rect: [600, 2390, 400, 120] } });
	await refused("other id", "target_not_found", { action: "tap", target: { ...BUY, id: "x" } });
	await refused("point outside", "point_outside_target", { ...tapBuy, x: 10, y: 10 });
	setPhone([page(node("Button", [100, 2400, 400, 120], { text: "加入购物车", clickable: true }))]);
	assert.strictEqual((await refused("two of them", "target_ambiguous", tapBuy)).about.length, 2);
	setPhone([page(buy({ visible: false }))].map((p) => { p.children.splice(3, 1); return p; }));
	await refused("invisible", "target_not_visible", tapBuy);
	setPhone([root([node("FrameLayout", [600, 2400, 400, 120], { text: "加入购物车", clickable: true }, [node("TextView", [650, 2420, 300, 80], { text: "加入购物车" })])])]);
	r = await act({ ...tapBuy, receiver: { text: "加入购物车", type: "android.widget.FrameLayout" } });
	assert.deepStrictEqual([r.outcome, r.target.type], ["done", "android.widget.TextView"], "a wrapper repeating its child's text is one target");
	ok("target text, id or position changed, several or invisible: nothing sent");

	// ---- something else takes the tap, or might
	const layer = (props, children) => node("FrameLayout", [0, 2000, 1200, 670], props, children);
	const withLayers = (first, ...layers) => { const p = page(); p.children.splice(first ? 0 : p.children.length, 0, ...layers); return [p]; };
	const box = (children, props, rect = [0, 0, 1200, 2670]) => node("FrameLayout", rect, props, children);
	const swipeList = { action: "swipe", direction: "up", target: LISTVIEW, x: 600, y: 1500 };
	const goBack = { action: "key", key: "BACK" };
	// empty layers do not count, whatever their number, size, nesting, class or id; the list order says nothing about what is in front
	const EMPTY = { "one": [box()], "with an id": [box(null, { "resource-id": `${APP}:id/pop_layer` })], "a list": [box(null, { class: "androidx.recyclerview.widget.RecyclerView" })], "not visible": [box(null, { visible: false })],
		"over the button only": [layer({})], "ten": Array.from({ length: 10 }, () => box()), "nested": [box([box([box([box(null)]), box(null)])]), box([layer({})])], "a picture without description": [box([node("ImageView", [0, 0, 1200, 2670])])] };
	for (const [name, layers] of Object.entries(EMPTY)) {
		for (const first of [false, true]) {
			for (const args of [tapBuy, swipeList, goBack]) {
				setPhone(withLayers(first, ...layers));
				assert.strictEqual((await act(args)).outcome, "done", `${args.action}, empty layers: ${name}`);
				assert.strictEqual(acted().length, 1);
			}
		}
	}
	// anything in the branch counts, at the point or away from it, however deep; so does what cannot be told
	const THINGS = { "text": { text: "x" }, "description": { "content-desc": "x" }, "hint": { hint: "x" }, "pane title": { "pane-title": "x" }, "clickable": { clickable: true }, "clickable, invisible": { clickable: true, visible: false },
		"editable": { editable: true }, "web view": { class: "com.uc.webview.export.WebView" }, "no clickable flag": { clickable: undefined }, "no editable flag": { editable: undefined }, "no text field": { text: undefined },
		"no description field": { "content-desc": undefined }, "no hint field": { hint: undefined }, "no pane title field": { "pane-title": undefined }, "no class": { class: undefined }, "no position": { rect: undefined } };
	for (const [name, props] of Object.entries(THINGS)) {
		const at = node("View", [780, 2440, 50, 50], props), away = node("View", [10, 1000, 50, 50], props);
		for (const [where, layers] of [["itself", [layer(props)]], ["inside, at the point", [layer({}, [at])]], ["inside, away from it", [layer({}, [away])]], ["four deep", [layer({}, [layer({}, [layer({}, [layer({}, [away])])])])]],
			["next to an empty one in the same branch", [layer({}, [layer({}), layer({}, [away])])]], ["with empty layers around", [box(), layer({}, [away]), box()]]]) {
			if (where === "itself" && name === "no position") continue; // then it covers nothing
			for (const first of [false, true]) {
				setPhone(withLayers(first, ...layers));
				r = await refused(`${name}, ${where}`, "overlap", tapBuy);
				assert.ok(r.about.length >= 1 && r.about.every((i) => r.screen.elements[i].text !== BUY.text));
			}
		}
		setPhone(withLayers(false, node("FrameLayout", [0, 1400, 1200, 300], {}, [away]))); // over the start of the swipe only
		await refused(`swipe starts under ${name}`, "overlap", swipeList);
		for (const args of [tapBuy, swipeList, goBack]) { // over what tells the page
			setPhone(withLayers(false, box([away])));
			await refused(`${args.action}: layer over the page with ${name}`, "page_covered", args);
		}
	}
	setPhone(withLayers(false, box(), layer({}, [node("TextView", [600, 2400, 400, 120], { text: "确认" })])));
	r = await refused("an empty layer and a floating one with text", "overlap", tapBuy);
	assert.ok(r.about.every((i) => r.screen.elements[i].rect[1] >= 2000), "only the one with text is named");
	setPhone(withLayers(false, node("FrameLayout", [0, 1000, 1200, 400], {}, [node("TextView", [0, 1000, 100, 50], { text: "x" })])));
	assert.strictEqual((await act(tapBuy)).outcome, "done", "a branch with text that does not cover the point is not an overlap");
	ok("empty layers of the same window do not count (tap, swipe, back); a text, description, hint, clickable, editable or unknown element anywhere in the branch does");
	setPhone([node("FrameLayout", [0, 1800, 1200, 870], {}), page()]);
	r = await refused("dialog window over it", "covered_by_window", tapBuy);
	assert.match(r.detail, /f000 Window 0/);
	setPhone([page(), node("FrameLayout", [0, 100, 1200, 2570], {}, [node("TextView", [0, 2300, 1200, 300], { text: "后面的窗口" })])], { at: 0 });
	assert.strictEqual((await act(tapBuy)).outcome, "done", "a window behind does not matter");
	setPhone([page()]);
	r = await act({ action: "tap", target: TITLE, receiver: CARD });
	assert.strictEqual(r.outcome, "done", "containers without text around the target are not layers over it");
	setPhone([root([card([title(), node("ImageButton", [250, 560, 100, 90], { clickable: true })])])]);
	r = await refused("a button inside the card", "other_receiver", { action: "tap", target: CARD });
	assert.strictEqual(r.screen.elements[r.about[0]].type, "android.widget.ImageButton");
	setPhone([root([title()])]);
	await refused("nothing clickable", "no_receiver", { action: "tap", target: TITLE });
	setPhone([root([buy({ enabled: false })])]);
	await refused("disabled", "receiver_disabled", tapBuy);
	ok("layer over the target (other window; keyboard), button inside it, nothing clickable: nothing sent");

	// ---- windows whose content cannot be read are in no tree, but take touches all the same
	const swipe = { action: "swipe", direction: "up", target: LISTVIEW, x: 600, y: 1500 };
	const back = { action: "key", key: "BACK" };
	const FULL = [0, 0, 1200, 2670], LAYER = [0, 100, 1200, 2570];
	for (const [name, args] of [["tap", tapBuy], ["swipe", swipe], ["back", back]]) {
		setPhone([page()], { over: [{ title: "PopupWindow:9f", rect: FULL, config: "NOT_FOCUSABLE" }] });
		await refused(`${name}: unread layer as large as the page`, "page_covered", args);
		setPhone([page()], { over: [{ title: "PopupWindow:9f", rect: LAYER, config: "NOT_FOCUSABLE", a11y: true }] });
		r = await refused(`${name}: listed, but its content was not read`, "window_unread", args);
		assert.match(r.detail, /2 个窗口，只读到 1 个/);
		assert.deepStrictEqual([r.screen.page, r.screen.page_why], [null, r.detail]);
		setPhone([page()], { over: [{ title: "PopupWindow:9f", rect: LAYER, config: "NOT_FOCUSABLE" }] });
		r = await refused(`${name}: unread layer over the whole page`, "page_covered", args);
		assert.match(r.detail, /PopupWindow:9f/);
		assert.deepStrictEqual(r.screen.windows.map((w) => [w.name, w.focused]), [["a00 PopupWindow:9f", undefined], [`1a2b3c ${FOCUS}`, true]], "the caller sees it too");
	}
	const low = { title: "Floating", rect: [0, 1000, 1200, 1670] }; // leaves the page's mark free
	for (const [name, args, reason] of [["tap", tapBuy, "covered_by_window"], ["swipe", swipe, "covered_by_window"], ["back", back, "popup_open"]]) {
		setPhone([page()], { over: [{ ...low, uid: 10200 }] });
		await refused(`${name}: unread layer of the app`, reason, args);
	}
	setPhone([page()], { over: [{ title: "Bubble", rect: LAYER, touch: [[1100, 2420, 100, 100], [0, 1480, 700, 40]] }] });
	assert.strictEqual((await act(tapBuy)).outcome, "done", "only its touchable region counts");
	setPhone([page()], { over: [{ title: "Bubble", rect: LAYER, touch: [[1100, 2420, 100, 100], [0, 1480, 700, 40]] }] });
	await refused("second rect of the region", "covered_by_window", swipe);
	setPhone([page()], { over: [{ title: "Toast", rect: FULL, config: "NOT_FOCUSABLE | NOT_TOUCHABLE | TRUSTED_OVERLAY", uid: 10200 }, { title: "[Gesture Monitor] edge", rect: FULL, config: "NOT_FOCUSABLE | TRUSTED_OVERLAY | SPY" },
		{ title: "Gone", rect: FULL, config: "NOT_VISIBLE" }, { title: "Empty", rect: FULL, touch: [] }], behind: [{ title: "Launcher", rect: FULL }] });
	assert.strictEqual((await act(back)).outcome, "done", "windows that take no touches do not matter");
	setPhone([node("FrameLayout", FULL, {}, [node("Button", [0, 1800, 100, 100], { text: "q", clickable: true })]), page()], { regions: { 0: [[0, 1700, 1200, 500]] } });
	assert.strictEqual((await act({ action: "tap", target: TITLE, receiver: CARD })).outcome, "done", "a keyboard window as large as the screen: above the keys the page gets the tap");
	ok("window that cannot be read (popup, floating layer) over the point or the page: nothing sent; ones that take no touches do not matter");

	// ---- the tree of the focused window must be known, not one behind it
	const dialog = (rect, more) => ({ title: FOCUS, hash: "1a2b3c", rect, uid: 10200, ...more });
	const inset = page(); // the root of the page is smaller than its window and exactly as large as the dialog
	inset.rect = { x: 0, y: 100, width: 1200, height: 2570 };
	for (const a11y of [true, false]) {
		for (const [name, roots, more] of [
			["small dialog", [page()], { over: [dialog([100, 800, 1000, 1000], { a11y })] }],
			["as large as the page", [page()], { over: [dialog(FULL, { a11y, touch: [[0, 1300, 1200, 1370]] })] }],
			["as large as the root of the page", [inset], { over: [dialog(LAYER, { a11y })], frames: { 0: FULL } }],
			["focus reported late", [page()], { over: [dialog([100, 800, 1000, 1000], { a11y })], a11yFocus: 20 }],
		]) {
			for (const args of [tapBuy, swipe, back]) {
				setPhone(roots, { at: -1, ...more });
				await refused(`focused dialog unread: ${name}`, "window_unread", args);
			}
		}
	}
	setPhone([page()], { at: -1, over: [dialog(FULL, { a11y: true })] });
	assert.strictEqual(json(await call("phone_screen", { device: DEV })).screen.page, null);
	setPhone([page()], { a11yFocus: 99 });
	await refused("no listed window has the focus", "window_unread", tapBuy);
	setPhone([page(), root([buy({ text: "后面的按钮" })])], { at: 0, regions: { 0: [[0, 0, 1200, 2600]] } });
	r = await act(tapBuy);
	assert.deepStrictEqual([r.outcome, r.screen.page], ["done", 0], "two of the same size, both read: told apart by their order");
	setPhone([page(), root([buy({ text: "后面的按钮" })])], { at: 0, regions: { 0: [[0, 0, 1200, 2600]] } });
	await refused("target only in the window behind", "target_not_found", { action: "tap", target: { text: "后面的按钮" } });
	setPhone([page()], { frames: { 0: [0, 0, 2670, 1200] } });
	await refused("rotated", "window_unread", tapBuy);
	ok("focused window not read, or not where the tree says: nothing sent");

	// ---- the focus: the same window in every list, before and after
	const typeNew = { action: "type", target: { id: `${APP}:id/search` }, text: "新词" };
	const focusedPage = root([field(), node("RecyclerView", [0, 250, 1200, 2100], {}, [card()]), buy()]);
	const shade = { title: "Shade", hash: "77", rect: [0, 0, 1200, 60] }; // away from everything the caller names
	for (const args of [tapBuy, swipe, back, typeNew]) {
		for (const inputFocus of ["77 Shade", "1a2b3c Other title", ""]) {
			setPhone([focusedPage], { over: [shade], inputFocus });
			await refused(`${args.action}: keys go to "${inputFocus}"`, "screen_changing", args);
		}
		setPhone([focusedPage], { inputFocus: null });
		await refused(`${args.action}: focus not printed`, "read_failed", args);
		setPhone([focusedPage], { afterDump: { over: [{ ...shade, a11y: true }] } });
		await refused(`${args.action}: a window came while reading`, "screen_changing", args);
		setPhone([focusedPage], { over: [shade] });
		assert.strictEqual((await act(args)).outcome, "done", args.action);
	}
	for (const args of [tapBuy, swipe, back, typeNew]) {
		// mFocusedApp says the expected page all the time
		for (const owner of ["com.other.app/.MainActivity", `${APP}/.DetailActivity`, `${APP}/${PAGE}2`, ""]) {
			setPhone([focusedPage], { owner });
			await refused(`${args.action}: window called like the expected page, but it belongs to "${owner}"`, "focus_not_app", args);
		}
		setPhone([focusedPage, page()], { at: 0, owner: "" });
		await refused(`${args.action}: floating layer without activity in front, called like the page, with all its elements`, "focus_not_app", args);
		setPhone([focusedPage], { owner: `${APP}/.MainActivity`, afterDump: { owner: "" } });
		await refused(`${args.action}: owner gone after reading`, "screen_changing", args);
		setPhone([focusedPage], { owner: "", afterDump: { owner: `${APP}/.MainActivity` } });
		await refused(`${args.action}: owner not there before reading`, "screen_changing", args);
		setPhone([focusedPage], { owner: `${APP}/.MainActivity` }); // as Android prints it: short here, full in the title
		assert.strictEqual((await act(args)).outcome, "done", args.action);
	}
	ok("focus moved between the lists, windows changed while reading, window with a borrowed title: nothing sent (tap, swipe, back, type)");

	// ---- the page itself: one activity shows many
	const popup = (...children) => node("FrameLayout", [0, 900, 1200, 900], {}, children);
	const other = page();
	other.children.shift();
	setPhone([popup(node("TextView", [100, 1000, 300, 60], MARK)), other]);
	await refused("mark only in a popup", "page_changed", back);
	for (const args of [tapBuy, swipe, back]) {
		setPhone([page(node("FrameLayout", [0, 0, 1200, 400], { clickable: true }))]);
		await refused("mark under a layer of the same window", "page_covered", args);
	}
	ok("what tells the page must be in the focused window and not covered (tap, swipe, back)");

	// ---- formats of the window list
	for (const inputFormat of [13, 14]) {
		setPhone([page()], { inputFormat, over: [{ ...low, config: "NOT_FOCUSABLE | TRUSTED_OVERLAY" }] });
		await refused(`format ${inputFormat}`, "covered_by_window", tapBuy);
		setPhone([page()], { inputFormat, over: [{ ...low, config: "NOT_TOUCHABLE" }] });
		assert.strictEqual((await act(tapBuy)).outcome, "done", `format ${inputFormat}`);
	}
	setPhone([page()], { inputFormat: "unknown" });
	await refused("unknown format", "read_failed", tapBuy);
	setPhone([page()], { over: [{ ...low, title: "two\nlines" }] });
	await refused("a line that is not understood", "read_failed", tapBuy);
	for (const broken of [{ touchText: "Region((0,1000,1200,2670))" }, { touchText: "[0,1000][1200,2670]|(1,2)" }, { touchText: "[0.5,1000.0][1200.0,2670.0]" }, { touchText: "" }, { frameText: "[0,1000]" }]) {
		setPhone([page()], { over: [{ ...low, ...broken }] });
		await refused(`not understood: ${JSON.stringify(broken)}`, "read_failed", tapBuy);
	}
	for (const more of [{ listFormat: "unknown" }, { over: [{ ...low, title: "two\nlines", a11y: true, touch: [] }] }]) {
		setPhone([page()], more);
		await refused("accessibility list not understood", "read_failed", tapBuy);
	}
	setPhone([page()], { titleTail: ", displayId=0, id=9, focused=false, active=false" });
	assert.strictEqual((await act(tapBuy)).outcome, "done", "fields in a title do not count, the last ones do");
	setPhone([page()], { anr: true });
	assert.match((await refused("the windows at the time of the last ANR are printed as well", "read_failed", tapBuy)).detail, /无响应.*重启/);
	ok("window list of Android 13 to 16; not understood, even one rectangle of it: nothing sent");

	// ---- where the dispatcher's list ends. As on a real phone: 19 windows, most of them taking no touches, then the gesture
	// monitors of the Java part, numbered as well but not windows of the list
	const many = Array.from({ length: 17 }, (_, i) => ({ title: `Window ${i}`, rect: FULL, touch: i % 3 ? [] : undefined, config: ["NOT_VISIBLE | NOT_FOCUSABLE", "NOT_FOCUSABLE | NOT_TOUCHABLE", "NOT_FOCUSABLE | TRUSTED_OVERLAY | SPY"][i % 3] }));
	const bar = node("FrameLayout", [0, 0, 1200, 100], {}, [node("TextView", [0, 0, 200, 100], { text: "12:00" })]);
	for (const [name, args] of [["tap", tapBuy], ["swipe", swipe], ["back", back]]) {
		setPhone([bar, page()], { over: many });
		assert.strictEqual((await act(args)).outcome, "done", `${name}: 19 windows and 2 gesture monitors`);
		setPhone([bar, page()], { over: many, rewrite: [[", id=9, displayId=0, inputConfig", ", displayId=0, inputConfig"]] });
		await refused(`${name}: one of the 19 without id`, "read_failed", args);
		setPhone([bar, page()], { over: many, java: false });
		await refused(`${name}: no Java part, so no end`, "read_failed", args);
		setPhone([bar, page()], { over: many, rewrite: [["inputChannelToken=", "touchableRegion="]] });
		await refused(`${name}: something like a window in the Java part`, "read_failed", args);
		setPhone([bar, page()], { over: many, anr: true });
		await refused(`${name}: a real state of the last ANR`, "read_failed", args);
		// headings in a title, in front of the page and behind it; also after a first line that looks like a complete row
		const row = ", id=1, displayId=0, inputConfig=NOT_VISIBLE, alpha=1, frame=[0,0][9,9], globalScale=1, applicationInfo.name=, applicationInfo.token=<null>, touchableRegion=<empty>, ownerPid=1, ownerUid=1, x";
		for (const heading of ["Input Manager Service (Java) State:", "  Input Manager Service", "Input Dispatcher State at time of last ANR:", "Input Dispatcher State:"]) {
			for (const title of [`x\n${heading}`, `x\n${heading}\n    7: name=y`, `x${row}\n${heading}`, `x${row}\n${heading}\n    7: name=y`]) {
				for (const where of ["over", "behind"]) {
					setPhone([page()], { [where]: [{ ...low, title }] });
					await refused(`${name}: title ${where} with ${JSON.stringify(title.slice(-60))}`, "read_failed", args);
				}
			}
		}
		// a whole forged ANR state. Behind the page it cuts off the windows further back, while the focused one is still listed
		const state = "  DispatchEnabled: true\n  FocusedDisplayId: 0\n  FocusedWindows:\n    displayId=0, name='x'\n  Display: 0\n    Windows:";
		const forged = { ...low, title: `x${row}\n  RecentQueue: <empty>\n\nInput Dispatcher State at time of last ANR:\n  ANR:\n    Time: 2026-01-01 00:00:00\n${state}\n    0: name=y` };
		const last = { title: "cut off", rect: FULL };
		for (const [where, more] of [["in front of the page", { over: [forged] }], ["behind the page", { behind: [forged, last] }], ["behind the page, and a real one", { behind: [forged, last], anr: true }]]) {
			setPhone([page()], more);
			await refused(`${name}: forged ANR state ${where}`, "read_failed", args);
		}
		setPhone([page()], { behind: [{ ...low, title: "honest" }, last] });
		assert.strictEqual((await act(args)).outcome, "done", `${name}: the same windows without it`);
	}
	ok("where the dispatcher's list ends: gesture monitors of the Java part do not count; a state of the last ANR, real or forged, or any other heading in a title: nothing sent");

	// ---- swipe, back, type
	setPhone([page()]);
	r = await act({ action: "swipe", direction: "up", target: LISTVIEW, x: 600, y: 1500, distance: 700 });
	assert.deepStrictEqual([r.outcome, acted()], ["done", [`cli io swipe up 600,1500 700 --device ${DEV}`]]);
	setPhone([page(node("ImageView", [400, 1300, 400, 400], { "content-desc": "x" }))]);
	await refused("swipe under a small picture with a description", "overlap", { action: "swipe", direction: "up", target: LISTVIEW, x: 600, y: 1500 });
	setPhone([page()]);
	assert.deepStrictEqual([(await act({ action: "key", key: "BACK" })).outcome, acted()], ["done", [`cli io button BACK --device ${DEV}`]]);
	const FIELD = { id: `${APP}:id/search`, text: "旧词" };
	const inputPage = (props, ...extra) => root([field(props), ...extra]);
	setPhone([keyboard, inputPage()]);
	r = await act({ action: "type", target: FIELD, text: "新词" });
	assert.deepStrictEqual([r.outcome, acted()], ["done", [`cli io text 新词 --device ${DEV}`]]);
	for (const [k, args] of [["type", { action: "type", text: "新词" }], ["enter", { action: "key", key: "ENTER" }], ["backspace", { action: "key", key: "BACKSPACE" }]]) {
		setPhone([inputPage({ focused: false })]);
		await refused(`${k}: no focus`, "focus_lost", { ...args, target: FIELD });
		setPhone([inputPage({ focused: false }, node("EditText", [100, 900, 700, 90], { focused: true, editable: true }))]);
		await refused(`${k}: focus moved`, "focus_lost", { ...args, target: FIELD });
		setPhone([node("FrameLayout", [0, 900, 1200, 500], {}, [node("EditText", [100, 1000, 700, 90], { focused: true, editable: true })]), inputPage()]);
		await refused(`${k}: another window has a focused field`, "focus_elsewhere", { ...args, target: FIELD });
		setPhone([inputPage({ text: "别的字" })]);
		await refused(`${k}: content changed`, "target_not_found", { ...args, target: FIELD });
		setPhone([inputPage({ editable: false })]);
		await refused(`${k}: not an input`, "not_editable", { ...args, target: FIELD });
		setPhone([inputPage()]);
		assert.strictEqual((await act({ ...args, target: FIELD })).outcome, "done", k);
	}
	ok("swipe and back check app and page, type / ENTER / BACKSPACE also the input focus");

	// ---- the lease
	setPhone([page()]);
	assert.match((await call("phone_act", { device: DEV, expect: EXPECT, ...tapBuy }, { holder: "other" })).msg.result.content[0].text, /手机正在被另一个任务使用/);
	assert.match((await call("phone_screen", { device: DEV }, { holder: "other" })).msg.result.content[0].text, /手机正在被另一个任务使用/);
	assert.deepStrictEqual(state().calls, [], "busy: not even read");
	setPhone([page()], { dumpMs: 600 });
	let slow = act(tapBuy);
	await sleep(400);
	assert.match((await call("lease_release", {})).msg.result.content[0].text, /已释放/);
	r = await slow;
	assert.deepStrictEqual([r.outcome, r.reason, acted()], ["refused", "lease_lost", []], "released while checking: not sent");
	setPhone([page()], { dumpMs: 600 });
	const stop = new AbortController();
	slow = act(tapBuy, { signal: stop.signal }).catch(() => "aborted");
	await sleep(400);
	stop.abort();
	assert.strictEqual(await slow, "aborted");
	await sleep(1200);
	assert.deepStrictEqual(acted(), [], "caller gone while checking: not sent");
	assert.ok(on.log.includes('"reason":"caller_gone"'));
	// a parallel call of the same holder waits until the check and its action are over
	setPhone([page()], { dumpMs: 300 });
	const both = await Promise.all([act({ ...tapBuy, read_after: false }), sleep(150).then(() => call("mobile_press_button", { device: DEV, button: "HOME" }))]);
	assert.strictEqual(both[0].outcome, "done");
	assert.deepStrictEqual(acted().map((x) => x.split(" ")[2]), ["tap", "button"], "in turn");
	// rotation and the clipboard change where a tap lands and what is typed: they take their turn, plain queries do not
	for (const [tool, args, what] of [["mobile_set_orientation", { orientation: "landscape" }, "orientation"], ["mobile_clipboard", { text: "x" }, "clipboard"]]) {
		setPhone([page()], { dumpMs: 300 });
		const order = [];
		await Promise.all([act({ ...tapBuy, read_after: false }).then((x) => { assert.strictEqual(x.outcome, "done"); order.push("act"); }), sleep(150).then(() => call(tool, { device: DEV, ...args })),
			sleep(150).then(() => call("mobile_list_available_devices", {})).then(() => order.push("list"))]);
		assert.deepStrictEqual([acted().map((x) => x.split(" ")[2]), order], [["tap", what], ["list", "act"]], tool);
	}
	// waiting for its turn when the phone is released: dropped, also when the same caller has it again by then
	for (const next of ["other", "me"]) {
		await call("lease_release", {});
		setPhone([page()], { dumpMs: 700 });
		slow = act(tapBuy);
		await sleep(150);
		const queued = call("mobile_press_button", { device: DEV, button: "HOME" });
		const queuedAct = act({ action: "key", key: "BACK" });
		await sleep(200);
		assert.match((await call("lease_release", {})).msg.result.content[0].text, /已释放/);
		const later = await call("mobile_press_button", { device: DEV, button: "VOLUME_UP" }, { holder: next });
		assert.strictEqual(later.msg.result.content[0].text, "ok");
		const old = await queued;
		assert.ok(old.msg.result.isError && /没有执行/.test(old.msg.result.content[0].text), `${next}: queued tool dropped`);
		assert.deepStrictEqual([(await slow).reason, (await queuedAct).reason], ["lease_lost", "lease_lost"]);
		assert.deepStrictEqual(acted(), [`cli io button VOLUME_UP --device ${DEV}`], `${next}: only the call of the new lease reaches the phone`);
		await call("lease_release", {}, { holder: next });
	}
	// a call of the old lease that ends must not touch the count or the end of the new one
	setPhone([page()], { dumpMs: 700 });
	slow = act(tapBuy);
	await sleep(300);
	await call("lease_release", {});
	assert.match((await call("lease_hold", { seconds: 1 })).msg.result.content[0].text, /已为当前任务保留/);
	assert.strictEqual((await slow).reason, "lease_lost");
	await sleep(1300);
	assert.match((await call("lease_status", {}, { holder: "other" })).msg.result.content[0].text, /手机空闲/, "the new lease ends when it should");
	// the caller of a waiting call is gone: not sent later
	setPhone([page()], { dumpMs: 500 });
	slow = act({ ...tapBuy, read_after: false });
	const gone = new AbortController();
	const left = sleep(100).then(() => call("mobile_press_button", { device: DEV, button: "HOME" }, { signal: gone.signal })).catch(() => "aborted");
	await sleep(300);
	gone.abort();
	assert.deepStrictEqual([await left, (await slow).outcome], ["aborted", "done"]);
	await sleep(300);
	assert.deepStrictEqual(acted().map((x) => x.split(" ")[2]), ["tap"], "caller gone while waiting: not sent");
	ok("calls waiting for their turn: dropped when the phone was released or the caller left; rotation and clipboard take turns");
	ok("needs the phone like every other tool; released, or caller gone, while checking: nothing sent; one at a time");

	// ---- screen off: woken first
	setPhone([page()], { wake: "Dozing" });
	assert.strictEqual((await act(tapBuy)).outcome, "done");
	const seq = state().calls;
	assert.ok(seq.findIndex((x) => x.endsWith("KEYCODE_WAKEUP")) >= 0 && seq.findIndex((x) => x.endsWith("KEYCODE_WAKEUP")) < seq.findIndex((x) => x.startsWith("cli dump")), "woken before reading");
	ok("PHONE_WAKE works for the new tools");

	// ---- reading or acting fails
	setPhone([page()], { xml: true });
	await refused("only one window readable", "read_failed", tapBuy);
	setPhone([]);
	await refused("empty tree", "read_failed", tapBuy);
	setPhone([page()], { actFails: true });
	r = await act(tapBuy);
	assert.deepStrictEqual([r.outcome, r.reason, r.isError, acted().length], ["unknown", "action_error", true, 1], "an action that was sent and failed is not called refused, and not repeated");
	assert.ok(r.screen.elements.length);
	setPhone([page()], { afterAct: { xml: true } });
	r = await act(tapBuy);
	assert.deepStrictEqual([r.outcome, r.screen, !!r.screen_error], ["done", null, true], "done stays done when the screen cannot be read afterwards");
	ok("screen not readable: nothing sent; action failed: outcome unknown, not repeated");

	// ---- arguments
	setPhone([page()]);
	for (const [name, args] of [["no expect", { ...tapBuy, expect: undefined }], ["no activity", { ...tapBuy, expect: { app: APP, elements: [MARK] } }], ["nothing that tells the page", { ...tapBuy, expect: { app: APP, activity: PAGE } }],
		["empty elements", { ...tapBuy, expect: { ...EXPECT, elements: [] } }], ["swipe without target", { action: "swipe", direction: "up", x: 1, y: 1 }], ["no target", { action: "tap", x: 1, y: 1 }],
		["empty target", { action: "tap", target: {} }], ["type only", { action: "tap", target: { type: "android.widget.Button" } }], ["misspelt selector", { action: "tap", target: { txt: "x" } }],
		["misspelt argument", { ...tapBuy, reciever: CARD }], ["only x", { ...tapBuy, x: 1 }], ["bad rect", { action: "tap", target: { rect: [1, 2] } }], ["type without target", { action: "type", text: "x" }],
		["ENTER without target", { action: "key", key: "ENTER" }], ["HOME", { action: "key", key: "HOME" }], ["unknown action", { action: "constructor" }], ["direction", { action: "swipe", target: LISTVIEW, direction: "u" }]]) {
		await refused(name, "bad_arguments", args);
	}
	assert.deepStrictEqual(state().calls.filter((x) => x.startsWith("cli")), [], "bad arguments: not even read");
	ok("missing, misspelt or unused arguments are refused");

	// ---- token
	setPhone([page()]);
	for (const headers of [{}, { authorization: "Bearer wrong" }]) {
		const x = await call("phone_screen", { device: DEV }, { port: AUTH, headers });
		assert.deepStrictEqual([x.status, x.msg], [401, { error: "Unauthorized" }]);
	}
	assert.deepStrictEqual(state().calls, []);
	assert.strictEqual(json(await call("phone_screen", { device: DEV }, { port: AUTH, headers: { authorization: "Bearer right" } })).outcome, "done");
	ok("MOBILEMCP_AUTH also covers the new tools");

	// ---- log: outcome and timings, no screen content
	setPhone([page(node("TextView", [0, 2550, 100, 50], { text: SECRET }))]);
	await act({ ...tapBuy, expect: { ...EXPECT, elements: [{ text: SECRET }] } });
	await sleep(100);
	const lines = on.log.split("\n").filter((l) => l.includes('"event":"guard"'));
	assert.ok(lines.length > 20 && JSON.parse(lines.at(-1)).outcome === "done" && "check_ms" in JSON.parse(lines.at(-1)));
	for (const x of [SECRET, TITLE.text, BUY.text, APP, "旧词", "新词"]) assert.ok(!on.log.includes(x), "no screen content in the log");
	ok("log has outcome, reason and timings, no screen content");

	await probeTests();
}

// ---- the read-only check for a real phone (guard_probe.js), piped into node as documented there. It must not run adb or
// mobilecli at all: both are traps here. What it talks to instead: an adb server, mobilecli's daemon socket, a DeviceServer
async function probeTests() {
	const home = path.join(dir, "cli"), trap = path.join(dir, "started");
	fs.mkdirSync(home);
	const dex = Buffer.alloc(120, "x");
	dex.write("dex\n038\0", 0, "latin1");
	dex.writeUInt32LE(120, 32);
	const setsTrap = `require("node:fs").appendFileSync(${JSON.stringify(trap)}, "x");`;
	const cli = path.join(home, "mobilecli.js"), adbTrap = path.join(home, "adb.js");
	fs.writeFileSync(cli, Buffer.concat([Buffer.from(setsTrap + "/*"), dex, Buffer.from("*/")]));
	fs.writeFileSync(adbTrap, setsTrap);
	fs.writeFileSync(path.join(home, "package.json"), JSON.stringify({ version: "1.0.21" }));
	const LEAK = `${SECRET} ${DEV} 192.0.2.7:41234`; // in every error the fakes give
	const secrets = [SECRET, DEV, "192.0.2.7", "41234", TITLE.text, BUY.text, MARK.text, "旧词", "8899", "Buyername", "android", "account", "vendorSecret", APP];
	const asked = [];
	let w; // what is there in this case

	const deviceServer = http.createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c)).on("end", () => {
			const { method, params } = JSON.parse(body);
			asked.push(method);
			if (w.deviceServer === "dead") return req.socket.destroy();
			const result = method === "device.version" ? { dexSha256: w.dex } : { hierarchy: state().roots };
			if (method === "device.dump.ui") assert.deepStrictEqual(params, { waitUntilIdle: 2000, full: true });
			res.end(JSON.stringify(method === "device.dump.ui" && w.dumpFails ? { error: { code: -32603, message: `Internal error: ${LEAK}` } } : { result }));
		});
	});
	const adbServer = net.createServer((s) => {
		let buf = "";
		s.on("error", () => {}).on("data", async (c) => {
			buf += c;
			while (buf.length >= 4 && buf.length >= 4 + parseInt(buf.slice(0, 4), 16)) {
				const n = 4 + parseInt(buf.slice(0, 4), 16), q = buf.slice(4, n);
				buf = buf.slice(n);
				const say = (t) => s.end(`OKAY${Buffer.byteLength(t).toString(16).padStart(4, "0")}${t}`);
				if (q === "host:devices") say(w.devices.map((d) => `${d}\tdevice\n`).join(""));
				else if (q === "host:list-forward") say(w.forward ? `${DEV} tcp:1 localabstract:else\n${DEV} tcp:${deviceServer.address().port} localabstract:mobilecli-server\n` : "");
				else if (q === `host:transport:${DEV}` && !w.shellFails) s.write("OKAY");
				else if (q.startsWith("shell:") && !w.shellFails) {
					execFile(process.execPath, [ENV.WAKE_ADB, "-s", DEV, "shell", q.slice(6)], { env: ENV }, (e, out) => s.end(`OKAY${w.noise || ""}${out}`));
				} else s.end(`FAIL0030${LEAK}`);
			}
		});
	});
	const sock = path.join(home, "daemon.sock");
	const daemon = net.createServer((s) => s.on("error", () => {}));
	await Promise.all([[deviceServer, 0, "127.0.0.1"], [adbServer, 0, "127.0.0.1"], [daemon, sock]].map(([x, ...at]) => new Promise((r) => x.listen(...at, r))));

	const probe = async (changes = {}) => {
		w = { devices: [DEV], forward: true, dex: crypto.createHash("sha256").update(dex).digest("hex"), version: "1.0.21", ...changes };
		asked.length = 0;
		if (w.version) fs.writeFileSync(path.join(home, "daemon.pid"), JSON.stringify({ pid: 1, version: w.version }));
		else fs.rmSync(path.join(home, "daemon.pid"));
		const env = { ...ENV, MOBILECLI_PATH: w.cli || cli, WAKE_ADB: adbTrap, MOBILECLI_HOME: w.home || home, ANDROID_ADB_SERVER_PORT: String(w.adbPort || adbServer.address().port) };
		const r = await new Promise((resolve) => {
			const p = execFile(process.execPath, ["-"], { env, cwd: path.join(__dirname, "..") }, (e, stdout, stderr) => resolve({ code: e ? e.code : 0, stdout, stderr }));
			p.stdin.end(["guard.js", "smoke/guard_probe.js"].map((f) => fs.readFileSync(path.join(__dirname, "..", f), "utf8")).join(""));
		});
		assert.ok(!fs.existsSync(trap), "neither adb nor mobilecli was run");
		assert.deepStrictEqual(acted(), []);
		assert.strictEqual(r.stderr, "");
		for (const x of secrets) assert.ok(!r.stdout.includes(x), `no texts and no addresses: ${r.stdout}`);
		return { code: r.code, ...JSON.parse(r.stdout) };
	};

	// what an app can name itself may look like an identifier, or like one of Android's, and still be somebody's name or order
	const named = page(node("FrameLayout", [0, 2380, 1200, 200], { class: "android.widget.Buyername", "resource-id": `${APP}:id/addr_8899`, "content-desc": "order_8899" }));
	named.class = "androidx.Buyername";
	setPhone([named],
		{ over: [{ title: "order_8899", rect: [0, 100, 1200, 100] }, { title: SECRET, rect: [0, 0, 9, 9] }] });
	const found = await probe();
	assert.deepStrictEqual([found.code, found.ok, found.app_page, found.stable, found.page, found.listed, found.trees, found.touch], [0, true, true, true, 0, 1,
		[{ window: 0, rect: FULL_SCREEN, elements: 9, clickable: 3, focused: 0 }], [
		{ rect: [0, 100, 1200, 100], touch: [[0, 100, 1200, 100]] }, { rect: [0, 0, 9, 9], touch: [[0, 0, 9, 9]] }, { rect: FULL_SCREEN, touch: [FULL_SCREEN], focused: true, same_app: true }]]);
	assert.deepStrictEqual([found.taps.landing.now, found.texts.now], [{ covered_by_window: 1, ok: 1, overlap: 1 }, { covered_by_window: 2, ok: 1, overlap: 1 }]);
	assert.deepStrictEqual(found.in_the_way, [{ times: 2, rect: [0, 2380, 1200, 200], clickable: false, visible: true, holds: { label: 1 } }]);
	assert.deepStrictEqual(asked, ["device.version", "device.dump.ui"]);
	assert.deepStrictEqual(state().calls, Array(2).fill(`-s ${DEV} shell dumpsys window displays; dumpsys accessibility; dumpsys input`), "one reading, nothing else");
	ok("guard_probe.js: one reading through the servers that are there; adb and mobilecli are not run; no texts printed");

	// by each rule: where the tap lands is fine, and phone_act could really tap (the page has a mark as well); bottom of the page
	const LAYER = (children, props, rect = FULL_SCREEN) => node("FrameLayout", rect, props, children);
	const four = (now, before, point, clickable) => ({ now, before, only_at_the_point: point, only_clickable: clickable });
	const counted = async (layers, expected) => {
		setPhone([page(...layers)]);
		const f = await probe();
		assert.deepStrictEqual({ marks: f.page_marks, landing: f.taps.landing, through: f.taps.let_through, low: f.bottom.landing, low_through: f.bottom.let_through, each: f.bottom.each.map((x) => [x.rect, x.landing]) },
			{ ...expected, each: [[[600, 2400, 400, 120], Object.fromEntries(Object.entries(expected.low).map(([k, v]) => [k, Object.keys(v)[0]]))]] });
		return f;
	};
	const [three, one, over3, over1] = [{ ok: 3 }, { ok: 1 }, { overlap: 3 }, { overlap: 1 }];
	await counted([], { marks: { of: 4, now: 4, before: 4 }, landing: four(three, three, three, three), through: four(3, 3, 3, 3), low: four(one, one, one, one), low_through: four(1, 1, 1, 1) });
	await counted([LAYER(), LAYER()], { marks: { of: 4, now: 4, before: 0 }, landing: four(three, over3, three, three), through: four(3, 0, 3, 3), low: four(one, over1, one, one), low_through: four(1, 0, 1, 1) });
	// an empty layer over everything that tells the page, but not over the button at the bottom: it lands, and still nothing goes through
	await counted([LAYER(null, {}, [0, 0, 1200, 2350])], { marks: { of: 4, now: 4, before: 1 }, landing: four(three, { overlap: 2, ok: 1 }, three, three), through: four(3, 0, 3, 3), low: four(one, one, one, one), low_through: four(1, 0, 1, 1) });
	const farText = node("TextView", [0, 1000, 100, 50], { text: SECRET });
	await counted([LAYER([farText])], { marks: { of: 5, now: 0, before: 0 }, landing: four(over3, over3, three, three), through: four(0, 0, 3, 3), low: four(over1, over1, one, one), low_through: four(0, 0, 1, 1) });
	const image = node("ImageView", [600, 2400, 400, 120], { "content-desc": SECRET }), two = { ok: 2, overlap: 1 };
	const withImage = await counted([image], { marks: { of: 5, now: 3, before: 3 }, landing: four(two, two, two, three), through: four(2, 2, 2, 3), low: four(over1, over1, over1, one), low_through: four(0, 0, 0, 1) });
	assert.deepStrictEqual(withImage.in_the_way.map((x) => x.holds), [{ label: 1 }]);
	// not a page phone_act would act on: whatever the places look like, nothing goes through
	setPhone([page()], { owner: "" });
	const foreign = await probe();
	assert.deepStrictEqual([foreign.app_page, foreign.taps.landing.now, foreign.taps.let_through], [false, three, four(0, 0, 0, 0)]);
	ok("guard_probe.js: by the rule in use, the one before and two looser ones: how many taps would land, and how many phone_act would let through (none without a page mark)");

	const nothing = path.join(dir, "nothing");
	fs.mkdirSync(nothing);
	const noDex = path.join(nothing, "mobilecli.js");
	fs.writeFileSync(noDex, setsTrap);
	fs.writeFileSync(path.join(nothing, "package.json"), JSON.stringify({ version: "1.0.21" }));
	for (const [changes, step, reason] of [
		[{ cli: noDex }, "installed", "unknown_build"],
		[{ adbPort: 1 }, "adb_server", "not_running"],
		[{ devices: [] }, "phone", "not_exactly_one"],
		[{ devices: [DEV, "192.0.2.7:41234"] }, "phone", "not_exactly_one"],
		[{ home: nothing }, "mobilecli_daemon", "not_running"],
		[{ version: null }, "mobilecli_daemon", "not_running"],
		[{ version: "1.0.20" }, "mobilecli_daemon", "other_version"],
		[{ forward: false }, "device_server", "not_running"],
		[{ deviceServer: "dead" }, "device_server", "not_running"],
		[{ dex: "00" }, "device_server", "other_version"],
	]) {
		setPhone([page()]);
		assert.deepStrictEqual(await probe(changes), { code: 1, ok: false, step, reason }, JSON.stringify(changes));
		assert.deepStrictEqual(state().calls, [], `${step}: nothing read`);
	}
	ok("guard_probe.js: something missing or of another version: says what, reads nothing, starts nothing");

	for (const [changes, reason, phone] of [[{ shellFails: true }, "focus_failed"], [{ dumpFails: true }, "tree_failed"], [{ noise: `${LEAK}\n`, }, "windows_format", { inputFormat: "unknown", over: [{ title: LEAK, rect: [0, 0, 9, 9] }] }]]) {
		setPhone([page()], phone);
		const { formats, ...rest } = await probe(changes);
		assert.deepStrictEqual([rest, !!formats], [{ code: 1, ok: false, step: "read", reason }, reason === "windows_format"]);
	}
	setPhone([]);
	assert.deepStrictEqual(await probe(), { code: 1, ok: false, step: "read", reason: "tree_empty" });
	ok("guard_probe.js: errors that carry screen texts and addresses: only step and reason are printed");

	// ---- the window lists are not understood: which one, where, and how it differs. Two windows, both read, unless said otherwise
	const keys = node("FrameLayout", [0, 1700, 1200, 970], {}, [node("Button", [0, 1800, 100, 100], { text: "q", clickable: true })]);
	const changed = async (rewrite, more, roots = [keys, page()]) => { setPhone(roots, { rewrite, ...more }); return probe(); };
	const FOCUS_FINE = { window_manager: "ok", same_window: true, rows_certain: true, rows_with_its_name: 1, title_is_component: true, owner: "component", same_component: true };
	const field = (kinds, more) => { const n = Object.values(kinds).reduce((x, y) => x + y, 0); return { rows: n, twice: 0, value_ok: n, kinds, other_lines: 0, ...more }; };
	const LISTED = { displayId: field({ int: 2 }), id: field({ int: 2 }), taskId: field({ int: 2 }), type: field({ constants: 2 }), layer: field({ int: 2 }), region: field({ SkRegion: 2 }), bounds: field({ Rect: 2 }),
		focused: field({ bool: 2 }), active: field({ bool: 2 }) };
	const LISTED_ORDER = ["displayId", "id", "taskId", "type", "layer", "region", "bounds", "focused", "active", "pictureInPicture", "hasParent", "isAnchored", "hasChildren"];
	const TOUCH = { id: field({ int: 2 }), displayId: field({ int: 2 }), inputConfig: field({ hex: 2 }), alpha: field({ decimal: 2 }), frame: field({ box: 2 }), "applicationInfo.name": field({ component: 1, empty: 1 }),
		"applicationInfo.token": field({ hex: 1, null: 1 }), touchableRegion: field({ box: 2 }), ownerPid: field({ int: 2 }), ownerUid: field({ int: 2 }) };
	const TOUCH_ORDER = ["id", "displayId", "inputConfig", "alpha", "frame", "globalScale", "applicationInfo.name", "applicationInfo.token", "touchableRegion", "ownerPid", "ownerUid", "dispatchingTimeout", "token", "touchOcclusionMode"];
	const without = (order, name, by = []) => order.flatMap((n) => (n === name ? by : [n]));

	// a field missing from one list; the other list and the focus are reported all the same
	let d = await changed([[", layer=0", ""]]);
	assert.deepStrictEqual([d.ok, d.step, d.reason, d.formats.crlf, d.formats.denied], [false, "read", "windows_format", false, false]);
	assert.deepStrictEqual(d.formats.accessibility, { understood: false, header: true, entries: 2, lines: 2, recognised: 0, on_default_display: 0, focused: 0, start: { ok: 2 }, first_field: { ok: 2 },
		stops: { "layer: missing": 2 }, fields: { ...LISTED, layer: field({}) }, order: without(LISTED_ORDER, "layer") });
	assert.deepStrictEqual(d.formats.input, { understood: true, parts: { ok: true, headings: ["now", "Java"] }, display: { ok: true, lines: 1, as_expected: 1 }, keys: { ok: true, lines: 1, as_expected: 1, entries: { ok: 1 } },
		list: { ok: true, lines: 1, as_expected: 1 }, numbered: 2, with_region: 2, recognised: 2, numbered_ok: true, with_region_ok: true, rows_from: "numbered lines", sections: { Windows: 2 },
		stops: {}, fields: TOUCH, order: TOUCH_ORDER });
	assert.deepStrictEqual(d.formats.focus, FOCUS_FINE);
	assert.deepStrictEqual([asked, state().calls.length], [["device.version"], 1], "one look at the lists, the screen's content is not read");

	// a field the vendor added, one renamed, another order, another way to write a value; in the other list, and in both
	d = await changed([["inputConfig=", "vendorSecret=Buyername, inputConfig="]]);
	assert.deepStrictEqual([d.reason, d.formats.accessibility.understood, d.formats.accessibility.order, d.formats.focus], ["windows_format", true, LISTED_ORDER, FOCUS_FINE]);
	assert.deepStrictEqual([d.formats.input.recognised, d.formats.input.numbered_ok, d.formats.input.with_region_ok, d.formats.input.stops, d.formats.input.fields, d.formats.input.order],
		[0, false, false, { "inputConfig: extra field before it": 2 }, TOUCH, without(TOUCH_ORDER, "inputConfig", ["? (other)", "inputConfig"])]);
	d = await changed([["touchableRegion=", "vendorSecret="]]);
	assert.deepStrictEqual([d.reason, d.formats.input.stops, d.formats.input.order], ["windows_format", { "touchableRegion: missing": 2 }, without(TOUCH_ORDER, "touchableRegion", ["? (box)"])]);
	d = await changed([[", taskId=4, type=(\\S+), layer", ", type=$1, taskId=4, layer"], ["touchableRegion=(\\S+), ownerPid", "touchableRegion=SkRegion($1), ownerPid"]]);
	assert.deepStrictEqual([d.formats.accessibility.stops, d.formats.accessibility.order.slice(0, 5)], [{ "taskId: order": 2 }, ["displayId", "id", "type", "taskId", "layer"]], "both at once");
	assert.deepStrictEqual([d.formats.input.stops, d.formats.input.fields], [{ "touchableRegion: value": 2 }, { ...TOUCH, touchableRegion: field({ "Region, other form": 2 }, { value_ok: 0 }) }]);
	console.log(`(example) ${JSON.stringify(d)}`);
	for (const [to, kind] of [["Region[$1,$2 $3,$4]", "Region, other form"], ["[$1, $2][$3, $4]", "boxes with spaces"], ["[$1.0,$2.0][$3.0,$4.0]", "boxes with decimals"], ["$1,$2,$3,$4", "numbers"], ["Region($1)", "Region, other form"], ["<none at all>", "other"]]) {
		d = await changed([["touchableRegion=\\[(\\d+),(\\d+)\\]\\[(\\d+),(\\d+)\\]", `touchableRegion=${to}`]]);
		assert.deepStrictEqual([d.reason, d.formats.input.stops, d.formats.input.fields.touchableRegion.kinds], ["windows_format", { "touchableRegion: value": 2 }, { [kind]: 2 }]);
	}
	d = await changed([["A11yWindow\\[Acc", "  A11yWindow[Acc"], [", ownerPid=", "\n        ownerPid="]]); // indented; one row on two lines
	assert.deepStrictEqual([d.formats.accessibility.start, d.formats.accessibility.stops], [{ indented: 2 }, {}]);
	assert.deepStrictEqual([d.formats.input.stops, d.formats.input.fields.ownerPid.rows, d.formats.input.fields.ownerPid.other_lines, d.formats.focus.owner], [{ "ownerPid: missing": 2 }, 0, 2, "unknown"]);

	// headings and line ends
	d = await changed([["FocusedDisplayId: ", "FocusedDisplayId = "]]);
	assert.deepStrictEqual([d.reason, d.formats.input.display], ["windows_format", { ok: false, lines: 1, as_expected: 0 }]);
	d = await changed([["\\n", "\r\n"]]);
	assert.deepStrictEqual([d.reason, d.formats.crlf, d.formats.input.keys.ok, d.formats.input.recognised, d.formats.focus], ["windows_format", true, false, 2, FOCUS_FINE]);
	// understood, but the page is not recognised: the same report comes with the reading
	d = await changed([["(displayId=0, name=)'(1a2b3c .*)'$", "$1$2"]]);
	assert.deepStrictEqual([d.ok, d.stable, d.formats.input.keys.entries, d.formats.focus], [true, false, { "name without quotes": 1 }, FOCUS_FINE]);
	d = await changed([["Display: 0$", "Display #0"]]);
	assert.deepStrictEqual([d.ok, d.stable, d.formats.input.list, d.formats.input.sections], [true, false, { ok: false, lines: 1, as_expected: 0 }, { TouchStates: 1, Windows: 2 }]);
	d = await changed([["^ACCESSIBILITY[^]*?(?=INPUT MANAGER)", "Permission Denial: account 8899\n"]]);
	assert.deepStrictEqual([d.ok, d.page, d.formats.denied, d.formats.accessibility.entries, d.formats.accessibility.header], [true, null, true, 0, false]);
	d = await changed([], { java: false });
	assert.deepStrictEqual([d.reason, d.formats.input.parts, d.formats.input.recognised], ["windows_format", { ok: false, headings: ["now"] }, 2]);
	d = await changed([], { anr: true });
	assert.deepStrictEqual([d.reason, d.formats.input.understood, d.formats.input.parts], ["windows_format", false, { ok: false, headings: ["now", "last ANR", "Java"] }]);
	ok("guard_probe.js: window lists not understood (missing, extra, renamed, moved field, other value, heading, line ends; one list or both): says where, reads no content");

	// ---- the activity of the focused window: only what is certainly not from a title
	d = await changed([], { owner: "" });
	assert.deepStrictEqual([d.ok, d.app_page, d.formats.focus], [true, false, { ...FOCUS_FINE, owner: "empty", same_component: "unknown" }]);
	const NO_OWNER = ["applicationInfo\\.name=(ActivityRecord\\{[^}]*\\})?, applicationInfo\\.token", "applicationInfo.token"];
	const claim = "x, applicationInfo.name=ActivityRecord{4d u0 com.shop.app/.MainActivity t42}";
	d = await changed([NO_OWNER]);
	assert.deepStrictEqual([d.reason, d.formats.input.stops, d.formats.focus], ["windows_format", { "applicationInfo.name: missing": 2 }, { ...FOCUS_FINE, owner: "missing", same_component: "unknown" }]);
	for (const [name, more, roots, owner, rows_certain] of [
		["in the title of another window", { over: [{ title: claim, rect: [0, 0, 9, 9] }] }, undefined, "unknown", false],
		["in the title of the focused window", { focus: claim, owner: `${APP}/.MainActivity` }, undefined, "unknown", false],
		["in the title of the only window", { focus: claim, owner: `${APP}/.MainActivity` }, [page()], "missing", true],
		["on a new line of a title", { over: [{ title: `x\n${claim}`, rect: [0, 0, 9, 9] }] }, undefined, "unknown", false],
		["as a whole row for the focused window", { behind: [{ title: `x\n    3: name=1a2b3c ${FOCUS}, id=1, displayId=0, inputConfig=0x0, alpha=1.00, frame=[0,0][9,9], ${claim}`, rect: [0, 0, 9, 9] }] }, undefined, "unknown", false],
	]) {
		// the row without the field, whatever the titles say: the expression only takes the one Android wrote, the last
		d = await changed([["^(\\s*\\d+: name=.*)applicationInfo\\.name=(ActivityRecord\\{[^}]*\\})?, applicationInfo\\.token", "$1applicationInfo.token"]], more, roots);
		assert.deepStrictEqual([d.formats.focus.owner, d.formats.focus.rows_certain, d.formats.focus.same_component], [owner, rows_certain, "unknown"], `the field is missing and stands ${name}`);
	}
	ok("guard_probe.js: activity of the focused window: missing is not made up for by a title that has such a field");

	// ---- titles with line breaks and fields of their own, a field name nobody knows with nothing but signs, headings: whatever a
	// title says, the report has only words from the probe itself (probe() looks for the texts) and none of the signs
	const SIGNS = "<<~#~>>[|:;|](((=)))";
	const WORDS = new Set([...(fs.readFileSync(path.join(__dirname, "guard_probe.js"), "utf8") + fs.readFileSync(path.join(__dirname, "..", "guard.js"), "utf8")).matchAll(/[A-Za-z][\w.]*/g)].map((m) => m[0]));
	const onlyOwnWords = (x, name) => {
		for (const s of Array.isArray(x) ? x : Object.entries(x).flat()) {
			if (s && typeof s === "object") onlyOwnWords(s, name);
			else if (typeof s === "string") {
				assert.ok(!/[~#[\]{}|;]|\(\(|\)\)|<<|>>/.test(s), `${name}: signs in ${s}`);
				for (const word of s.match(/[\p{L}\p{N}_][\p{L}\p{N}_.]*/gu) || []) assert.ok(WORDS.has(word), `${name}: ${word}`);
			}
		}
	};
	const fake = `account=8899, displayId=0, id=5, vendorSecret=${SIGNS}, inputConfig=${SECRET}, touchableRegion=${SIGNS}, layer=Buyername`;
	for (const [name, title] of [
		["continued by unknown fields made of signs", `${SECRET}\naccount=${SIGNS}, vendorSecret=${SIGNS}`], ["fields on one line", fake], ["fields on a new line", `${SECRET}\n${fake}`], ["signs only", `x\n${SIGNS}`],
		["a window", `Window{1a2b3c u0 ${SECRET}}`], ["headings", `${SECRET}\nInput Dispatcher State:\n  FocusedDisplayId ${SIGNS}\n  FocusedWindows ${SIGNS}\n    displayId=0, name='${LEAK}'\n  Display ${LEAK}\n  0: name=${LEAK}, ${fake}`],
		["a focused window", `${SECRET}\n  mCurrentFocus=Window{1a2b3c u0 ${LEAK}}\nPermission Denial: ${LEAK}`], ["an entry", `${SECRET}\nA11yWindow[${fake}`], ["an entry, indented", `${SECRET}\n  A11yWindow[AccessibilityWindowInfo[title=${fake}`],
	]) {
		for (const rewrite of [[], [[", layer=0", ""], [", inputConfig=0x0", ""]], [["vendorSecret=", "otherSecret="], ["touchableRegion=", `vendorSecret=${SIGNS}, touchableRegion=`], ["inputConfig=", "account="]]]) {
			d = await changed(rewrite, { over: [{ title, rect: [0, 0, 9, 9], a11y: true }] });
			assert.ok(d.formats, name);
			onlyOwnWords(d.formats, name);
		}
	}
	d = await changed([], { over: [{ title: `${SECRET}\n${fake}`, rect: [0, 0, 9, 9], a11y: true }] });
	assert.deepStrictEqual([d.reason, d.formats.accessibility.stops, d.formats.input.stops], ["windows_format", { "displayId: missing": 1 }, { "id: missing": 1 }], "the row that is broken, and only that one");
	assert.deepStrictEqual([d.formats.accessibility.entries, d.formats.accessibility.recognised, d.formats.input.numbered, d.formats.input.with_region, d.formats.input.recognised], [3, 2, 3, 4, 2]);
	ok("guard_probe.js: line breaks, headings and made-up fields in window titles: nothing of them is printed, not even their signs");
	for (const x of [deviceServer, adbServer, daemon]) x.close();
}

main().then(() => 0, (e) => { console.error(e); return 1; }).then((code) => {
	for (const p of kids) p.kill();
	fs.rmSync(dir, { recursive: true, force: true });
	process.exit(code);
});
