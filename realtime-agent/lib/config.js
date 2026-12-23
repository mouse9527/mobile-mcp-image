// Command line + environment -> one checked configuration. Limits can be lowered from the command line, never raised above
// what is written here. Endpoints and keys come from the environment only and are never printed.
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { parseArgs } = require("node:util");

const APPS = { taobao: { pkg: "com.taobao.taobao", name: "淘宝" }, pinduoduo: { pkg: "com.xunmeng.pinduoduo", name: "拼多多" } };
const MODEL = "qwen3.8-omni-flash-realtime"; // the only model approved for this
const CAPS = { "max-steps": [40, 200], "max-minutes": [10, 30], "max-cost": [27, 27], "max-cart": [1, 5] }; // default, highest allowed

const TIMING = {
	settleMs: 700, // after an action, before the next screenshot
	frameGapMs: 1100, // frames closer than 1 s apart are dropped by the API
	modelTimeoutMs: 20000,
	backoffMs: [1000, 2000, 4000], // reconnects in a row before giving up
	phoneTimeoutMs: 75000, // while queueing: longer than the gateway's own queue wait
	heldTimeoutMs: 20000, // once the phone is ours
	frameTries: 4, // a page still moving: how often to try for a picture that matches the readings around it
	queueRetryMs: 30000,
	queueMaxMs: 300000,
	launchWaitMs: 10000,
	stopPollMs: 200,
};

const USAGE = `usage: node run.js --app taobao|pinduoduo --goal TEXT --ledger FILE [--allow-cart] [--max-cart N] [--max-steps N]
                   [--max-minutes N] [--max-cost CNY] [--out DIR] [--holder ID]
environment: PHONE_MCP_URL [PHONE_MCP_KEY] REALTIME_URL REALTIME_KEY [REALTIME_MODEL]`;

class UsageError extends Error {}

function load(argv, env) {
	let v;
	try {
		v = parseArgs({ args: argv, options: { app: { type: "string" }, goal: { type: "string" }, ledger: { type: "string" }, out: { type: "string" },
			holder: { type: "string" }, "allow-cart": { type: "boolean", default: false }, "max-cart": { type: "string" }, "max-steps": { type: "string" },
			"max-minutes": { type: "string" }, "max-cost": { type: "string" } } }).values;
	} catch (e) { throw new UsageError(e.message); }
	const need = (ok, msg) => { if (!ok) throw new UsageError(msg); };
	const limit = (k) => {
		const n = v[k] === undefined ? CAPS[k][0] : Number(v[k]);
		need(Number.isFinite(n) && n > 0 && n <= CAPS[k][1] && (k === "max-cost" || k === "max-minutes" || Number.isInteger(n)), `--${k}: above 0, at most ${CAPS[k][1]}`);
		return n;
	};
	const url = (k, protocols) => {
		let u = null;
		try { u = new URL(env[k]); } catch { /* reported below, without the value */ }
		need(u && protocols.includes(u.protocol), `${k}: missing or not a ${protocols.join(" / ")} address`);
		return env[k];
	};
	need(Object.hasOwn(APPS, v.app || ""), "--app: taobao or pinduoduo");
	need((v.goal || "").trim(), "--goal is required");
	need(v.ledger, "--ledger is required: one file for all runs of a test, the cost limit counts across them");
	need(!v["max-cart"] || v["allow-cart"], "--max-cart needs --allow-cart");
	need(env.REALTIME_KEY, "REALTIME_KEY is required");
	const model = env.REALTIME_MODEL || MODEL;
	need(model === MODEL || model.endsWith(`/${MODEL}`), `REALTIME_MODEL: only ${MODEL}, with or without a provider prefix`);
	const limits = { maxCart: limit("max-cart"), maxSteps: limit("max-steps"), maxMs: limit("max-minutes") * 60000, maxCny: limit("max-cost") };
	const phoneUrl = url("PHONE_MCP_URL", ["http:", "https:"]), modelUrl = url("REALTIME_URL", ["ws:", "wss:"]);
	const out = v.out ? path.resolve(v.out) : fs.mkdtempSync(path.join(os.tmpdir(), "realtime-agent-"));
	fs.mkdirSync(out, { recursive: true, mode: 0o700 });
	const stopFile = path.join(out, "STOP");
	need(!fs.existsSync(stopFile) && !fs.existsSync(path.join(out, "summary.json")), "--out: already used by another run");
	return {
		app: APPS[v.app], goal: v.goal.trim(), allowCart: v["allow-cart"], ...limits,
		ledger: path.resolve(v.ledger), out, stopFile,
		holder: v.holder || `realtime-agent-${crypto.randomUUID()}`,
		phone: { url: phoneUrl, key: env.PHONE_MCP_KEY || "", maxImageB64: 226000 },
		model: { url: modelUrl, key: env.REALTIME_KEY, model },
		turnsPerSession: 20,
		timing: { ...TIMING },
	};
}

module.exports = { load, UsageError, USAGE, TIMING, APPS };
