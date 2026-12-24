// Ending a task. Halt = why it ended. StopControl = the stop from outside and the time limit; race() lets every wait end at once.
"use strict";

// status: done | gave_up | stopped | error
class Halt extends Error {
	constructor(status, reason) {
		super(`${status}: ${reason}`);
		Object.assign(this, { status, reason });
	}
}

class StopControl {
	constructor(maxMs) {
		Object.assign(this, { halt: null, waiters: new Set() });
		this.timer = setTimeout(() => this.trigger("time limit"), maxMs);
	}

	trigger(reason) {
		if (this.halt) return; // the first reason stays
		this.halt = new Halt("stopped", reason);
		for (const w of [...this.waiters]) w(this.halt);
	}

	check() { if (this.halt) throw this.halt; }

	race(promise) {
		return new Promise((resolve, reject) => {
			this.waiters.add(reject);
			promise.then(resolve, reject).finally(() => this.waiters.delete(reject));
			if (this.halt) reject(this.halt);
		});
	}

	sleep(ms) {
		let t;
		return this.race(new Promise((r) => { t = setTimeout(r, Math.max(0, ms)); })).finally(() => clearTimeout(t));
	}

	dispose() { clearTimeout(this.timer); }
}

module.exports = { Halt, StopControl };
