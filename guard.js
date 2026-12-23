// mobile-mcp-image screen structure and checked actions for the lease gateway (PHONE_GUARD=1; off unless set):
//   phone_screen  the elements with what mobile-mcp drops: can it be clicked, which element contains it, which window it is in
//   phone_act     tap / swipe / type / key that first reads the screen again IN THE SAME CALL and only acts if the app, the
//                 page and the target are what the caller expects, and the target is what takes the tap
// Facts only: which buttons or pages are off limits is the caller's decision.
//
// Reading: `mobilecli dump ui --format raw --full` (the binary mobile-mcp ships; mobile-mcp itself is unmodified) between two
// looks at the focused window. Acting: mobile-mcp's own tools, so a tap is the same tap as before.
//
// What the tree says, and what it does not (mobilecli 1.0.21 UiTreeSerializer.java / android.go, Android 16 sources):
//   - one root per window, the topmost first (UiAutomation.getWindows: descending layer order); --full adds the keyboard
//   - parent / child is real nesting. An ancestor of the target is its container, never something lying over it
//   - siblings are sorted by POSITION, not by what is in front (ViewGroup.ChildListForAccessibility), and mobilecli does not
//     pass on the drawing order. So an element of the same window that covers the point without being related to the target
//     may be over or under it: that is not known, and nothing is tapped
//   - not passed on either: package and type of a window, scrollable, long-clickable, views that take touches without saying
//     so. A window whose content cannot be read is missing without a trace
"use strict";
const { execFile } = require("node:child_process");
const screen = require("./screen.js");

const ON = process.env.PHONE_GUARD === "1";
const ADB = process.env.WAKE_ADB || "adb";
const FOCUS_WAIT = 2000; // no window has the focus while one replaces another: look again for this long

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// a .js stand-in (smoke test) is run with this node
const exec = (file, args, timeout) => new Promise((resolve) => {
	const [cmd, pre] = file.endsWith(".js") ? [process.execPath, [file]] : [file, []];
	execFile(cmd, [...pre, ...args], { timeout, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) =>
		resolve({ ok: !err, out: String(stdout || ""), err: String(stderr || "") || (err ? err.message : "") }));
});
// the same binary mobile-mcp uses (it honours MOBILECLI_PATH)
const cliPath = () => process.env.MOBILECLI_PATH || require("@mobilenext/mobile-mcp/lib/mobilecli.js").Mobilecli.getMobilecliPath();

// ---- reading

// The focused window. Named by its activity for an app's page and its dialogs; anything else (notification shade, popup, "not
// responding" dialog) has another name and is reported without package. mobilecli's own query would name the app BEHIND it
async function focusedWindow(device) {
	for (const until = Date.now() + FOCUS_WAIT; ;) {
		const r = await exec(ADB, ["-s", device, "shell", "dumpsys", "window", "displays"], 8000);
		if (!r.ok) throw new Error(`读不到前台窗口：${(r.err || r.out).trim().slice(0, 200)}`);
		const found = [...new Set([...r.out.matchAll(/mCurrentFocus=(Window\{.*\})/g)].map((m) => m[1]))];
		if (found.length || Date.now() >= until) {
			const window = found.length === 1 ? found[0] : null; // two displays with a focus each: not known which one counts
			const m = window && window.match(/^Window\{\S+ u\d+ ([\w.]+)\/([\w.$]+)\}$/);
			return { package: m ? m[1] : null, activity: m ? fullName(m[1], m[2]) : null, window };
		}
		await sleep(200);
	}
}
const fullName = (pkg, activity) => (activity.startsWith(".") ? pkg + activity : activity);

async function dump(device) {
	const r = await exec(cliPath(), ["dump", "ui", "--format", "raw", "--full", "--device", device], 30000);
	let reply = null;
	try { reply = JSON.parse(r.out); } catch { /* below */ }
	if (!reply || reply.status !== "ok") throw new Error(`mobilecli 读界面失败：${String((reply && reply.error) || r.err || r.out).trim().slice(0, 300)}`);
	const raw = String((reply.data || {}).rawData || "");
	// mobilecli falls back to `uiautomator dump` (XML): the active window only, so nothing lying over it would be seen
	if (!raw.startsWith("{")) throw new Error("mobilecli 只拿到单个窗口的界面，看不出上面有没有别的窗口");
	const els = flatten(JSON.parse(raw).hierarchy || []);
	// the same condition as mobile-mcp's "No UI hierarchy", which screen.js knows how to recover from
	if (!els.some((e) => e.text || e.label || e.hint || e.id || e.clickable)) throw new Error("No UI hierarchy: 界面上没有任何可识别的元素");
	return els;
}

// depth first; i = position in this list, valid for this reading only (not mobile-mcp's @ref). Flags are listed when they differ
// from the usual: clickable / focused / ... only when true, enabled / visible only when false
function flatten(roots) {
	const els = [];
	const walk = (n, parent, window) => {
		const r = n.rect || {};
		const e = { i: els.length, parent, window, type: n.class || "", rect: [r.x || 0, r.y || 0, r.width || 0, r.height || 0] };
		for (const [k, v] of [["text", n.text], ["label", n["content-desc"]], ["hint", n.hint], ["id", n["resource-id"]], ["pane", n["pane-title"]]]) if (v) e[k] = v;
		for (const k of ["clickable", "editable", "focused", "selected", "checked"]) if (n[k]) e[k] = true;
		for (const k of ["enabled", "visible"]) if (n[k] === false) e[k] = false;
		els.push(e);
		for (const c of n.children || []) walk(c, e.i, window);
	};
	roots.forEach((n, w) => walk(n, null, w));
	return els;
}

// The elements belong to the focused window only if the same window has the focus before and after they are read (stable)
async function snapshot(device) {
	const t = Date.now();
	const before = await focusedWindow(device);
	const elements = await dump(device);
	const read = Date.now();
	const app = await focusedWindow(device);
	return { app, stable: app.window !== null && app.window === before.window, elements, read_ms: read - t, focus_ms: Date.now() - read };
}
async function look(device, log) {
	try { return await snapshot(device); } catch (e) {
		if (!screen.WAKE || !(await screen.recover(e.message, log))) throw e;
		return snapshot(device);
	}
}

// ---- checking. A refusal is [reason, detail, elements it is about]

const covers = ({ rect: [x, y, w, h] }, [px, py]) => px >= x && px < x + w && py >= y && py < y + h;
const SELECTOR = ["text", "label", "id", "type", "rect"];
const matches = (sel, e) => Object.entries(sel).every(([k, v]) => (k === "rect" ? v.every((n, i) => n === e.rect[i]) : v === (e[k] || "")));
const chain = (els, e) => { const up = []; for (let c = e; c; c = els[c.parent]) up.push(c); return up; }; // itself first, then its containers
const related = (els, a, b) => chain(els, a).includes(b) || chain(els, b).includes(a);

function checkPage({ app, stable, elements }, expect) {
	if (!app.package) return ["focus_not_app", `当前有焦点的不是 App 页面：${app.window || "没有窗口有焦点"}`];
	if (!stable) return ["screen_changing", "读界面的过程中窗口换了"];
	if (app.package !== expect.app) return ["app_changed", `前台是 ${app.package}`];
	if (app.activity !== fullName(expect.app, expect.activity)) return ["page_changed", `当前页面是 ${app.activity}`];
	const missing = (expect.elements || []).findIndex((s) => !elements.some((e) => e.visible !== false && matches(s, e)));
	return missing < 0 ? null : ["page_changed", `expect.elements[${missing}] 不在界面上`];
}

// exactly one element, or several nested in each other (a wrapper repeating its child's text): then the innermost
function findTarget(els, sel) {
	const found = els.filter((e) => matches(sel, e));
	if (!found.length) return { no: ["target_not_found", "界面上没有完全符合 target 的元素"] };
	const inner = found[found.length - 1];
	if (!found.every((e) => chain(els, inner).includes(e))) return { no: ["target_ambiguous", "有多个元素符合 target，补上 rect 或 id", found] };
	if (inner.visible === false) return { no: ["target_not_visible", "目标元素不可见", [inner]] };
	return { target: inner };
}

// may anything else be lying over this point of the target?
function checkCovered(els, target, point) {
	if (!covers(target, point)) return ["point_outside_target", "要操作的点不在目标元素里", [target]];
	const at = els.filter((e) => covers(e, point));
	const above = at.filter((e) => e.window < target.window);
	if (above.length) return ["covered_by_window", "这个位置上面有别的窗口（弹窗、通知或键盘）", above];
	// also those marked invisible: a fully transparent view still takes touches
	const beside = at.filter((e) => e.window === target.window && !related(els, e, target));
	if (beside.length) return ["overlap", "这个位置还有和目标没有包含关系的元素，底层不提供谁在上面，无法确认谁接收点击", beside];
	return null;
}

// Android offers a touch to the innermost view first and then to its containers; the first clickable one takes it
function checkTap(els, target, point, expected) {
	const covered = checkCovered(els, target, point);
	if (covered) return { no: covered };
	const inside = els.filter((e) => e !== target && e.clickable && covers(e, point) && chain(els, e).includes(target));
	if (inside.length) return { no: ["other_receiver", "这个位置上接收点击的是目标里面的另一个元素", inside] };
	const receiver = chain(els, target).find((e) => e.clickable);
	if (!receiver || !covers(receiver, point)) return { no: ["no_receiver", "目标和包含它的元素都没有标明可以点击"] };
	if (receiver.enabled === false) return { no: ["receiver_disabled", "接收点击的元素是禁用状态", [receiver]] };
	if (expected ? !matches(expected, receiver) : receiver !== target) {
		return { no: ["receiver_mismatch", expected ? "接收点击的元素和 receiver 对不上" : "接收点击的是包含目标的另一个元素，要在 receiver 里写明是它", [receiver]] };
	}
	return { receiver };
}

function checkFocus(els, target) {
	if (!target.focused) return ["focus_lost", "目标输入框没有焦点", els.filter((e) => e.focused)];
	const elsewhere = els.filter((e) => e.focused && !related(els, e, target));
	if (elsewhere.length) return ["focus_elsewhere", "别的元素也有焦点，不确定文字会进哪里", elsewhere];
	if (!target.editable || target.enabled === false) return ["not_editable", "目标不是可以输入的元素", [target]];
	return null;
}

// ---- arguments: anything missing, misspelt or unused is refused, a check the caller believes in must not be skipped silently

const isStr = (v) => typeof v === "string" && v !== "";
const isNum = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;
const only = (o, keys) => Object.keys(o).find((k) => !keys.includes(k));
const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const KEYS = ["BACK", "ENTER", "BACKSPACE"];
const FIELDS = { tap: ["target", "receiver", "x", "y"], swipe: ["target", "x", "y", "direction", "distance"], type: ["target", "text"], key: ["target", "key"] };

function badSelector(name, sel) {
	if (!isObj(sel)) return `${name} 要是对象`;
	const odd = only(sel, SELECTOR);
	if (odd) return `${name} 里不认识 ${odd}`;
	for (const [k, v] of Object.entries(sel)) {
		if (k === "rect" ? !(Array.isArray(v) && v.length === 4 && v.every(Number.isFinite)) : typeof v !== "string") return `${name}.${k} 格式不对`;
	}
	if (!["text", "label", "id"].some((k) => isStr(sel[k])) && !sel.rect) return `${name} 至少要有 text、label、id、rect 之一`;
	return null;
}

function badArguments(a) {
	if (!isStr(a.device)) return "缺 device";
	if (!Object.hasOwn(FIELDS, a.action)) return `action 只能是 ${Object.keys(FIELDS).join(" / ")}`;
	const odd = only(a, ["device", "action", "expect", "read_after", ...FIELDS[a.action]]);
	if (odd) return `${a.action} 不用 ${odd}`;
	if (a.read_after !== undefined && typeof a.read_after !== "boolean") return "read_after 要是布尔值";
	if (!isObj(a.expect) || !isStr(a.expect.app) || !isStr(a.expect.activity)) return "expect 里要有 app 和 activity";
	const oddExpect = only(a.expect, ["app", "activity", "elements"]);
	if (oddExpect) return `expect 里不认识 ${oddExpect}`;
	if (a.expect.elements !== undefined && !Array.isArray(a.expect.elements)) return "expect.elements 要是数组";
	for (const [i, s] of (a.expect.elements || []).entries()) { const bad = badSelector(`expect.elements[${i}]`, s); if (bad) return bad; }
	const needsTarget = a.action === "tap" || a.action === "type" || (a.action === "key" && a.key !== "BACK");
	if (needsTarget || a.target !== undefined) { const bad = badSelector("target", a.target); if (bad) return bad; }
	if (a.receiver !== undefined) { const bad = badSelector("receiver", a.receiver); if (bad) return bad; }
	if ((a.x === undefined) !== (a.y === undefined) || (a.x !== undefined && !(isNum(a.x) && isNum(a.y)))) return "x、y 要一起给，且是数字";
	if (a.action === "swipe" && !["up", "down", "left", "right"].includes(a.direction)) return "direction 只能是 up / down / left / right";
	if (a.distance !== undefined && !(isNum(a.distance) && a.distance >= 1)) return "distance 要是正数";
	if (a.action === "type" && !isStr(a.text)) return "缺 text";
	if (a.action === "key" && !KEYS.includes(a.key)) return `key 只能是 ${KEYS.join(" / ")}`;
	if (a.action === "key" && a.key === "BACK" && a.target !== undefined) return "BACK 不用 target";
	return null;
}

// ---- the tools

// -> {no} | {tool, args, target?, receiver?, point?}: the mobile-mcp call to make if everything is as expected
function plan(a, snap) {
	const els = snap.elements;
	const bad = checkPage(snap, a.expect);
	if (bad) return { no: bad };
	let target;
	if (a.target) {
		const f = findTarget(els, a.target);
		if (f.no) return f;
		target = f.target;
	}
	let point = a.x === undefined ? null : [Math.round(a.x), Math.round(a.y)];
	if (!point && target) { const [x, y, w, h] = target.rect; point = [x + Math.floor(w / 2), y + Math.floor(h / 2)]; }
	if (a.action === "tap") {
		const c = checkTap(els, target, point, a.receiver);
		return c.no ? c : { tool: "mobile_click_on_screen_at_coordinates", args: { x: point[0], y: point[1] }, target, receiver: c.receiver, point };
	}
	if (a.action === "swipe") {
		const covered = target && checkCovered(els, target, point);
		if (covered) return { no: covered };
		return { tool: "mobile_swipe_on_screen", target, ...(point ? { point } : {}), args: { direction: a.direction,
			...(point ? { x: point[0], y: point[1] } : {}), ...(a.distance ? { distance: a.distance } : {}) } };
	}
	const unfocused = target && checkFocus(els, target);
	if (unfocused) return { no: unfocused };
	return a.action === "type" ? { tool: "mobile_type_keys", args: { text: a.text }, target } : { tool: "mobile_press_button", args: { button: a.key }, target };
}

const view = ({ app, stable, elements }) => ({ app, stable, elements });

// send(tool, args) -> {ok, text}: the mobile-mcp tool call. stopped() -> why the action must not be sent any more, or null
async function act(a, { send, stopped, log }) {
	const refuse = (reason, detail, extra) => ({ outcome: "refused", reason, detail, ...extra });
	const bad = badArguments(a);
	if (bad) return refuse("bad_arguments", bad);
	const t0 = Date.now();
	let snap;
	try { snap = await look(a.device, log); } catch (e) { return refuse("read_failed", e.message, { timing: { read_ms: Date.now() - t0 } }); }
	const timing = { read_ms: snap.read_ms };
	const t1 = Date.now();
	const p = plan(a, snap);
	timing.check_ms = snap.focus_ms + Date.now() - t1; // = from the elements being read to the action being sent
	if (p.no) return refuse(p.no[0], p.no[1], { ...(p.no[2] ? { about: p.no[2].map((e) => e.i) } : {}), screen: view(snap), timing });
	const why = stopped();
	if (why) return refuse(why[0], why[1], { timing });
	const t2 = Date.now();
	const r = await send(p.tool, { device: a.device, ...p.args });
	timing.act_ms = Date.now() - t2;
	const out = { outcome: r.ok ? "done" : "unknown", ...(r.ok ? {} : { reason: "action_error", detail: r.text.slice(0, 300) }),
		...(p.target ? { target: p.target } : {}), ...(p.receiver ? { receiver: p.receiver } : {}), ...(p.point ? { point: p.point } : {}) };
	if (a.read_after !== false) {
		const t3 = Date.now();
		// the action is out: a screen that cannot be read now does not change that
		try { out.screen = view(await snapshot(a.device)); } catch (e) { out.screen = null; out.screen_error = e.message; }
		timing.read_after_ms = Date.now() - t3;
	}
	return { ...out, timing };
}

// -> {result, isError}. Everything that is not "done" is an error for MCP, so a client that only looks there does not go on
async function run(tool, args, ctx) {
	const t0 = Date.now();
	let result;
	if (tool === "phone_act") result = await act(args, ctx);
	else if (!isStr(args.device) || only(args, ["device"])) result = { outcome: "refused", reason: "bad_arguments", detail: "只要 device" };
	else {
		try {
			const s = await look(args.device, ctx.log);
			result = { outcome: "done", screen: view(s), timing: { read_ms: s.read_ms + s.focus_ms } };
		} catch (e) { result = { outcome: "refused", reason: "read_failed", detail: e.message, timing: {} }; }
	}
	result.timing = { ...result.timing, total_ms: Date.now() - t0 };
	// never texts, ids or positions
	ctx.log("guard", { tool, action: Object.hasOwn(FIELDS, String(args.action)) ? args.action : undefined, outcome: result.outcome, reason: result.reason, ...result.timing });
	return { result, isError: result.outcome !== "done" };
}

const selector = (description) => ({ type: "object", description, additionalProperties: false, properties: { text: { type: "string" }, label: { type: "string" },
	id: { type: "string" }, type: { type: "string" }, rect: { type: "array", items: { type: "number" }, minItems: 4, maxItems: 4, description: "[x, y, 宽, 高]" } } });
const DEVICE = { type: "string", description: "设备 id，来自 mobile_list_available_devices" };
const TOOLS = [
	{ name: "phone_screen", description: "给程序用的界面结构（JSON），平时看界面仍用 mobile_list_elements_on_screen。screen.app = 有焦点的窗口；screen.stable = false 表示读的过程中窗口换了；" +
		"screen.elements 每项：i 序号（只在这一次有效，不是 @ref）、parent 包含它的元素、window 所在窗口（0 = 最上面，键盘也算一个窗口）、type、text、label、hint、id、rect [x,y,宽,高]，" +
		"clickable / editable / focused / selected / checked 只在为真时出现，enabled / visible 只在为假时出现。同一窗口里没有包含关系又重叠的元素，不提供谁在上面。",
		inputSchema: { type: "object", properties: { device: DEVICE }, required: ["device"] }, annotations: { readOnlyHint: true } },
	{ name: "phone_act", description: "给程序用：重新读一次界面，核对通过才操作；对不上就不操作，返回原因和当时的界面。outcome：done 已操作；refused 没有操作；unknown 已发出但没有确认，先重新读界面，不要直接重试。" +
		"字段都是完全相等才算对上。",
		inputSchema: { type: "object", required: ["device", "action", "expect"], properties: {
			device: DEVICE,
			action: { type: "string", enum: Object.keys(FIELDS) },
			expect: { type: "object", description: "预期的 App 和页面；elements 里的元素也必须都在界面上（可选）", required: ["app", "activity"], additionalProperties: false,
				properties: { app: { type: "string", description: "包名" }, activity: { type: "string" }, elements: { type: "array", items: selector("界面上必须有的元素") } } },
			target: selector("要操作的元素。tap、type、key=ENTER / BACKSPACE 必填；swipe 可选（起点必须在它上面且没被盖住）；type 和 key 要求它有输入焦点"),
			receiver: selector("tap：接收点击的如果不是 target 自己，而是包含它的可点击元素，必须在这里写明"),
			x: { type: "number", description: "点击位置 / 滑动起点，要在 target 里；不填 = target 中心" }, y: { type: "number" },
			direction: { type: "string", enum: ["up", "down", "left", "right"] }, distance: { type: "number", description: "滑动距离（像素）" },
			text: { type: "string", description: "type：要输入的文字" }, key: { type: "string", enum: KEYS },
			read_after: { type: "boolean", description: "操作后再读一次界面放进结果，默认 true" } } } },
];
const NAMES = new Set(TOOLS.map((t) => t.name));

module.exports = { ON, NAMES, TOOLS, run };
