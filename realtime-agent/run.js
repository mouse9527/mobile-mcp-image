#!/usr/bin/env node
// Starts one run. See README.md. Exit code: 0 done, 2 gave up, 3 refused by a rule, 4 stopped, 5 error, 6 phone busy,
// 7 the phone could not be confirmed as released, 64 wrong usage.
"use strict";
const path = require("node:path");
const { load, UsageError, USAGE } = require("./lib/config.js");
const { Agent } = require("./lib/agent.js");

const CODES = { done: 0, gave_up: 2, blocked: 3, stopped: 4, error: 5, busy: 6 };
const log = (o) => process.stderr.write(JSON.stringify({ t: new Date().toISOString(), src: "realtime-agent", ...o }) + "\n");

async function main() {
	let cfg;
	try { cfg = load(process.argv.slice(2), process.env); } catch (e) {
		if (!(e instanceof UsageError)) throw e;
		process.stderr.write(`${e.message}\n${USAGE}\n`);
		return 64;
	}
	const agent = new Agent(cfg, { log });
	for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(s, () => agent.stop.trigger("manual", s));
	log({ event: "start", app: cfg.app.pkg, allow_cart: cfg.allowCart, max_steps: cfg.maxSteps, max_ms: cfg.maxMs, max_cny: cfg.maxCny, out: cfg.out, stop_file: cfg.stopFile });
	const s = await agent.run();
	// the answer and the cart are in the files only: stdout / stderr may be collected by the platform
	log({ event: "end", status: s.status, rule: s.rule, released: s.released, steps: s.steps, cost_cny: s.cost_cny, ledger_cny: s.ledger_cny,
		cart_items: s.cart.length, summary: path.join(cfg.out, "summary.json") });
	return s.released ? CODES[s.status] : 7;
}

main().then((code) => process.exit(code), (e) => { log({ event: "crash", message: String(e.message).slice(0, 200) }); process.exit(5); });
