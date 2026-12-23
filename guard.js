// mobile-mcp-image screen structure and checked actions for the lease gateway (PHONE_GUARD=1; off unless set):
//   phone_screen  the elements with what mobile-mcp drops: can it be clicked, which element contains it, which window it is in
//   phone_act     tap / swipe / type / key that first reads the screen again IN THE SAME CALL and only acts if the app, the
//                 page and the target are what the caller expects, and nothing known says that something else takes the tap
// Facts only: which buttons or pages are off limits is the caller's decision.
//
// Reading: `mobilecli dump ui --format raw --full` (the binary mobile-mcp ships; mobile-mcp itself is unmodified) between two
// looks at the focused window, the second one together with the list of windows that take touches. Acting: mobile-mcp's own
// tools, so a tap is the same tap as before.
//
// What is known, and what is not (sources: mobilecli 1.0.21 UiTreeSerializer.java / android.go, Android 13 - 16):
//   - which WINDOW gets a touch: `dumpsys input` lists the windows of the input dispatcher front to back with their touchable
//     regions, and the first one containing the point gets it (InputDispatcher findTouchedWindowAt). Windows whose content
//     cannot be read, which mobilecli leaves out without a word, are in that list
//   - which TREE is the focused window: `dumpsys accessibility` prints the very list mobilecli walks (AccessibilityWindowManager
//     getWindowListLocked), in the same order, with ids and the focused one marked. As many trees as windows in it = none was
//     left out, so tree n is window n. Position and size never decide that
//   - texts an app can choose (window titles) are never taken for the page's identity: app and activity come from the
//     ActivityRecord of the focused window
//   - parent / child is real nesting. An ancestor of the target is its container, never something lying over it
//   - siblings are sorted by POSITION, not by what is in front (ViewGroup.ChildListForAccessibility), and mobilecli does not
//     pass on the drawing order. So an element of the same window that covers the point without being related to the target
//     may be over or under it: that is not known, and nothing is tapped, unless its whole branch is empty (mayCover)
//   - NOT known: which view inside the window handles the touch. "clickable" is what the app says about a view; a container may
//     intercept touches, a view may react without saying so. README lists what follows from that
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

const fail = (code, message) => Object.assign(new Error(message), { code });
// how the phone is asked; smoke/guard_probe.js brings its own
const COMMANDS = {
	shell: (device, cmd) => exec(ADB, ["-s", device, "shell", cmd], 8000),
	tree: async (device) => {
		const r = await exec(cliPath(), ["dump", "ui", "--format", "raw", "--full", "--device", device], 30000);
		let reply = null;
		try { reply = JSON.parse(r.out); } catch { /* below */ }
		if (!reply || reply.status !== "ok") throw fail("tree_failed", `mobilecli 读界面失败：${String((reply && reply.error) || r.err || "没有可解析的输出").trim().slice(0, 300)}`);
		return String((reply.data || {}).rawData || "");
	},
};

// What Android says about its windows. Three lists from one command, in this order; the focus is in the first and in the last,
// so if both name the same window (agrees) it had the focus in between:
//   dumpsys window displays   the focused window
//   dumpsys accessibility     the windows mobilecli reads (see above)
//   dumpsys input             the windows that take touches, which one gets the keys, and the activity each one belongs to
// app = the page: the activity the focused window ITSELF belongs to, from its ActivityRecord (InputMonitor
// populateInputWindowHandle). Not the window's name, a title the app can set, and not mFocusedApp, which is the activity in front
// on that display also while a floating layer without any activity has the focus. The name must fit as well: an app's page and its
// dialogs are called like the component the activity was started as, aliases included (Activity.attach, ActivityRecord.toString);
// popups, the notification shade and "not responding" dialogs are not
async function focusedWindow(device, via) {
	for (const until = Date.now() + FOCUS_WAIT; ;) {
		const r = await via.shell(device, "dumpsys window displays; dumpsys accessibility; dumpsys input");
		if (!r.ok) throw fail("focus_failed", `读不到前台窗口：${r.err.trim().slice(0, 200)}`); // never r.out: it may be screen content
		const found = [...new Set([...r.out.matchAll(/mCurrentFocus=(Window\{.*\})/g)].map((m) => m[1]))];
		if (found.length || Date.now() >= until) {
			const window = found.length === 1 ? found[0] : null; // two displays with a focus each: not known which one counts
			const { windows, focus } = touchWindows(r.out);
			const w = window && window.match(/^Window\{(\S+) u\d+ (.*)\}$/);
			const agrees = !!(w && focus && focus.name === `${w[1]} ${w[2]}`);
			const name = agrees && w[2].match(/^([\w.]+)\/([\w.$]+)$/);
			const owner = agrees && focus.owner.match(/^ActivityRecord\{\S+ u\d+ ([\w.]+)\/([\w.$]+)[ }]/);
			const known = name && owner && name[1] === owner[1] && fullName(name[1], name[2]) === fullName(owner[1], owner[2]);
			const app = { package: known ? owner[1] : null, activity: known ? fullName(owner[1], owner[2]) : null, window };
			return { app, agrees, listed: readWindows(r.out), windows };
		}
		await sleep(200);
	}
}
const count = (s, rx) => [...s.matchAll(rx)].length;
const unknownFormat = (what) => fail("windows_format", `读不出系统的窗口清单（${what} 的格式不认识）`);

// The list mobilecli walks: {id, focused}, topmost first, of the default display. Ids are never given twice
const READ_WINDOW = /^A11yWindow\[AccessibilityWindowInfo\[title=.*, displayId=(-?\d+), id=(-?\d+), taskId=-?\d+, type=\S+, layer=-?\d+, region=.*, bounds=.*, focused=(true|false), active=(?:true|false), /gm;
function readWindows(out) {
	const lines = [...out.matchAll(READ_WINDOW)];
	// none at all is not an error here: it never matches the trees, and an empty screen has its own error (see dump)
	if (lines.length !== count(out, /A11yWindow\[/g)) throw unknownFormat("dumpsys accessibility");
	return lines.filter((m) => m[1] === "0").map((m) => ({ id: m[2], focused: m[3] === "true" }));
}

// The input dispatcher's windows on the focused display, front to back: {name, rect, touch: [rect], focused?, same_app?}. Left
// out like the dispatcher does: invisible ones and spies (they only watch); a window that takes no touches is kept only if it is
// the focused one. focus = the one that gets the keys, {name, owner} or null: name is "<hash> <title>" (the window manager
// writes the same window as Window{<hash> u0 <title>}), owner is empty for a window without an activity. Every line must be
// understood down to the last rectangle: the one that is not may be the window that matters
const BOX = "\\[-?\\d+,-?\\d+\\]\\[-?\\d+,-?\\d+\\]";
const INPUT_WINDOW = new RegExp(`^\\s*\\d+: name=('?)(.*)\\1, id=-?\\d+, displayId=(-?\\d+), inputConfig=(.*?), alpha=.*?, frame=(${BOX}), .*?` +
	`applicationInfo\\.name=(.*?), applicationInfo\\.token=.*?, touchableRegion=(<empty>|${BOX}(?:\\|${BOX})*), ownerPid=\\S+, ownerUid=(\\d+), `, "gm");
const rects = (s) => [...s.matchAll(/\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/g)].map((m) => m.slice(1).map(Number)).map(([l, t, r, b]) => [l, t, r - l, b - t]);
// `dumpsys input` prints the dispatcher's state, then, if an app stopped responding since the phone was started, the state at that
// time, then the Java service's part, which numbers its gesture monitors like windows. dispatcherState = the first, or null if it
// is not certain where it ends. A title may hold line breaks and such a heading, so each may be there only once, and nothing like
// a window in the Java part. The heading of the last ANR ends it in any case: whether Android wrote it or a title that cuts off
// the windows behind its own cannot be told
const STATE_HEADINGS = /^(?:(Input Dispatcher State:)|(Input Dispatcher State at time of last ANR:)|[ \t]*Input Manager Service\b.*)$/gm;
const stateHeadings = (out) => [...out.matchAll(STATE_HEADINGS)].map((m) => ({ kind: m[1] ? "now" : m[2] ? "last ANR" : "Java", at: m.index, end: m.index + m[0].length }));
function dispatcherState(out) {
	const heads = stateHeadings(out);
	if (heads.map((h) => h.kind).join() !== "now,Java") return null;
	const state = out.slice(heads[0].end, heads[1].at);
	return count(state, /^\s*FocusedDisplayId: /gm) !== 1 || /touchableRegion=/.test(out.slice(heads[1].end)) ? null : state;
}
function touchWindows(out) {
	const state = dispatcherState(out);
	if (state === null && stateHeadings(out).some((h) => h.kind === "last ANR")) {
		throw fail("windows_format", "系统的窗口清单里还有一份「上次应用无响应时」的旧清单，不能确定当前清单到哪里结束。旧清单要到手机重启才会消失");
	}
	if (state === null) throw unknownFormat("dumpsys input");
	const display = state.match(/^\s*FocusedDisplayId: (-?\d+)$/m);
	const keys = state.match(/^\s*FocusedWindows:(?: <none>)?\n((?:\s*displayId=-?\d+, name='.*'\n)*)/m);
	const list = state.slice(state.search(/^\s*Display: -?\d+$/m));
	const lines = [...list.matchAll(INPUT_WINDOW)];
	// no window at all is no error here either: then none has the focus
	if (!display || !keys || lines.length !== count(list, /^\s*\d+: name=/gm) || lines.length !== count(list, /touchableRegion=/g)) throw unknownFormat("dumpsys input");
	const target = [...keys[1].matchAll(/displayId=(-?\d+), name='(.*)'\n/g)].find((m) => m[1] === display[1]);
	const all = lines.filter((m) => m[3] === display[1] && !/\b(NOT_VISIBLE|SPY)\b/.test(m[4])).map((m) => ({ name: m[2],
		rect: rects(m[5])[0], touch: /\bNOT_TOUCHABLE\b/.test(m[4]) ? [] : rects(m[7]), uid: m[8], owner: m[6] }));
	const mine = all.filter((w) => target && w.name === target[2]);
	const focus = mine.length === 1 ? mine[0] : null;
	return { focus, windows: all.filter((x) => x === focus || x.touch.length)
		.map((x) => ({ name: x.name, rect: x.rect, touch: x.touch, ...(x === focus ? { focused: true } : {}), ...(focus && x.uid === focus.uid ? { same_app: true } : {}) })) };
}

// The tree of the focused window: {page} or {page: null, why}. Its rectangle is compared as well, but only to refuse: another one
// means that the window has moved since, or that the screen is rotated (the dispatcher's list is in portrait coordinates)
function pageWindow(listed, windows, els) {
	const no = (why) => ({ page: null, why });
	const roots = els.filter((e) => e.parent === null);
	if (roots.length !== listed.length) return no(`系统列出 ${listed.length} 个窗口，只读到 ${roots.length} 个的内容，不能确定读到的是哪一个`);
	if (listed.filter((w) => w.focused).length !== 1) return no("读到的窗口里没有一个标明有焦点");
	const at = listed.findIndex((w) => w.focused), focus = windows.find((w) => w.focused);
	if (!focus || !focus.rect.every((v, i) => v === roots[at].rect[i])) return no("有焦点的窗口的位置和读到的内容对不上：可能正在移动，或屏幕是横的");
	return { page: at };
}
const fullName = (pkg, activity) => (activity.startsWith(".") ? pkg + activity : activity);

async function dump(device, via) {
	const raw = await via.tree(device);
	// mobilecli falls back to `uiautomator dump` (XML): the active window only, so nothing lying over it would be seen
	if (!raw.startsWith("{")) throw fail("tree_failed", "mobilecli 只拿到单个窗口的界面，看不出上面有没有别的窗口");
	const els = flatten(JSON.parse(raw).hierarchy || []);
	// the same condition as mobile-mcp's "No UI hierarchy", which screen.js knows how to recover from
	if (!els.some((e) => e.text || e.label || e.hint || e.id || e.clickable)) throw fail("tree_empty", "No UI hierarchy: 界面上没有任何可识别的元素");
	return els;
}

// depth first; i = position in this list, valid for this reading only (not mobile-mcp's @ref). Flags are listed when they differ
// from the usual: clickable / focused / ... only when true, enabled / visible only when false, unknown when it cannot be told
// what the element is: a flag or text is missing, or it is a web view, whose page may be there without being in the tree
function flatten(roots) {
	const els = [];
	const walk = (n, parent, window) => {
		const r = n.rect || {};
		const e = { i: els.length, parent, window, type: n.class || "", rect: [r.x || 0, r.y || 0, r.width || 0, r.height || 0] };
		for (const [k, v] of [["text", n.text], ["label", n["content-desc"]], ["hint", n.hint], ["id", n["resource-id"]], ["pane", n["pane-title"]]]) if (v) e[k] = v;
		for (const k of ["clickable", "editable", "focused", "selected", "checked"]) if (n[k]) e[k] = true;
		for (const k of ["enabled", "visible"]) if (n[k] === false) e[k] = false;
		if (["clickable", "editable"].some((k) => typeof n[k] !== "boolean") || ["class", "text", "content-desc", "hint", "pane-title"].some((k) => typeof n[k] !== "string") || !n.rect || /webview/i.test(n.class)) e.unknown = true;
		els.push(e);
		for (const c of n.children || []) walk(c, e.i, window);
	};
	roots.forEach((n, w) => walk(n, null, w));
	return els;
}

// stable: before and after the elements were read the same window had the focus, belonging to the same activity, the window manager
// and the input dispatcher agreed on it, and the same windows were listed
async function snapshot(device, via = COMMANDS) {
	const t = Date.now();
	const before = await focusedWindow(device, via);
	const elements = await dump(device, via);
	const read = Date.now();
	const { app, listed, windows, agrees } = await focusedWindow(device, via);
	const stable = before.agrees && agrees && JSON.stringify([app, listed]) === JSON.stringify([before.app, before.listed]);
	return { app, stable, ...pageWindow(listed, windows, elements), listed, windows, elements, read_ms: read - t, focus_ms: Date.now() - read };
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

const centre = ({ rect: [x, y, w, h] }) => [x + Math.floor(w / 2), y + Math.floor(h / 2)];

function checkPage(snap, expect) {
	const { app, stable, page, elements } = snap;
	if (!app.window) return ["focus_not_app", "没有窗口有焦点"];
	if (!stable) return ["screen_changing", "读界面的过程中窗口或焦点换了"];
	if (!app.package) return ["focus_not_app", `有焦点的窗口不是 App 页面，或它自己的 Activity 记录和窗口名对不上：${app.window}`];
	if (app.package !== expect.app) return ["app_changed", `前台是 ${app.package}`];
	if (app.activity !== fullName(expect.app, expect.activity)) return ["page_changed", `当前页面是 ${app.activity}`];
	if (page === null) return ["window_unread", snap.why];
	// one activity shows many pages, and what is expected may still be there under something else: only what is in the focused
	// window with nothing over it counts
	for (const [i, sel] of expect.elements.entries()) {
		const found = elements.filter((e) => e.window === page && e.visible !== false && matches(sel, e));
		if (!found.length) return ["page_changed", `expect.elements[${i}] 不在有焦点的窗口里`];
		const covered = found.map((e) => checkCovered(snap, e, centre(e)));
		if (covered.every(Boolean)) return ["page_covered", `expect.elements[${i}] 可能被盖住：${covered[0][1]}`, covered[0][2]];
	}
	return null;
}

// in the focused window: exactly one element, or several nested in each other (a wrapper repeating its child's text): then the
// innermost
function findTarget({ page, elements: els }, sel) {
	const found = els.filter((e) => e.window === page && matches(sel, e));
	if (!found.length) return { no: ["target_not_found", "有焦点的窗口里没有完全符合 target 的元素"] };
	const inner = found[found.length - 1];
	if (!found.every((e) => chain(els, inner).includes(e))) return { no: ["target_ambiguous", "有多个元素符合 target，补上 rect 或 id", found] };
	if (inner.visible === false) return { no: ["target_not_visible", "目标元素不可见", [inner]] };
	return { target: inner };
}

// Apps stack layers as large as the page that hold nothing (places for popups and animations); they let touches through.
// e covers the point and is not related to the target. It does not count only if its whole branch, from where that parts from the
// target's, is empty: nothing in it is clickable or takes text, has a text, description, hint or pane title, or is unknown,
// wherever in the branch it is. One rule for all three places: where a tap lands, where a swipe starts, and what tells the page
// (on a real phone such layers cover all of that). What a layer that looks empty may still be: a picture that takes taps without
// saying so, or a popup made of pictures, with the page before it still in the tree underneath (README)
const HOLDS = ["clickable", "editable", "text", "label", "hint", "pane", "unknown"];
function mayCover(els, e, target) {
	const held = chain(els, target), top = chain(els, e).filter((c) => !held.includes(c)).pop();
	for (let i = top.i; i === top.i || (i < els.length && els[i].parent !== null && els[i].parent >= top.i); i++) if (HOLDS.some((k) => els[i][k])) return true;
	return false;
}

// may anything else be lying over this point of the target (an element of the focused window)?
function checkCovered({ windows, elements: els }, target, point, counts = mayCover) {
	if (!covers(target, point)) return ["point_outside_target", "要操作的点不在目标元素里", [target]];
	const taker = windows.find((w) => w.touch.some((rect) => covers({ rect }, point)));
	if (!taker) return ["covered_by_window", "系统的触摸窗口清单里，这个位置没有窗口接收触摸"];
	if (!taker.focused) return ["covered_by_window", `这个位置的触摸会交给别的窗口（弹窗、浮层、通知或键盘）：${taker.name}`];
	// also those marked invisible: a fully transparent view still takes touches
	const beside = els.filter((e) => covers(e, point) && e.window === target.window && !related(els, e, target) && counts(els, e, target));
	if (beside.length) return ["overlap", "这个位置还有和目标没有包含关系的元素，而且不是空层；底层不提供谁在上面，无法确认谁接收点击", beside];
	return null;
}

// Android offers a touch to the innermost view first and then to its containers; the first clickable one takes it, unless a
// container intercepts it, which the tree does not show
function checkTap(snap, target, point, expected, counts) {
	const els = snap.elements;
	const covered = checkCovered(snap, target, point, counts);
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
	if (!Array.isArray(a.expect.elements) || !a.expect.elements.length) return "expect.elements 至少要有一个能认出这一页的元素：同一个 activity 里会换页面";
	for (const [i, s] of a.expect.elements.entries()) { const bad = badSelector(`expect.elements[${i}]`, s); if (bad) return bad; }
	if (a.key !== "BACK" || a.target !== undefined) { const bad = badSelector("target", a.target); if (bad) return bad; }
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
	const bad = checkPage(snap, a.expect);
	if (bad) return { no: bad };
	if (a.key === "BACK") {
		// the key goes to the focused window, but with a popup of the same app open the page is not all there is
		const popup = snap.windows.slice(0, snap.windows.findIndex((w) => w.focused)).find((w) => w.same_app);
		return popup ? { no: ["popup_open", `这个 App 还有别的窗口盖在页面上面：${popup.name}`] } : { tool: "mobile_press_button", args: { button: "BACK" } };
	}
	const { no, target } = findTarget(snap, a.target);
	if (no) return { no };
	const point = a.x === undefined ? centre(target) : [Math.round(a.x), Math.round(a.y)];
	if (a.action === "tap") {
		const c = checkTap(snap, target, point, a.receiver);
		return c.no ? c : { tool: "mobile_click_on_screen_at_coordinates", args: { x: point[0], y: point[1] }, target, receiver: c.receiver, point };
	}
	if (a.action === "swipe") {
		const covered = checkCovered(snap, target, point);
		return covered ? { no: covered } : { tool: "mobile_swipe_on_screen", target, point,
			args: { direction: a.direction, x: point[0], y: point[1], ...(a.distance ? { distance: a.distance } : {}) } };
	}
	const unfocused = checkFocus(snap.elements, target);
	if (unfocused) return { no: unfocused };
	return a.action === "type" ? { tool: "mobile_type_keys", args: { text: a.text }, target } : { tool: "mobile_press_button", args: { button: a.key }, target };
}

const view = ({ app, stable, page, why, windows, elements }) => ({ app, stable, page, ...(why ? { page_why: why } : {}), windows, elements });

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
		"screen.page = 有焦点的窗口在 elements 里的 window 号，null = 对不上，原因在 page_why；screen.windows = 系统里接收触摸的窗口，从前到后（name、rect、touch 可触摸区域、focused、same_app），内容读不到的窗口也在里面；" +
		"screen.elements 每项：i 序号（只在这一次有效，不是 @ref）、parent 包含它的元素、window 所在窗口（0 = 最上面，键盘也算一个窗口）、type、text、label、hint、id、rect [x,y,宽,高]，" +
		"clickable / editable / focused / selected / checked 只在为真时出现，enabled / visible 只在为假时出现；unknown = 缺信息或是网页，判断不了它是什么。同一窗口里没有包含关系又重叠的元素，不提供谁在上面。",
		inputSchema: { type: "object", properties: { device: DEVICE }, required: ["device"] }, annotations: { readOnlyHint: true } },
	{ name: "phone_act", description: "给程序用：重新读一次界面，核对通过才操作；对不上就不操作，返回原因和当时的界面。outcome：done 已操作；refused 没有操作；unknown 已发出但没有确认，先重新读界面，不要直接重试。" +
		"字段都是完全相等才算对上。",
		inputSchema: { type: "object", required: ["device", "action", "expect"], properties: {
			device: DEVICE,
			action: { type: "string", enum: Object.keys(FIELDS) },
			expect: { type: "object", description: "预期的 App 和页面；elements 里的元素必须都在有焦点的窗口里、没被盖住，选能认出这一页的", required: ["app", "activity", "elements"], additionalProperties: false,
				properties: { app: { type: "string", description: "包名" }, activity: { type: "string" }, elements: { type: "array", minItems: 1, items: selector("这一页必须有的元素") } } },
			target: selector("要操作的元素，key=BACK 不填，其他都必填。swipe 的起点要在它上面且没被盖住；type 和 ENTER / BACKSPACE 要求它有输入焦点"),
			receiver: selector("tap：接收点击的如果不是 target 自己，而是包含它的可点击元素，必须在这里写明"),
			x: { type: "number", description: "点击位置 / 滑动起点，要在 target 里；不填 = target 中心" }, y: { type: "number" },
			direction: { type: "string", enum: ["up", "down", "left", "right"] }, distance: { type: "number", description: "滑动距离（像素）" },
			text: { type: "string", description: "type：要输入的文字" }, key: { type: "string", enum: KEYS },
			read_after: { type: "boolean", description: "操作后再读一次界面放进结果，默认 true" } } } },
];
const NAMES = new Set(TOOLS.map((t) => t.name));
// The other tools take turns with phone_act (gateway.js), except these: they change neither the screen nor what is typed into
// it (rotation, folding and the clipboard do), and a log capture may take half a minute
const NO_TURN = new Set(["mobile_list_available_devices", "mobile_list_apps", "mobile_get_device_logs", "mobile_list_crashes", "mobile_get_crash",
	"mobile_get_orientation", "mobile_get_screen_size"]);

module.exports = { ON, NAMES, NO_TURN, TOOLS, run };
