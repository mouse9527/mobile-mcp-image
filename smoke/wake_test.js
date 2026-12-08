// Unit test for screen.js waking (PHONE_WAKE=1) with the stand-in adb (smoke/fake_adb.js), no phone and no image needed.
// KEYCODE_WAKEUP first; POWER once only when the screen is read back as still off; never POWER on a screen that is on.
"use strict";
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wake-test-"));
const STATE = path.join(dir, "phone.json");
process.env.PHONE_WAKE = "1";
process.env.WAKE_ADB = path.join(__dirname, "fake_adb.js");
process.env.FAKE_PHONE_STATE = STATE;
process.env.WAKE_SETTLE_MS = "1";
process.env.WAKE_CONFIRM_MS = "400"; // long enough for a parallel call to arrive during the second read-back
const { ensureAwake } = require("../screen.js");

const TOOL = "mobile_click_on_screen_at_coordinates"; // an action: always checked (no trusted recent "Awake")
const count = (calls, key) => calls.filter((c) => c.endsWith(`shell input keyevent ${key}`)).length;

async function run(phone) {
	fs.writeFileSync(STATE, JSON.stringify({ ...phone, calls: [] }));
	const logs = [];
	const r = await ensureAwake(TOOL, (event, fields) => logs.push({ event, ...fields }));
	const st = JSON.parse(fs.readFileSync(STATE, "utf8"));
	return { r, st, woken: logs.filter((l) => l.event === "screen_woken") };
}

(async () => {
	// 1. KEYCODE_WAKEUP wakes the screen: no POWER
	let t = await run({ wake: "Asleep" });
	assert.deepStrictEqual(t.r, { ok: true, woke: true }, "1: woken");
	assert.strictEqual(count(t.st.calls, "KEYCODE_WAKEUP"), 1, "1: one WAKEUP");
	assert.strictEqual(count(t.st.calls, "KEYCODE_POWER"), 0, "1: no POWER after a WAKEUP that worked");
	assert.strictEqual(t.st.wake, "Awake", "1: awake");
	assert.strictEqual(t.woken.length, 1, "1: one screen_woken");
	assert.deepStrictEqual(t.woken[0], { event: "screen_woken", tool: TOOL, from: "Asleep", via: "wakeup", to: "Awake" }, "1: log");
	console.log("ok: WAKEUP wakes the screen -> no POWER, screen_woken via=wakeup");

	// 2. KEYCODE_WAKEUP leaves it off (covered phone) -> POWER once wakes it
	t = await run({ wake: "Asleep", stuck: true });
	assert.deepStrictEqual(t.r, { ok: true, woke: true }, "2: woken");
	assert.strictEqual(count(t.st.calls, "KEYCODE_WAKEUP"), 1, "2: one WAKEUP");
	assert.strictEqual(count(t.st.calls, "KEYCODE_POWER"), 1, "2: one POWER");
	assert.ok(t.st.calls.findIndex((c) => c.endsWith("KEYCODE_WAKEUP")) < t.st.calls.findIndex((c) => c.endsWith("KEYCODE_POWER")),
		"2: WAKEUP before POWER");
	assert.strictEqual(t.st.wake, "Awake", "2: awake");
	assert.deepStrictEqual(t.woken, [{ event: "screen_woken", tool: TOOL, from: "Asleep", via: "power", wakeup_to: "Asleep", to: "Awake" }],
		"2: log");
	console.log("ok: WAKEUP fails -> POWER once wakes the screen, screen_woken via=power");

	// same from Dozing (always-on display)
	t = await run({ wake: "Dozing", stuck: true });
	assert.ok(t.r.ok && count(t.st.calls, "KEYCODE_POWER") === 1 && t.woken[0].via === "power", "2b: Dozing -> POWER once");
	console.log("ok: Dozing that WAKEUP does not wake -> POWER once");

	// WAKEUP turns it on, pocket detection switches it off a moment later: a read-back sees it -> POWER once
	t = await run({ wake: "Asleep", relapseMs: 150 }); // off again 150 ms after WAKEUP, before the second read
	assert.deepStrictEqual(t.r, { ok: true, woke: true }, "2c: woken");
	assert.strictEqual(count(t.st.calls, "KEYCODE_WAKEUP"), 1, "2c: one WAKEUP");
	assert.strictEqual(count(t.st.calls, "KEYCODE_POWER"), 1, "2c: one POWER");
	assert.strictEqual(t.st.wake, "Awake", "2c: awake");
	assert.deepStrictEqual(t.woken, [{ event: "screen_woken", tool: TOOL, from: "Asleep", via: "power", wakeup_to: "Asleep", to: "Awake" }],
		"2c: log");
	console.log("ok: WAKEUP wakes, screen switched off again before the second read -> POWER once");

	// 3. both leave it off -> the existing error, one WAKEUP and one POWER only (no loop)
	t = await run({ wake: "Asleep", stuck: true, powerStuck: true });
	assert.strictEqual(t.r.ok, false, "3: not ok");
	assert.strictEqual(t.r.detail, "屏幕没能点亮（Asleep → Asleep）", "3: same error as before");
	assert.strictEqual(count(t.st.calls, "KEYCODE_WAKEUP"), 1, "3: one WAKEUP");
	assert.strictEqual(count(t.st.calls, "KEYCODE_POWER"), 1, "3: one POWER, no loop");
	assert.deepStrictEqual(t.woken, [{ event: "screen_woken", tool: TOOL, from: "Asleep", via: "power", wakeup_to: "Asleep", to: "Asleep" }],
		"3: log");
	console.log("ok: WAKEUP and POWER both fail -> one of each, then the existing error");

	// 4. already awake: checked only, no key at all
	t = await run({ wake: "Awake" });
	assert.deepStrictEqual(t.r, { ok: true, woke: false }, "4: ok, not woken");
	assert.ok(!t.st.calls.some((c) => c.includes("keyevent")), "4: no key on an awake screen");
	assert.strictEqual(t.st.wake, "Awake", "4: still awake");
	assert.strictEqual(t.woken.length, 0, "4: no screen_woken");
	console.log("ok: awake screen -> no key pressed");

	// screen on after WAKEUP but not Awake (Dreaming): POWER would switch it off -> never pressed
	t = await run({ wake: "Dreaming", stuck: true });
	assert.strictEqual(count(t.st.calls, "KEYCODE_POWER"), 0, "5: no POWER on a screen that is on (Dreaming)");
	assert.strictEqual(t.r.ok, false, "5: error as before");
	assert.strictEqual(t.woken[0].via, "wakeup", "5: log via=wakeup");
	console.log("ok: Dreaming after WAKEUP -> no POWER (it would switch the screen off)");

	// parallel calls (same lease holder) on a covered phone: one wakes, the other waits, reads again, finds it on.
	// Never two POWER presses (the second would switch off the screen the first turned on).
	fs.writeFileSync(STATE, JSON.stringify({ wake: "Asleep", stuck: true, calls: [] }));
	const logs = [];
	const rs = await Promise.all([1, 2, 3].map(() => ensureAwake(TOOL, (event, fields) => logs.push({ event, ...fields }))));
	const st = JSON.parse(fs.readFileSync(STATE, "utf8"));
	assert.ok(rs.every((r) => r.ok), "6: all ok");
	assert.strictEqual(rs.filter((r) => r.woke).length, 1, "6: woken by one call");
	assert.strictEqual(count(st.calls, "KEYCODE_POWER"), 1, "6: exactly one POWER");
	assert.strictEqual(count(st.calls, "KEYCODE_WAKEUP"), 1, "6: one WAKEUP");
	assert.strictEqual(st.wake, "Awake", "6: screen stays on");
	assert.strictEqual(logs.filter((l) => l.event === "screen_woken").length, 1, "6: one screen_woken");
	console.log("ok: parallel calls on a covered phone -> one WAKEUP, one POWER, screen stays on");

	// a parallel call arrives while a wake waits for its second read-back and reads the short-lived "Awake"; the screen
	// then goes off again. That call must wait for the wake (POWER fallback) and only then go ahead, screen on.
	fs.writeFileSync(STATE, JSON.stringify({ wake: "Asleep", relapseMs: 150, calls: [] }));
	const order = [];
	const a = ensureAwake(TOOL, () => {}).then((r) => { order.push("a"); return r; });
	const wakeupSent = () => { // the stand-in may be writing the file right now: a partial read counts as "not yet"
		try { return JSON.parse(fs.readFileSync(STATE, "utf8")).calls.some((c) => c.endsWith("KEYCODE_WAKEUP")); } catch { return false; }
	};
	for (let i = 0; i < 400 && !wakeupSent(); i++) await new Promise((r) => setTimeout(r, 5));
	assert.ok(wakeupSent(), "7: first call pressed WAKEUP");
	const b = ensureAwake(TOOL, () => {}).then((r) => {
		order.push("b");
		return { r, wake: JSON.parse(fs.readFileSync(STATE, "utf8")).wake };
	});
	const [ra, rb] = await Promise.all([a, b]);
	const st7 = JSON.parse(fs.readFileSync(STATE, "utf8"));
	assert.ok(ra.ok && ra.woke, "7: first call woke the screen");
	assert.strictEqual(count(st7.calls, "KEYCODE_POWER"), 1, "7: one POWER (fallback after the screen went off again)");
	assert.deepStrictEqual(order, ["a", "b"], "7: the parallel call waited for the wake");
	assert.ok(rb.r.ok, "7: parallel call goes ahead");
	assert.strictEqual(rb.wake, "Awake", "7: screen on when the parallel call goes ahead");
	console.log("ok: parallel call reads a short-lived Awake during a wake -> waits for the wake, goes ahead with the screen on");

	fs.rmSync(dir, { recursive: true, force: true });
})().catch((e) => {
	console.error(e);
	process.exit(1);
});
