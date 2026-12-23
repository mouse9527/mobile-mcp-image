// Ending a run. Halt = why it ended; StopControl = the triggers that can end it from outside the loop at any moment
// (signal, stop file, time) plus the ones the loop reports (steps, cost). race() lets every wait end at once.
"use strict";
const fs = require("node:fs");

// status: done | gave_up | blocked | stopped | busy | error
class Halt extends Error {
	constructor(status, rule, detail = "") {
		super(`${status}: ${rule}`);
		Object.assign(this, { status, rule, detail });
	}
}

class StopControl {
	constructor({ maxMs, stopFile, pollMs }) {
		Object.assign(this, { maxMs, stopFile, pollMs, halt: null, waiters: new Set(), timers: [] });
	}

	start() {
		this.timers = [
			setTimeout(() => this.trigger("time", "到时长上限"), this.maxMs),
			setInterval(() => { if (fs.existsSync(this.stopFile)) this.trigger("manual", "停止文件"); }, this.pollMs),
		];
	}

	trigger(rule, detail) {
		if (this.halt) return; // the first reason stays
		this.halt = new Halt("stopped", rule, detail);
		for (const w of [...this.waiters]) w(this.halt);
	}

	check() { if (this.halt) throw this.halt; }

	// the promise itself goes on (a tap cannot be recalled); only the waiting for it ends
	race(promise) {
		return new Promise((resolve, reject) => {
			const w = (h) => reject(h);
			this.waiters.add(w);
			promise.then(resolve, reject).finally(() => this.waiters.delete(w));
			if (this.halt) reject(this.halt);
		});
	}

	sleep(ms) {
		let t;
		return this.race(new Promise((r) => { t = setTimeout(r, ms); })).finally(() => clearTimeout(t));
	}

	dispose() { for (const t of this.timers) clearTimeout(t); }
}

module.exports = { Halt, StopControl };
