// Group A: Lusor's own local run, unchanged, with a driver that lets through only looking around in Settings.
import { mkdirSync, writeFileSync } from "node:fs";
import { finish, note, op, saw, sawApp, task, resultFile } from "./lib/child.js";
import { ADB, HOME_PKGS, serial } from "./lib/config.js";
import { checkFront, checkScreen, checkSwipe, checkTap, SETTINGS, Stop, TASKS } from "./lib/rules.js";

const LUSOR = process.env.LUSOR_DIR || "/opt/lusor";
const dir = `${resultFile}.d`;
process.env.PI_CODING_AGENT_DIR = `${dir}/agent`;
mkdirSync(`${dir}/agent`, { recursive: true });
const model = process.env.MODEL!;
writeFileSync(`${dir}/agent/models.json`, JSON.stringify({ providers: { trial: { baseUrl: process.env.PROXY_URL, api: "openai-completions", apiKey: "none",
	compat: { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false, maxTokensField: "max_tokens" },
	models: [{ id: model, name: model, input: ["text"], contextWindow: 128000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] } } }));

const { AdbDriver } = await import(`${LUSOR}/packages/local/src/drivers/adb.ts`);
const { runLocal } = await import(`${LUSOR}/apps/agent-service/src/run-local.ts`);
const real = new AdbDriver(serial(), dir, ADB);

let screen: any[] | null = null;
const node = (n: any) => ({ cls: n.class_name, id: n.resource_id, text: n.text, desc: n.content_desc, checkable: n.flags?.checkable,
	box: [n.bounds.left, n.bounds.top, n.bounds.right, n.bounds.bottom] });
const guard = async <T>(f: () => Promise<T>): Promise<T> => { try { return await f(); } catch (e) { if (e instanceof Stop) finish(e); throw e; } };
const no = (what: string) => { note.refused.push(what); return { answered: false as const, status: 501, error: `${what} is not available in this run`, body: `${what} is not available in this run` }; };

async function look(request: any, signal?: AbortSignal) {
	op("read");
	const r = await real.capture(request, signal);
	if (r.answered && r.reply.nodes) {
		screen = r.reply.nodes.map(node);
		sawApp(r.reply.package_name);
		if (r.reply.package_name !== "com.android.systemui") checkFront(r.reply.package_name, HOME_PKGS);
		if (r.reply.package_name === SETTINGS) checkScreen(screen!);
		saw(screen!);
	}
	return r;
}

async function act(request: any, signal?: AbortSignal) {
	const verb = String(request.verb).trim().toLowerCase(), p = request.params ?? {};
	const at = (...k: string[]) => { for (const n of k) if (Number.isFinite(Number(p[n])) && p[n] !== null && p[n] !== undefined) return Math.round(Number(p[n])); return NaN; };
	if (verb === "get_ui_state" || verb === "state") {
		const r = await look({ captureType: verb, sessionId: request.sessionId }, signal);
		if (!r.answered) return r;
		return { answered: true, reply: { ok: !r.reply.error, verb, exit_code: r.reply.error ? 1 : 0, error: r.reply.error ?? null, capture: r.reply } };
	}
	if (verb === "device_clock") { op("read"); return real.dispatch(request, signal); }
	if (verb === "tap") {
		if ((Number(p.hold_ms) || 0) > 0 || (Number(p.count) || 1) > 1) return no("long or repeated tap");
		const why = checkTap(screen, at("x"), at("y"));
		if (why) { note.refused.push("tap"); return { answered: false, status: 422, error: why }; }
	} else if (verb === "swipe") checkSwipe(screen, at("startX", "x1", "start_x"), at("startY", "y1", "start_y"));
	else if (["open_app", "start_app", "startapp", "stop_app", "stopapp", "kill"].includes(verb)) {
		const pkg = p.package ?? p.bundle_identifier ?? p.app;
		if (pkg !== SETTINGS || p.activity) return no(`${verb} ${pkg}`);
	} else if (verb === "key") {
		const back = String(p.key ?? "").toLowerCase() === "back" || Number(p.keyCode ?? p.key_code) === 4;
		const home = String(p.key ?? "").toLowerCase() === "home" || Number(p.keyCode ?? p.key_code) === 3;
		if (!back && !home) return no(`key ${p.key ?? p.keyCode ?? p.key_code}`);
	} else if (verb !== "back" && verb !== "home") return no(verb);
	op("act");
	return real.dispatch(request, signal);
}

const driver: any = {
	capture: (r: any, s?: AbortSignal) => guard(() => look(r, s)),
	dispatch: (r: any, s?: AbortSignal) => guard(() => act(r, s)),
	deviceDetails: (s?: AbortSignal) => { op("read"); return real.deviceDetails(s); },
	foregroundApp: (s?: AbortSignal) => guard(async () => { op("read"); const a = await real.foregroundApp(s); if (a && "bundleId" in a) { sawApp(a.bundleId); checkFront(a.bundleId, HOME_PKGS); } return a; }),
	vaultCapability: async () => null,
	// no pictures, clipboard, files, links, list of installed apps, recordings
	shell: async () => no("shell"), takeScreenshot: async () => no("screenshot"), latestScreenshot: async () => no("screenshot"), streamFrame: async () => no("screenshot"),
	channelShell: async () => no("list of apps"), clipboard: async () => no("clipboard"), openIntent: async () => no("link"),
	startRecording: (r: any, s?: AbortSignal) => real.startRecording(r, s), stopRecording: (r: any, s?: AbortSignal) => real.stopRecording(r, s),
	holdSavedFrames: (r: any, s?: AbortSignal) => real.holdSavedFrames(r, s), readScreen: (r: any, s?: AbortSignal) => real.readScreen(r, s),
};

try {
	note.startedAt = Date.now();
	console.log = console.info = console.debug = console.error;
	const out = await runLocal({ task: (TASKS as any)[task].text, platform: "android", serial: serial(), artifactDir: dir, driver, silent: true,
		request: { model: `trial/${model}`, model_requested: true, read: "tree" } });
	note.endedAt = Date.now();
	const p: any = out.status === "resolved" ? out.payload : null;
	if (p?.status !== "completed") throw new Error(`no answer: ${p?.message ?? (out as any).reason ?? "unknown"}`);
	// the table it returns carries the answer; its summary is a sentence about it
	const rows = (p.extractions ?? []).flatMap((r: any) => Object.entries(r.data ?? r).filter(([k]) => /^(value|answer|result)$/i.test(k)).map(([, v]) => String(v)));
	// a model that ends with a sentence instead of done(): the sentence
	note.answer = rows.length ? rows.join("；") : [p.answer, p.extraction_summary, p.message].find((x) => typeof x === "string" && x) ?? null;
	if (!note.answer) throw new Error("ended without an answer");
	if (process.env.KEEP_TEXT === "1") writeFileSync(`${dir}/payload.json`, JSON.stringify(out, null, 1));
	finish(null);
} catch (e) { finish(e); }
