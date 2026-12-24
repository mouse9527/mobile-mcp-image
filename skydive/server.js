#!/usr/bin/env node
// The service: takes a goal over HTTP, lets the agent work on the device, one task at a time.
//   POST /tasks {"goal", "max_steps"?, "max_seconds"?} -> 201 task | 409 while another one is running
//   GET  /tasks/<id>                                   -> task: status, steps with their times, cost
//   POST /tasks/<id>/stop                              -> task, once it has ended
// There is no login: it listens on 127.0.0.1 unless HOST says otherwise.
"use strict";
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { Agent } = require("./lib/agent.js");
const { Budget } = require("./lib/budget.js");

const { env } = process;
const OUT = path.resolve(env.OUT_DIR || "out");
const MAX_STEPS = Number(env.MAX_STEPS || 40), MAX_SECONDS = Number(env.MAX_SECONDS || 300), MAX_CNY = Number(env.MAX_CNY || 5);
const model = { url: env.REALTIME_URL, key: env.REALTIME_KEY, model: env.REALTIME_MODEL || "qwen3.8-omni-flash-realtime" };
if (!model.url || !model.key || ![MAX_STEPS, MAX_SECONDS, MAX_CNY].every((n) => n > 0)) {
	console.error("needs REALTIME_URL and REALTIME_KEY; MAX_STEPS, MAX_SECONDS and MAX_CNY have to be numbers above 0");
	process.exit(64);
}

fs.mkdirSync(OUT, { recursive: true });
const budget = new Budget({ file: path.join(OUT, "ledger.jsonl"), maxCny: MAX_CNY }); // the limit counts over all tasks in OUT
const { Device } = require(`./devices/${path.basename(env.DEVICE || "x11")}.js`);
const device = new Device(); // connected only while a task runs

const tasks = new Map();
let current = null; // {task, agent, ended}

const median = (list) => list.sort((a, b) => a - b)[Math.floor(list.length / 2)];
const TIMES = ["wait_ms", "frame_ms", "compare_ms", "model_ms", "act_ms", "total_ms"];

function start({ goal, max_steps, max_seconds }) {
	const id = new Date().toISOString().replace(/\D/g, "").slice(0, 17), dir = path.join(OUT, id);
	const before = budget.total();
	const task = { id, goal, status: "running", steps: [], median: {}, cost_cny: 0 };
	const save = () => {
		const acted = task.steps.filter((s) => s.act_ms !== undefined);
		for (const k of TIMES) task.median[k] = median(acted.map((s) => s[k]));
		task.cost_cny = Number((budget.total() - before).toFixed(5));
		fs.writeFileSync(path.join(dir, "task.json"), JSON.stringify(task, null, 1) + "\n");
	};
	fs.mkdirSync(dir);
	tasks.set(id, task);
	const agent = new Agent({ device, model, budget, goal, maxSteps: Math.min(max_steps || MAX_STEPS, MAX_STEPS), maxMs: Math.min(max_seconds || MAX_SECONDS, MAX_SECONDS) * 1000,
		onStep: (rec) => { task.steps.push(rec); save(); console.log(JSON.stringify({ task: id, ...rec })); } });
	const ended = (async () => {
		let end;
		try {
			await device.start();
			const endRecording = device.record(path.join(dir, "screen.mp4"));
			end = await agent.run();
			await endRecording();
		} catch (e) {
			agent.stop.dispose();
			end = { status: "error", reason: `device: ${String(e.message).slice(0, 300)}` };
		}
		await device.stop();
		Object.assign(task, end);
		save();
		current = null;
		console.log(JSON.stringify({ task: id, ...end, median: task.median, cost_cny: task.cost_cny }));
	})();
	current = { task, agent, ended };
	return task;
}

async function body(req) {
	let s = "";
	for await (const d of req) if ((s += d).length > 1e5) throw new Error("too long");
	return JSON.parse(s);
}

async function handle(req) {
	const [, root, id, verb] = req.url.split("/");
	if (root !== "tasks") return [404];
	if (req.method === "POST" && !id) {
		const b = await body(req).catch(() => null);
		const limit = (v) => v === undefined || (Number.isInteger(v) && v > 0);
		if (!b || typeof b.goal !== "string" || !b.goal.trim() || !limit(b.max_steps) || !limit(b.max_seconds)) return [400, { error: "goal: text; max_steps, max_seconds: whole numbers above 0" }];
		return current ? [409, { error: "busy", id: current.task.id }] : [201, start(b)];
	}
	const task = tasks.get(id);
	if (!task) return [404];
	if (req.method === "GET" && !verb) return [200, task];
	if (req.method !== "POST" || verb !== "stop") return [404];
	if (current && current.task === task) {
		const { agent, ended } = current;
		agent.stop.trigger("stopped by request");
		await ended;
	}
	return [200, task];
}

const server = http.createServer(async (req, res) => {
	const [code, data = { error: "not found" }] = await handle(req).catch((e) => [500, { error: e.message }]);
	res.writeHead(code, { "content-type": "application/json" });
	res.end(JSON.stringify(data) + "\n");
});
server.listen(Number(env.PORT || 8080), env.HOST || "127.0.0.1", () => console.log(JSON.stringify({ listening: server.address().port })));

for (const s of ["SIGINT", "SIGTERM"]) process.on(s, async () => {
	if (current) { current.agent.stop.trigger(s); await current.ended; }
	process.exit(0);
});
