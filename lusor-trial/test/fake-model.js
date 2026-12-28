// A model service that follows a fixed plan: finds words on the last screen it was sent and answers from them. Speaks both ways of answering.
import { writeFileSync } from "node:fs";

// Lusor sends every call back that does not say what comes next
export const PROGRESS = { cursor: { aim: null, processed: null, last: null, next: "look at the next page" }, list: [] };
const PLANS = {
	patch: { ask: "安全更新", way: [/^(我的设备|关于(手机|模拟设备|设备))/, /^Android ?版本$/, /^全部参数与信息$/], answer: /(?:安全更新|安全补丁)[^\n]*\n(?:[^\n]*\n){0,6}?[^\n]*?(20\d\d\s*[-年]\s*\d+\s*[-月]\s*\d+\s*日?)/ },
	storage: { ask: "存储空间", way: [/^(存储|存储空间)$/], answer: /已(?:使)?用[^\d]{0,40}(\d+(?:\.\d+)?\s*GB)|(\d+(?:\.\d+)?\s*GB)[^\d]{0,30}已(?:使)?用/ },
	uptime: { ask: "开机运行", way: [/^(我的设备|关于(手机|模拟设备|设备))/, /^全部参数与信息$/, /^状态信息$/], answer: /(?:已开机时间|开机时间|运行时间|开机累计时长)[^\d]{0,80}(\d+:\d\d(?::\d\d)?|\d+\s*小时)/ },
};
export const model = { requests: [], override: null, usage: { prompt_tokens: 3000, completion_tokens: 80 }, port: 0 };

const textOf = (m) => (typeof m.content === "string" ? m.content : (m.content || []).map((c) => c.text || "").join("\n"));
// words of the screen in reading order, from whichever form the tool result has
export function labels(s) {
	const out = [];
	for (const m of s.matchAll(/(?:\btext=|\blabel=|"text":\s*|"desc":\s*|\/>\s+|\bdesc=|\btext:\s*)("(?:[^"\\]|\\.)*")/g)) try { const t = JSON.parse(m[1]).trim(); if (t && out.at(-1) !== t) out.push(t); } catch { /* half a line */ }
	return out;
}

function decide(body) {
	const names = new Set(body.tools.map((t) => t.function.name)), lusor = names.has("done");
	const users = body.messages.filter((m) => m.role === "user").map(textOf).join("\n");
	const plan = Object.values(PLANS).find((p) => users.includes(p.ask));
	const results = body.messages.filter((m) => m.role === "tool").map(textOf);
	const calls = body.messages.flatMap((m) => m.tool_calls || []);
	const progress = lusor ? { progress: PROGRESS } : {};
	const call = (name, args) => ({ name, args: { ...args, ...(lusor ? progress : {}) } });
	const open = lusor ? call("phone_open", { app: "com.android.settings" })
		: call("mobile_batch_commands", { device: "x", steps: [{ name: "mobile_launch_app", arguments: { packageName: "com.android.settings" } }], listElementsAtEnd: true });
	if (!results.length) return open;
	const last = results.at(-1), words = labels(last), flat = words.join("\n");
	const found = plan.answer.exec(flat);
	if (found) {
		const answer = found[1] || found[2];
		return lusor ? call("done", { summary: `答案是 ${answer}`, title: "结果", kind: "lookup", schema: ["field", "value"], rows: [{ field: "答案", value: answer, lusor_status: "succeeded" }],
			evidence: { objective_evidence: `界面上写着 ${answer}`, key_signals: [answer] } }) : { text: answer };
	}
	if (calls.length > 40) return { text: "找不到" };
	const tapped = calls.map((c) => c.function.arguments).join("\n");
	const next = words.find((w) => plan.way.some((r) => r.test(w)) && !tapped.includes(w) && !model.taps?.has(users + w));
	if (next) {
		if (lusor) return call("phone_tap", { selector: { text: next } });
		const line = last.split("\n").findLast((l) => l.startsWith("@e") && l.includes(JSON.stringify(next)));
		(model.taps ??= new Set()).add(users + next);
		return call("mobile_batch_commands", { device: "x", steps: [{ name: "mobile_click_on_screen_at_coordinates", arguments: { ref: line.split(" ")[0] } }], listElementsAtEnd: true });
	}
	return lusor ? call("phone_scroll", { direction: "down" })
		: call("mobile_batch_commands", { device: "x", steps: [{ name: "mobile_swipe_on_screen", arguments: { direction: "up" } }], listElementsAtEnd: true });
}

export function serve(port = 0, log = null) {
	const s = Bun.serve({ port, hostname: "0.0.0.0", idleTimeout: 60, async fetch(req) {
		const raw = await req.text(), body = JSON.parse(raw);
		model.requests.push({ raw, body, auth: req.headers.get("authorization"), path: new URL(req.url).pathname });
		if (body.messages.filter((m) => m.role === "tool").length === 0) model.taps = new Set();
		if (log) writeFileSync(log, JSON.stringify(model.requests.map((r) => r.body), null, 1));
		const d = await (model.override || decide)(body);
		if (d instanceof Response) return d;
		const id = `call_${model.requests.length}`, base = { id: "x", object: "chat.completion", created: 1, model: body.model };
		const tool_calls = d.name ? [{ id, type: "function", function: { name: d.name, arguments: JSON.stringify(d.args) } }] : undefined;
		const finish_reason = tool_calls ? "tool_calls" : "stop";
		if (!body.stream) return Response.json({ ...base, choices: [{ index: 0, finish_reason, message: { role: "assistant", content: d.text ?? null, tool_calls } }], usage: model.usage });
		const chunk = (o) => `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", ...o })}\n\n`;
		return new Response(chunk({ choices: [{ index: 0, delta: { role: "assistant", content: d.text ?? null, ...(tool_calls ? { tool_calls: tool_calls.map((t) => ({ index: 0, ...t })) } : {}) } }] })
			+ chunk({ choices: [{ index: 0, delta: {}, finish_reason }] }) + chunk({ choices: [], usage: model.usage }) + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
	} });
	model.port = s.port;
	return s;
}
if (import.meta.main) { serve(Number(process.env.PORT || 8080), process.env.LOG); console.log("fake model on"); }
