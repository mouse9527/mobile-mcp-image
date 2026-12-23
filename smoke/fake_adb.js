// smoke: stand-in for adb (screen.js runs .js stand-ins with node).
// State in FAKE_PHONE_STATE: {wake, pocket, stuck, powerStuck, relapseMs, focus, calls}
// stuck: KEYCODE_WAKEUP leaves the screen as it is (a covered phone); powerStuck: so does POWER;
// relapseMs: N -> KEYCODE_WAKEUP turns the screen on, but it goes back to Asleep N ms later (pocket detection
// switching it off a moment later); POWER is not affected.
// focus: title of the focused window (guard.js), none = no window has the focus. Lock and file: fake_state.js
// The input dispatcher's windows (`dumpsys input`, front to back) are made from the window trees in roots (fake_mobilecli.js):
// at = which root is the focused window (default the last one); regions = {root number: touchable rects}; over / behind = more
// windows without a tree, {title, rect, touch, config, uid}; inputFormat = 13 | 14 | 16 (default) | "unknown"
"use strict";
const { withState } = require("./fake_state.js");
const box = ([x, y, w, h]) => `[${x},${y}][${x + w},${y + h}]`;
function inputWindows(st) {
	const roots = st.roots || [], at = st.at === undefined ? roots.length - 1 : st.at;
	const own = roots.map(({ rect: q }, i) => ({ title: i === at ? st.focus : `Window ${i}`, hash: i === at && st.focus ? "1a2b3c" : `f00${i}`, uid: i === at ? 10200 : 1000,
		rect: [q.x, q.y, q.width, q.height], touch: (st.regions || {})[i] }));
	const more = (list, h) => (list || []).map((w, i) => ({ hash: `${h}${i}`, uid: 1000, ...w }));
	return [...more(st.over, "a0"), ...own, ...more(st.behind, "b0")].map((w, i) => {
		const name = `${w.hash} ${w.title}`, touch = (w.touch || [w.rect]).map(box).join("|") || "<empty>";
		const rest = `alpha=1.00, frame=${box(w.rect)}, globalScale=1${st.inputFormat ? ".000000" : ""}, applicationInfo.name=ActivityRecord{4d u0 x/.Y t42}, applicationInfo.token=0xb4, touchableRegion=${touch}, ownerPid=77, ownerUid=${w.uid}, dispatchingTimeout=5000ms, `;
		if (st.inputFormat === "unknown") return `    ${i}: name='${name}', flags=0x81810120, touchableRegion=${touch}\n`;
		if (st.inputFormat <= 14) return `      ${i}: name='${name}', id=${i + 9}, displayId=0, inputConfig=${w.config || "0x0"}, ${rest}hasToken=true, touchOcclusionMode=BLOCK_UNTRUSTED\n        transform (ROT_0) (IDENTITY)\n`;
		return `    ${i}: name=${name}, id=${i + 9}, displayId=0, inputConfig=${w.config || "0x0"}, ${rest}token=0xb400, touchOcclusionMode=BLOCK_UNTRUSTED\n    transform (ROT_0) (IDENTITY)\n`;
	}).join("");
}
const out = withState((st) => {
	let out = "";
	const a = process.argv.slice(2);
	st.calls.push(a.join(" "));
	if (st.relapseAt && Date.now() >= st.relapseAt) { st.wake = "Asleep"; st.relapseAt = 0; }
	if (a[0] === "devices") out = "List of devices attached\nphone.lan:5555\tdevice\n";
	else if (a[0] === "-s" && a[2] === "shell") {
		const cmd = a.slice(3).join(" ");
		if (cmd === "dumpsys power") out = `  mWakefulness=${st.wake}\n  mWakefulnessChanging=false\n`;
		else if (cmd.startsWith("dumpsys window displays")) out = `  mCurrentFocus=${st.focus ? `Window{1a2b3c u0 ${st.focus}}` : "null"}\n  mFocusedApp=ActivityRecord{4d u0 com.shop.app/.MainActivity t42}\n`
			+ (cmd.endsWith("; dumpsys input") ? `Input Dispatcher State:\n  TouchStates:\n      0: name='1a2b3c x', pointerIds=0x1, targetFlags=0x105\n  Display: 0\n    Windows:\n${inputWindows(st)}  RecentQueue: length=1\n    MotionEvent, age=9ms\n` : "");
		else if (cmd === "input keyevent KEYCODE_WAKEUP") { if (!st.stuck) { st.wake = "Awake"; if (st.relapseMs) st.relapseAt = Date.now() + st.relapseMs; } }
		else if (cmd === "input keyevent KEYCODE_POWER") { if (!st.powerStuck) { st.wake = st.wake === "Awake" ? "Asleep" : "Awake"; st.relapseAt = 0; } }
		else if (cmd === "input keyevent KEYCODE_VOLUME_UP") st.volUp = true;
		else if (cmd === "input keyevent KEYCODE_VOLUME_DOWN") { if (st.volUp && !st.pocketStuck) st.pocket = false; }
		else if (cmd === "wm dismiss-keyguard") st.keyguard = false;
	}
	return out;
});
process.stdout.write(out);
