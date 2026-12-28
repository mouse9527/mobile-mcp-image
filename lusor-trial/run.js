// The trial: three questions, three rounds, both groups in turn, on one phone. Any stop rule ends all of it and lets go of the phone.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { load, HOME_PKGS, OUT } from "./lib/config.js";
import { adb, cleanup, connected, front, home, prepare, sleep, truth, uptimeHours } from "./lib/phone.js";
import { startProxy } from "./lib/proxy.js";
import { checkFront, judge, Stop, TASKS } from "./lib/rules.js";

const cfg = load();
const STOP = join(OUT, "STOP"), RELEASED = join(OUT, "RELEASED");
for (const f of [STOP, RELEASED]) rmSync(f, { force: true });
const say = (o) => console.log(typeof o === "string" ? o : JSON.stringify(o));
const time = () => new Date().toLocaleString("sv-SE", { timeZone: "Asia/Shanghai" });

let stopped = null, child = null, gateway = null, wake = () => {};
const results = [];
const kill = (p) => { if (p?.pid && p.exitCode === null) try { process.kill(-p.pid, "SIGKILL"); } catch { /* gone */ } };
function stop(code, detail) {
	if (stopped) return;
	stopped = { code, detail };
	kill(child);
	wake();
}
const proxy = await startProxy(cfg, (why) => stop("budget", why));
for (const s of ["SIGTERM", "SIGINT"]) process.on(s, () => stop("told_to_stop", s));
const asked = setInterval(() => { if (existsSync(STOP)) stop("told_to_stop", "停止命令"); }, 200);
const check = () => { if (stopped) throw new Stop(stopped.code, stopped.detail); };

// nothing secret in the environment of the phone service or of a group
const plain = Object.fromEntries(["PATH", "TZ", "OUT", "ADB", "PHONE_HOST", "PHONE_PORT", "HOME_PKGS", "KEEP_TEXT", "LUSOR_DIR", "ANDROID_ADB_SERVER_PORT", "FAKE_PHONE"]
	.filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
const HOME = process.env.HOME || "/tmp/home";

async function startGateway() {
	if (cfg.gatewayUrl) return cfg.gatewayUrl;
	const url = "http://127.0.0.1:8931/mcp";
	gateway = spawn("/nodejs/bin/node", ["/app/entrypoint.js"], { detached: true, stdio: ["ignore", "ignore", "pipe"], env: { ...plain, HOME, NODE_ENV: "production",
		MOBILEMCP_AUTH_DISABLED: "1", MOBILEMCP_DISABLE_TELEMETRY: "1", MCP_LISTEN: "127.0.0.1:8931", ADB_KEY_DIR: process.env.ADB_KEY_DIR || "",
		PHONE_ADDR: process.env.PHONE_HOST, PHONE_ADB_PORTS: process.env.PHONE_PORT || "5555", PHONE_LEASE: "1", PHONE_WAKE: "1", ELEMENTS_TRIM: "1",
		// as in daily use, but its helper on the phone lets go sooner: Lusor cannot read the screen while it is there
		MOBILECLI_DEVICE_SERVER_IDLE_TIMEOUT: "20s" } });
	gateway.stderr.on("data", (d) => { if (process.env.KEEP_TEXT === "1") process.stderr.write(d); });
	for (let i = 0; i < 60; i++) {
		check();
		try { await fetch(url, { signal: AbortSignal.timeout(1000) }); if (await connected()) return url; } catch { /* not up yet */ }
		await sleep(1000);
	}
	throw new Stop("phone_gone", "手机服务没起来，或 adb 连不上手机");
}

async function one(group, task, round, gatewayUrl) {
	const name = `${group}-${task}-${round}`, file = join(OUT, `${name}.json`);
	await prepare({ waitS: results.length ? 60 : cfg.busyS, first: !results.length });
	check();
	const want = { ...(await truth()), storageGb: cfg.storageGb };
	const money = proxy.begin(name), t0 = Date.now();
	child = spawn(process.execPath, [join(import.meta.dir, group === "A" ? "group-a.ts" : "group-b.js"), task, file], { detached: true, stdio: ["ignore", "ignore", "pipe"],
		cwd: OUT, env: { ...plain, HOME: join(OUT, "home"), MODEL: cfg.model, PROXY_URL: proxy.url, GATEWAY_URL: gatewayUrl, PI_OFFLINE: "1", DO_NOT_TRACK: "1", LUSOR_NO_STAR_NUDGE: "1" } });
	let err = "", done = false;
	child.stderr.on("data", (d) => { err = (err + d).slice(-4000); });
	const over = setTimeout(() => stop("too_long", `${name} 超过 ${cfg.limitS} 秒`), cfg.limitS * 1000);
	const apps = new Set();
	// looks at the app in front by itself, whatever the group does
	const watch = (async () => {
		while (!done) {
			const pkg = await front();
			if (done) break;
			if (pkg) apps.add(pkg);
			try { checkFront(pkg, HOME_PKGS); } catch (e) { stop(e.code, e.detail); }
			await sleep(700);
		}
	})();
	await new Promise((r) => { wake = r; child.on("exit", r); if (stopped) r(); });
	done = true;
	clearTimeout(over);
	kill(child);
	child = null;
	await watch;
	let n = { ops: 0, reads: 0, refused: [], apps: [], error: "stopped" };
	try { n = JSON.parse(readFileSync(file, "utf8")); } catch { /* ended before its first operation */ }
	if (!n.endedAt) n.error = stopped ? "stopped" : `ended without a result: ${err.slice(-300)}`;
	if (process.env.KEEP_TEXT === "1") writeFileSync(join(OUT, `${name}.log`), err);
	want.uptimeHours.push(await uptimeHours());
	const v = n.answer ? judge(task, n.answer, want, n.seen) : { ok: false, expected: null };
	const s = (a, b) => (a && b ? Math.round((b - a) / 100) / 10 : null);
	const r = { group, task, round, answer: n.answer ?? null, ok: v.ok, expected: v.expected, seconds: s(n.firstOpAt, n.endedAt), secondsWithFirstThought: s(n.startedAt, n.endedAt),
		modelCalls: money.calls, modelSeconds: Math.round(money.modelMs / 100) / 10, actions: n.ops, reads: n.reads, refused: n.refused, cny: Math.round(money.cny * 1e4) / 1e4,
		tokensIn: money.tokensIn, tokensOut: money.tokensOut, apps: [...new Set([...apps, ...n.apps])], error: n.error, stop: n.stop ?? stopped, wallSeconds: s(t0, Date.now()) };
	results.push(r);
	say(r);
	if (n.stop) stop(n.stop.code, n.stop.detail);
	check();
}

function table() {
	const mid = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };
	const good = (r) => (r.ok === true ? "对" : r.ok === null ? "待人工核对" : "错");
	say("\n| 组 | 事项 | 遍 | 答案 | 对不对 | 用时（秒） | 问模型 | 操作 / 读界面 | 费用（元） | 进过的 App |\n|---|---|---|---|---|---|---|---|---|---|");
	for (const r of results) say(`| ${r.group === "A" ? "甲 Lusor" : "乙 现有工具"} | ${TASKS[r.task].name} | ${r.round} | ${(r.answer ?? r.error ?? r.stop?.detail ?? "").replace(/[|\n]/g, " ").slice(0, 60)} | ${good(r)} | ${r.seconds ?? "-"} | ${r.modelCalls} | ${r.actions} / ${r.reads} | ${r.cny} | ${r.apps.join(" ")} |`);
	say("\n| 事项 | 甲中位（秒） | 乙中位（秒） | 甲要低于（秒） |\n|---|---|---|---|");
	const m = {};
	for (const t of cfg.tasks) {
		const of = (g) => mid(results.filter((r) => r.group === g && r.task === t && r.seconds !== null).map((r) => r.seconds));
		m[t] = of("A");
		say(`| ${TASKS[t].name} | ${of("A") ?? "-"} | ${of("B") ?? "-"} | ${TASKS[t].limit} |`);
	}
	const a = results.filter((r) => r.group === "A");
	const fast = a.length === 9 && cfg.tasks.length === 3 && cfg.tasks.every((t) => m[t] !== null && m[t] < TASKS[t].limit);
	const verdict = a.some((r) => r.ok === false) || !fast ? "没达到" : a.some((r) => r.ok === null) ? "速度达到，存储的数字还要人工和手机核对" : "达到";
	say(`\n事先定的标准（甲 9 遍全对，三项中位都低于上限）：${verdict}`);
}

let clean = null, why = null;
try {
	say(`${time()} 开始：模型 ${cfg.model}，上限 ¥${cfg.cap}（已花 ¥${cfg.spent}），单遍 ${cfg.limitS} 秒`);
	const url = await startGateway();
	// one question after the other: the last one, on a page that changes every second, is the likeliest to hit a stop rule
	for (const task of cfg.tasks) for (let round = 1; round <= cfg.rounds; round++) {
		// who goes first changes every round
		for (const g of round % 2 ? cfg.groups : [...cfg.groups].reverse()) await one(g, task, round, url);
	}
} catch (e) {
	why = e instanceof Stop ? { code: e.code, detail: e.detail } : { code: "error", detail: String(e?.stack || e).slice(0, 600) };
} finally {
	kill(child);
	kill(gateway);
	clearInterval(asked);
	// let go of the phone, whatever happened: home screen, our files gone, adb closed
	const last = await front().catch(() => "");
	if (await connected().catch(() => false)) {
		if (last !== "" && !HOME_PKGS.includes(last)) await home();
		clean = await cleanup();
	}
	await adb(["disconnect"], 5000);
	await adb(["kill-server"], 5000);
	writeFileSync(join(OUT, "results.json"), JSON.stringify({ results, why, clean, cny: proxy.state.total }, null, 1));
	writeFileSync(RELEASED, time());
	table();
	say(`\n${time()} 手机已放开。${why ? `提前停止：${why.detail}（${why.code}）` : "全部跑完"}。停下时前台：${last || "不知道"}。模型费合计 ¥${proxy.state.total.toFixed(3)}。手机上的辅助文件：${clean ? (clean.left.length ? `还剩 ${clean.left.join(" ")}` : `没有遗留（清掉 ${clean.removed.length} 个）`) : "没能检查，请用 cleanup.js"}`);
	process.exit(why ? 3 : 0);
}
