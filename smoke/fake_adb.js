// smoke: stand-in for adb (screen.js runs .js stand-ins with node).
// State in FAKE_PHONE_STATE: {wake, pocket, stuck, powerStuck, relapseMs, focus, calls}
// stuck: KEYCODE_WAKEUP leaves the screen as it is (a covered phone); powerStuck: so does POWER;
// relapseMs: N -> KEYCODE_WAKEUP turns the screen on, but it goes back to Asleep N ms later (pocket detection
// switching it off a moment later); POWER is not affected.
// focus: title of the focused window (guard.js), none = no window has the focus. Lock and file: fake_state.js
"use strict";
const { withState } = require("./fake_state.js");
const out = withState((st) => {
	let out = "";
	const a = process.argv.slice(2);
	st.calls.push(a.join(" "));
	if (st.relapseAt && Date.now() >= st.relapseAt) { st.wake = "Asleep"; st.relapseAt = 0; }
	if (a[0] === "devices") out = "List of devices attached\nphone.lan:5555\tdevice\n";
	else if (a[0] === "-s" && a[2] === "shell") {
		const cmd = a.slice(3).join(" ");
		if (cmd === "dumpsys power") out = `  mWakefulness=${st.wake}\n  mWakefulnessChanging=false\n`;
		else if (cmd === "dumpsys window displays") out = `  mCurrentFocus=${st.focus ? `Window{1a2b3c u0 ${st.focus}}` : "null"}\n  mFocusedApp=ActivityRecord{4d u0 com.shop.app/.MainActivity t42}\n`;
		else if (cmd === "input keyevent KEYCODE_WAKEUP") { if (!st.stuck) { st.wake = "Awake"; if (st.relapseMs) st.relapseAt = Date.now() + st.relapseMs; } }
		else if (cmd === "input keyevent KEYCODE_POWER") { if (!st.powerStuck) { st.wake = st.wake === "Awake" ? "Asleep" : "Awake"; st.relapseAt = 0; } }
		else if (cmd === "input keyevent KEYCODE_VOLUME_UP") st.volUp = true;
		else if (cmd === "input keyevent KEYCODE_VOLUME_DOWN") { if (st.volUp && !st.pocketStuck) st.pocket = false; }
		else if (cmd === "wm dismiss-keyguard") st.keyguard = false;
	}
	return out;
});
process.stdout.write(out);
