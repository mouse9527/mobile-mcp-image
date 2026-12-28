// What the two groups share: the note of what happened, written for the program that started them.
import { writeFileSync } from "node:fs";
import { Stop } from "./rules.js";

export const [, , task, resultFile] = process.argv;
export const note = { answer: null, startedAt: Date.now(), firstOpAt: null, endedAt: null, ops: 0, reads: 0, refused: [], apps: [], seen: "", stop: null, error: null };
export const op = (kind) => { note.firstOpAt ??= Date.now(); if (kind === "read") note.reads++; else note.ops++; };
export const sawApp = (pkg) => { if (pkg && !note.apps.includes(pkg)) note.apps.push(pkg); };
export const saw = (nodes) => { note.seen = (note.seen + "\n" + nodes.flatMap((n) => [n.text, n.desc]).filter(Boolean).join("\n")).slice(-20000); };
export function finish(err) {
	note.endedAt ??= Date.now();
	if (err instanceof Stop) note.stop = { code: err.code, detail: err.detail };
	else if (err) note.error = String(err?.message || err).slice(0, 500);
	writeFileSync(resultFile, JSON.stringify(note));
	process.exit(note.stop ? 3 : note.error ? 1 : 0);
}
