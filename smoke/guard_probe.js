// Read-only check of guard.js on a real phone before anything is deployed: one reading, no tap, no key, no waking. Appended to
// guard.js and piped into node inside a running phone container (it has screen.js, adb and mobilecli):
//   cat guard.js smoke/guard_probe.js | kubectl -n <ns> exec -i deploy/<phone> -- /nodejs/bin/node -
// Prints counts, classes, resource ids, window names and positions, no texts. "trees" = the windows whose content was read,
// "touch" = the windows that take touches, front to back; "page" = the tree of the focused window (null: phone_act would refuse
// everything). "taps" = what phone_act would answer for the middle of every clickable element of the page; "texts" = the same
// for every text, with the element that takes the tap named as receiver.
/* global exec, ADB, snapshot, checkTap, chain, centre */
(async () => {
	const devices = [...(await exec(ADB, ["devices"], 8000)).out.matchAll(/^(\S+)\tdevice$/gm)].map((m) => m[1]);
	if (devices.length !== 1) throw new Error(`expected 1 phone, found ${devices.length}`);
	const s = await snapshot(devices[0]);
	const els = s.elements;
	const trees = els.filter((e) => e.parent === null).map((root) => {
		const own = els.filter((e) => e.window === root.window);
		return { window: root.window, type: root.type, rect: root.rect, elements: own.length, clickable: own.filter((e) => e.clickable).length, focused: own.filter((e) => e.focused).length };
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
	// a window title may be any text: only what looks like a component or a system name
	const touch = s.windows.map((w) => ({ ...w, name: /^[\w.$:\/#-]+( [\w.$:\/#-]+)?$/.test(w.name) ? w.name : "(other)" }));
	const shown = els.filter((e) => e.window === s.page && e.visible !== false && e.rect[2] > 0 && e.rect[3] > 0);
	const taps = verdicts(shown.filter((e) => e.clickable));
	const texts = verdicts(shown.filter((e) => e.text));
	const top = [...inWay].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([e, times]) => ({ times, type: e.type, id: e.id, rect: e.rect, clickable: !!e.clickable, visible: e.visible !== false }));
	console.log(JSON.stringify({ app_page: !!s.app.package, stable: s.stable, read_ms: s.read_ms, focus_ms: s.focus_ms, page: s.page, trees, touch, taps, texts, in_the_way: top }, null, 1));
})().catch((e) => { console.error(e.message); process.exitCode = 1; });
