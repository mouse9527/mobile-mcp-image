import { readFileSync, mkdirSync } from "node:fs";

const env = process.env;
const num = (k, d) => {
	const v = env[k] === undefined || env[k] === "" ? d : Number(env[k]);
	if (v === undefined || !Number.isFinite(v) || v < 0) throw new Error(`${k} is missing or not a number`);
	return v;
};
const need = (k) => { if (!env[k]) throw new Error(`${k} is missing`); return env[k]; };

export const OUT = env.OUT || "/tmp/out";
export const ADB = env.ADB || "adb";
export const HOME_PKGS = (env.HOME_PKGS || "com.miui.home").split(",");
export const serial = () => `${need("PHONE_HOST")}:${env.PHONE_PORT || "5555"}`;

// only the program that runs the trial reads this; the two groups never see the key
export function load() {
	mkdirSync(OUT, { recursive: true });
	return {
		llm: need("LLM_BASE_URL").replace(/\/+$/, ""), key: readFileSync(need("LLM_API_KEY_FILE"), "utf8").trim(), model: need("MODEL"),
		// CNY per million tokens; no default: without a price there is no spending limit
		priceIn: num("PRICE_IN_CNY"), priceOut: num("PRICE_OUT_CNY"),
		extra: JSON.parse(env.EXTRA_BODY || "{}"),
		cap: Math.min(num("CAP_CNY", 8), 8), spent: num("SPENT_CNY", 0),
		limitS: Math.min(num("RUN_LIMIT_S", 180), 180), rounds: Math.min(num("ROUNDS", 3), 3),
		tasks: (env.TASKS || "storage,patch,uptime").split(","), groups: (env.GROUPS_ || "A,B").split(","),
		storageGb: num("EXPECT_STORAGE_GB", 0) || undefined,
		serial: serial(), gatewayUrl: env.GATEWAY_URL || "", busyS: num("BUSY_WAIT_S", 150),
	};
}
