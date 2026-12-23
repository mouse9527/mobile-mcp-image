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
// phone_act would refuse everything, "why" says why). "taps" = what phone_act would answer for the middle of every clickable
// element of the page; "texts" = the same for every text, with the element that takes the tap named as receiver.
// On failure: {ok: false, step, reason}, both from fixed lists. Never an error text: it may hold screen content or addresses.
// reason windows_format (Android's window lists are not understood; the screen's content is then not read at all), or a page
// that is not recognised: also "formats", which says what is different, see there.
/* global cliPath, snapshot, checkTap, chain, centre, count, readWindows, touchWindows, fullName, BOX, READ_WINDOW, INPUT_WINDOW */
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
	// nothing more is read. Both lists are looked at, whatever the other one gives, and every line to its end, not only to the
	// first difference. The rules are taken from guard.js's own expressions.
	// Lines hold titles and component names, and a title may contain line breaks and "field=value". So nothing is copied out of
	// them: printed are field names and headings from the two lists here, "?" for any other field name (whether the vendor's or
	// part of a title cannot be told), counts, yes / no, and the shape of values: the kind if known, else the punctuation with
	// every run of letters as "a" and every run of digits as "9". name, title and component names do not even get that
	const FIELDS_KNOWN = new Set(["name", "title", "id", "displayId", "inputConfig", "alpha", "frame", "globalScale", "applicationInfo", "applicationInfo.name", "applicationInfo.token",
		"touchableRegion", "ownerPid", "ownerUid", "dispatchingTimeout", "hasToken", "token", "touchOcclusionMode", "packageName", "windowToken", "contentSize", "surfaceInset", "layer",
		"layoutParamsType", "layoutParamsFlags", "flags", "type", "visible", "focusable", "hasFocus", "hasWallpaper", "paused", "trustedOverlay", "inputFeatures", "portalToDisplayId",
		"windowXScale", "windowYScale", "transform", "focusTransferTarget", "pointerIds", "targetFlags", "forwardingWindowToken", "mDeviceStates", "channelName", "status", "monitor",
		"responsive", "taskId", "region", "bounds", "focused", "active", "pictureInPicture", "transitionTime", "parent", "children", "hasParent", "isAnchored", "hasChildren", "locales"]);
	const HEADINGS = /^\s*(FocusedApplications|FocusedWindows|FocusRequests|TouchStatesByDisplay|CursorStatesByDisplay|TouchStates|DragState|Displays|Display|Windows|Global monitors|Global Monitors|Connections|RecentQueue|PendingEvent|InboundQueue|CommandQueue|ReplacedKeys|Configuration|LatencyTracker|Input Manager Service)\b/;
	const PRIVATE = new Set(["name", "title", "applicationInfo.name", "packageName"]);
	const COMPONENT = /^ActivityRecord\{\S+ u\d+ [\w.]+\/[\w.$]+[ }]/;
	const KINDS = [["empty", /^$/], ["null", /^<?null>?$/], ["int", /^-?\d+$/], ["decimal", /^-?\d+\.\d+$/], ["hex", /^0x[0-9a-f]+$/i], ["ms", /^\d+ms$/], ["bool", /^(true|false)$/],
		["<empty>", /^<empty>$/], ["box", new RegExp(`^${BOX}$`)], ["boxes", new RegExp(`^${BOX}(\\|${BOX})+$`)], ["Rect", /^Rect\(-?\d+, -?\d+ - -?\d+, -?\d+\)$/],
		["SkRegion", /^SkRegion\([-\d(),]*\)$/], ["CONSTANTS", /^[A-Z_]+( \| [A-Z_]+)*$/]];
	const shape = (v) => (KINDS.find(([, rx]) => rx.test(v)) || [`other: ${v.slice(0, 400).replace(/\p{L}+/gu, "a").replace(/\p{N}+/gu, "9").replace(/\s+/g, " ").replace(/[^a9 [\](){}<>|,.:=/-]+/g, "?").replace(/(.+?)\1+/g, "$1*").slice(0, 60)}`])[0];
	const valueOf = (line, f) => line.slice(f.at + f.key.length + 1).match(/^.*?(?=, [\w.]+=|\r?$)/)[0];
	const kindOf = (line, f) => (PRIVATE.has(f.key) ? (COMPONENT.test(valueOf(line, f)) ? "component" : valueOf(line, f) ? "other" : "empty") : shape(valueOf(line, f)));

	const fieldsOf = (line) => [...line.matchAll(/(?:^|[ ,[])([\w.]+)=/g)].map((m) => ({ key: m[1], at: m.index + m[0].length - m[1].length - 1 }));
	// a field under a name that is not known: its shape, in case it is a known one renamed
	const listed = (line, fields) => fields.slice(0, 40).map((f) => (FIELDS_KNOWN.has(f.key) ? f.key : `?=${shape(valueOf(line, f))}`));

	function lineReport(line, rx) {
		const parts = rx.source.split(", ").slice(0, -1); // the expressions are "field=value" pieces joined by ", "
		const names = parts.map((p) => p.match(/([A-Za-z.\\]+)=/)[1].replace("\\", ""));
		const all = fieldsOf(line);
		const last = new Map(all.map((f) => [f.key, f])); // the title comes first, so what counts is the last one
		const pos = (n) => (last.has(n) ? last.get(n).at : -1);
		let k = parts.length, end = 0;
		for (; k > 0; k--) {
			const m = line.match(new RegExp(`${parts.slice(0, k).join(", ")}, `));
			if (m) { end = m.index + m[0].length; break; }
		}
		if (k === parts.length) return null;
		k = Math.max(k, 1); // callers see to it that the line starts as it should
		const field = names[k], at = pos(field), from = Math.min(...names.slice(1).map(pos).filter((n) => n >= 0));
		const loose = k === 1 || /\.\*\??\)?$/.test(parts[k - 1]) || /^\.\*/.test(parts[k]); // anything may stand before this one
		const between = loose || at <= end ? [] : listed(line, all.filter((f) => f.at >= end && f.at < at));
		const why = at < 0 ? "missing" : at < pos(names[k - 1]) || (between.length && between.every((n) => names.includes(n))) ? "order" : between.length ? "extra" : "value";
		return { stops_at: field, why, ...(between.length ? { between } : {}), missing: names.slice(1).filter((n) => pos(n) < 0),
			bad_values: names.slice(1).filter((n, i) => pos(n) >= 0 && !new RegExp(`^${parts[i + 1].replace(/^\.\*\?/, "")}(?=, |$)`).test(line.slice(pos(n)))),
			order: listed(line, all.filter((f) => f.at >= from && (last.get(f.key) === f || !FIELDS_KNOWN.has(f.key)))),
			values: Object.fromEntries(names.slice(1).filter((n) => pos(n) >= 0).map((n) => [n, kindOf(line, last.get(n))])) };
	}
	// the same report for several lines is printed once
	function grouped(reports) {
		const n = new Map();
		for (const r of reports) { const s = JSON.stringify(r); n.set(s, (n.get(s) || 0) + 1); }
		return { unknown: [...n].slice(0, 12).map(([s, lines]) => ({ lines, ...JSON.parse(s) })), ...(n.size > 12 ? { more: n.size - 12 } : {}) };
	}
	const understood = (fn, out) => { try { fn(out); return true; } catch { return false; } };
	// known fields in the lines right after an unfinished one: a line break in a title, or an entry spread over several lines
	const following = (lines, i, entry) => {
		const keys = [];
		for (let j = i + 1; j < Math.min(i + 6, lines.length) && !entry.test(lines[j]); j++) keys.push(...fieldsOf(lines[j]).map((f) => f.key).filter((n) => FIELDS_KNOWN.has(n)));
		return keys.slice(0, 20);
	};

	function accessibilityReport(out) {
		const lines = out.split("\n"), MARK = "A11yWindow[", START = `${MARK}AccessibilityWindowInfo[title=`;
		const reports = [];
		let recognised = 0;
		lines.forEach((line, i) => {
			const at = line.indexOf(MARK);
			if (at < 0) return;
			const twice = line.indexOf(MARK, at + 1) >= 0, known = line.search(new RegExp(READ_WINDOW.source)) >= 0;
			if (known) recognised++;
			if (known && !twice) return;
			const text = line.slice(at);
			reports.push({ start: at === 0 ? "ok" : /^\s+$/.test(line.slice(0, at)) ? "indented" : "something before it", first_field: text.startsWith(START) ? "ok" : text.startsWith(START.slice(0, -6)) ? "not title" : "other class",
				...(twice ? { twice } : {}), ...(text.startsWith(START) && lineReport(text, READ_WINDOW)), following: following(lines, i, /A11yWindow\[|^\s*WindowInfo\[/) });
		});
		const ok = [...out.matchAll(READ_WINDOW)];
		return { understood: understood(readWindows, out), header: /^ACCESSIBILITY MANAGER/m.test(out), entries: count(out, /A11yWindow\[/g), recognised,
			on_default_display: ok.filter((m) => m[1] === "0").length, focused: ok.filter((m) => m[1] === "0" && m[3] === "true").length, ...grouped(reports) };
	}

	// the same cuts as touchWindows; where one fails, the lines are looked for in what there is
	function inputParts(out) {
		const [, state = ""] = out.split(/^Input Dispatcher State(?: at time of last ANR)?:$/m);
		const from = state.search(/^\s*Display: -?\d+$/m);
		return { state, from, list: from < 0 ? state || out : state.slice(from) };
	}
	// the lines under "FocusedWindows", up to the next heading
	function keyLines(text) {
		const lines = text.split("\n"), from = lines.findIndex((l) => /^\s*FocusedWindows\b/.test(l)) + 1;
		if (!from) return null;
		const rest = lines.slice(from), n = rest.findIndex((l) => HEADINGS.test(l) || !/name=/.test(l));
		return rest.slice(0, n < 0 ? 3 : Math.min(n, 3));
	}
	function inputReport(out) {
		const { state, from, list } = inputParts(out), text = state || out, lines = list.split("\n");
		const NUMBERED = /^\s*\d+: name=/, reports = [];
		let recognised = 0, section = null;
		lines.forEach((line, i) => {
			section = (line.match(HEADINGS) || [null, section])[1];
			const regions = count(line, /touchableRegion=/g), numbered = NUMBERED.test(line);
			if (!numbered && !regions) return;
			const known = new RegExp(INPUT_WINDOW.source).test(line);
			if (known) recognised++;
			if (known && numbered && regions === 1) return;
			const at = line.search(/(^|[ ,])name=/);
			reports.push({ section, numbered, touchableRegion: regions, ...(!numbered && /^[^\p{L}]*name=/u.test(line) ? { before_name: shape(line.slice(0, line.indexOf("name="))) } : {}),
				...(numbered || at >= 0 ? lineReport(numbered ? line : `0: ${line.slice(line.indexOf("name=", at))}`, INPUT_WINDOW) : { order: listed(line, fieldsOf(line)) }),
				following: following(lines, i, NUMBERED) });
		});
		const headed = text.split("\n"), keys = keyLines(text);
		const heads = (rx) => [...new Set(headed.filter((l) => rx.test(l)).map((l) => shape(l.replace(rx, "").trim())))].slice(0, 5);
		return { understood: understood(touchWindows, out), state_header: !!state,
			display: { ok: /^\s*FocusedDisplayId: (-?\d+)$/m.test(state), after_the_word: heads(/^\s*FocusedDisplayId/) },
			keys: { ok: /^\s*FocusedWindows:(?: <none>)?\n((?:\s*displayId=-?\d+, name='.*'\n)*)/m.test(state), heading: keys !== null, after_the_word: heads(/^\s*FocusedWindows/),
				entries: (keys || []).map((l) => ({ ok: /^\s*displayId=-?\d+, name='.*'$/.test(l), before_name: shape(l.slice(0, l.indexOf("name=")).trim()), quoted: /name='/.test(l), ends_with_quote: /'$/.test(l) })) },
			display_heading: { ok: from >= 0, after_the_word: heads(/^\s*Displays?\b/) }, windows_heading: count(list, /^\s*Windows:/gm),
			numbered: count(list, /^\s*\d+: name=/gm), with_region: count(list, /touchableRegion=/g), recognised,
			numbered_ok: recognised === count(list, /^\s*\d+: name=/gm), with_region_ok: recognised === count(list, /touchableRegion=/g), ...grouped(reports) };
	}
	// what the page's identity needs, found without the strict rules, so that one run also tells whether this phone gives it
	function focusReport(out) {
		const { state, list } = inputParts(out), text = state || out;
		const wm = [...new Set([...out.matchAll(/mCurrentFocus=(.*)/g)].map((m) => m[1].trim()))];
		const w = wm.map((x) => x.match(/^Window\{(\S+) u\d+ (.*)\}$/)).filter(Boolean);
		const display = (text.match(/FocusedDisplayId\D*?(-?\d+)/) || [])[1];
		const block = (keyLines(text) || []).map((l) => l.match(/displayId=(-?\d+)\b.*? name='?(.*?)'?\s*$/)).filter(Boolean);
		const key = (block.find((m) => m[1] === display) || [])[2];
		const name = w.length === 1 ? `${w[0][1]} ${w[0][2]}` : key;
		const own = name === undefined ? [] : list.split("\n").filter((l) => [`name=${name}, `, `name='${name}', `].some((n) => l.includes(n)));
		const owner = own.length === 1 && (own[0].match(/.*applicationInfo\.name=(.*?)(?=, [\w.]+=|\r?$)/) || [])[1];
		const title = name === undefined ? null : name.slice(name.indexOf(" ") + 1).match(/^([\w.]+)\/([\w.$]+)$/);
		const record = owner && owner.match(/^ActivityRecord\{\S+ u\d+ ([\w.]+)\/([\w.$]+)[ }]/);
		return { window_manager: { values: wm.length, null: wm.includes("null"), read: w.length }, dispatcher: key !== undefined, same_window: w.length === 1 && key !== undefined ? key === name : null,
			in_list: own.length, title_is_component: !!title, owner: owner === undefined || owner === false ? "not found" : owner === "" ? "empty" : record ? "component" : "other",
			same_component: title && record ? title[1] === record[1] && fullName(title[1], title[2]) === fullName(record[1], record[2]) : null };
	}
	function formats(out) {
		const part = (fn) => { try { return fn(out); } catch { return { failed: true }; } };
		return { crlf: out.includes("\r\n"), denied: /Permission Denial/.test(out), accessibility: part(accessibilityReport), input: part(inputReport), focus: part(focusReport) };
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
	const inWay = new Map();
	const verdicts = (list) => {
		const n = {};
		for (const e of list) {
			const { no } = checkTap(s, e, centre(e), chain(els, e).find((c) => c.clickable) && {});
			n[no ? no[0] : "ok"] = (n[no ? no[0] : "ok"] || 0) + 1;
			if (no && no[0] === "overlap") for (const o of no[2]) inWay.set(o, (inWay.get(o) || 0) + 1);
		}
		return n;
	};
	const touch = s.windows.map((w) => ({ rect: w.rect, touch: w.touch, focused: w.focused, same_app: w.same_app }));
	const shown = els.filter((e) => e.window === s.page && e.visible !== false && e.rect[2] > 0 && e.rect[3] > 0);
	const taps = verdicts(shown.filter((e) => e.clickable));
	const texts = verdicts(shown.filter((e) => e.text));
	const top = [...inWay].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([e, times]) => ({ times, rect: e.rect, clickable: !!e.clickable, visible: e.visible !== false }));
	console.log(JSON.stringify({ ok: true, app_page: !!s.app.package, stable: s.stable, read_ms: s.read_ms, focus_ms: s.focus_ms, page: s.page, why: s.why, listed: s.listed.length, trees, touch, taps, texts, in_the_way: top,
		...(s.app.package && s.stable && s.page !== null ? {} : { formats: formats(lists) }) }, null, 1));
})();
