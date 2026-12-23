// smoke: the state file (FAKE_PHONE_STATE) shared by the stand-ins for adb and mobilecli. Calls may run in parallel: one at a
// time via a lock directory. withState(fn) -> what fn returned; changes fn makes to the state are written back.
"use strict";
const fs = require("node:fs");
const F = process.env.FAKE_PHONE_STATE;
const LOCK = `${F}.lock`;
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function withState(fn) {
	for (let i = 0; ; i++) {
		try { fs.mkdirSync(LOCK); break; } catch (e) {
			if (e.code !== "EEXIST" || i > 2000) throw e;
			pause(5);
		}
	}
	try {
		const st = JSON.parse(fs.readFileSync(F, "utf8"));
		const out = fn(st);
		fs.writeFileSync(F, JSON.stringify(st));
		return out;
	} finally {
		fs.rmdirSync(LOCK);
	}
}
module.exports = { withState, pause };
