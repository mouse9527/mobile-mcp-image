// The phone service's tools (names and argument names from the real one) on the phone of fake-adb.js.
import { join } from "node:path";
const ADB = join(import.meta.dir, "fake-adb.js");
const adb = async (...args) => (await Bun.$`${process.execPath} ${ADB} -s x ${args}`.quiet()).stdout.toString();
const NAMES = ["mobile_list_elements_on_screen", "mobile_click_on_screen_at_coordinates", "mobile_swipe_on_screen", "mobile_press_button", "mobile_launch_app", "mobile_batch_commands", "mobile_type_keys", "phone_guide"];
let refs = [];
async function run(name, a) {
	if (name === "mobile_list_elements_on_screen") {
		const xml = await adb("exec-out", "uiautomator", "dump", "/dev/tty");
		refs = [...xml.matchAll(/text="([^"]*)"[^>]*? class="([^"]+)"[^>]*? bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/g)].filter((m) => m[1] || /CheckBox/.test(m[2])).map((m, i) => ({ ref: `@e${i + 1}`, text: m[1], cls: m[2].split(".").at(-1), b: m.slice(3, 7).map(Number) }));
		return ["One element per line: @ref Type text= label= value= id= c=centerX,centerY size=WxH", ...refs.map((r) => `${r.ref} ${r.cls}${r.text ? ` text=${JSON.stringify(r.text)}` : ""} c=${(r.b[0] + r.b[2]) / 2},${(r.b[1] + r.b[3]) / 2} size=${r.b[2] - r.b[0]}x${r.b[3] - r.b[1]}`)].join("\n");
	}
	if (name === "mobile_click_on_screen_at_coordinates") { const r = refs.find((e) => e.ref === a.ref); await adb("shell", "input", "tap", String(r ? (r.b[0] + r.b[2]) / 2 : a.x), String(r ? (r.b[1] + r.b[3]) / 2 : a.y)); return "Clicked"; }
	if (name === "mobile_launch_app") { await adb("shell", "am", "start", a.packageName); return "Launched"; }
	if (name === "mobile_batch_commands") { const o = []; for (const s of a.steps) o.push(await run(s.name, s.arguments)); if (a.listElementsAtEnd) o.push(await run("mobile_list_elements_on_screen", {})); return o.join("\n"); }
	return name === "phone_guide" ? "说明" : "ok";
}
export const serve = () => Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
	const m = await req.json();
	const result = m.method === "tools/list" ? { tools: NAMES.map((name) => ({ name, description: name, inputSchema: { type: "object", properties: {} } })) }
		: m.method === "tools/call" ? { content: [{ type: "text", text: await run(m.params.name, m.params.arguments) }] } : {};
	return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: m.id, result })}\n\n`, { headers: { "content-type": "text/event-stream" } });
} });
