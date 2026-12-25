// An Android phone over the network, through the server part of scrcpy (doc/develop.md there): it streams the screen as H.264
// and takes touches, keys and text. All that knows about Android is in this file.
//   ANDROID_ADDRESS   host:port of the phone's adb
//   ADB_KEY           file with the adb key that the phone trusts. It is copied to $HOME/.android, where adb wants it. Without it
//                     nothing starts: adb would make a new key, and the phone would ask its owner about it
// Nothing is installed and no setting is changed; the volume keys are pressed, and the volume is put back. One file is pushed to /data/local/tmp, and scrcpy deletes it as soon as it runs.
// Other adb connections to the phone are left alone.
"use strict";
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const execFile = require("node:util").promisify(require("node:child_process").execFile);
const { gray } = require("../lib/compare.js");

const SERVER = "/opt/scrcpy-server", VERSION = "5.2"; // have to match
const REMOTE = "/data/local/tmp/skydive-scrcpy.jar";
const MAX_SIZE = 1184; // long side of the picture
const KEYS = { back: 4, home: 3, enter: 66, backspace: 67, volume_up: 24, volume_down: 25 };
// Xiaomi phones with something over the sensor at the top lock the touch screen ("防误触模式") until volume up is pressed. On a
// recording of that, the notice began 1.9 s after the screen was lit and covered it at 2.3 s; a key pressed before is lost
const POCKET_MS = 4000;
const BAR_MS = 4000; // the volume bar goes away by itself after 3 s
// The home key brings back the page of the home screen that was left last; pressed again there, it goes to the first page. Only
// when the home screen is in front already (opening it took up to 1.3 s), and two within 0.3 s may be taken for a gesture
const HOME_MS = 1500;
const STREAMS = [0, 1, 2, 3, 4, 5]; // call, system, ring, music, alarm, notification: which one the keys change is up to the phone
const FLUSH = Buffer.from([0, 0, 0, 1, 9, 0xf0]); // an access unit delimiter: without it the decoder keeps a picture until the next one
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Device {
	constructor() {
		this.address = process.env.ANDROID_ADDRESS;
		if (!this.address || !process.env.ADB_KEY) throw new Error("ANDROID_ADDRESS and ADB_KEY are required");
		const dir = path.join(process.env.HOME, ".android");
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		fs.writeFileSync(path.join(dir, "adbkey"), fs.readFileSync(process.env.ADB_KEY), { mode: 0o600 });
		fs.rmSync(path.join(dir, "adbkey.pub"), { force: true }); // of another key; adb works it out
		this.keys = Object.keys(KEYS).filter((k) => k !== "volume_down"); // volume_up, in case the lock comes up later
	}

	async adb(...args) { return (await execFile("adb", ["-s", this.address, ...args.map(String)], { timeout: 20000 })).stdout.trim(); }

	// connects, wakes the screen and goes to the first page of the home screen
	async start() {
		Object.assign(this, { jpeg: null, alive: false });
		const said = (await execFile("adb", ["connect", this.address], { timeout: 20000 })).stdout.trim(); // exit code 0 even if it failed
		await this.adb("wait-for-device").catch(() => { throw new Error(`adb: ${said}`); });
		await this.adb("push", SERVER, REMOTE);
		const scid = crypto.randomInt(2 ** 31).toString(16).padStart(8, "0");
		this.port = Number(await this.adb("forward", "tcp:0", `localabstract:scrcpy_${scid}`));
		this.server = spawn("adb", ["-s", this.address, "shell", `CLASSPATH=${REMOTE}`, "app_process", "/", "com.genymobile.scrcpy.Server", VERSION, `scid=${scid}`,
			"tunnel_forward=true", "audio=false", "clipboard_autosync=false", "send_device_meta=false", `max_size=${MAX_SIZE}`], { stdio: ["ignore", "inherit", "inherit"] });
		this.ended = new Promise((r) => { this.server.on("close", r); });
		this.video = await this.connect();
		this.control = net.connect(this.port, "127.0.0.1");
		this.control.on("error", () => {});
		this.control.resume();
		this.control.setNoDelay(true);
		this.alive = true;
		this.video.on("close", () => { this.alive = false; });
		this.read();
		await this.adb("shell", "wm", "dismiss-keyguard"); // only one that asks for nothing
		await this.lit();
		await sleep(POCKET_MS);
		this.volume = await this.volumes();
		await this.key("volume_up");
		await sleep(500);
		await this.key("volume_down");
		await sleep(500);
		await this.restoreVolume();
		await sleep(BAR_MS);
		await this.key("home");
		await sleep(HOME_MS);
		await this.key("home");
		await sleep(1000);
	}

	// the screen is black for a second or more after it was told to wake
	async lit() {
		for (let i = 0; i < 50; i++) {
			if (this.jpeg && (await gray(this.jpeg)).some((v) => v > 64)) return;
			await sleep(200);
		}
		throw new Error("the screen did not turn on");
	}

	async volumes() {
		const said = await this.adb("shell", STREAMS.map((s) => `cmd media_session volume --stream ${s} --get`).join("; "));
		const v = [...said.matchAll(/volume is (\d+)/g)].map((m) => Number(m[1]));
		if (v.length !== STREAMS.length) throw new Error("the volume cannot be read, so it could not be put back");
		return v;
	}

	// One up and one down is often one less than before: the first key only shows the bar, or it was at its highest. Back with the
	// keys, one by one: "cmd media_session volume --set" is refused without a word
	async restoreVolume() {
		for (let i = 0; i < 20; i++) {
			const now = await this.volumes(), k = now.findIndex((v, s) => v !== this.volume[s]);
			if (k < 0) return;
			await this.key(now[k] < this.volume[k] ? "volume_up" : "volume_down");
			await sleep(300);
		}
		throw new Error("the volume could not be put back");
	}

	// the tunnel accepts connections before the server does: the first byte tells that it is really there
	async connect() {
		for (let i = 0; i < 100; i++) {
			const s = net.connect(this.port, "127.0.0.1");
			s.on("error", () => {});
			if (await new Promise((r) => { s.once("readable", () => r(s.read(1) !== null)); s.once("close", () => r(false)); })) return s;
			s.destroy();
			await sleep(100);
		}
		throw new Error("scrcpy did not start on the phone");
	}

	// codec id (4 bytes), then packets with a header of 12: [flags | size of the picture] or [flags and time | length], data
	read() {
		let buf = Buffer.alloc(0), head = 4;
		const take = (d) => {
			buf = Buffer.concat([buf, d]);
			for (;;) {
				if (buf.length < head + 12) return;
				if (buf[head] & 0x80) {
					this.decode(buf.readUInt32BE(head + 4), buf.readUInt32BE(head + 8));
					buf = buf.subarray(head + 12);
				} else {
					const end = head + 12 + buf.readUInt32BE(head + 8);
					if (buf.length < end) return;
					this.decoder.stdin.write(buf.subarray(head + 12, end));
					if (!(buf[head] & 0x40)) this.decoder.stdin.write(FLUSH); // not after the configuration, which belongs to the next packet
					buf = buf.subarray(end);
				}
				head = 0;
			}
		};
		this.video.on("data", take);
		this.video.resume();
	}

	// a new decoder for every size: the picture changes it when the phone is turned
	decode(width, height) {
		if (this.decoder) this.decoder.kill("SIGKILL");
		const p = this.decoder = spawn("ffmpeg", ["-v", "error", "-threads", "1", "-flags", "low_delay", "-probesize", "4096", "-analyzeduration", "0", "-fpsprobesize", "0", "-f", "h264", "-i", "-",
			"-threads", "1", "-c:v", "mjpeg", "-q:v", "7", "-fps_mode", "passthrough", "-flush_packets", "1", "-f", "image2pipe", "-"], { stdio: ["pipe", "pipe", "inherit"] });
		p.stdin.on("error", () => {});
		let buf = Buffer.alloc(0);
		p.stdout.on("data", (d) => {
			buf = Buffer.concat([buf, d]);
			for (let end; (end = buf.indexOf("ffd9", 0, "hex")) >= 0; buf = buf.subarray(end + 2)) {
				if (p === this.decoder) Object.assign(this, { jpeg: Buffer.from(buf.subarray(0, end + 2)), width, height, since: Date.now() });
			}
		});
	}

	// the phone sends a picture only when something changes: while the stream is up, the last one is what the screen shows now
	latestFrame() { return this.alive && this.jpeg ? { jpeg: this.jpeg, width: this.width, height: this.height, at: Date.now(), since: this.since } : null; }

	send(size, fill) {
		const b = Buffer.alloc(size);
		fill(b);
		if (!this.alive) throw new Error("the connection to the phone is lost");
		this.control.write(b);
	}

	touch(action, { x, y }) {
		this.send(32, (b) => {
			b[0] = 2; b[1] = action; // 0 down, 1 up, 2 move
			b.writeBigInt64BE(-2n, 2); // a finger
			b.writeInt32BE(x, 10); b.writeInt32BE(y, 14); b.writeUInt16BE(this.width, 18); b.writeUInt16BE(this.height, 20);
			b.writeUInt16BE(action === 1 ? 0 : 0xffff, 22); // pressure
		});
	}

	async tap(x, y) {
		this.touch(0, { x, y });
		await sleep(50);
		this.touch(1, { x, y });
	}

	// the finger rests before it is lifted: otherwise a list runs on by itself. 0.1 s was not enough on a Xiaomi phone
	async swipe(from, to, ms) {
		const n = Math.ceil(ms / 15);
		this.touch(0, from);
		for (let i = 1; i <= n; i++) {
			await sleep(ms / n);
			this.touch(2, { x: Math.round(from.x + ((to.x - from.x) * i) / n), y: Math.round(from.y + ((to.y - from.y) * i) / n) });
		}
		await sleep(300);
		this.touch(1, to);
	}

	// anything but plain ASCII goes through the phone's clipboard, there is no key for it
	async type(text) {
		const t = Buffer.from(text);
		if (/^[\x20-\x7e]*$/.test(text)) return this.send(5 + t.length, (b) => { b[0] = 1; b.writeUInt32BE(t.length, 1); t.copy(b, 5); });
		return this.send(14 + t.length, (b) => { b[0] = 9; b[9] = 1; b.writeUInt32BE(t.length, 10); t.copy(b, 14); });
	}

	async key(name) {
		for (const action of [0, 1]) this.send(14, (b) => { b[1] = action; b.writeInt32BE(KEYS[name], 2); });
	}

	// from the pictures, 10 a second -> function that ends the recording and resolves when the file is complete
	record(file) {
		const p = spawn("ffmpeg", ["-v", "error", "-y", "-f", "image2pipe", "-c:v", "mjpeg", "-framerate", "10", "-i", "-", "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
			"-c:v", "libx264", "-preset", "ultrafast", "-crf", "28", "-pix_fmt", "yuv420p", "-movflags", "+faststart", file], { stdio: ["pipe", "ignore", "inherit"] });
		p.stdin.on("error", () => {});
		const ended = new Promise((r) => { p.on("close", r); });
		const timer = setInterval(() => { if (this.jpeg) p.stdin.write(this.jpeg); }, 100);
		return () => { clearInterval(timer); p.stdin.end(); return ended; };
	}

	// closing the connections ends scrcpy on the phone
	async stop() {
		if (this.volume) await this.restoreVolume().catch((e) => console.error(`volume not put back: ${e.message}`)); // the model may have pressed the keys
		this.alive = false;
		for (const s of [this.video, this.control]) if (s) s.destroy();
		if (this.server) {
			await Promise.race([this.ended, sleep(5000)]);
			this.server.kill();
		}
		if (this.decoder) this.decoder.kill("SIGKILL");
		if (this.port) await this.adb("forward", "--remove", `tcp:${this.port}`).catch(() => {});
		await execFile("adb", ["disconnect", this.address], { timeout: 10000 }).catch(() => {});
		Object.assign(this, { video: null, control: null, server: null, decoder: null, port: null, volume: null });
	}
}

module.exports = { Device };
