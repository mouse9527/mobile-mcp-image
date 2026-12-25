"""stream.py against a fake server that speaks the same protocol: signalling over HTTP, video and events over WebRTC."""
import asyncio, json, tempfile, time, unittest
from pathlib import Path

from aiohttp import web
from aiortc import RTCPeerConnection, RTCSessionDescription

import stream

KEY = "test-key-not-real"


class Server:
    """reads the number from the black and white fields, finds the button by its colour"""

    def __init__(self, mode="good"):
        self.mode, self.pcs, self.frames, self.asked, self.results, self.usage, self.connections = mode, [], [], 0, 0, 500, 0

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

        def send(ev):
            events.send(json.dumps(ev))

        @events.on("open")
        def _():
            send({"type": "session.created"})

        @pc.on("track")
        def _(track):
            if track.kind == "video":
                asyncio.ensure_future(self.watch(track))

        async def answer():
            await asyncio.sleep(0.3)
            code, point = self.read(time.monotonic() - (1.5 if self.mode == "old" else 0))
            self.usage += 30
            send({"type": "response.created"})
            send({"type": "response.function_call_arguments.done", "call_id": f"c{self.asked}", "arguments": json.dumps({"number": code, "point": point})})
            usage = {"input_tokens": self.usage + int(1000 * (time.monotonic() - start)), "output_tokens": 30}
            send({"type": "response.done", "response": {"status": "completed", **({} if self.mode == "no usage" else {"usage": usage})}})

        @pc.on("datachannel")
        def _(ch):
            @ch.on("message")
            def _(m):
                ev = json.loads(m)
                if ev["type"] == "session.update":
                    self.session = ev["session"]
                    send({"type": "session.updated", "session": ev["session"]})
                if ev["type"] == "conversation.item.create" and ev["item"]["type"] == "function_call_output":
                    self.results += 1
                if ev["type"] == "response.create":
                    self.asked += 1
                    if self.mode != "mute":
                        asyncio.ensure_future(answer())

        await pc.setRemoteDescription(RTCSessionDescription(sdp=await req.text(), type="offer"))
        await pc.setLocalDescription(await pc.createAnswer())
        return web.Response(text=pc.localDescription.sdp, content_type="application/sdp")

    async def watch(self, track):
        while True:
            try:
                frame = await track.recv()
            except Exception:
                return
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
        stream.SECRETS[:] = [KEY]
        self.dir = Path(tempfile.mkdtemp())

    async def go(self, mode="good", key=KEY, **more):
        async with Server(mode) as s:
            r = await stream.run(self.dir, s.url, key, barcode=True, **more)
        print(mode, json.dumps({k: r[k] for k in ("ended", "seconds", "summary")}, ensure_ascii=False))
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
        self.assertGreaterEqual(s.results, 7)
        self.assertRegex((self.dir / "events.jsonl").read_text(), r'"outbound-rtp", "packetsSent": [1-9]')
        self.assertEqual((s.session["modalities"], s.session["turn_detection"]["type"]), (["text"], "server_vad"))

    async def test_no_answer_without_speech(self):
        s, r = await self.go("mute")
        self.assertIn("no answer without speech", r["ended"])
        self.assertEqual((s.asked, s.connections, r["summary"]["useful"], r["summary"]["cost_cny"]), (3, 1, False, 0))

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
