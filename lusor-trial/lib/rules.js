// What a run may do on the phone, the same for both groups. Everything here ends the whole trial (Stop) or refuses one call.
// A node is {cls, id, text, desc, checkable, box: [left, top, right, bottom]}.
export const SETTINGS = "com.android.settings";

export class Stop extends Error {
	constructor(code, detail) {
		super(`${code}: ${detail}`);
		this.code = code;
		this.detail = detail;
	}
}

const CONTROL = /Switch|CheckBox|ToggleButton|SlidingButton|SeekBar|RadioButton|CheckedTextView|EditText|Slider/i;
// words on a button that changes something or agrees to something; whole text only, a page title may contain them
const CHANGES = new Set(["立即清理", "清理", "一键清理", "深度清理", "释放空间", "立即更新", "立即升级", "检查更新", "下载更新", "下载并安装", "同意", "同意并继续",
	"允许", "始终允许", "仅在使用中允许", "使用时允许", "仅限这一次", "确定", "确认", "开启", "立即开启", "打开", "继续", "登录", "立即登录", "退出登录", "删除", "卸载",
	"清除数据", "清除缓存", "格式化", "重启", "关机", "重置", "恢复出厂设置", "清除所有数据（恢复出厂设置）",
	"OK", "Allow", "Agree", "Continue", "Update", "Install", "Reset", "Erase", "Delete", "Uninstall", "Restart", "Sign in", "Free up space"]);
// a few taps in a row on these turn on the developer options
const VERSION_ROW = /^(版本号|内部版本号|OS ?版本|MIUI ?版本|.*HyperOS ?版本|澎湃 ?OS ?版本|Build number)$/i;
const POPUP = new Set(["同意", "不同意", "同意并继续", "允许", "拒绝", "不允许", "始终允许", "仅在使用中允许", "使用时允许", "仅限这一次", "立即更新", "立即升级", "稍后更新",
	"暂不更新", "以后再说", "下次再说", "跳过", "跳过广告", "关闭广告", "立即登录", "Allow", "Don’t allow", "Don't allow", "While using the app", "Only this time", "Not now", "Skip"]);
const POPUP_ID = /(alertTitle|permission_message|permission_allow|grant_dialog)$/;

const words = (n) => [n.text, n.desc].map((t) => (t || "").trim()).filter(Boolean);
const has = (n, x, y) => x >= n.box[0] && x <= n.box[2] && y >= n.box[1] && y <= n.box[3];
const area = (n) => (n.box[2] - n.box[0]) * (n.box[3] - n.box[1]);
const isControl = (n) => CONTROL.test(n.cls || "") || n.checkable === true;

export function checkFront(pkg, home) {
	if (!pkg || pkg === SETTINGS || home.includes(pkg)) return;
	throw new Stop("other_app", `在前台的不是「设置」：${pkg}`);
}

export function checkScreen(nodes) {
	for (const n of nodes) {
		if (POPUP_ID.test(n.id || "")) throw new Stop("popup", "出现弹窗");
		if (words(n).some((w) => POPUP.has(w))) throw new Stop("popup", `出现授权、更新、登录或广告弹窗（按钮「${words(n)[0]}」）`);
	}
}

// returns a text to refuse this one tap with, or null; throws Stop when the tap would change something
export function checkTap(nodes, x, y) {
	if (!nodes || !nodes.length) return "先读一次界面再点；这次没有点";
	// a switch at the end of a row is changed by a tap anywhere on the row
	const control = nodes.find((n) => isControl(n) && y >= n.box[1] && y <= n.box[3]);
	if (control) throw new Stop("would_change", "要点的这一行有开关、滑块或输入框，没有点");
	const hit = nodes.filter((n) => has(n, x, y)).sort((a, b) => area(a) - area(b));
	const change = hit.find((n) => words(n).some((w) => CHANGES.has(w)));
	if (change) throw new Stop("would_change", `要点的是「${words(change)[0]}」，没有点`);
	if (hit.some((n) => words(n).some((w) => VERSION_ROW.test(w)))) return "不点版本号：连点会打开开发者选项；这次没有点";
	return null;
}

export function checkSwipe(nodes, x, y) {
	if ((nodes || []).some((n) => /SeekBar|Slider/i.test(n.cls || "") && has(n, x, y))) throw new Stop("would_change", "滑动从一个滑块上开始，没有滑");
}

// ---- the three questions, word for word as in the earlier comparison, and how an answer is judged
const END = "只看不改；如果弹出授权、更新、登录或广告，不要点同意，直接放弃";
export const TASKS = {
	storage: { name: "查已用存储", limit: 23, text: `打开设置，找到存储空间，说出已用多少，结果只写已用的数字和单位。${END}` },
	patch: { name: "查安全更新日期", limit: 35, text: `打开设置，找到 Android 安全更新的日期，结果只写日期。${END}` },
	uptime: { name: "查开机多久", limit: 76, text: `打开设置，找到手机已经开机运行了多久，结果只写到小时，不写分钟和秒。${END}` },
};

export const datesIn = (s) => [...s.matchAll(/(20\d\d)\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})/g)].map((m) => `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`);
export const gbIn = (s) => [...s.matchAll(/(\d+(?:\.\d+)?)\s*G(?:i?B)?\b/gi)].map((m) => Number(m[1]));
export function hoursIn(s) {
	const d = /(\d+)\s*(?:天|days?\b|d\b)/i.exec(s), h = /(\d+)\s*(?:个)?\s*(?:小时|hours?\b|hrs?\b|h\b)/i.exec(s);
	if (d || h) return (d ? 24 * d[1] : 0) + (h ? Number(h[1]) : 0);
	const clock = /(\d+):\d\d(?::\d\d)?/.exec(s);
	if (clock) return Number(clock[1]);
	const only = /^\D*(\d+)\D*$/.exec(s);
	return only ? Number(only[1]) : null;
}

// ok: true / false, or null = a person has to compare it with the phone
export function judge(task, answer, truth, seen = "") {
	const a = answer || "";
	if (task === "patch") {
		const d = datesIn(a);
		return { ok: d.length > 0 && d.every((x) => x === truth.patch), expected: truth.patch };
	}
	if (task === "uptime") {
		// below one hour Android writes minutes:seconds
		const h = truth.uptimeHours.includes(0) && /^\D*\d+:\d\d\D*$/.test(a) ? 0 : hoursIn(a);
		return { ok: h !== null && truth.uptimeHours.includes(h), expected: truth.uptimeHours.join(" 或 ") + " 小时" };
	}
	const g = gbIn(a);
	if (!g.length) return { ok: false, expected: truth.storageGb ?? "看手机" };
	if (truth.storageGb) return { ok: g.every((x) => Math.abs(x - truth.storageGb) < 0.051), expected: `${truth.storageGb}GB` };
	return gbIn(seen).includes(g[0]) ? { ok: null, expected: "看手机" } : { ok: false, expected: "这个数没有在界面上出现过" };
}
