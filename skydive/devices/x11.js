// An X11 screen: ffmpeg streams the pictures and records the video, xdotool carries out the actions. All that knows about X11
// is in this file and in ../desktop.sh.
"use strict";
const { spawn, execFileSync } = require("node:child_process");
const { promisify } = require("node:util");
const execFile = promisify(require("node:child_process").execFile);

const FPS = 2;
const KEYS = { enter: "Return", escape: "Escape", backspace: "BackSpace", tab: "Tab", select_all: "ctrl+a" };
const NOTCH_PX = 50; // about what one notch of the wheel scrolls
const xdotool = (...args) => execFile("xdotool", args.map(String), { timeout: 30000 });

class Device {
	constructor() {
		this.keys = Object.keys(KEYS);
		this.frame = null;
	}

	start() {
		this.frame = null;
		const [width, height] = execFileSync("xdotool", ["getdisplaygeometry"], { encoding: "utf8" }).trim().split(" ").map(Number);
		Object.assign(this, { width, height });
		// one thread and passthrough: no picture is held back in the encoder. Without the mouse pointer, see ../lib/compare.js
		this.grab = spawn("ffmpeg", ["-v", "error", "-probesize", "32", "-f", "x11grab", "-draw_mouse", "0", "-framerate", FPS, "-video_size", `${width}x${height}`, "-i", process.env.DISPLAY,
			"-threads", "1", "-c:v", "mjpeg", "-q:v", "5", "-fps_mode", "passthrough", "-flush_packets", "1", "-f", "image2pipe", "-"].map(String), { stdio: ["ignore", "pipe", "inherit"] });
		let buf = Buffer.alloc(0);
		this.grab.stdout.on("data", (d) => {
			buf = Buffer.concat([buf, d]);
			for (let end; (end = buf.indexOf("ffd9", 0, "hex")) >= 0; buf = buf.subarray(end + 2)) { // end of a JPEG
				this.frame = { jpeg: Buffer.from(buf.subarray(0, end + 2)), width, height, at: Date.now() };
			}
		});
	}

	stop() { this.grab.kill("SIGKILL"); }

	latestFrame() { return this.frame; }

	async tap(x, y) { await xdotool("mousemove", x, y, "click", 1); }

	// content follows the finger: on a desktop that is the wheel, not a drag
	async swipe(from, to, ms) {
		const dx = to.x - from.x, dy = to.y - from.y, vertical = Math.abs(dy) >= Math.abs(dx);
		const button = vertical ? (dy < 0 ? 5 : 4) : (dx < 0 ? 7 : 6);
		const n = Math.max(1, Math.round(Math.abs(vertical ? dy : dx) / NOTCH_PX));
		await xdotool("mousemove", from.x, from.y, "click", "--repeat", n, "--delay", Math.round(ms / n), button);
	}

	async type(text) { await xdotool("type", "--delay", 50, "--", text); }

	async key(name) { await xdotool("key", KEYS[name]); }

	// -> function that ends the recording and resolves when the file is complete
	record(file) {
		const p = spawn("ffmpeg", ["-v", "error", "-y", "-f", "x11grab", "-framerate", "10", "-video_size", `${this.width}x${this.height}`, "-i", process.env.DISPLAY,
			"-c:v", "libx264", "-preset", "ultrafast", "-crf", "28", "-pix_fmt", "yuv420p", "-movflags", "+faststart", file], { stdio: ["ignore", "ignore", "inherit"] });
		const ended = new Promise((r) => { p.on("close", r); p.on("error", r); });
		return () => { p.kill("SIGINT"); return ended; };
	}
}

module.exports = { Device };
