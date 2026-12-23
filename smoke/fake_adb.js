// smoke: stand-in for adb (screen.js runs .js stand-ins with node).
// State in FAKE_PHONE_STATE: {wake, pocket, stuck, powerStuck, relapseMs, focus, calls}
// stuck: KEYCODE_WAKEUP leaves the screen as it is (a covered phone); powerStuck: so does POWER;
// relapseMs: N -> KEYCODE_WAKEUP turns the screen on, but it goes back to Asleep N ms later (pocket detection
// switching it off a moment later); POWER is not affected.
// focus: title of the focused window (guard.js), none = no window has the focus. Lock and file: fake_state.js
// The windows Android lists are made from the window trees in roots (fake_mobilecli.js), topmost first: at = which root is the
// focused window (default the last one); regions / frames = {root number: touchable rects / rect in the input list};
// over / behind = more windows without a tree, {title, rect, touch, touchText, frameText, config, uid, hash, a11y}, a11y = the
// accessibility service lists it too (its content just cannot be read). To disagree with that: a11yFocus = id, inputFocus = name
// ("" = none, null = not printed), owner = the activity the focused window belongs to ("" = none; default as its title says). inputFormat = 13 | 14 | 16 (default) | "unknown"; listFormat =
// "unknown"; java = false: without the Java part of `dumpsys input`; titleTail = put after every title in that list; rewrite = [[expression, replacement]] = what a vendor changed in the lists; anr = the windows at the time of the last ANR are printed as well
"use strict";
const { withState } = require("./fake_state.js");
const box = ([x, y, w, h]) => `[${x},${y}][${x + w},${y + h}]`;
function windowsOf(st) {
	const roots = st.roots || [], at = st.at === undefined ? roots.length - 1 : st.at;
	const owner = st.owner === undefined ? (/\//.test(st.focus) ? st.focus : "com.shop.app/.MainActivity") : st.owner;
	const own = roots.map(({ rect: q }, i) => ({ title: i === at ? st.focus : `Window ${i}`, hash: i === at && st.focus ? "1a2b3c" : `f00${i}`, uid: i === at ? 10200 : 1000,
		rect: (st.frames || {})[i] || [q.x, q.y, q.width, q.height], touch: (st.regions || {})[i], a11y: true, id: 20 + i }));
	const more = (list, h, id) => (list || []).map((w, i) => ({ hash: `${h}${i}`, uid: 1000, id: id + i, ...w }));
	return [...more(st.over, "a0", 40), ...own, ...more(st.behind, "b0", 60)].map((w) => ({ ...w, owner: w.hash === "1a2b3c" ? owner : "" }));
}
function accessibility(st) {
	const isFocused = (w) => (st.a11yFocus === undefined ? w.hash === "1a2b3c" : w.id === st.a11yFocus);
	return "ACCESSIBILITY MANAGER (dumpsys accessibility)\n\nDisplay[0] : \n" + windowsOf(st).filter((w) => w.a11y).map((w) => (st.listFormat === "unknown" ? `A11yWindow[id=${w.id}]\n`
		: `A11yWindow[AccessibilityWindowInfo[title=${w.title}${st.titleTail || ""}, displayId=0, id=${w.id}, taskId=4, type=TYPE_APPLICATION, layer=0, region=SkRegion((0,0,9,9)), bounds=Rect(0, 0 - 9, 9), ` +
			`focused=${isFocused(w)}, active=${isFocused(w)}, pictureInPicture=false, hasParent=false, isAnchored=false, hasChildren=false]]\nWindowInfo[WindowInfo[title=x, displayId=0, focused=true]]\n`)).join(",\n") + "\n";
}
function inputWindows(st) {
	return windowsOf(st).map((w, i) => {
		const name = `${w.hash} ${w.title}`, touch = w.touchText === undefined ? (w.touch || [w.rect]).map(box).join("|") || "<empty>" : w.touchText;
		const rest = `alpha=1.00, frame=${w.frameText || box(w.rect)}, globalScale=1${st.inputFormat ? ".000000" : ""}, applicationInfo.name=${w.owner && `ActivityRecord{4d u0 ${w.owner} t42}`}, applicationInfo.token=${w.owner ? "0xb4" : "<null>"}, touchableRegion=${touch}, ownerPid=77, ownerUid=${w.uid}, dispatchingTimeout=5000ms, `;
		if (st.inputFormat === "unknown") return `    ${i}: name='${name}', flags=0x81810120, touchableRegion=${touch}\n`;
		if (st.inputFormat <= 14) return `      ${i}: name='${name}', id=${i + 9}, displayId=0, inputConfig=${w.config || "0x0"}, ${rest}hasToken=true, touchOcclusionMode=BLOCK_UNTRUSTED\n        transform (ROT_0) (IDENTITY)\n`;
		return `    ${i}: name=${name}, id=${i + 9}, displayId=0, inputConfig=${w.config || "0x0"}, ${rest}token=0xb400, touchOcclusionMode=BLOCK_UNTRUSTED\n    transform (ROT_0) (IDENTITY)\n`;
	}).join("");
}
function input(st) {
	const focus = st.inputFocus === undefined ? (st.focus ? `1a2b3c ${st.focus}` : "") : st.inputFocus;
	const state = (keys, list) => `  DispatchEnabled: true\n  FocusedDisplayId: 0\n  FocusedApplications:\n    displayId=0, name='ActivityRecord{4d u0 x/.Y t42}', dispatchingTimeout=5000ms\n` +
		(keys === null ? "" : keys ? `  FocusedWindows:\n    displayId=0, name='${keys}'\n` : "  FocusedWindows: <none>\n") + "  FocusRequests:\n    displayId=0, name='5e5e Older' result='OK'\n" +
		`  TouchStates:\n      0: name='1a2b3c x', pointerIds=0x1, targetFlags=0x105\n  Display: 0\n    logicalSize=1200x2670\n    Windows:\n${list}  mMaximumObscuringOpacityForTouch: 0.800000\n  DisplayTopologyGraph:\n    displayId=0, id=0\n  RecentQueue: length=1\n    MotionEvent, age=9ms\n`;
	return `INPUT MANAGER (dumpsys input)\n\nInput Dispatcher State:\n${state(focus, inputWindows(st))}` + (st.anr
		? `\nInput Dispatcher State at time of last ANR:\n  ANR:\n${state("dead Old", inputWindows({ focus: st.focus, roots: st.roots, over: [{ title: "Old", hash: "dead", rect: [0, 0, 1200, 2670] }] }))}` : "") + (st.java === false ? "" : `\n\nInput Manager Service (Java) State:\n  Gesture Monitors (implemented as spy windows):\n` +
		["swipe-up", "edge-swipe"].map((n, i) => `    ${i}: name='[Gesture Monitor] ${n}', inputChannelToken=os.BinderProxy@${i}e4 displayId=0\n`).join("") + "  mAdditionalDisplayInputProperties:\n    <none>\n");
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
			+ accessibility(st) + input(st);
		if (st.rewrite && cmd.startsWith("dumpsys window")) out = st.rewrite.reduce((o, [a, b]) => o.replace(new RegExp(a, "gm"), b), out);
		if (cmd.startsWith("dumpsys ")) return out;
		if (cmd === "input keyevent KEYCODE_WAKEUP") { if (!st.stuck) { st.wake = "Awake"; if (st.relapseMs) st.relapseAt = Date.now() + st.relapseMs; } }
		else if (cmd === "input keyevent KEYCODE_POWER") { if (!st.powerStuck) { st.wake = st.wake === "Awake" ? "Asleep" : "Awake"; st.relapseAt = 0; } }
		else if (cmd === "input keyevent KEYCODE_VOLUME_UP") st.volUp = true;
		else if (cmd === "input keyevent KEYCODE_VOLUME_DOWN") { if (st.volUp && !st.pocketStuck) st.pocket = false; }
		else if (cmd === "wm dismiss-keyguard") st.keyguard = false;
	}
	return out;
});
process.stdout.write(out);
