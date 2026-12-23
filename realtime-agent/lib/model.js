// One session with the realtime model (WebSocket, manual mode). The order of events was measured, not taken from the docs:
//   - text -> silence -> ONE image -> commit -> response.create, then wait for response.done before the next frame
//   - tool results are never sent back: with them the 9th turn hangs ("Turn queue overflow"), or the model keeps looking
//     at the first frame
//   - frames closer than 1 s apart are dropped without an error: frameGapMs
//   - verified up to 20 turns per session: the caller opens a new one then (lib/agent.js)
// Any error, close or timeout kills the session; a late answer can therefore never be taken for a newer one.
"use strict";

const SILENCE = Buffer.alloc(16 * 2 * 200).toString("base64"); // 200 ms of 16 kHz pcm16; an image needs some audio before it

// Limits of a request in tokens, from the API's documentation (help.aliyun.com/zh/model-studio: client-events, realtime).
// max_tokens cuts the answer off, but the page does not say that nothing beyond it is billed, so the cost bound uses the most
// the model can put out at all
const MAX_TOKENS = 2048, MODEL_MAX_OUTPUT = 65536, MODEL_MAX_INPUT = 196608;
const PER_TURN = 1280 + 300; // one image at most 1280; 200 ms of audio (measured: 7) and message framing
const bytes = (s) => Buffer.byteLength(s); // a token is at least one byte

class ModelDown extends Error {}
class LimitError extends Error {}

class RealtimeSession {
	constructor({ url, key, model, timeoutMs, frameGapMs, instructions, tools }) {
		Object.assign(this, { url, key, model, timeoutMs, frameGapMs, instructions, tools, turns: 0, lastFrame: 0, cur: null, dead: null,
			history: bytes(instructions) + bytes(JSON.stringify(tools)) + 300 }); // everything sent and answered so far is billed again each turn
	}

	wait(onEvent) {
		return new Promise((resolve, reject) => {
			if (this.dead) return reject(this.dead);
			const timer = setTimeout(() => this.die("timeout"), this.timeoutMs);
			const end = (f) => (v) => { clearTimeout(timer); this.cur = null; f(v); };
			this.cur = { onEvent, ok: end(resolve), fail: end(reject) };
		});
	}

	die(reason) {
		if (this.dead) return;
		this.dead = new ModelDown(reason);
		if (this.cur) this.cur.fail(this.dead);
		try { this.ws.close(); } catch { /* already gone */ }
	}

	send(ev) { this.ws.send(JSON.stringify(ev)); }

	open() {
		const ready = this.wait((ev) => {
			if (ev.type === "session.created") {
				this.send({ type: "session.update", session: { modalities: ["text"], turn_detection: null, max_tokens: MAX_TOKENS, instructions: this.instructions, tools: this.tools } });
			} else if (ev.type === "session.updated") {
				// The cost bound rests on these two, so the server has to say that it took them. A gateway in between may pass
				// modalities on as output_modalities; then that field is the answer, and modalities only shows the default
				const s = ev.session || {};
				const out = Object.hasOwn(s, "output_modalities") ? s.output_modalities : s.modalities;
				if (s.max_tokens === MAX_TOKENS && JSON.stringify(out) === "[\"text\"]") this.cur.ok();
				else this.cur.fail(new LimitError("服务端没有确认输出上限和纯文本输出"));
			}
		});
		this.ws = new WebSocket(`${this.url}?model=${encodeURIComponent(this.model)}`, { headers: { Authorization: `Bearer ${this.key}` } });
		this.ws.binaryType = "arraybuffer";
		this.ws.onmessage = (m) => {
			let ev;
			try { ev = JSON.parse(typeof m.data === "string" ? m.data : Buffer.from(m.data).toString()); } catch { return; }
			if (ev.type === "error") return this.die(`server error: ${String((ev.error || {}).message).slice(0, 200)}`);
			if (this.cur) this.cur.onEvent(ev);
		};
		this.ws.onclose = (e) => this.die(`closed (${e.code})`);
		this.ws.onerror = () => this.die("connection failed");
		return ready;
	}

	// the most tokens the next request can use, whatever the model answers
	most(text) { return { input: Math.min(this.history + PER_TURN + bytes(text), MODEL_MAX_INPUT), output: MODEL_MAX_OUTPUT }; }

	// -> {calls: [{name, raw}], text, usage, status}
	async ask(text, image) {
		const gap = this.lastFrame + this.frameGapMs - Date.now();
		if (gap > 0) await new Promise((r) => setTimeout(r, gap));
		const calls = [];
		let said = "";
		const most = this.most(text);
		const done = this.wait((ev) => {
			// audio although the server confirmed text only: the cost bound is void, whatever the usage says later
			if (/^response\.(output_)?audio/.test(ev.type)) this.cur.fail(new LimitError("服务端在输出音频"));
			else if (ev.type === "response.function_call_arguments.done") calls.push({ name: ev.name, raw: ev.arguments });
			else if (ev.type === "response.text.done" || ev.type === "response.output_text.done") said += ev.text || "";
			else if (ev.type === "response.done") this.cur.ok(ev.response || {});
		});
		if (!this.dead) {
			this.send({ type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
			this.send({ type: "input_audio_buffer.append", audio: SILENCE });
			this.send({ type: "input_image_buffer.append", image });
			this.send({ type: "input_audio_buffer.commit" });
			this.send({ type: "response.create" });
			this.lastFrame = Date.now();
			this.turns++;
		}
		const r = await done;
		const u = r.usage || {};
		this.history = Number.isFinite(u.input_tokens) && Number.isFinite(u.output_tokens) ? u.input_tokens + u.output_tokens : most.input + most.output;
		return { calls, text: said, usage: r.usage, status: r.status };
	}

	close() { this.die("closed"); }
}

module.exports = { RealtimeSession, ModelDown, LimitError };
