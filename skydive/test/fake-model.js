// Stands in for the realtime model, over the real protocol (WebSocket, just enough of RFC 6455 for one client that sends
// whole frames). Every response.create is answered by the next entry of the script, after delayMs:
//   {name, args} a tool call | {text} words instead | {drop: true} the connection breaks | a function(picture) that returns one of these
"use strict";
const http = require("node:http");
const crypto = require("node:crypto");

const USAGE = { input_tokens: 1000, output_tokens: 30, input_tokens_details: { audio_tokens: 7 }, output_tokens_details: { text_tokens: 30 } };

function frame(op, data) {
	const n = data.length;
	const head = n < 126 ? Buffer.from([0x80 | op, n]) : Buffer.from([0x80 | op, 126, n >> 8, n & 255]);
	return Buffer.concat([head, data]);
}

function parse(buf) {
	if (buf.length < 2) return null;
	let n = buf[1] & 127, o = 2;
	if (n === 126) { if (buf.length < 4) return null; n = buf.readUInt16BE(2); o = 4; } else if (n === 127) { if (buf.length < 10) return null; n = Number(buf.readBigUInt64BE(2)); o = 10; }
	if (buf.length < o + 4 + n) return null;
	const data = Buffer.from(buf.subarray(o + 4, o + 4 + n));
	for (let i = 0; i < n; i++) data[i] ^= buf[o + (i & 3)];
	return { op: buf[0] & 15, data, rest: buf.subarray(o + 4 + n) };
}

class FakeModel {
	// dropMs: a picture that comes sooner after the last one than this is ignored
	reset(script, { delayMs = 0, usage = USAGE, dropMs = 0, noCancel = false } = {}) { Object.assign(this, { script: [...script], delayMs, usage, dropMs, noCancel, asked: 0, sessions: 0, texts: [], prompts: [] }); }

	async serve() {
		this.reset([]);
		this.srv = http.createServer();
		this.srv.on("upgrade", (req, sock, head) => {
			this.sessions++;
			sock.on("error", () => {});
			const accept = crypto.createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
			sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
			const send = (o) => { if (!sock.destroyed) sock.write(frame(1, Buffer.from(JSON.stringify(o)))); };
			let buf = head, image = null, kept = 0, taken = 0, timer = null;
			send({ type: "session.created" });
			sock.on("data", (d) => {
				buf = Buffer.concat([buf, d]);
				for (let f; (f = parse(buf));) {
					buf = f.rest;
					if (f.op === 8) { sock.end(frame(8, f.data)); return; }
					if (f.op !== 1) continue;
					const ev = JSON.parse(f.data.toString());
					// what a real handshake through a gateway returned for modalities: ["text"]
					if (ev.type === "session.update") this.prompts.push(ev.session.instructions);
					if (ev.type === "session.update") send({ type: "session.updated", session: { ...ev.session, modalities: ["text", "audio"], output_modalities: ["text"] } });
					if (ev.type === "conversation.item.create" && ev.item.type === "message") this.texts.push(ev.item.content[0].text);
					if (ev.type === "input_image_buffer.append" && Date.now() - kept >= this.dropMs) { image = Buffer.from(ev.image, "base64"); kept = Date.now(); taken++; }
					if (ev.type === "input_audio_buffer.commit") send({ type: "input_audio_buffer.committed" });
					if (ev.type === "response.cancel" && this.noCancel) send({ type: "error", error: { message: "cancel is not possible" } });
					else if (ev.type === "response.cancel") { clearTimeout(timer); send({ type: "response.done", response: { status: "cancelled" } }); }
					if (ev.type === "response.create") { this.asked++; timer = setTimeout(() => this.answer(send, sock, image, taken), this.delayMs); }
				}
			});
		});
		await new Promise((r) => this.srv.listen(0, "127.0.0.1", r));
		return `ws://127.0.0.1:${this.srv.address().port}/v1/realtime`;
	}

	async answer(send, sock, image, taken) {
		let a = this.script.shift() || { name: "give_up", args: { reason: "script over" } };
		if (typeof a === "function") a = await a(image);
		if (a.drop) return sock.destroy();
		if (a.text) send({ type: "response.text.done", text: a.text });
		else send({ type: "response.function_call_arguments.done", call_id: "c1", name: a.name, arguments: JSON.stringify(a.args) });
		return send({ type: "response.done", response: { status: "completed", usage: this.usage && { ...this.usage, input_tokens_details: { ...this.usage.input_tokens_details, video_tokens: 592 * taken } } } });
	}

	close() { this.srv.close(); this.srv.closeAllConnections(); }
}

module.exports = { FakeModel };
