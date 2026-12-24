// Did the picture change? Only the pixels are compared. What moves by itself and is tiny does not count.
"use strict";
const { spawn } = require("node:child_process");

const LEVEL = 32; // of 255: less is not a different pixel
// Share of the picture. Measured at 720x1184 (this is about 100 pixels there): text cursor 18, a clock's next minute 40, a letter
// typed about 40. A mouse pointer is 130 at each place, as much as a check mark: a device should leave it out of its pictures
const SHARE = 0.00012;

// starting ffmpeg takes longer than its work: a few are always started ahead and wait for their picture
const launch = () => spawn("ffmpeg", ["-v", "quiet", "-threads", "1", "-f", "jpeg_pipe", "-i", "-", "-pix_fmt", "gray", "-f", "rawvideo", "-"], { stdio: ["pipe", "pipe", "ignore"] });
const AHEAD = 3, ready = [];

// JPEG -> one byte of brightness per pixel
const gray = (jpeg) => new Promise((resolve, reject) => {
	const p = ready.shift() || launch();
	while (ready.length < AHEAD) ready.push(launch());
	const out = [];
	p.stdout.on("data", (d) => out.push(d));
	p.stdin.on("error", () => {}); // the exit code tells
	p.on("error", reject);
	p.on("close", (code) => (code === 0 ? resolve(Buffer.concat(out)) : reject(new Error("the picture cannot be decoded"))));
	p.stdin.end(jpeg);
});

function same(a, b, share = SHARE) {
	if (a.length !== b.length) return false;
	let n = 0;
	for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > LEVEL) n++;
	return n <= a.length * share;
}

module.exports = { gray, same };
