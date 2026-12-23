// A fake phone and a fake model, both over the real protocols:
//   test -> Agent -> HTTP -> the real ../../gateway.js (lease) -> HTTP -> FakePhone (stands in for mobile-mcp)
//                 -> WebSocket -> FakeModel (scripted answers)
// so "the phone was released" is checked against the real lease gateway, as a second holder.
"use strict";
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { Agent } = require("../lib/agent.js");
const { TAOBAO } = require("../lib/rules.js");

const W = 1200, H = 2670;
const listen = (srv) => new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv.address().port)));

// one element as mobile-mcp prints it with format=json; `go` (screen name or function) is what a tap on it does
const el = (text, x, y, w, h, extra = {}) => ({ type: "android.widget.TextView", text, coordinates: { x, y, width: w, height: h }, ...extra });
const box = (x, y, w, h, extra = {}) => ({ type: "android.view.ViewGroup", coordinates: { x, y, width: w, height: h }, ...extra });
// the window's own frame: lies under everything, has an id, takes no taps
const root = () => ({ ...box(0, 0, W, H), type: "android.widget.FrameLayout", identifier: "android:id/content" });
const center = (e) => [Math.round(((e.coordinates.x + e.coordinates.width / 2) / W) * 1000), Math.round(((e.coordinates.y + e.coordinates.height / 2) / H) * 1000)];

function jpeg(w = 532, h = 1184, bytes = 3000) {
	const sof = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, h >> 8, h & 255, w >> 8, w & 255, 1, 1, 0x11, 0]);
	return Buffer.concat([sof, Buffer.alloc(bytes), Buffer.from([0xff, 0xd9])]).toString("base64");
}

class FakePhone {
	constructor() { this.reset({}); }

	// screens: {name: {els, pkg?, activity?, back?}}; hooks: before(name, args) runs ahead of every tool, may throw or take its time
	reset({ screens = {}, start = "home", prefix = "", before = () => {}, image = () => jpeg() }) {
		Object.assign(this, { screens, at: start, prefix, before, image, log: [], launched: false, typed: [] });
	}

	get screen() { return this.launched ? this.screens[this.at] : { pkg: "com.miui.home", activity: "Launcher", els: [] }; }
	count(name) { return this.log.filter((l) => l.name === name).length; }
	get touches() { return this.log.filter((l) => /click|swipe|type_keys|press_button/.test(l.name)); }

	edit(f) {
		const s = this.screen, i = s.els.findIndex((e) => e.focused);
		if (i >= 0) s.els[i] = { ...s.els[i], text: f(s.els[i].text) };
	}

	async tool(name, args) {
		this.log.push({ name, args });
		await this.before(name, args);
		const s = this.screen;
		switch (name) {
			case "mobile_list_available_devices": return JSON.stringify({ devices: [{ id: "dev1", platform: "android", state: "online" }] });
			case "mobile_get_screen_size": return `Screen size is ${W}x${H} pixels`;
			case "mobile_launch_app": this.launched = true; return `Launched app ${args.packageName}`;
			case "mobile_get_foreground_app": return `Foreground app: Some App (${s.pkg || TAOBAO}), activity: ${s.activity || "com.example.MainActivity"}`;
			case "mobile_list_elements_on_screen": return `Found these elements on screen: ${JSON.stringify(s.els.map(({ go, ...e }) => e))}`;
			case "mobile_click_on_screen_at_coordinates": {
				const inside = s.els.filter((e) => e.go && args.x >= e.coordinates.x && args.x < e.coordinates.x + e.coordinates.width
					&& args.y >= e.coordinates.y && args.y < e.coordinates.y + e.coordinates.height);
				const go = inside.length && inside[inside.length - 1].go;
				if (typeof go === "function") go(this); else if (go) this.at = go;
				return `Clicked on screen at coordinates: ${args.x}, ${args.y}`;
			}
			case "mobile_type_keys":
				this.typed.push(args.text);
				this.edit((t) => t + args.text);
				return `Typed text: ${args.text}`;
			case "mobile_press_button":
				if (args.button === "BACK" && s.back) this.at = s.back;
				return `Pressed the button: ${args.button}`;
			case "mobile_swipe_on_screen": return `Swiped ${args.direction}`;
			default: throw new Error(`unknown tool ${name}`);
		}
	}

	async call(name, args) {
		if (name === "mobile_take_screenshot") {
			this.log.push({ name, args });
			await this.before(name, args);
			return [{ type: "text", text: "Screenshot is 532x1184." }, { type: "image", data: this.image(args), mimeType: "image/jpeg" }];
		}
		if (name !== "mobile_batch_commands") return [{ type: "text", text: await this.tool(name, args) }];
		const out = [];
		for (const [i, s] of args.steps.entries()) {
			try { out.push(`Step ${i + 1} (${s.name}): ${await this.tool(s.name, s.arguments)}`); } catch (e) {
				out.push(`Step ${i + 1} (${s.name}) failed: ${e.message}`);
				if (args.stopOnError !== false) break;
			}
		}
		return [{ type: "text", text: out.join("\n") }];
	}

	async serve() {
		// what the restricted key of the trial allows: every other tool is only reachable inside a batch
		const names = ["mobile_list_available_devices", "mobile_get_screen_size", "mobile_get_foreground_app", "mobile_take_screenshot", "mobile_batch_commands"];
		this.srv = http.createServer((req, res) => {
			let body = "";
			req.on("data", (c) => (body += c));
			req.on("end", async () => {
				const msg = JSON.parse(body || "{}");
				if (msg.id === undefined) { res.writeHead(202); return res.end(); }
				let result = {};
				if (msg.method === "initialize") result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "0" } };
				if (msg.method === "tools/list") result = { tools: names.map((name) => ({ name, inputSchema: { type: "object", properties: {} } })) };
				if (msg.method === "tools/call") {
					try { result = { content: await this.call(msg.params.name, msg.params.arguments) }; } catch (e) {
						result = { content: [{ type: "text", text: `Error: ${e.message}` }], isError: true };
					}
				}
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n\n`);
			});
		});
		return listen(this.srv);
	}
}

// just enough of RFC 6455 for one client that sends whole frames
function wsFrame(op, data) {
	const n = data.length;
	const head = n < 126 ? Buffer.from([0x80 | op, n]) : n < 65536 ? Buffer.from([0x80 | op, 126, n >> 8, n & 255])
		: Buffer.concat([Buffer.from([0x80 | op, 127, 0, 0, 0, 0]), Buffer.from([n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255])]);
	return Buffer.concat([head, data]);
}
function wsParse(buf) {
	if (buf.length < 2) return null;
	let n = buf[1] & 127, o = 2;
	if (n === 126) { if (buf.length < 4) return null; n = buf.readUInt16BE(2); o = 4; } else if (n === 127) { if (buf.length < 10) return null; n = Number(buf.readBigUInt64BE(2)); o = 10; }
	if (buf.length < o + 4 + n) return null;
	const mask = buf.subarray(o, o + 4), data = Buffer.from(buf.subarray(o + 4, o + 4 + n));
	for (let i = 0; i < n; i++) data[i] ^= mask[i & 3];
	return { op: buf[0] & 15, data, rest: buf.subarray(o + 4 + n) };
}

const USAGE = { input_tokens: 1000, output_tokens: 30, total_tokens: 1030, input_tokens_details: { audio_tokens: 7, text_tokens: 401, video_tokens: 592 }, output_tokens_details: { text_tokens: 30 } };

// script: one entry per response.create, in order over all sessions:
//   {name, args} a call | {raw} a call with these literal arguments | {text} no call | {drop} close the socket | {hang} never answer
//   | {error} an error event | with {audio: event type} that event first | `screen` in the arguments defaults to "normal" | a function(model) returning one of these. usage: overrides USAGE; usage: null = none reported
// After the last entry: give_up.
class FakeModel {
	constructor() { this.reset([]); }

	// refuse: that many connections; echo: what session.updated says about the session, by default what a real handshake through
	// LiteLLM returned for modalities: ["text"], max_tokens: 2048
	reset(script, { refuse = 0, echo = (s) => ({ ...s, modalities: ["text", "audio"], output_modalities: ["text"] }) } = {}) { Object.assign(this, { script: [...script], refuse, echo, sessions: [], auth: [], urls: [] }); }
	get asked() { return this.sessions.reduce((s, x) => s + x.filter((e) => e.type === "response.create").length, 0); }

	async serve() {
		this.socks = new Set();
		this.srv = http.createServer((_, res) => res.end());
		this.srv.on("upgrade", (req, sock, head) => {
			sock.on("error", () => {});
			if (this.refuse > 0) { this.refuse--; return sock.destroy(); }
			this.socks.add(sock);
			this.auth.push(req.headers.authorization);
			this.urls.push(req.url);
			const events = [];
			this.sessions.push(events);
			sock.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: "
				+ crypto.createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64") + "\r\n\r\n");
			const send = (o) => { if (!sock.destroyed) sock.write(wsFrame(1, Buffer.from(JSON.stringify(o)))); };
			send({ type: "session.created" });
			let buf = head;
			sock.on("data", (d) => {
				buf = Buffer.concat([buf, d]);
				for (let f; (f = wsParse(buf));) {
					buf = f.rest;
					if (f.op === 8) { sock.end(wsFrame(8, f.data)); return; }
					if (f.op === 1) this.on(JSON.parse(f.data.toString()), events, send, sock);
				}
			});
		});
		return listen(this.srv);
	}

	on(ev, events, send, sock) {
		events.push(ev);
		if (ev.type === "session.update") return send({ type: "session.updated", session: this.echo(ev.session) });
		if (ev.type !== "response.create") return undefined;
		let a = this.script.length ? this.script.shift() : { name: "give_up", args: { reason: "script over" } };
		if (typeof a === "function") a = a(this);
		if (a.drop) return sock.destroy();
		if (a.hang) return undefined;
		if (a.error) return send({ type: "error", error: { message: a.error } });
		if (a.audio) send({ type: a.audio, delta: "AAAA" });
		if (a.text) send({ type: "response.text.done", text: a.text });
		else send({ type: "response.function_call_arguments.done", name: a.name, arguments: a.raw === undefined ? JSON.stringify({ screen: "normal", ...a.args }) : a.raw });
		return send({ type: "response.done", response: { status: a.status || "completed", usage: a.usage === undefined ? USAGE : a.usage } });
	}
}

// phone + gateway + model, shared by the tests of one file
async function setup() {
	const phone = new FakePhone(), model = new FakeModel();
	const upstream = await phone.serve();
	const modelPort = await model.serve();
	const probe = http.createServer();
	const port = await listen(probe);
	await new Promise((r) => probe.close(r));
	const gateway = spawn(process.execPath, [path.join(__dirname, "../../gateway.js")], { stdio: "ignore", env: { ...process.env, LEASE_PORT: String(port),
		LEASE_HOST: "127.0.0.1", LEASE_UPSTREAM: `http://127.0.0.1:${upstream}/mcp`, LEASE_WAIT_S: "0.3", PHONE_WAKE: "", ELEMENTS_TRIM: "1" } });
	const url = `http://127.0.0.1:${port}/mcp`;
	// a second user of the phone
	const as = (holder) => async (name, args = {}) => {
		const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-phone-holder": holder },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
		const t = await res.text();
		return JSON.parse(t.startsWith("{") ? t : t.match(/^data: (.*)$/m)[1]).result.content[0].text;
	};
	const other = as("somebody-else");
	for (let i = 0; ; i++) {
		try { await other("lease_status"); break; } catch (e) { if (i > 100) throw e; await new Promise((r) => setTimeout(r, 50)); }
	}
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "ra-test-"));
	let n = 0;
	const h = { phone, model, as, other, url, modelUrl: `ws://127.0.0.1:${modelPort}/v1/realtime`, root };
	h.free = async () => /手机空闲/.test(await other("lease_status"));
	h.config = (over = {}) => {
		const out = path.join(root, `run${++n}`);
		fs.mkdirSync(out);
		const { timing, ...rest } = over;
		return { goal: "搜索纸巾，读出前三个价格", maxSteps: 40, maxMs: 20000, maxCny: 27,
			ledger: path.join(out, "ledger.jsonl"), out, stopFile: path.join(out, "STOP"), holder: "agent-under-test", phone: { url, key: "", maxImageB64: 226000 },
			model: { url: h.modelUrl, key: "test-key", model: "openai/qwen3.8-omni-flash-realtime" }, turnsPerSession: 20,
			timing: { settleMs: 0, frameGapMs: 0, modelTimeoutMs: 3000, backoffMs: [10, 10, 10], phoneTimeoutMs: 5000, heldTimeoutMs: 5000, queueRetryMs: 50, queueMaxMs: 0, launchWaitMs: 1000, splashMs: 0, stopPollMs: 20, ...timing },
			...rest };
	};
	// runs one scenario and checks what must hold after EVERY run: phone released, nothing pictorial on disk, no key in the files
	h.run = async (world, script, over = {}, during = () => {}) => {
		phone.reset(world);
		model.reset(script, over.modelOptions);
		const cfg = h.config(over);
		const logs = [];
		const agent = new Agent(cfg, { log: (l) => logs.push(l) });
		during(agent, cfg);
		const s = await agent.run();
		const read = (f) => (fs.existsSync(path.join(cfg.out, f)) ? fs.readFileSync(path.join(cfg.out, f), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
		const files = fs.readdirSync(cfg.out).filter((f) => f !== "STOP");
		const all = files.map((f) => fs.readFileSync(path.join(cfg.out, f), "utf8")).join("\n");
		const free = await h.free();
		if (!free) await as("agent-under-test")("lease_release"); // for the next test
		return { ...s, cfg, logs, stepsLog: read("steps.jsonl"), files, clean: !all.includes(jpeg().slice(0, 40)) && !all.includes("test-key"), free };
	};
	h.close = async () => {
		gateway.kill();
		for (const s of model.socks) s.destroy();
		for (const s of [phone.srv, model.srv]) { s.closeAllConnections(); await new Promise((r) => s.close(r)); }
		fs.rmSync(root, { recursive: true, force: true });
	};
	return h;
}

const tap = (e, target = e.text || e.label) => ({ name: "tap", args: { point: center(e), target } });

module.exports = { setup, el, box, root, center, tap, jpeg, W, H, TAOBAO, USAGE };
