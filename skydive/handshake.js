#!/usr/bin/env node
// Opens one session with the model, checks that the server took "text only" and the output limit, and closes it. Nothing is
// generated, so it costs nothing. Same environment as server.js.
"use strict";
const { RealtimeSession } = require("./lib/model.js");
const { tools, instructions } = require("./lib/prompt.js");

const { REALTIME_URL: url, REALTIME_KEY: key, REALTIME_MODEL: model = "qwen3.8-omni-flash-realtime" } = process.env;
const session = new RealtimeSession({ url, key, model, timeoutMs: 20000, instructions: instructions("握手检查", ""), tools: tools(["enter"]) });
session.open().then(() => { console.log("handshake ok: text only, output limit confirmed"); session.close(); process.exit(0); },
	(e) => { console.error(`handshake failed: ${e.message}`); process.exit(1); });
