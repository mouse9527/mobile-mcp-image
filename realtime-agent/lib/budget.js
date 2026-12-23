// Money spent, counted from the tokens the realtime API reports, in a ledger file shared by all runs of a test.
// A request is only sent if the most it can cost still fits under the limit. It is written down at that amount BEFORE it is
// sent and corrected when its usage arrives; a request that was cut off, or a run that was killed, stays at that amount.
"use strict";
const fs = require("node:fs");
const crypto = require("node:crypto");

// CNY per million tokens: text / image in, audio in, text out, audio out
const PRICE = { ti: 1.5, ai: 6, to: 4.5, ao: 12 };

// output that is not reported as text counts as audio, the dearer kind
function audioOut(usage) {
	const text = (usage.output_tokens_details || {}).text_tokens;
	return usage.output_tokens - (Number.isFinite(text) && text >= 0 ? Math.min(text, usage.output_tokens) : 0);
}

function costOf(usage) {
	const n = (v) => (Number.isFinite(v) && v >= 0 ? v : 0);
	if (!usage || !Number.isFinite(usage.input_tokens) || !Number.isFinite(usage.output_tokens)) return null;
	const ai = Math.min(n((usage.input_tokens_details || {}).audio_tokens), usage.input_tokens);
	const ao = audioOut(usage);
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

	// {input, output} = the most tokens the request can use -> {id, cny}, or null when it does not fit. Input at the audio
	// price, the highest there is; output at the text price, the session is text only (lib/model.js checks that)
	reserve({ input, output }) {
		const cny = (input * PRICE.ai + output * PRICE.to) / 1e6;
		if (this.total() + cny > this.maxCny) return null;
		const id = crypto.randomUUID();
		this.mine.add(id);
		this.write(id, cny, { estimate: true });
		return { id, cny };
	}

	// -> does the bound still hold? Not if the request cost more than was booked for it, and not if there was audio in the
	// output: the bound counts on text only. Then nothing more may be sent
	settle(booked, usage) {
		const cny = costOf(usage);
		if (cny === null) return true; // stays booked at its bound
		this.write(booked.id, cny, { in: usage.input_tokens, out: usage.output_tokens });
		return cny <= booked.cny && audioOut(usage) === 0;
	}
}

module.exports = { Budget, costOf };
