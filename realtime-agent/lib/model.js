// One session with the realtime model (WebSocket, manual mode). The order of events was measured, not taken from the docs:
//   - text -> silence -> ONE image -> commit -> response.create, then wait for response.done before the next frame
//   - tool results are never sent back: with them the 9th turn hangs ("Turn queue overflow"), or the model keeps looking
//     at the first frame
//   - frames closer than 1 s apart are dropped without an error: frameGapMs
//   - verified up to 20 turns per session: the caller opens a new one then (lib/agent.js)
// Any error, close or timeout kills the session; a late answer can therefore never be taken for a newer one.
"use strict";

const SILENCE = Buffer.alloc(16 * 2 * 200).toString("base64"); // 200 ms of 16 kHz pcm16; an image needs some audio before it

const MAX_ANSWER = 3000; // characters; a longer answer is cut off by closing the session
// upper bounds in tokens, for the check before a request is sent. Measured: an image is 592, 200 ms of audio 7
const PER_CHAR = 2, PER_TURN = 1500;

class ModelDown extends Error {}

class RealtimeSession {
	constructor({ url, key, model, timeoutMs, frameGapMs, instructions, tools }) {
		Object.assign(this, { url, key, model, timeoutMs, frameGapMs, instructions, tools, turns: 0, lastFrame: 0, cur: null, dead: null,
			history: PER_CHAR * (instructions.length + JSON.stringify(tools).length) }); // everything sent and answered so far is billed again each turn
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
				this.send({ type: "session.update", session: { modalities: ["text"], turn_detection: null, instructions: this.instructions, tools: this.tools } });
			} else if (ev.type === "session.updated") this.cur.ok();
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

	// the most the next request can use, whatever the model answers
	most(text) { return { input: this.history + PER_TURN + PER_CHAR * text.length, output: PER_CHAR * MAX_ANSWER }; }

	// -> {calls: [{name, raw}], text, usage, status}
	async ask(text, image) {
		const gap = this.lastFrame + this.frameGapMs - Date.now();
		if (gap > 0) await new Promise((r) => setTimeout(r, gap));
		const calls = [];
		let said = "", length = 0;
		const most = this.most(text);
		const done = this.wait((ev) => {
			if (typeof ev.delta === "string" && (length += ev.delta.length) > MAX_ANSWER) this.die("answer too long");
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

module.exports = { RealtimeSession, ModelDown };
