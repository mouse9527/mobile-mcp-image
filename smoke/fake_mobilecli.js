#!/nodejs/bin/node
// smoke: stand-in for mobilecli 1.0.21 (MOBILECLI_PATH), used by guard.js and, in the image, by the real mobile-mcp as well.
// State in FAKE_PHONE_STATE (with fake_adb.js): roots = window trees in the shape of `dump ui --format raw`, topmost first;
// afterDump = changes made right after the next dump (somebody touches the phone); afterAct = changes an action causes;
// dumpMs = how long a dump takes; xml = the device server is unavailable (uiautomator fallback); actFails = actions fail
"use strict";
const { withState, pause } = require("./fake_state.js");
const a = process.argv.slice(2);
const print = (o) => process.stdout.write(JSON.stringify(o, null, 2) + "\n");
const ok = (data) => print({ status: "ok", data });

if (a[0] === "--version") process.stdout.write("mobilecli version 1.0.21\n");
else if (a[0] === "devices") ok({ devices: [{ id: "phone.lan:5555", name: "fake", platform: "android", type: "real", version: "16", state: "online" }] });
else if (a[0] === "dump") {
	const ms = withState((st) => { st.calls.push("cli " + a.join(" ")); return st.dumpMs || 0; });
	if (ms) pause(ms);
	ok(withState((st) => {
		const rawData = st.xml ? "<?xml version='1.0'?><hierarchy><node/></hierarchy>" : JSON.stringify({ hierarchy: st.roots || [] });
		const change = st.afterDump;
		delete st.afterDump;
		Object.assign(st, change);
		return { rawData };
	}));
} else if (a[0] === "io") {
	const failed = withState((st) => {
		st.calls.push("cli " + a.join(" "));
		if (!st.actFails) Object.assign(st, st.afterAct);
		return st.actFails;
	});
	if (failed) { print({ status: "error", error: "device went away" }); process.exitCode = 1; } else ok({ message: "ok" });
} else { print({ status: "error", error: "fake: unknown command" }); process.exitCode = 1; }
