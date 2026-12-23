// Read-only check of guard.js on a real phone before anything is deployed: one reading, no tap, no key, no waking. Appended to
// guard.js and piped into node inside a running phone container:
//   cat guard.js smoke/guard_probe.js | kubectl -n <ns> exec -i deploy/<phone> -- /nodejs/bin/node -
//
// Starts and replaces nothing. The commands `adb` and `mobilecli` start or restart their servers when these are missing or of
// another version, so neither is run: this talks to the servers that are already there (adb server on its port, mobilecli's
// DeviceServer on the phone through the existing adb forward) and stops if one is missing or not of the installed version.
// It asks the DeviceServer the same question `mobilecli dump ui --format raw --full` makes the daemon ask. mobilecli's daemon
// is only checked, not used: read_ms is therefore without the time mobilecli itself takes.
//
// Prints counts and positions only. Nothing an app can choose is printed, however harmless it looks: no texts, window titles or
// resource ids, and of classes only those of Android itself. "listed" = how many windows Android lists, "trees" = those whose
// content was read, "touch" = the windows that take touches, front to back; "page" = the tree of the focused window (null:
// phone_act would refuse everything, "why" says why). "taps" = what phone_act would answer for the middle of every clickable
// element of the page; "texts" = the same for every text, with the element that takes the tap named as receiver.
// On failure: {ok: false, step, reason}, both from fixed lists. Never an error text: it may hold screen content or addresses.
/* global cliPath, snapshot, checkTap, chain, centre */
(async () => {
	const fs = require("node:fs"), net = require("node:net"), path = require("node:path"), crypto = require("node:crypto");
	const REASONS = new Set(["unknown_build", "not_running", "not_exactly_one", "other_version", "focus_failed", "tree_failed", "tree_empty", "windows_format"]);
	let step = "installed";
	const report = (e) => { console.log(JSON.stringify({ ok: false, step, reason: REASONS.has(e && e.code) ? e.code : "failed" })); process.exit(1); };
	process.on("uncaughtException", report).on("unhandledRejection", report);
	const stop = (code) => { throw Object.assign(new Error(code), { code }); };
	const or = (promise, code) => promise.catch(() => stop(code));

	// adb's own protocol: each request is answered with OKAY, the last one's output follows until the server closes
	const adb = (...requests) => new Promise((resolve, reject) => {
		const s = net.connect({ host: "127.0.0.1", port: Number(process.env.ANDROID_ADB_SERVER_PORT || 5037) });
		let left = requests.length, buf = Buffer.alloc(0);
		const next = () => { const q = requests[requests.length - left]; s.write(Buffer.byteLength(q).toString(16).padStart(4, "0") + q); };
		s.setTimeout(10000, () => s.destroy(new Error("timeout")));
		s.on("connect", next).on("error", reject).on("close", () => (left ? reject(new Error("closed")) : resolve(buf.toString())));
		s.on("data", (c) => {
			buf = Buffer.concat([buf, c]);
			while (left && buf.length >= 4) {
				if (buf.toString("latin1", 0, 4) !== "OKAY") { s.destroy(new Error("refused")); return; }
				buf = buf.subarray(4);
				if (--left) next();
			}
		});
	});
	const host = async (q) => (await or(adb(`host:${q}`), "not_running")).slice(4); // after 4 digits of length
	const answers = (socket) => new Promise((resolve, reject) => {
		const s = net.connect(socket, () => { s.destroy(); resolve(); }).on("error", reject);
		s.setTimeout(2000, () => s.destroy(new Error("timeout")));
	});
	const ask = async (port, method, params) => {
		const r = await fetch(`http://127.0.0.1:${port}/`, { method: "POST", signal: AbortSignal.timeout(30000), headers: { "content-type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: "1", method, params }) });
		return (await r.json()).result || stop("tree_failed");
	};

	// what is installed: the version, and the code for the phone that is embedded in the binary (one .dex; its header has its size)
	const cli = cliPath();
	const { version } = JSON.parse(fs.readFileSync(path.join(path.dirname(cli), "package.json"), "utf8"));
	const bin = fs.readFileSync(cli);
	const dex = [];
	for (let i = bin.indexOf("dex\n0"); i >= 0; i = bin.indexOf("dex\n0", i + 1)) {
		const size = i + 36 <= bin.length && bin[i + 7] === 0 ? bin.readUInt32LE(i + 32) : 0;
		if (size >= 112 && i + size <= bin.length) dex.push(crypto.createHash("sha256").update(bin.subarray(i, i + size)).digest("hex"));
	}
	if (!version || dex.length !== 1) stop("unknown_build");

	step = "adb_server";
	const devices = [...(await host("devices")).matchAll(/^(\S+)\tdevice$/gm)].map((m) => m[1]);
	step = "phone";
	if (devices.length !== 1) stop("not_exactly_one");
	const [device] = devices;

	step = "mobilecli_daemon";
	const home = process.env.MOBILECLI_HOME || path.join(process.env.HOME || "", ".mobilecli");
	await or(answers(path.join(home, "daemon.sock")), "not_running");
	const pid = await or(fs.promises.readFile(path.join(home, "daemon.pid"), "utf8").then(JSON.parse), "not_running");
	if (pid.version !== version) stop("other_version");

	step = "device_server";
	const line = (await host("list-forward")).split("\n").map((l) => l.trim().split(/\s+/)).find((f) => f[0] === device && f[2] === "localabstract:mobilecli-server");
	const port = line && Number((line[1].match(/^tcp:(\d+)$/) || [])[1]);
	if (!port) stop("not_running");
	if ((await or(ask(port, "device.version"), "not_running")).dexSha256 !== dex[0]) stop("other_version");

	step = "read";
	const s = await snapshot(device, {
		shell: (d, cmd) => adb(`host:transport:${d}`, `shell:${cmd}`).then((out) => ({ ok: true, out, err: "" }), () => ({ ok: false, out: "", err: "" })),
		tree: async () => JSON.stringify(await or(ask(port, "device.dump.ui", { waitUntilIdle: 2000, full: true }), "tree_failed")) });

	step = "judge";
	const els = s.elements;
	const kind = (type) => (/^androidx?(\.[A-Za-z]+2?)+$/.test(type) ? type : "(other)");
	const trees = els.filter((e) => e.parent === null).map((root) => {
		const own = els.filter((e) => e.window === root.window);
		return { window: root.window, type: kind(root.type), rect: root.rect, elements: own.length, clickable: own.filter((e) => e.clickable).length, focused: own.filter((e) => e.focused).length };
	});
	const inWay = new Map();
	const verdicts = (list) => {
		const n = {};
		for (const e of list) {
			const { no } = checkTap(s, e, centre(e), chain(els, e).find((c) => c.clickable) && {});
			n[no ? no[0] : "ok"] = (n[no ? no[0] : "ok"] || 0) + 1;
			if (no && no[0] === "overlap") for (const o of no[2]) inWay.set(o, (inWay.get(o) || 0) + 1);
		}
		return n;
	};
	const touch = s.windows.map((w) => ({ rect: w.rect, touch: w.touch, focused: w.focused, same_app: w.same_app }));
	const shown = els.filter((e) => e.window === s.page && e.visible !== false && e.rect[2] > 0 && e.rect[3] > 0);
	const taps = verdicts(shown.filter((e) => e.clickable));
	const texts = verdicts(shown.filter((e) => e.text));
	const top = [...inWay].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([e, times]) => ({ times, type: kind(e.type), rect: e.rect, clickable: !!e.clickable, visible: e.visible !== false }));
	console.log(JSON.stringify({ ok: true, app_page: !!s.app.package, stable: s.stable, read_ms: s.read_ms, focus_ms: s.focus_ms, page: s.page, why: s.why, listed: s.listed.length, trees, touch, taps, texts, in_the_way: top }, null, 1));
})();
