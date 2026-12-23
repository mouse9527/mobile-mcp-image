// Money spent, counted from the tokens the realtime API reports, in a ledger file shared by all runs of a test.
// Every request is written down at a high estimate BEFORE it is sent and corrected when its usage arrives; a request that
// was cut off, or a run that was killed, therefore stays in the total at the estimate.
"use strict";
const fs = require("node:fs");
const crypto = require("node:crypto");

// CNY per million tokens: text / image in, audio in, text out, audio out
const PRICE = { ti: 1.5, ai: 6, to: 4.5, ao: 12 };

function costOf(usage) {
	const n = (v) => (Number.isFinite(v) && v >= 0 ? v : 0);
	if (!usage || !Number.isFinite(usage.input_tokens) || !Number.isFinite(usage.output_tokens)) return null;
	const ai = Math.min(n((usage.input_tokens_details || {}).audio_tokens), usage.input_tokens);
	const ao = Math.min(n((usage.output_tokens_details || {}).audio_tokens), usage.output_tokens);
	return ((usage.input_tokens - ai) * PRICE.ti + ai * PRICE.ai + (usage.output_tokens - ao) * PRICE.to + ao * PRICE.ao) / 1e6;
}

class Budget {
	constructor({ file, maxCny }) {
		Object.assign(this, { file, maxCny, mine: new Set() });
		fs.appendFileSync(file, "", { mode: 0o600 }); // an unwritable ledger must fail here, not after money was spent
		this.total(); // so must an unreadable one
	}

	// id -> cny, last line wins
	entries() {
		const m = new Map();
		for (const l of fs.readFileSync(this.file, "utf8").split("\n").filter(Boolean)) {
			const { id, cny } = JSON.parse(l);
			if (!id || !Number.isFinite(cny) || cny < 0) throw new Error("ledger: bad line");
			m.set(id, cny);
		}
		return m;
	}

	total() { let s = 0; for (const v of this.entries().values()) s += v; return s; }
	run() { let s = 0; for (const [k, v] of this.entries()) if (this.mine.has(k)) s += v; return s; }
	reached() { return this.total() >= this.maxCny; }

	write(id, cny, extra) {
		fs.appendFileSync(this.file, JSON.stringify({ t: new Date().toISOString(), id, cny, ...extra }) + "\n");
	}

	// all tokens at the audio price: above any real request of that size
	reserve(expectedInputTokens) {
		const id = crypto.randomUUID();
		this.mine.add(id);
		this.write(id, ((expectedInputTokens + 3000) * PRICE.ai) / 1e6, { estimate: true });
		return id;
	}

	settle(id, usage) {
		const cny = costOf(usage);
		if (cny !== null) this.write(id, cny, { in: usage.input_tokens, out: usage.output_tokens });
		return cny;
	}
}

module.exports = { Budget, costOf };
