// Between both groups and the model service, on localhost: adds the key, fixes the model and its settings, counts, and holds the limit.
import http from "node:http";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { OUT } from "./config.js";

export function startProxy(cfg, onLimit) {
	const state = { total: cfg.spent, run: null, reserved: 0, dearest: 0 };
	const begin = (name) => (state.run = { name, calls: 0, failed: 0, tokensIn: 0, tokensOut: 0, cny: 0, modelMs: 0 });
	const price = (i, o) => (i * cfg.priceIn + o * cfg.priceOut) / 1e6;

	const server = http.createServer(async (req, res) => {
		const fail = (code, msg) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { message: msg, type: "trial" } })); };
		const run = state.run;
		if (req.method !== "POST" || !/\/chat\/completions$/.test(req.url) || !run) return fail(404, "only chat completions during a run");
		const parts = [];
		for await (const c of req) parts.push(c);
		let body;
		try { body = JSON.parse(Buffer.concat(parts).toString("utf8")); } catch { return fail(400, "not JSON"); }
		// the same model with the same settings for both groups
		for (const k of ["reasoning_effort", "enable_thinking", "thinking", "store", "temperature", "top_p", "max_completion_tokens"]) delete body[k];
		body = { ...body, ...cfg.extra, model: cfg.model, max_tokens: Math.min(body.max_tokens || 4096, 4096) };
		if (body.stream) body.stream_options = { include_usage: true };
		if (JSON.stringify(body.messages).includes('"image_url"')) return fail(400, "no pictures in this trial");
		const sent = Buffer.from(JSON.stringify(body), "utf8");
		// more than it can cost: at most one token for two bytes, and the longest answer; never less than the dearest one so far
		const most = Math.max(price(sent.length / 2, body.max_tokens), state.dearest);
		if (state.total + state.reserved + most > cfg.cap) {
			onLimit(`模型费已到 ¥${state.total.toFixed(3)}，再问一次可能超过 ¥${cfg.cap}`);
			return fail(402, "spending limit");
		}
		state.reserved += most;
		run.calls++;
		if (process.env.KEEP_TEXT === "1") appendFileSync(join(OUT, "requests.jsonl"), JSON.stringify({ run: run.name, body }) + "\n");
		const t0 = Date.now();
		let usage = null, ok = false, got = 0;
		const abort = new AbortController();
		res.on("close", () => { if (!res.writableEnded) abort.abort(); });
		try {
			const up = await fetch(`${cfg.llm}/chat/completions`, { method: "POST", body: sent, signal: AbortSignal.any([abort.signal, AbortSignal.timeout(120000)]),
				headers: { "content-type": "application/json", authorization: `Bearer ${cfg.key}` } });
			ok = up.ok;
			res.writeHead(up.status, { "content-type": up.headers.get("content-type") || "application/json" });
			const text = new TextDecoder();
			let rest = "";
			for await (const chunk of up.body) {
				res.write(chunk);
				got += chunk.length;
				rest += text.decode(chunk, { stream: true });
				if (!body.stream) continue;
				const lines = rest.split("\n");
				rest = lines.pop();
				for (const l of lines) if (l.startsWith("data: {")) try { usage = JSON.parse(l.slice(6)).usage || usage; } catch { /* not ours to judge */ }
			}
			if (!body.stream) try { usage = JSON.parse(rest).usage; } catch { /* no usage: charged as the most it can cost */ }
			res.end();
		} catch (e) {
			if (!res.headersSent) fail(502, `model service: ${e.name}`); else res.end();
		}
		state.reserved -= most;
		// an error without any usage costs nothing; anything else without usage is charged as the most it can cost
		const cny = usage ? price(usage.prompt_tokens || 0, usage.completion_tokens || 0) : ok || got === 0 ? most : 0;
		state.total += cny;
		state.dearest = Math.max(state.dearest, cny);
		run.cny += cny;
		run.failed += ok ? 0 : 1;
		run.tokensIn += usage?.prompt_tokens || 0;
		run.tokensOut += usage?.completion_tokens || 0;
		run.modelMs += Date.now() - t0;
	});
	return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${server.address().port}/v1`, state, begin, close: () => server.close() })));
}
