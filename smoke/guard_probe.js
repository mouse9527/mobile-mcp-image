// Read-only check of guard.js on a real phone before anything is deployed: one reading, no tap, no key, no waking. Appended to
// guard.js and piped into node inside a running phone container:
//   cat guard.js smoke/guard_probe.js | kubectl -n <ns> exec -i deploy/<phone> -- /nodejs/bin/node -
//
// Starts and replaces nothing. The commands `adb` and `mobilecli` start or restart their servers when these are missing or of
// another version, so neither is run: this talks to the servers that are already there (adb server on its port, mobilecli's
// DeviceServer on the phone through the existing adb forward) and stops if one is missing or not of the installed version.
// It asks the DeviceServer the same question `mobilecli dump ui --format raw --full` makes the daemon ask. mobilecli's daemon
// is only checked, not used: read_ms is therefore without the time mobilecli itself takes.
//
// Prints counts, positions and flags only. Nothing an app can choose is printed, however harmless it looks: no texts, window
// titles, resource ids or class names. "listed" = how many windows Android lists, "trees" = those whose
// content was read, "touch" = the windows that take touches, front to back; "page" = the tree of the focused window (null:
// phone_act would refuse everything, "why" says why). "taps" = every clickable element of the page, in two numbers that must not be mixed up:
//   "landing"      only the check of the place, for the middle of the element (its receiver named)
//   "let_through"  how many phone_act could really tap: landing is ok, the page is recognised and stable, and by the same rule there
//                  is a page mark to name in expect.elements, which must not be the element itself or something in or around it.
//                  At most: whether a mark really tells this page is up to the caller
// Each by four rules for elements that overlap: "now" = what phone_act does; for comparison "before" = any counts,
// "only_at_the_point" = like now, but only what is at the point itself, "only_clickable" = only what says it is clickable.
// "page_marks" = elements with a text or description ("of"), and how many of them have nothing over their middle.
// "texts" = landing for every text. "bottom" = taps for the lowest tenth of the page, and landing for each clickable element
// there. "in_the_way" = what made "now" refuse, with what its branch holds.
// On failure: {ok: false, step, reason}, both from fixed lists. Never an error text: it may hold screen content or addresses.
// reason windows_format (Android's window lists are not understood; the screen's content is then not read at all), or a page
// that is not recognised: also "formats", which says what is different, see there.
/* global cliPath, snapshot, checkTap, checkCovered, related, chain, centre, HOLDS, count, readWindows, touchWindows, dispatcherState, stateHeadings, fullName, BOX, READ_WINDOW, INPUT_WINDOW */
(async () => {
	const fs = require("node:fs"), net = require("node:net"), path = require("node:path"), crypto = require("node:crypto");
	const REASONS = new Set(["unknown_build", "not_running", "not_exactly_one", "other_version", "focus_failed", "tree_failed", "tree_empty", "windows_format"]);
	let step = "installed", lists = null; // lists: the last answer about the windows
	const report = (e) => {
		const reason = REASONS.has(e && e.code) ? e.code : "failed";
		console.log(JSON.stringify({ ok: false, step, reason, ...(reason === "windows_format" && lists !== null ? { formats: formats(lists) } : {}) }));
		process.exit(1);
	};
	process.on("uncaughtException", report).on("unhandledRejection", report);
	const stop = (code) => { throw Object.assign(new Error(code), { code }); };
	const or = (promise, code) => promise.catch(() => stop(code));

	// adb's own protocol: each request is answered with OKAY, the last one's output follows until the server closes
	const adb = (...requests) => new Promise((resolve, reject) => {
		const s = net.connect({ host: "127.0.0.1", port: Number(process.env.ANDROID_ADB_SERVER_PORT || 5037) });
		let left = requests.length, buf = Buffer.alloc(0);
		const next = () => { const q = requests[requests.length - left]; s.write(Buffer.byteLength(q).toString(16).padStart(4, "0") + q); };
		s.setTimeout(10000, () => s.destroy(new Error("timeout")));
		s.on("connect", next).on("error", reject).on("close", () => (left ? reject(new Error("closed")) : resolve(buf.toString())));
		s.on("data", (c) => {
			buf = Buffer.concat([buf, c]);
			while (left && buf.length >= 4) {
				if (buf.toString("latin1", 0, 4) !== "OKAY") { s.destroy(new Error("refused")); return; }
				buf = buf.subarray(4);
				if (--left) next();
			}
		});
	});
	const host = async (q) => (await or(adb(`host:${q}`), "not_running")).slice(4); // after 4 digits of length
	const answers = (socket) => new Promise((resolve, reject) => {
		const s = net.connect(socket, () => { s.destroy(); resolve(); }).on("error", reject);
		s.setTimeout(2000, () => s.destroy(new Error("timeout")));
	});
	const ask = async (port, method, params) => {
		const r = await fetch(`http://127.0.0.1:${port}/`, { method: "POST", signal: AbortSignal.timeout(30000), headers: { "content-type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: "1", method, params }) });
		return (await r.json()).result || stop("tree_failed");
	};

	// ---- Which part of Android's window lists guard.js does not understand, and how it differs. Made from the text it refused,
	// nothing more is read. The rules are taken from guard.js's own expressions; both lists are looked at, whatever the other gives.
	// Printed are only words written in this file (names of fields and headings, kinds, reasons), counts and yes / no: nothing is
	// copied out of a line, and no form of its characters either, because a window title may hold line breaks and "field=value".
	// What a title can do is make one row look odd, so the format is told from all rows together: Android writes the same fields
	// into every row. "order" holds what is in every row exactly once ("?" = under a name not known here, with its kind)
	const FIELDS_KNOWN = new Set(["id", "displayId", "inputConfig", "alpha", "frame", "globalScale", "applicationInfo", "applicationInfo.name", "applicationInfo.token",
		"touchableRegion", "ownerPid", "ownerUid", "dispatchingTimeout", "hasToken", "token", "touchOcclusionMode", "packageName", "windowToken", "contentSize", "surfaceInset", "layer",
		"layoutParamsType", "layoutParamsFlags", "flags", "type", "visible", "focusable", "hasFocus", "hasWallpaper", "paused", "trustedOverlay", "inputFeatures", "portalToDisplayId",
		"windowXScale", "windowYScale", "transform", "focusTransferTarget", "taskId", "region", "bounds", "focused", "active", "pictureInPicture", "transitionTime", "parent", "children",
		"hasParent", "isAnchored", "hasChildren", "locales"]);
	const HEADINGS = /^\s*(FocusedApplications|FocusedWindows|FocusRequests|TouchStatesByDisplay|CursorStatesByDisplay|TouchStates|DragState|Displays|Display|Windows|DisplayTopologyGraph|mMaximumObscuringOpacityForTouch|Global monitors|Global Monitors|Connections|RecentQueue|PendingEvent|InboundQueue|CommandQueue|ReplacedKeys|Configuration|LatencyTracker|Input Manager Service)\b/;
	const COMPONENT = /^ActivityRecord\{\S+ u\d+ ([\w.]+)\/([\w.$]+)[ }]/;
	const KINDS = [["empty", /^$/], ["null", /^<?null>?$/], ["int", /^-?\d+$/], ["decimal", /^-?\d+\.\d+$/], ["hex", /^0x[0-9a-f]+$/i], ["milliseconds", /^\d+ms$/], ["bool", /^(true|false)$/],
		["<empty>", /^<empty>$/], ["box", new RegExp(`^${BOX}$`)], ["boxes", new RegExp(`^${BOX}(\\|${BOX})+$`)],
		["boxes, other separator", new RegExp(`^${BOX}([ ,;]*${BOX})+$`)], ["boxes with spaces", /^(\[ *-?\d+ *, *-?\d+ *\][ |,;-]*)+$/], ["boxes with decimals", /^(\[ *-?[\d.]+ *, *-?[\d.]+ *\][ |,;-]*)+$/],
		["Rect", /^Rect\(-?\d+, -?\d+ - -?\d+, -?\d+\)$/], ["Rect, other form", /^Rect[F]?\([-\d., ]*\)$/], ["SkRegion", /^SkRegion\([-\d(),]*\)$/], ["Region, other form", /^(Sk)?Region[ ({[][-\d()[\]{}.,| ]*$/],
		["numbers", /^[-\d()[\]{}.,|x ]+$/], ["constants", /^[A-Z][A-Z_]+( ?\| ?[A-Z][A-Z_]+)*$/], ["component", COMPONENT]];
	const kind = (v) => (KINDS.find(([, rx]) => rx.test(v)) || ["other"])[0];
	const fieldsOf = (line) => [...line.matchAll(/(?:^|[ ,[])([\w.]+)=/g)].map((m) => {
		const at = m.index + m[0].length - m[1].length - 1;
		return { key: m[1], at, value: line.slice(at + m[1].length + 1).match(/^.*?(?=, [\w.]+=|\r?$)/)[0] };
	});
	const times = (fields, key) => fields.filter((f) => f.key === key).length;
	const tally = (words) => words.reduce((n, w) => ({ ...n, [w]: (n[w] || 0) + 1 }), {});
	const specOf = (rx) => { // the expressions are "field=value" pieces joined by ", "
		const parts = rx.source.split(", ").slice(0, -1);
		return { parts, names: parts.map((p) => p.match(/([A-Za-z.\\]+)=/)[1].replace("\\", "")) };
	};

	// the first field a row fails at, and why; null = understood
	function stopsAt(row, { parts, names }) {
		if (!new RegExp(parts[0]).test(row)) return [names[0], "start of the row"];
		if (new RegExp(`${parts.join(", ")}, `).test(row)) return null;
		let k = parts.length, end = 0;
		for (; k > 0; k--) { // the row may also end after a field that is fine
			const m = row.match(new RegExp(`${parts.slice(0, k).join(", ")}(?:, |\\r?$)`));
			if (m) { end = m.index + m[0].length; break; }
		}
		k = Math.max(k, 1);
		const fields = fieldsOf(row), pos = (n) => (fields.find((f) => f.key === n) || { at: -1 }).at;
		if (names.some((n) => times(fields, n) > 1)) return ["unknown", "a field twice"]; // which one is the title's cannot be told
		if (k === parts.length) return [names[k - 1], "nothing after it"];
		const field = names[k], at = pos(field);
		if (at < 0) return [field, "missing"];
		if (at < pos(names[k - 1])) return [field, "order"];
		const loose = k === 1 || /\.\*\??\)?$/.test(parts[k - 1]) || /^\.\*/.test(parts[k]); // anything may stand before this one
		const between = loose ? [] : fields.filter((f) => f.at >= end && f.at < at).map((f) => f.key);
		return [field, !between.length ? "value" : between.every((n) => names.includes(n)) ? "order" : "extra field before it"];
	}
	function rowsReport(rows, others, rx) {
		const spec = specOf(rx), all = rows.map(fieldsOf), rest = others.map(fieldsOf);
		const stops = tally(rows.map((r) => stopsAt(r, spec)).filter(Boolean).map((s) => s.join(": ")));
		const fields = Object.fromEntries(spec.names.slice(1).map((n, i) => {
			const once = all.flatMap((f, r) => (times(f, n) === 1 ? [{ row: rows[r], ...f.find((x) => x.key === n) }] : []));
			const fits = new RegExp(`^${spec.parts[i + 1].replace(/^\.\*\?/, "")}(?=, |$)`);
			return [n, { rows: once.length, twice: all.filter((f) => times(f, n) > 1).length, value_ok: once.filter((f) => fits.test(f.row.slice(f.at))).length,
				kinds: tally(once.map((f) => kind(f.value))), other_lines: rest.filter((f) => times(f, n)).length }];
		}));
		// one row alone does not tell what is the format and what the title
		if (rows.length < 2) return { stops, fields, order: "unknown" };
		const common = new Set(all[0].map((f) => f.key).filter((key) => key !== "name" && key !== "title" && all.every((f) => times(f, key) === 1)));
		const orders = all.map((f) => f.filter((x) => common.has(x.key)).map((x) => x.key));
		const kinds = (key) => { const k = new Set(all.map((f) => kind(f.find((x) => x.key === key).value))); return k.size === 1 ? [...k][0] : "different kinds"; };
		return { stops, fields, order: new Set(orders.map((o) => o.join())).size > 1 ? "differs" : orders[0].map((key) => (FIELDS_KNOWN.has(key) ? key : `? (${kinds(key)})`)) };
	}
	const understood = (fn, out) => { try { fn(out); return true; } catch { return false; } };

	function accessibilityReport(out) {
		const lines = out.split("\n"), MARK = "A11yWindow[", START = `${MARK}AccessibilityWindowInfo[title=`;
		const entries = lines.filter((l) => l.includes(MARK)), from = lines.findIndex((l) => l.includes(MARK));
		const end = lines.findIndex((l) => /^(Window attributes|INPUT MANAGER)/.test(l)); // the other lists have fields of the same name
		const rows = entries.map((l) => l.slice(l.indexOf(MARK))), ok = [...out.matchAll(READ_WINDOW)];
		return { understood: understood(readWindows, out), header: /^ACCESSIBILITY MANAGER/m.test(out), entries: count(out, /A11yWindow\[/g), lines: entries.length, recognised: ok.length,
			on_default_display: ok.filter((m) => m[1] === "0").length, focused: ok.filter((m) => m[1] === "0" && m[3] === "true").length,
			start: tally(entries.map((l) => (l.startsWith(MARK) ? "ok" : /^\s+A11yWindow\[/.test(l) ? "indented" : "something before it"))),
			first_field: tally(rows.map((r) => (r.startsWith(START) ? "ok" : r.startsWith(START.slice(0, -6)) ? "not title" : "another class"))),
			...rowsReport(rows, from < 0 ? [] : lines.slice(from, end < from ? undefined : end).filter((l) => !l.includes(MARK) && !/^\s*WindowInfo\[/.test(l)), READ_WINDOW) };
	}

	// the state touchWindows looks at; if it is not clear where that ends, the lines are looked for in what there is
	function inputParts(out) {
		const state = dispatcherState(out), [, rest] = out.split(/^Input Dispatcher State(?: at time of last ANR)?:$/m);
		const text = state === null ? rest || out : state, from = text.search(/^\s*Display: -?\d+$/m);
		let section = "none";
		const lines = (from < 0 ? text : text.slice(from)).split("\n").map((line) => ({ line, section: (section = (line.match(HEADINGS) || [null, section])[1]) }));
		return { state, text, from, lines };
	}
	const NUMBERED = /^\s*\d+: name=/;
	// a heading there is only one of: how often it is there, and whether as expected
	const heading = (text, word, right) => {
		const lines = text.split("\n").filter((l) => new RegExp(`^\\s*${word}\\b`).test(l));
		return { lines: lines.length, as_expected: lines.filter((l) => right.test(l)).length };
	};
	// the entries under the only "FocusedWindows"; null = none or several such headings
	function keyEntries(text) {
		const lines = text.split("\n");
		if (heading(text, "FocusedWindows", /./).lines !== 1) return null;
		const rest = lines.slice(lines.findIndex((l) => /^\s*FocusedWindows\b/.test(l)) + 1), n = rest.findIndex((l) => HEADINGS.test(l) || !/name=/.test(l));
		return n < 0 ? rest : rest.slice(0, n);
	}
	function inputReport(out) {
		const { state, text, from, lines } = inputParts(out), list = lines.map((l) => l.line).join("\n");
		const numbered = lines.filter((l) => NUMBERED.test(l.line)), regions = lines.filter((l) => /touchableRegion=/.test(l.line));
		const used = numbered.length ? numbered : regions, recognised = [...list.matchAll(INPUT_WINDOW)].length;
		const row = (l) => { const at = l.search(/(^|[ ,])name=/); return NUMBERED.test(l) || at < 0 ? l : `0: ${l.slice(l.indexOf("name=", at))}`; };
		return { understood: understood(touchWindows, out), parts: { ok: state !== null, headings: stateHeadings(out).slice(0, 10).map((h) => h.kind) },
			display: { ok: /^\s*FocusedDisplayId: (-?\d+)$/m.test(text), ...heading(text, "FocusedDisplayId", /: -?\d+\r?$/) },
			keys: { ok: /^\s*FocusedWindows:(?: <none>)?\n((?:\s*displayId=-?\d+, name='.*'\n)*)/m.test(text), ...heading(text, "FocusedWindows", /:( <none>)?\r?$/),
				entries: tally((keyEntries(text) || []).map((l) => (/^\s*displayId=-?\d+, name='.*'\r?$/.test(l) ? "ok" : /^\s*displayId=-?\d+, name=[^']/.test(l) ? "name without quotes" : /^\s*displayId=-?\d+, name='/.test(l) ? "something after the name" : "other fields before the name"))) },
			list: { ok: from >= 0, ...heading(text, "Displays?", /Display: -?\d+\r?$/) },
			numbered: count(list, /^\s*\d+: name=/gm), with_region: count(list, /touchableRegion=/g), recognised,
			numbered_ok: recognised === count(list, /^\s*\d+: name=/gm), with_region_ok: recognised === count(list, /touchableRegion=/g),
			rows_from: numbered.length ? "numbered lines" : "lines with touchableRegion", sections: tally(used.map((l) => l.section)),
			...rowsReport(used.map((l) => row(l.line)), lines.filter((l) => !used.includes(l) && l.section === "Windows").map((l) => l.line), INPUT_WINDOW) };
	}
	// What the page's identity needs. The activity of the focused window counts only if it is certain which text is Android's: the
	// window's whole name is known from the window manager, so what follows it in its row cannot be part of a title. And the rows
	// must be the rows: numbered 0, 1, 2 ... under their heading, all with the same fields, nothing of them on lines in between.
	// Anything else is "unknown"
	function focusReport(out) {
		const { text, lines } = inputParts(out), { names } = specOf(INPUT_WINDOW);
		const wm = [...new Set([...out.matchAll(/mCurrentFocus=(.*)/g)].map((m) => m[1].trim()))];
		const w = wm.length === 1 && wm[0].match(/^Window\{(\S+) u\d+ (.*)\}$/), name = w && `${w[1]} ${w[2]}`;
		const display = heading(text, "FocusedDisplayId", /./).lines === 1 && (text.match(/^\s*FocusedDisplayId\D*(-?\d+)\s*$/m) || [])[1];
		const keys = display && (keyEntries(text) || []).filter((l) => new RegExp(`^\\s*displayId=${display}\\b`).test(l));
		const same_window = !name || !keys || keys.length !== 1 ? "unknown" : [`name=${name}`, `name='${name}'`].some((n) => keys[0].trim().endsWith(`, ${n}`));

		const list = lines.filter((l) => l.section === "Windows").map((l) => l.line), rows = list.filter((l) => NUMBERED.test(l)), fields = rows.map(fieldsOf);
		let next = 0; // each display has its own heading and starts at 0
		const certain = rows.length > 0 && list.every((l) => { if (/^\s*Windows\b/.test(l)) next = 0; return !NUMBERED.test(l) || Number(l.match(/\d+/)[0]) === next++; })
			&& !list.some((l) => !NUMBERED.test(l) && fieldsOf(l).some((f) => names.includes(f.key)))
			&& names.every((n) => fields.every((f) => times(f, n) === times(fields[0], n) && times(f, n) <= 1));
		const own = !name || !certain ? [] : rows.map((l) => l.replace(/^\s*\d+: name=/, "")).flatMap((l) => [`${name}, `, `'${name}', `].filter((n) => l.startsWith(n)).map((n) => l.slice(n.length)));
		const told = own.length === 1 ? fieldsOf(own[0]).filter((f) => f.key === "applicationInfo.name") : null;
		const owner = !told || told.length > 1 ? "unknown" : !told.length ? "missing" : ["component", "empty"].find((k) => k === kind(told[0].value)) || "other";
		const title = name && w[2].match(/^([\w.]+)\/([\w.$]+)$/), record = owner === "component" && told[0].value.match(COMPONENT);
		return { window_manager: wm.length !== 1 ? "unknown" : w ? "ok" : wm[0] === "null" ? "none" : "not understood", same_window, rows_certain: certain, rows_with_its_name: own.length,
			title_is_component: name ? !!title : "unknown", owner, same_component: title && record ? title[1] === record[1] && fullName(title[1], title[2]) === fullName(record[1], record[2]) : "unknown" };
	}
	function formats(out) {
		const part = (fn) => { try { return fn(out); } catch { return "failed"; } };
		return { crlf: out.includes("\r\n"), denied: /^\s*Permission Denial/m.test(out), accessibility: part(accessibilityReport), input: part(inputReport), focus: part(focusReport) };
	}

	// what is installed: the version, and the code for the phone that is embedded in the binary (one .dex; its header has its size)
	const cli = cliPath();
	const { version } = JSON.parse(fs.readFileSync(path.join(path.dirname(cli), "package.json"), "utf8"));
	const bin = fs.readFileSync(cli);
	const dex = [];
	for (let i = bin.indexOf("dex\n0"); i >= 0; i = bin.indexOf("dex\n0", i + 1)) {
		const size = i + 36 <= bin.length && bin[i + 7] === 0 ? bin.readUInt32LE(i + 32) : 0;
		if (size >= 112 && i + size <= bin.length) dex.push(crypto.createHash("sha256").update(bin.subarray(i, i + size)).digest("hex"));
	}
	if (!version || dex.length !== 1) stop("unknown_build");

	step = "adb_server";
	const devices = [...(await host("devices")).matchAll(/^(\S+)\tdevice$/gm)].map((m) => m[1]);
	step = "phone";
	if (devices.length !== 1) stop("not_exactly_one");
	const [device] = devices;

	step = "mobilecli_daemon";
	const home = process.env.MOBILECLI_HOME || path.join(process.env.HOME || "", ".mobilecli");
	await or(answers(path.join(home, "daemon.sock")), "not_running");
	const pid = await or(fs.promises.readFile(path.join(home, "daemon.pid"), "utf8").then(JSON.parse), "not_running");
	if (pid.version !== version) stop("other_version");

	step = "device_server";
	const line = (await host("list-forward")).split("\n").map((l) => l.trim().split(/\s+/)).find((f) => f[0] === device && f[2] === "localabstract:mobilecli-server");
	const port = line && Number((line[1].match(/^tcp:(\d+)$/) || [])[1]);
	if (!port) stop("not_running");
	if ((await or(ask(port, "device.version"), "not_running")).dexSha256 !== dex[0]) stop("other_version");

	step = "read";
	const s = await snapshot(device, {
		shell: (d, cmd) => adb(`host:transport:${d}`, `shell:${cmd}`).then((out) => { lists = out; return { ok: true, out, err: "" }; }, () => ({ ok: false, out: "", err: "" })),
		tree: async () => JSON.stringify(await or(ask(port, "device.dump.ui", { waitUntilIdle: 2000, full: true }), "tree_failed")) });

	step = "judge";
	const els = s.elements;
	const trees = els.filter((e) => e.parent === null).map((root) => {
		const own = els.filter((e) => e.window === root.window);
		return { window: root.window, rect: root.rect, elements: own.length, clickable: own.filter((e) => e.clickable).length, focused: own.filter((e) => e.focused).length };
	});
	// what counts as lying over an element. "now" is guard.js; the others are for comparison and only here
	const RULES = { now: undefined, before: () => true, only_at_the_point: (_, e) => HOLDS.some((k) => e[k]), only_clickable: (_, e) => !!e.clickable };
	const judge = (e, rule) => checkTap(s, e, centre(e), chain(els, e).find((c) => c.clickable) && {}, RULES[rule]).no;
	const verdicts = (list, rule) => tally(list.map((e) => (judge(e, rule) || ["ok"])[0]));
	const byRule = (fn) => Object.fromEntries(Object.keys(RULES).map((rule) => [rule, fn(rule)]));
	const landing = (list) => byRule((rule) => verdicts(list, rule));
	// what is in an element's own branch, by kind
	const holds = (top) => tally(els.filter((e) => chain(els, e).includes(top)).flatMap((e) => HOLDS.filter((k) => e[k])));
	const touch = s.windows.map((w) => ({ rect: w.rect, touch: w.touch, focused: w.focused, same_app: w.same_app }));
	const shown = els.filter((e) => e.window === s.page && e.visible !== false && e.rect[2] > 0 && e.rect[3] > 0);
	const buttons = shown.filter((e) => e.clickable), texts = shown.filter((e) => e.text);
	const marks = shown.filter((e) => e.text || e.label), usable = byRule((rule) => marks.filter((e) => !checkCovered(s, e, centre(e), RULES[rule])));
	const recognised = !!s.app.package && s.stable && s.page !== null;
	const letThrough = (list) => byRule((rule) => (recognised ? list.filter((e) => !judge(e, rule) && usable[rule].some((m) => !related(els, m, e))).length : 0));
	const taps = (list) => ({ landing: landing(list), let_through: letThrough(list) });
	const inWay = new Map();
	for (const no of [...buttons, ...texts].map((e) => judge(e, "now"))) if (no && no[0] === "overlap") for (const o of no[2]) inWay.set(o, (inWay.get(o) || 0) + 1);
	const top = [...inWay].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([e, times]) => ({ times, rect: e.rect, clickable: !!e.clickable, visible: e.visible !== false, holds: holds(e) }));
	// the lowest tenth of the page, where shops have their purchase bar: every clickable element there by its position
	const [, y, , h] = s.page === null ? [0, 0, 0, 0] : els.find((e) => e.window === s.page).rect, from = y + Math.round(0.9 * h);
	const low = (list) => list.filter((e) => centre(e)[1] >= from);
	const bottom = { from, ...taps(low(buttons)),
		each: low(buttons).slice(0, 30).map((e) => ({ rect: e.rect, landing: byRule((rule) => (judge(e, rule) || ["ok"])[0]) })) };
	console.log(JSON.stringify({ ok: true, app_page: !!s.app.package, stable: s.stable, read_ms: s.read_ms, focus_ms: s.focus_ms, page: s.page, why: s.why, listed: s.listed.length, trees, touch, page_marks: { of: marks.length, now: usable.now.length, before: usable.before.length }, taps: taps(buttons), texts: landing(texts), bottom, in_the_way: top,
		...(recognised ? {} : { formats: formats(lists) }) }, null, 1));
})();
