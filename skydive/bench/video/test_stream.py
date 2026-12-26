"""stream.py against a fake server that speaks the same protocol: signalling over HTTP, video and events over WebRTC."""
import asyncio, json, tempfile, time, unittest
from pathlib import Path

from aiohttp import web
from aiortc import RTCPeerConnection, RTCRtpReceiver, RTCSessionDescription

import stream

KEY = "test-key-not-real"


class Server:
    """reads the number from the black and white fields, finds the button by its colour

    As the real one on 2026-12-26: H264, and session.created comes at once on "txt", a channel of the server. How the channel of
    the client ("oai-events") goes on there is not known: here it opens at once, late, never, or opens and nothing is heard on it."""

    def __init__(self, mode="good"):
        self.mode, self.pcs, self.frames, self.asked, self.results, self.usage, self.connections = mode, [], [], 0, 0, 500, 0
        self.heard, self.media_early = [], False

    async def __aenter__(self):
        app = web.Application()
        app.router.add_post("/api/v1/webrtc/realtime", self.offer)
        self.runner = web.AppRunner(app)
        await self.runner.setup()
        site = web.TCPSite(self.runner, "127.0.0.1", 0)
        await site.start()
        self.url = f"http://127.0.0.1:{site._server.sockets[0].getsockname()[1]}/api/v1/webrtc/realtime?model=fake"
        return self

    async def __aexit__(self, *_):
        for pc in self.pcs:
            await pc.close()
        await self.runner.cleanup()

    async def offer(self, req):
        if req.headers.get("Authorization") != f"Bearer {KEY}":
            return web.json_response({"code": "InvalidApiKey", "message": f"bad key {req.headers.get('Authorization')}"}, status=401)
        assert req.content_type == "application/sdp"
        self.connections += 1
        pc, start = RTCPeerConnection(), time.monotonic()
        self.pcs.append(pc)
        self.frames = []
        events = pc.createDataChannel("txt")
        created = []

        def send(ev):
            events.send(json.dumps(ev))

        @events.on("open")
        def _():
            send({"type": "session.created"})
            created.append(1)
            if self.mode == "new channel":
                asyncio.get_running_loop().call_later(1, lambda: listen(pc.createDataChannel("control")))

        if self.mode in ("late", "never", "new channel"):  # the request to open "oai-events" is heard late, or not at all
            receive = pc.sctp._data_channel_receive

            async def slow(stream, protocol, data):
                if protocol != 50 or data[0] != 3:
                    await receive(stream, protocol, data)
                elif self.mode == "late":
                    asyncio.get_running_loop().call_later(1, lambda: asyncio.ensure_future(receive(stream, protocol, data)))

            pc.sctp._data_channel_receive = slow

        @pc.on("track")
        def _(track):
            if track.kind == "video":
                asyncio.ensure_future(self.watch(track, created))

        async def answer(n):
            rid = f"r{n}"
            if self.mode == "refused once" and n == 1:
                return send({"type": "error", "error": {"code": "invalid_value", "message": "not now"}})
            if self.mode == "failed":
                return send({"type": "response.done", "response": {"id": rid, "status": "failed", "status_details": {"error": {"message": "too busy"}}, "usage": {"input_tokens": 0, "output_tokens": 0}}})
            if self.mode == "slow once" and n == 2:  # begun, but not done before the program gives up; then with an old number
                send({"type": "response.created", "response": {"id": rid}})
                await asyncio.sleep(stream.PATIENCE + 0.1)
                send({"type": "response.function_call_arguments.done", "response_id": rid, "call_id": "late", "arguments": json.dumps({"number": 1, "point": [0, 0]})})
                return send({"type": "response.done", "response": {"id": rid, "status": "completed", "usage": {"input_tokens": 900, "output_tokens": 30}}})
            await asyncio.sleep(0.3)
            code, point = self.read(time.monotonic() - (1.5 if self.mode == "old" else 0))
            self.usage += 30
            send({"type": "response.created", "response": {"id": rid}})
            send({"type": "response.function_call_arguments.done", "response_id": rid, "call_id": f"c{n}", "arguments": json.dumps({"number": code, "point": point})})
            usage = {"input_tokens": self.usage + int(1000 * (time.monotonic() - start)), "output_tokens": 30}
            send({"type": "response.done", "response": {"id": rid, "status": "completed", **({} if self.mode == "no usage" else {"usage": usage})}})

        def listen(ch):
            @ch.on("message")
            def _(m):
                ev = json.loads(m)
                self.heard.append((ch.label, ev["type"]))
                if (self.mode == "deaf" and ch.label == "oai-events") or (self.mode == "new channel" and ch.label != "control"):
                    return
                if self.mode == "refuses" and ev["type"] == "session.update":
                    return send({"type": "error", "error": {"code": "invalid_value", "message": "max_tokens is wrong"}})
                if ev["type"] == "session.update":
                    self.session = ev["session"]
                    send({"type": "session.updated", "session": ev["session"]})
                if ev["type"] == "conversation.item.create" and ev["item"]["type"] == "function_call_output":
                    self.results += 1
                if ev["type"] == "response.create":
                    self.asked += 1
                    if self.mode != "mute":
                        asyncio.ensure_future(answer(self.asked))

        listen(events)
        pc.on("datachannel", listen)
        await pc.setRemoteDescription(RTCSessionDescription(sdp=await req.text(), type="offer"))
        for t in pc.getTransceivers():
            if t.kind == "video":
                t.setCodecPreferences([c for c in RTCRtpReceiver.getCapabilities("video").codecs if c.mimeType == "video/H264"])
        await pc.setLocalDescription(await pc.createAnswer())
        return web.Response(text=pc.localDescription.sdp, content_type="application/sdp")

    async def watch(self, track, created):
        while True:
            try:
                frame = await track.recv()
            except Exception:
                return
            self.media_early |= not created
            self.frames = [f for f in self.frames if f[0] > time.monotonic() - 3] + [(time.monotonic(), frame.to_image())]

    def read(self, at):
        img = [f for t, f in self.frames if t <= at][-1] if any(t <= at for t, _ in self.frames) else self.frames[0][1]
        w, h = img.size
        code = sum(1 << i for i in range(10) if sum(img.getpixel((int((i * 54 + 27) * w / 540), h - 30))) < 384)
        blue = [(x, y) for x in range(0, w, 8) for y in range(0, h, 8) if img.getpixel((x, y))[2] > 180 and img.getpixel((x, y))[0] < 80]
        return code, [int(sum(p[i] for p in blue) / len(blue) * 1000 / (w, h)[i]) for i in (0, 1)] if blue else [0, 0]


class Test(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        stream.STEPS, stream.AGES, stream.WAITS = 3, 4, (0, 2)
        stream.OPEN_WAIT, stream.UPDATE_WAIT, stream.CHANNELS_WAIT, stream.PATIENCE = 2, 1.5, 6, 4
        stream.SECRETS[:] = [KEY]
        self.dir = Path(tempfile.mkdtemp())

    async def go(self, mode="good", key=KEY, **more):
        async with Server(mode) as s:
            r = await stream.run(self.dir, s.url, key, barcode=True, **more)
        print(mode, json.dumps({k: r[k] for k in ("ended", "seconds", "summary")}, ensure_ascii=False))
        self.log = [json.loads(x) for x in (self.dir / "events.jsonl").read_text().splitlines()]
        files = (self.dir / "events.jsonl").read_text() + (self.dir / "result.json").read_text()
        self.assertNotIn(KEY, files)
        self.assertNotRegex(files, r"\b\d{1,3}(\.\d{1,3}){3}\b")
        return s, r

    async def test_works(self):
        s, r = await self.go()
        self.assertEqual(r["ended"], "complete")
        t = r["summary"]
        self.assertEqual((t["2_steps_right"], t["2_right_at_once"], t["1_needed_text"], s.connections), ("3/3", "3/3", False, 3))
        self.assertLessEqual(t["3_age_ms"], 500)
        self.assertTrue(1200 < t["3_step_ms"] < 1800, t)
        self.assertTrue(500 < t["4_tokens_per_second"] < 2000, t)
        self.assertTrue(t["useful"])
        self.assertFalse(s.media_early)
        self.assertEqual((t["unanswered"], t["cost_unanswered_cny"]), (0, 0))
        self.assertGreaterEqual(s.results, 7)
        self.assertRegex((self.dir / "events.jsonl").read_text(), r'"outbound-rtp", "packetsSent": [1-9]')
        self.assertEqual((s.session["modalities"], s.session["turn_detection"]["type"]), (["text"], "server_vad"))

    def channel(self, state):
        return [(x["channel"], x["state"].get("by")) for x in self.log if "state" in x and x["state"]["type"] == state and "channel" in x]

    async def test_channel_opens_late(self):
        s, r = await self.go("late")
        self.assertEqual((r["ended"], r["summary"]["2_steps_right"]), ("complete", "3/3"))
        self.assertEqual({x[0] for x in s.heard}, {"oai-events"})
        self.assertIn(("oai-events", "us"), self.channel("open"))
        self.assertIn(("oai-events", "us"), self.channel("used"))

    async def test_channel_never_opens(self):
        s, r = await self.go("never")
        self.assertEqual((r["ended"], r["summary"]["2_steps_right"]), ("complete", "3/3"))
        self.assertEqual({x[0] for x in s.heard}, {"txt"})
        self.assertNotIn(("oai-events", "us"), self.channel("open"))
        self.assertIn(("txt", "server"), self.channel("used"))
        waits = [b["at"] - a["at"] for a, b in zip(self.log, self.log[1:]) if (b.get("sent") or {}).get("type") == "session.update"]
        self.assertTrue(waits[0] > 1.5 > waits[1], waits)  # the next connection knows which channel worked

    async def test_nothing_heard_on_the_first_channel(self):
        s, r = await self.go("deaf")
        self.assertEqual((r["ended"], r["summary"]["2_steps_right"]), ("complete", "3/3"))
        self.assertEqual({x for x in s.heard if x[0] == "oai-events"}, {("oai-events", "session.update")})

    async def test_channel_made_later(self):
        s, r = await self.go("new channel")
        self.assertEqual((r["ended"], r["summary"]["2_steps_right"]), ("complete", "3/3"))
        self.assertIn(("control", "server"), self.channel("used"))

    async def test_settings_refused(self):
        s, r = await self.go("refuses")
        self.assertIn("no session.updated", r["ended"])
        self.assertIn("max_tokens is wrong", r["ended"])
        self.assertEqual((s.asked, r["summary"]["cost_cny"]), (0, 0))

    async def test_answer_too_late(self):
        """it is not taken for the answer to the next question, and both are counted"""
        s, r = await self.go("slow once")
        self.assertEqual(r["ended"], "complete")
        self.assertEqual([(x["right"], x["tries"]) for x in r["questions"] if x["part"] == "tools"], [(True, 2), (True, 1), (True, 1)])
        self.assertEqual(r["summary"]["unanswered"], 1)
        self.assertGreater(r["summary"]["cost_unanswered_cny"], 0)

    async def test_refused_and_failed(self):
        s, r = await self.go("refused once")
        self.assertEqual((r["ended"], [x["answered"] for x in r["questions"] if x["part"] == "nudge"]), ("complete", [False, True]))
        self.assertIn("not now", r["questions"][0]["error"])
        s, r = await self.go("failed")
        self.assertIn("no answer without speech", r["ended"])
        self.assertIn("too busy", r["questions"][0]["error"])

    async def test_channel_closes_later(self):
        real = stream.tools

        async def cut(link, out):
            link.via.close()
            while link.via.readyState != "closed":
                await asyncio.sleep(0.01)
            await real(link, out)

        stream.tools = cut
        try:
            s, r = await self.go()
        finally:
            stream.tools = real
        self.assertEqual((r["ended"], r["summary"]["2_steps_right"]), ("complete", "3/3"))
        self.assertIn(("oai-events", "us"), self.channel("closed"))
        self.assertIn(("txt", "response.create"), s.heard)

    async def test_odd_arguments(self):
        self.assertFalse(stream.hit({"point": ["a", None]}, {"button": (0, 0, 1, 1)}))
        self.assertEqual(stream.arguments('[1]'), {})
        self.assertEqual(stream.arguments('{"number": "123"}')["number"], 123)
        self.assertEqual(stream.arguments(None), {})

    async def test_no_answer_without_speech(self):
        s, r = await self.go("mute")
        self.assertIn("no answer without speech", r["ended"])
        self.assertEqual((s.asked, s.connections, r["summary"]["useful"], r["summary"]["unanswered"]), (3, 1, False, 3))
        self.assertGreater(r["summary"]["cost_cny"], 3 * 0.03)  # the most they can have cost
        self.assertEqual(r["summary"]["cost_cny"], r["summary"]["cost_unanswered_cny"])
        s, r = await self.go("mute", limit=0.2)
        self.assertEqual(r["ended"], "cost limit")
        self.assertLessEqual(r["summary"]["cost_cny"], 0.2)
        self.assertLess(s.asked, 3)
        self.assertGreater(s.asked, 0)

    async def test_old_pictures(self):
        _, r = await self.go("old")
        self.assertGreater(r["summary"]["3_age_ms"], 900)
        self.assertFalse(r["summary"]["useful"])

    async def test_no_usage(self):
        s, r = await self.go("no usage")
        self.assertIn("no usage", r["ended"])
        self.assertEqual(s.asked, 1)

    async def test_limits(self):
        s, r = await self.go(limit=0.12)
        self.assertEqual(r["ended"], "cost limit")
        self.assertLessEqual(r["summary"]["cost_cny"], 0.12)
        self.assertGreater(s.asked, 0)
        _, r = await self.go(seconds=6)
        self.assertEqual(r["ended"], "time limit")
        self.assertLess(r["seconds"], 9)

    async def test_wrong_key(self):
        stream.SECRETS.append("wrong-key")
        _, r = await self.go(key="wrong-key")
        self.assertIn("HTTP 401", r["ended"])
        self.assertNotIn("wrong-key", r["ended"])


if __name__ == "__main__":
    unittest.main()
