// The phone, only through the MCP lease gateway (../../gateway.js), directly or behind another MCP gateway that forwards
// the x-phone-holder header. One holder id for the whole run; release() is called on every way out.
"use strict";
const { Halt } = require("./stop.js");

const BUSY = /手机正在被另一个任务使用/;
const NEEDED = ["mobile_list_available_devices", "mobile_get_screen_size", "mobile_get_foreground_app",
	"mobile_take_screenshot", "mobile_batch_commands", "lease_status", "lease_release"]; // what a restricted key has to allow
const FOREGROUND = /Foreground app: [^\n]*\(([\w.]+)\)(?:, activity: ([^\s]+))?/;
const ELEMENTS = "Found these elements on screen: ";

class PhoneError extends Error {}

// width x height of a JPEG, from its frame header
function jpegSize(buf) {
	if (buf.length < 4 || buf.readUInt16BE(0) !== 0xffd8) return null;
	for (let o = 2; o + 9 <= buf.length;) {
		if (buf[o] !== 0xff) return null;
		const m = buf[o + 1];
		if (m === 0xff) { o++; continue; }
		if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { h: buf.readUInt16BE(o + 5), w: buf.readUInt16BE(o + 7) };
		o += 2 + buf.readUInt16BE(o + 2);
	}
	return null;
}

const parseApp = (text) => {
	const m = String(text).match(FOREGROUND);
	return m ? { pkg: m[1], activity: m[2] || "" } : null;
};

function parseElements(json) {
	const s = (v) => (typeof v === "string" ? v.trim() : "");
	return JSON.parse(json).map((e) => {
		const c = e.coordinates || {};
		const texts = [...new Set([s(e.text), s(e.label), s(e.name), s(e.value)].filter(Boolean))];
		return { type: s(e.type), id: s(e.identifier), raw: texts.filter((t) => !texts.some((o) => o !== t && o.includes(t))).join(" "),
			x: Number(c.x) || 0, y: Number(c.y) || 0, w: Number(c.width) || 0, h: Number(c.height) || 0,
			focused: e.focused === true };
	});
}

class Phone {
	constructor({ url, key, holder, timeoutMs, heldTimeoutMs, stop, maxImageB64 }) {
		Object.assign(this, { url, key, holder, timeoutMs, heldTimeoutMs, stop, maxImageB64, seq: 0, session: null, names: {}, pending: new Set(),
			touched: false, unconfirmed: null, device: null, screen: null });
	}

	// ---- MCP over Streamable HTTP
	async post(msg) {
		const res = await fetch(this.url, { method: "POST", signal: AbortSignal.timeout(this.timeoutMs), body: JSON.stringify(msg), headers: {
			"content-type": "application/json", accept: "application/json, text/event-stream", "x-phone-holder": this.holder,
			...(this.key ? { authorization: `Bearer ${this.key}` } : {}), ...(this.session ? { "mcp-session-id": this.session } : {}) } });
		this.session = this.session || res.headers.get("mcp-session-id");
		const body = await res.text();
		if (!res.ok) throw new PhoneError(`phone gateway: HTTP ${res.status}`);
		if (msg.id === undefined) return null;
		const parts = (res.headers.get("content-type") || "").includes("text/event-stream")
			? body.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5)) : [body];
		for (const p of parts) {
			let m = null;
			try { m = JSON.parse(p); } catch { continue; }
			if (m && m.id === msg.id) {
				if (m.error) throw new PhoneError(`phone gateway: ${String(m.error.message).slice(0, 200)}`);
				return m.result;
			}
		}
		throw new PhoneError("phone gateway: no answer in the reply");
	}

	rpc(method, params) { return this.post({ jsonrpc: "2.0", id: ++this.seq, method, params }); }

	async connect() {
		await this.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "realtime-agent", version: "1" } });
		await this.post({ jsonrpc: "2.0", method: "notifications/initialized" });
		const all = [];
		for (let cursor; ;) {
			const r = await this.rpc("tools/list", cursor ? { cursor } : {});
			all.push(...r.tools.map((t) => t.name));
			if (!(cursor = r.nextCursor)) break;
		}
		// a gateway in front may prefix tool names ("<server>-mobile_…"); exactly one match, or it is not clear which phone
		for (const n of NEEDED) {
			const found = all.filter((t) => t === n || (t.endsWith(n) && /[^A-Za-z0-9]/.test(t[t.length - n.length - 1])));
			if (found.length !== 1) throw new PhoneError(`phone gateway: ${found.length} tools match ${n}`);
			this.names[n] = found[0];
		}
	}

	// -> {text (first text item), image}. A call that was sent is always waited for by release()
	call(name, args = {}) {
		if (!name.startsWith("lease_")) this.touched = true;
		const p = this.rpc("tools/call", { name: this.names[name], arguments: args }).then((r) => {
			const content = r.content || [];
			const text = (content.find((c) => c.type === "text") || {}).text || "";
			if (r.isError) throw BUSY.test(text) ? new Halt("busy", "phone_busy", "手机被别的任务占着") : new PhoneError(text.slice(0, 200));
			return { text, image: content.find((c) => c.type === "image") };
		});
		const settled = p.catch(() => {}).finally(() => this.pending.delete(settled));
		this.pending.add(settled);
		return p;
	}

	// a failed step does not end the others; its line then says "Step N (...) failed: ..."
	batch(steps) {
		return this.call("mobile_batch_commands", { device: this.device, stopOnError: false,
			steps: steps.map(([name, args]) => ({ name, arguments: args || {} })) }).then((r) => r.text);
	}

	// A call that changes something on the phone. An answer from mobile-mcp itself, good or bad, proves that it is over; after a
	// timeout or a lost connection the tap may still be on its way, and then the phone must not be handed on (release)
	change(name, args) {
		this.stop.check(); // last look before it is sent
		this.unconfirmed = name;
		return this.stop.race(this.batch([[name, args]]).then((text) => {
			if (!text.startsWith("Step 1 (")) throw new PhoneError("no answer to the action");
			this.unconfirmed = null;
			const bad = text.match(/^Step 1 \([^)]*\) failed: (.*)$/m);
			if (bad) throw new PhoneError(bad[1].slice(0, 200));
		}).catch((e) => {
			// the gateway did not even try: phone busy, or its screen could not be switched on
			if (e instanceof Halt || /没能自动点亮/.test(e.message)) this.unconfirmed = null;
			throw e;
		}));
	}

	// ---- taking the phone
	async acquire({ queueMaxMs, queueRetryMs }) {
		const { stop } = this;
		const free = await stop.race(this.call("lease_status"));
		if (/手机空闲/.test(free.text) && !/识别为：header/.test(free.text)) {
			throw new Halt("error", "holder", "网关没有收到 x-phone-holder，不能保证整轮是同一个使用者");
		}
		const until = Date.now() + queueMaxMs;
		for (;;) {
			try {
				const { text } = await stop.race(this.call("mobile_list_available_devices"));
				const list = JSON.parse(text).devices || [];
				if (list.length !== 1) throw new Halt("error", "device", `应该正好有 1 部手机，实际 ${list.length} 部`);
				this.device = list[0].id;
				break;
			} catch (e) {
				if (!(e instanceof Halt && e.status === "busy") || Date.now() >= until) throw e;
				await stop.sleep(queueRetryMs);
			}
		}
		if (!/你持有手机/.test((await stop.race(this.call("lease_status"))).text)) throw new Halt("error", "holder", "拿不到手机的占用");
		this.timeoutMs = this.heldTimeoutMs; // no more queueing from here on
		const m = (await stop.race(this.call("mobile_get_screen_size", { device: this.device }))).text.match(/(\d+)x(\d+)/);
		if (!m) throw new PhoneError("no screen size");
		this.screen = { w: Number(m[1]), h: Number(m[2]) };
	}

	async foreground() { return parseApp((await this.stop.race(this.call("mobile_get_foreground_app", { device: this.device }))).text); }

	async launch(pkg, waitMs) {
		await this.change("mobile_launch_app", { packageName: pkg });
		for (const until = Date.now() + waitMs; ;) {
			const app = await this.foreground();
			if (app && app.pkg === pkg) return;
			if (Date.now() >= until) throw new Halt("error", "launch", "App 没有打开");
			await this.stop.sleep(300);
		}
	}

	// ---- reading. The foreground app is asked AFTER the screenshot: if someone switched apps, the picture is not used
	async frame() {
		for (const maxSize of [1184, 1000, 800]) {
			const { image } = await this.stop.race(this.call("mobile_take_screenshot", { device: this.device, maxSize }));
			if (!image) throw new PhoneError("no screenshot");
			if (image.data.length > this.maxImageB64) continue;
			const size = jpegSize(Buffer.from(image.data, "base64"));
			if (!size) throw new PhoneError("screenshot is not a JPEG");
			// rotated or cropped: positions in the picture would not be positions on the screen
			if (Math.abs(size.w / size.h - this.screen.w / this.screen.h) > 0.02) throw new Halt("error", "geometry", "截图和屏幕比例对不上");
			return { image: image.data, app: await this.foreground() };
		}
		throw new PhoneError("screenshot too large");
	}

	// The one reading before an action: the elements, then the foreground app, in one call. With the question after the screenshot
	// there is a look at the foreground app on both sides of the elements. JSON format: texts escaped, so the reply splits
	// safely by line. Elements that cannot be read are an empty list: the rules then allow nothing but 返回
	async observe() {
		const lines = (await this.stop.race(this.batch([["mobile_list_elements_on_screen", { format: "json" }], ["mobile_get_foreground_app"]]))).split("\n");
		const list = lines.find((l) => l.startsWith("Step 1 (") && l.includes(ELEMENTS));
		return { app: parseApp(lines.find((l) => l.startsWith("Step 2 (")) || ""),
			els: list ? parseElements(list.slice(list.indexOf(ELEMENTS) + ELEMENTS.length)) : [], screen: this.screen };
	}

	// ---- acting: one change per request, so a stop leaves at most the one already on its way
	tap(p) { return this.change("mobile_click_on_screen_at_coordinates", { x: p.x, y: p.y }); }
	press(button) { return this.change("mobile_press_button", { button }); }
	swipe(s) { return this.change("mobile_swipe_on_screen", s); }
	type(text) { return this.change("mobile_type_keys", { text }); }

	async releaseOnce() {
		for (let i = 0; i < 3; i++) {
			try {
				if (/已释放|本来就是空闲/.test((await this.call("lease_release")).text)) return true;
			} catch (e) {
				if (/没有持有手机/.test(e.message)) return true;
			}
			await new Promise((r) => setTimeout(r, 200 * (i + 1)));
		}
		return false;
	}

	// -> {released, ms, held?}: did the gateway confirm that this run no longer holds the phone, and after how long.
	// Requests on their way are waited for first (each has its own timeout). If a change was never confirmed, the phone is NOT
	// released: a late tap must not land in the next user's screen. The gateway then frees it by itself, LEASE_IDLE_S after
	// that call has ended there
	async release() {
		const t = performance.now();
		const ms = () => Math.round(performance.now() - t);
		if (!this.touched) return { released: true, ms: 0 };
		await Promise.allSettled([...this.pending]);
		await new Promise((r) => setImmediate(r)); // let change() take note of the answer first
		if (this.unconfirmed) return { released: false, ms: ms(), held: this.unconfirmed };
		return { released: await this.releaseOnce(), ms: ms() };
	}
}

module.exports = { Phone, PhoneError, jpegSize, parseApp, parseElements };
