// Money spent, counted from the tokens the realtime API reports, in a ledger file shared by all runs of a test.
// A request is only sent if the most it can cost still fits under the limit. It is written down at that amount BEFORE it is
// sent and corrected when its usage arrives; a request that was cut off, or a run that was killed, stays at that amount.
"use strict";
const fs = require("node:fs");
const crypto = require("node:crypto");

// CNY per million tokens: text / image in, audio in, text out, audio out
const PRICE = { ti: 1.5, ai: 6, to: 4.5, ao: 12 };

// The reported numbers, or null if they are not usable: totals missing or smaller than their parts, or anything that is not a count
function counts(usage) {
	const u = usage || {}, i = u.input_tokens_details || {}, o = u.output_tokens_details || {};
	const c = { input: u.input_tokens, output: u.output_tokens, audioIn: i.audio_tokens ?? 0, audioOut: o.audio_tokens ?? 0, textOut: o.text_tokens ?? 0 };
	return Object.values(c).every((v) => Number.isSafeInteger(v) && v >= 0) && c.textOut <= c.output && c.audioIn <= c.input ? c : null;
}

// Audio in the output: what is reported as such, and whatever is not reported as text. The larger of the two, the numbers need
// not add up
const audioOut = (c) => Math.max(c.audioOut, c.output - c.textOut);

function costOf(usage) {
	const c = counts(usage);
	if (!c) return null;
	const ao = audioOut(c);
	return (Math.max(c.input - c.audioIn, 0) * PRICE.ti + c.audioIn * PRICE.ai + Math.max(c.output - ao, 0) * PRICE.to + ao * PRICE.ao) / 1e6;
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

	// -> does the bound still hold? It counts on text only, so not if there is any audio in the output or if the numbers are
	// unusable, and not if the request cost more than was booked for it. Then nothing more may be sent, and what was booked is
	// at most raised, never lowered. No usage at all (a request that was cut off): stays booked at its bound
	settle(booked, usage) {
		if (usage === undefined || usage === null) return true;
		const c = counts(usage), cny = costOf(usage);
		const ok = c !== null && audioOut(c) === 0 && cny <= booked.cny;
		this.write(booked.id, ok ? cny : Math.max(booked.cny, cny || 0), { in: usage.input_tokens, out: usage.output_tokens });
		return ok;
	}
}

module.exports = { Budget, costOf };
