// Group B: the same model with the phone service's own tools and its own instructions, in the plainest loop there is.
import { finish, note, op, saw, sawApp, task } from "./lib/child.js";
import { HOME_PKGS, serial } from "./lib/config.js";
import { Mcp } from "./lib/mcp.js";
import { front } from "./lib/phone.js";
import { checkFront, checkScreen, checkSwipe, checkTap, SETTINGS, Stop, TASKS } from "./lib/rules.js";

const CLICK = "mobile_click_on_screen_at_coordinates", LIST = "mobile_list_elements_on_screen", SWIPE = "mobile_swipe_on_screen", PRESS = "mobile_press_button",
	LAUNCH = "mobile_launch_app", BATCH = "mobile_batch_commands";
const OFFERED = [LIST, CLICK, SWIPE, PRESS, LAUNCH, BATCH];
const mcp = new Mcp(process.env.GATEWAY_URL), device = serial();
let screen = null;

// the lines of the element list, as the phone service prints them
export function parse(text) {
	const out = [];
	for (const l of text.split("\n")) {
		const m = /^(@e\d+) (\S+)(.*?) (c|at)=(-?\d+),(-?\d+) size=(\d+)x(\d+)/.exec(l);
		if (!m) continue;
		const val = (k) => { const v = new RegExp(` ${k}=("(?:[^"\\\\]|\\\\.)*")`).exec(m[3]); return v ? JSON.parse(v[1]) : ""; };
		const [w, h] = [Number(m[7]), Number(m[8])], left = Number(m[5]) - (m[4] === "c" ? Math.floor(w / 2) : 0), top = Number(m[6]) - (m[4] === "c" ? Math.floor(h / 2) : 0);
		out.push({ ref: m[1], cls: m[2], id: val("id"), text: val("text"), desc: val("label"), box: [left, top, left + w, top + h] });
	}
	return out;
}

// a text = this call is refused and the model is told why
function check(name, a) {
	if (name === LAUNCH) return a.packageName === SETTINGS && !a.locale ? null : `只能打开 ${SETTINGS}，不带 locale`;
	if (name === PRESS) return ["BACK", "HOME"].includes(a.button) ? null : "只能按 BACK 或 HOME";
	if (name === SWIPE) { if (a.x !== undefined) checkSwipe(screen, Number(a.x), Number(a.y)); return null; }
	if (name === LIST) return null;
	if (name === CLICK) {
		if (a.ref === undefined) return checkTap(screen, Number(a.x), Number(a.y));
		const n = screen?.find((e) => e.ref === a.ref);
		return n ? checkTap(screen, (n.box[0] + n.box[2]) / 2, (n.box[1] + n.box[3]) / 2) : "没有这个 ref，先读一次界面";
	}
	if (name === BATCH) {
		let moved = false;
		for (const s of Array.isArray(a.steps) ? a.steps : []) {
			if (!OFFERED.includes(s.name) || s.name === BATCH) return `批量里不能用 ${s.name}`;
			if (s.name === CLICK && moved) return "批量里只能第一步点击：后面的界面还没读过，不能点";
			const why = check(s.name, s.arguments || {});
			if (why) return why;
			if (s.name !== LIST) moved = true;
		}
		return null;
	}
	return `没有 ${name} 这个工具`;
}

async function use(name, args) {
	const a = { ...args, device };
	if (name === BATCH) a.steps = (Array.isArray(a.steps) ? a.steps : []).map((s) => ({ ...s, arguments: { ...(s.arguments || {}), device } }));
	const why = check(name, a);
	if (why) { note.refused.push(name); return `没有执行：${why}`; }
	if (name === LIST) op("read");
	else for (const s of name === BATCH ? a.steps : [{ name }]) op(s.name === LIST ? "read" : "act");
	if (name === BATCH && a.listElementsAtEnd) op("read");
	const r = await mcp.call(name, a);
	const read = parse(r.text);
	if (name !== LIST) { const pkg = await front(); sawApp(pkg); checkFront(pkg, HOME_PKGS); }
	if (read.length) {
		// a batch may hold several lists; the last one is the screen now
		screen = read.slice(read.findLastIndex((n) => n.ref === read[0].ref));
		if (await front() === SETTINGS) checkScreen(screen);
		saw(read);
	} else if (name !== LIST) screen = null;
	return r.text;
}

async function main() {
	await mcp.init();
	const tools = (await mcp.tools()).filter((t) => OFFERED.includes(t.name)).map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.inputSchema } }));
	if (tools.length !== OFFERED.length) throw new Error(`the phone service has only ${tools.length} of the ${OFFERED.length} tools`);
	const guide = (await Promise.all(["core", "speed"].map((topic) => mcp.call("phone_guide", { topic })))).map((g) => g.text).join("\n\n");
	const messages = [{ role: "system", content: `你用手机服务的工具在一部真手机上做一件只看不改的事。设备 id 是 ${device}，不用再列设备，手机已经占好，不用占住或释放。` +
		`设置的包名是 ${SETTINGS}。这次只能进「设置」，没有截图和输入文字的工具。得到答案后直接回复答案，不要再调用工具。\n\n${guide}` }, { role: "user", content: TASKS[task].text }];
	note.startedAt = Date.now();
	for (;;) {
		const r = await fetch(`${process.env.PROXY_URL}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" },
			body: JSON.stringify({ model: process.env.MODEL, messages, tools, max_tokens: 4096 }) });
		if (!r.ok) throw new Error(`model: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
		const m = (await r.json()).choices[0].message;
		messages.push({ role: "assistant", content: m.content || "", ...(m.tool_calls?.length ? { tool_calls: m.tool_calls } : {}) });
		if (!m.tool_calls?.length) {
			note.endedAt = Date.now();
			note.answer = (m.content || "").trim();
			if (!note.answer) throw new Error("empty answer");
			return;
		}
		for (const c of m.tool_calls) {
			let content;
			try { content = await use(c.function.name, JSON.parse(c.function.arguments || "{}")); } catch (e) {
				if (e instanceof Stop) throw e;
				content = `出错：${e.message}`;
			}
			messages.push({ role: "tool", tool_call_id: c.id, content });
		}
	}
}
if (import.meta.main) main().then(() => finish(null), finish);
