"use strict";
const fs = require("node:fs");
const { execFileSync, spawn } = require("node:child_process");
const run = (c, a, o = {}) => execFileSync(c, a.map(String), { stdio: ["pipe", "pipe", "ignore"], ...o });
const x = (...a) => { try { return run("xdotool", a).toString().trim(); } catch (e) { return "(failed)"; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
fs.mkdirSync("/work/probe", { recursive: true });
const shot = (mouse) => run("ffmpeg", ["-v", "error", "-f", "x11grab", "-draw_mouse", mouse, "-video_size", "720x1184", "-i", ":99", "-frames:v", 1, "-c:v", "mjpeg", "-q:v", 5, "-f", "image2pipe", "-"]);
const gray = (jpeg) => run("ffmpeg", ["-v", "error", "-i", "-", "-pix_fmt", "gray", "-f", "rawvideo", "-"], { input: jpeg, maxBuffer: 1e8 });
const both = () => [shot(0), shot(1)];
function count(a, b) {
	const p = gray(a), q = gray(b), n = { 16: 0, 32: 0, 48: 0 };
	let x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1;
	for (let i = 0; i < p.length; i++) {
		const d = Math.abs(p[i] - q[i]);
		for (const t of [16, 32, 48]) if (d > t) n[t]++;
		if (d > 32) { const X = i % 720, Y = (i / 720) | 0; x0 = Math.min(x0, X); x1 = Math.max(x1, X); y0 = Math.min(y0, Y); y1 = Math.max(y1, Y); }
	}
	return `${n[16]}/${n[32]}/${n[48]} box ${x1 < 0 ? "-" : [x0, y0, x1, y1]}`;
}
let last;
async function look(name, wait = 800) {
	await sleep(wait);
	const now = both();
	if (last) console.log(`${name}: no pointer ${count(last[0], now[0])} | with pointer ${count(last[1], now[1])}`);
	fs.writeFileSync(`/work/probe/${name}.jpg`, now[1]);
	last = now;
}
const wins = () => new Set(x("search", "--onlyvisible", "--name", ".").split("\n").filter(Boolean));
(async () => {
	await sleep(1000);
	await look("00-base");
	await look("01-idle");
	x("mousemove", 360, 400); await look("02-pointer-moved");
	x("mousemove", 360, 577, "click", 1); await look("03-blank-click");
	x("click", 1); await look("04-blank-click-again");
	const start = wins();
	const items = { dock1: [232, 1160], dock2: [288, 1160], dock3: [336, 1160], dock4: [384, 1160], dock5: [432, 1160], dock6: [488, 1160], home: [61, 68], filesystem: [61, 170] };
	for (const [name, [px, py]] of Object.entries(items)) {
		x("mousemove", px, py); await look(`${name}-a-hover`);
		if (name === "home" || name === "filesystem") { x("click", 1); await look(`${name}-b-click`); x("click", "--repeat", 2, "--delay", 80, 1); } else x("click", 1);
		await look(`${name}-c-0.8s`);
		await look(`${name}-d-3s`, 2200);
		const fresh = [...wins()].filter((w) => !start.has(w));
		console.log(`   ${name}: new windows: ${fresh.map((w) => `${w}=${x("getwindowname", w)}`).join(", ")}`);
		if (name === "dock5") { // text field, hopefully
			x("type", "--delay", 50, "a"); await look("type-1-latin");
			x("type", "--delay", 50, "设置"); await look("type-2-chinese");
			await look("type-3-caret-only", 600);
			await look("type-4-caret-only", 600);
		}
		x("key", "Escape"); await sleep(300);
		for (const w of [...wins()].filter((v) => !start.has(v))) x("windowclose", w);
		if (name === "dock1") x("click", 1);
		x("mousemove", 360, 600); await look(`${name}-e-closed`, 1500);
	}
	const s = spawn("xfce4-appearance-settings", [], { stdio: "ignore" });
	await look("settings-0", 2000);
	const id = x("getactivewindow"), g = x("getwindowgeometry", id);
	console.log(g);
	await look("settings-1-idle");
	s.kill();
	const e = x("getmouselocation");
	console.log(e);
	for (let i = 0; i < 9; i++) await look(`clock-${i}`, 8000);
	const t0 = performance.now(); for (let i = 0; i < 10; i++) gray(last[0]); console.log("full size decode ms", (performance.now() - t0) / 10);
	process.exit(0);
})();
