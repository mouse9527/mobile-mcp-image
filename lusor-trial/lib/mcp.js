// The few lines of MCP over HTTP that are needed to call the phone service.
export class Mcp {
	constructor(url) { this.url = url; this.id = 0; }
	async rpc(method, params, timeout = 60000) {
		const r = await fetch(this.url, { method: "POST", signal: AbortSignal.timeout(timeout), body: JSON.stringify({ jsonrpc: "2.0", id: ++this.id, method, params }),
			headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-phone-holder": "lusor-trial" } });
		const raw = await r.text();
		const msg = JSON.parse(/^data: (.*)$/m.exec(raw)?.[1] || raw);
		if (msg.error) throw new Error(msg.error.message);
		return msg.result;
	}
	init() { return this.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "lusor-trial", version: "0" } }); }
	async tools() { return (await this.rpc("tools/list", {})).tools; }
	async call(name, args) {
		const r = await this.rpc("tools/call", { name, arguments: args });
		return { text: (r.content || []).map((c) => c.text || "").join("\n"), error: !!r.isError };
	}
}
