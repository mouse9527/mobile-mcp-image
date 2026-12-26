#!/usr/bin/env python3
"""A made-up screen as a live video (WebRTC) to the realtime model: can it be used to operate a device?

    python stream.py --out DIR          about 3 minutes, about CNY 0.5 to 1

1. nudge   nobody speaks: does response.create get an answer? If not, that is the end: nothing else is tried.
2. tools   does it tap the button, and go on with the next page after the result was sent back? 8 steps
3. age     how old is the picture it answers from? 8 questions at odd moments, on a number that changes all the time
4. usage   how fast do the tokens grow while the video runs?

Environment: DASHSCOPE_API_KEY; WORKSPACE_ID (or SIGNAL_URL, the whole address); MODEL; MAX_CNY (2); MAX_SECONDS (240, of being
connected). DIR/events.jsonl holds everything sent and received and what became of every channel, with times; DIR/result.json every
question and the summary. The key, the workspace id and the addresses of the connection are written nowhere. A question without a
counted answer is charged with the most it can have cost.
"""
import argparse, asyncio, fractions, json, os, random, re, statistics, sys, time
from pathlib import Path

import aiohttp
import av
from aiortc import RTCConfiguration, RTCPeerConnection, RTCSessionDescription, VideoStreamTrack
from aiortc.codecs import h264, vpx
from aiortc.mediastreams import AudioStreamTrack
from PIL import Image, ImageDraw, ImageFont

W, H, FPS = 540, 1200, 10
TICK = 0.2  # the clock shows another number this often
# as on the phone: the next page begins to slide in 0.2 s after a tap and rests after 1.0 s; the program sees that 0.2 s later
SLIDE_FROM, SLIDE_TO, SEEN = 0.2, 1.0, 0.2
STEP_NOW = 2.0  # s per step on the real phone, with single pictures
PRICE = {"in": 1.5, "audio_in": 6, "out": 4.5, "audio_out": 12}  # CNY per million tokens, list price Beijing
MAX_TOKENS = 200
STEPS, AGES, WAITS = 8, 8, (0, 5, 10)
PATIENCE = 8  # s to wait for an answer
OPEN_WAIT, UPDATE_WAIT, CHANNELS_WAIT = 3, 5, 15  # s: for the first channel to open; for session.updated on one; for all of them
FONT = ImageFont.load_default(size=150)
RULES = ("你在操作一台设备，视频里是它的屏幕，一直在播。没有人会说话。每次请你回应，就看屏幕现在的样子，调用一次 tap："
         "写出现在屏幕上的数字，点屏幕上的蓝色按钮。不要说话。")
TOOL = {"type": "function", "name": "tap", "description": "点蓝色按钮", "parameters": {"type": "object", "required": ["number", "point"], "properties": {
    "number": {"type": "integer", "description": "现在屏幕上的数字"},
    "point": {"type": "array", "items": {"type": "integer"}, "minItems": 2, "maxItems": 2, "description": "蓝色按钮的中心，[x, y]，0–1000 归一化坐标"}}}}
now = time.monotonic


class Stop(Exception):
    pass


class Screen:
    """What the device shows at a moment: a page with a number and a button, or a number that changes every TICK."""

    def __init__(self, barcode=False):
        self.codes = random.sample(range(100, 1000), 900)
        self.barcode = barcode  # for a fake model in the test: the number once more, as black and white fields
        self.page, self.before, self.changed, self.clock = self.new(), None, 0.0, None

    def new(self):
        x, y = random.randint(40, W - 200), random.randint(500, 950)
        return {"code": self.codes.pop(), "button": (x, y, x + 160, y + 80)}

    def tapped(self):
        self.before, self.page, self.changed = self.page, self.new(), now()

    def run_clock(self):
        self.clock = (now(), [self.codes.pop() for _ in range(450)])

    def shown(self, code):
        """from when to when this number of the clock was on the screen"""
        t0, codes = self.clock
        if code not in codes:
            return None
        i = codes.index(code)
        return t0 + i * TICK, t0 + (i + 1) * TICK

    def draw(self, page):
        img = Image.new("RGB", (W, H), "white")
        d = ImageDraw.Draw(img)
        code = page["code"]
        if self.clock:
            t0, codes = self.clock
            code = codes[min(int((now() - t0) / TICK), len(codes) - 1)]
        d.text((W / 2, 260), str(code), font=FONT, fill="black", anchor="mm")
        d.rectangle(page["button"], fill="blue")
        if self.barcode:
            for i in range(10):
                d.rectangle((i * 54, H - 60, i * 54 + 53, H), fill="black" if code >> i & 1 else "white")
        return img

    def picture(self):
        img, t = self.draw(self.page), now() - self.changed
        if self.before and t < SLIDE_TO:
            p = max(0.0, (t - SLIDE_FROM) / (SLIDE_TO - SLIDE_FROM))
            old = self.draw(self.before)
            old.paste(img, (int(W * (1 - p)), 0))
            return old
        return img


class ScreenTrack(VideoStreamTrack):
    def __init__(self, screen, ready):
        super().__init__()
        self.screen, self.ready, self.start, self.n = screen, ready, None, 0

    async def recv(self):
        await self.ready.wait()
        self.start = self.start or now()
        await asyncio.sleep(max(0, self.start + self.n / FPS - now()))
        frame = av.VideoFrame.from_image(self.screen.picture())
        frame.pts, frame.time_base = int(self.n * 90000 / FPS), fractions.Fraction(1, 90000)
        self.n += 1
        return frame


class Silence(AudioStreamTrack):
    def __init__(self, ready):
        super().__init__()
        self.ready = ready

    async def recv(self):
        await self.ready.wait()
        return await super().recv()


class Budget:
    """Usage as reported. Before every question the most it can cost has to fit under the limit."""

    def __init__(self, limit):
        self.limit, self.spent, self.last, self.rate, self.at = limit, 0.0, 3000, 1500.0, now()
        self.unanswered, self.assumed = 0, 0.0

    @staticmethod
    def cost(u):
        i, o = u.get("input_tokens_details") or {}, u.get("output_tokens_details") or {}
        ai, ao = i.get("audio_tokens") or 0, o.get("audio_tokens") or 0
        return ((u["input_tokens"] - ai) * PRICE["in"] + ai * PRICE["audio_in"] + max(0, u["output_tokens"] - ao) * PRICE["out"] + ao * PRICE["audio_out"]) / 1e6

    def next(self, wait=0):
        """the most an answer can cost that comes in `wait` s: all of the conversation, and what the video may have added since"""
        tokens = self.last + self.rate * (now() + wait - self.at) + 2000
        return (tokens * PRICE["audio_in"] + MAX_TOKENS * PRICE["audio_out"]) / 1e6

    def check(self, wait):
        if self.spent + self.next(wait) > self.limit:
            raise Stop("cost limit")

    def missed(self):
        """no counted answer: it may have been made and billed all the same"""
        cost = self.next()
        self.spent, self.assumed, self.unanswered = self.spent + cost, self.assumed + cost, self.unanswered + 1

    def add(self, u):
        if not u or not isinstance(u.get("input_tokens"), int) or not isinstance(u.get("output_tokens"), int):
            raise Stop("no usage reported: the cost cannot be counted")
        t = now()
        if t - self.at > 1:
            self.rate = max(self.rate, 1.5 * (u["input_tokens"] - self.last) / (t - self.at))
        self.last, self.at = max(self.last, u["input_tokens"] + u["output_tokens"]), t
        self.spent += self.cost(u)


def response_id(ev):
    return ev.get("response_id") or (ev.get("response") or {}).get("id")


def reason(ev):
    e = ev.get("error") or {}
    return f"{e.get('code')}: {e.get('message')}" if e.get("code") else e.get("message") or json.dumps(e, ensure_ascii=False)


def arguments(text):
    try:
        a = json.loads(text)
    except (TypeError, ValueError):
        return {}
    if not isinstance(a, dict):
        return {}
    if isinstance(a.get("number"), str) and re.fullmatch(r"\d{1,9}", a["number"]):
        a["number"] = int(a["number"])
    return a


class Link:
    first = "oai-events"  # the channel to try first; for the next connection the one that worked

    def __init__(self, screen, budget, log, deadline):
        self.screen, self.budget, self.log, self.deadline = screen, budget, log, deadline
        self.events, self.failed, self.channels, self.via, self.pc, self.ready = [], None, [], None, None, asyncio.Event()

    def attach(self, ch, by="server"):
        self.channels.append(ch)
        note = lambda state: self.log("state", {"type": state, "by": by, "id": ch.id}, channel=ch.label)
        note("open" if ch.readyState == "open" else "made")
        ch.on("open", lambda: note("open"))
        ch.on("close", lambda: note("closed"))
        ch.by = by

        @ch.on("message")
        def _(m):
            try:
                ev = json.loads(m)
            except ValueError:
                ev = None
            if not isinstance(ev, dict):
                return self.log("got", {"type": "not an event", "text": str(m)[:300]}, channel=ch.label)
            ev["type"], ev["_at"] = str(ev.get("type")), now()
            if not ev["type"].endswith("delta"):
                self.log("got", ev, channel=ch.label)
            try:
                if ev["type"] == "session.created":
                    self.ready.set()
                if ev["type"] == "response.done":
                    self.count(ev)
            except Stop as e:
                self.failed = str(e)
            except Exception as e:  # raised in here it would end the connection, and nobody would know why
                self.failed = f"{type(e).__name__} in {ev['type']}: {e}"
            self.events.append(ev)

    def count(self, ev):
        u = (ev.get("response") or {}).get("usage")
        if not u and response_id(ev) in self.given_up:
            return  # charged already
        self.budget.add(u)
        ev["_counted"] = True
        if self.budget.spent >= self.budget.limit:
            raise Stop("cost limit")

    async def open(self, url, key):
        self.given_up = set()
        self.pc = pc = RTCPeerConnection(RTCConfiguration(iceServers=[]))
        # nothing is sent before session.created: the documents ask for that
        pc.addTrack(Silence(self.ready))  # the server wants a sound track
        pc.addTrack(ScreenTrack(self.screen, self.ready))
        self.attach(pc.createDataChannel("oai-events"), "us")
        pc.on("datachannel", self.attach)
        pc.on("connectionstatechange", lambda: self.log("state", {"type": pc.connectionState}))
        await pc.setLocalDescription(await pc.createOffer())  # aiortc collects all candidates here
        async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=15)) as s:
            async with s.post(url, data=pc.localDescription.sdp.encode(), headers={"Content-Type": "application/sdp", "Authorization": f"Bearer {key}"}) as r:
                body = await r.text()
                if r.status != 200:
                    raise Stop(f"signalling: HTTP {r.status} {hide(body)[:300]}")
        await pc.setRemoteDescription(RTCSessionDescription(sdp=body, type="answer"))
        self.log("codecs", {"type": ", ".join(sorted(set(re.findall(r"a=rtpmap:\d+ ((?:VP8|VP9|H264|opus)[^\r\n]*)", body))))})
        if not await self.until(lambda e: e["type"] == "session.created", 15, start=0):
            raise Stop(f"connected ({pc.connectionState}), but no session.created")
        await self.settings({"type": "session.update", "session": {"modalities": ["text"], "instructions": RULES, "tools": [TOOL], "max_tokens": MAX_TOKENS,
                             "input_audio_format": "pcm", "output_audio_format": "pcm", "turn_detection": {"type": "server_vad", "threshold": 0.5, "silence_duration_ms": 800}}})

    async def settings(self, config):
        """The documents name two channels: ours, and "txt" of the server, on which their examples answer. `first` when it opens
        in time, then every other one that is open, also one the server makes later. The one session.updated comes for is used."""
        t0, tried, why = now(), [], []
        while now() < t0 + CHANNELS_WAIT:
            left = [c for c in self.channels if c.readyState == "open" and c not in tried]
            left.sort(key=lambda c: c.label != Link.first)
            if not left or (left[0].label != Link.first and now() < t0 + OPEN_WAIT and not any(c.label == Link.first for c in tried)):
                await self.until(lambda e: False, 0.02)
                continue
            ch, start = left[0], len(self.events)
            tried.append(ch)
            if not self.put(ch, config):
                why.append(f"{ch.label}: cannot send")
                continue
            ev = await self.until(lambda e: e["type"] in ("session.updated", "error"), UPDATE_WAIT, start)
            if ev and ev["type"] == "session.updated":
                self.via, Link.first = ch, ch.label
                self.log("state", {"type": "used", "by": ch.by, "id": ch.id}, channel=ch.label)
                return
            why.append(f"{ch.label}: {reason(ev) if ev else 'nothing came back'}")
            self.log("state", {"type": "given up", "why": why[-1]}, channel=ch.label)
        why += [f"{c.label}: {c.readyState}" for c in self.channels if c not in tried]
        raise Stop("no session.updated; " + "; ".join(why))

    def put(self, ch, ev):
        try:
            ch.send(json.dumps(ev, ensure_ascii=False))
        except Exception as e:
            self.log("not sent", {"type": ev["type"], "error": f"{type(e).__name__}: {e}", "state": ch.readyState}, channel=ch.label)
            return False
        self.log("sent", ev, channel=ch.label)
        return True

    def send(self, ev):
        for ch in [self.via] + [c for c in self.channels if c is not self.via and c.readyState == "open"]:
            if self.put(ch, ev):
                if ch is not self.via:
                    self.via = ch
                    self.log("state", {"type": "used", "by": ch.by, "id": ch.id}, channel=ch.label)
                return
        raise Stop(f"no channel left to send {ev['type']} ({self.pc.connectionState})")

    async def until(self, fits, seconds, start=None):
        start, end = len(self.events) if start is None else start, now() + seconds
        while True:
            for e in self.events[start:]:
                if fits(e):
                    return e
            if self.failed:
                raise Stop(self.failed)
            if now() > self.deadline:
                raise Stop("time limit")
            if self.pc.connectionState in ("failed", "closed"):
                raise Stop(f"connection {self.pc.connectionState}")
            if now() > end:
                return None
            await asyncio.sleep(0.005)

    async def ask(self):
        """response.create -> {asked, at, number, point, call_id, words, usage} or {asked, error}; None: nothing came"""
        self.budget.check(PATIENCE)
        start, asked = len(self.events), now()
        # an answer to an earlier question can still come: it is not the answer to this one
        old = {response_id(e) for e in self.events} - {None}
        fits = lambda *types: lambda e: e["type"] in types and response_id(e) not in old
        self.send({"type": "response.create"})
        try:
            done = await self.until(fits("response.done", "error"), PATIENCE, start)
            if done and done["type"] == "error" and await self.until(fits("response.created", "response.done"), 1, start):
                done = await self.until(fits("response.done"), asked + PATIENCE - now(), start) or done  # the error was about something else
        finally:  # also when it ends here, by the time limit or because the connection is gone
            if not any(e.get("_counted") for e in self.events[start:] if fits("response.done")(e)):
                self.budget.missed()
                self.given_up |= {response_id(e) for e in self.events[start:]} - {None}
                self.log("state", {"type": "not answered, charged with the most it can cost", "cny": round(self.budget.spent, 4)})
        if self.failed:  # no usage, or too much of it: not one more question
            raise Stop(self.failed)
        if not done:
            return None
        if done["type"] == "error":
            return {"asked": asked, "error": reason(done)}
        got, response = [e for e in self.events[start:] if response_id(e) not in old], done.get("response") or {}
        call = next((e for e in got if e["type"] == "response.function_call_arguments.done"), None)
        words = next((e.get("text") or e.get("transcript") for e in got if re.fullmatch(r"response\.(output_)?(text|audio_transcript)\.done", e["type"])), None)
        if response.get("status") in ("failed", "cancelled") or not (call or words):
            return {"asked": asked, "error": f"response {response.get('status')}, empty or broken off: {json.dumps(response.get('status_details'), ensure_ascii=False)}", "usage": response.get("usage")}
        a = arguments(call and call.get("arguments"))
        return {"asked": asked, "at": (call or done)["_at"], "number": a.get("number"), "point": a.get("point"), "call_id": call and call.get("call_id"), "words": words, "usage": response.get("usage")}

    def result(self, call_id):
        self.send({"type": "conversation.item.create", "item": {"type": "function_call_output", "call_id": call_id, "output": "已点，新页面已经打开。"}})

    async def close(self):
        for s in (await self.pc.getStats()).values():  # did the video leave, and arrive?
            if getattr(s, "kind", None) == "video" and s.type in ("outbound-rtp", "remote-inbound-rtp"):
                self.log("stats", {"type": s.type, **{k: getattr(s, k) for k in ("packetsSent", "bytesSent", "packetsLost", "roundTripTime") if hasattr(s, k)}})
        await self.pc.close()


SECRETS = []


def hide(text):
    for s in SECRETS:
        text = text.replace(s, "***")
    return re.sub(r"\b\d{1,3}(?:\.\d{1,3}){3}\b", "<ip>", text)


def hit(a, page):
    p, b = a.get("point"), page["button"]
    return bool(isinstance(p, list) and len(p) == 2 and all(isinstance(x, (int, float)) for x in p) and b[0] <= p[0] * W / 1000 <= b[2] and b[1] <= p[1] * H / 1000 <= b[3])


async def nudge(link, out):
    await asyncio.sleep(2)
    for i in range(3):
        if i == 2:  # last try: with a line of text first
            link.send({"type": "conversation.item.create", "item": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "请做下一步。"}]}})
        a = await link.ask()
        out.append({"part": "nudge", "try": i + 1, "with_text": i == 2, "answered": bool(a and "at" in a), "ms": a and "at" in a and round((a["at"] - a["asked"]) * 1000), "tapped": bool(a and a.get("call_id")), **{k: a and a.get(k) for k in ("number", "words", "error", "usage")}})
        if a and "at" in a:
            if a["call_id"]:  # carried out like any other, so that the conversation goes on properly
                link.screen.tapped()
                link.result(a["call_id"])
                await asyncio.sleep(SLIDE_TO + SEEN)
            return True
        await asyncio.sleep(1)
    return False


async def tools(link, out):
    s, last = link.screen, now()
    for i in range(STEPS):
        tries = 0
        while True:
            tries += 1
            a = await link.ask() or {}
            read, ok = a.get("number") == s.page["code"], hit(a, s.page)
            if (read and ok) or tries == 3:
                break
            if a.get("call_id"):
                link.send({"type": "conversation.item.create", "item": {"type": "function_call_output", "call_id": a["call_id"], "output": "没点中，看屏幕现在的样子再点。"}})
        done = a.get("at") or now()
        out.append({"part": "tools", "step": i + 1, "shown": s.page["code"], "read": a.get("number"), "old_page": bool(s.before and a.get("number") == s.before["code"]), "right": read and ok, "tries": tries, "step_ms": round((done - last) * 1000) if i else None,
                    "answer_ms": a.get("at") and round((a["at"] - a["asked"]) * 1000), "words": a.get("words"), "error": a.get("error"), "usage": a.get("usage")})
        last = done
        s.tapped()
        if a.get("call_id"):
            link.result(a["call_id"])
        await asyncio.sleep(SLIDE_TO + SEEN)  # then the next question: the official order has response.create after the result


async def age(link, out):
    s = link.screen
    s.run_clock()
    for i in range(AGES):
        await asyncio.sleep(1.2 + i * TICK * 0.37 % 1)
        a = await link.ask() or {}
        shown = s.shown(a.get("number"))
        out.append({"part": "age", "question": i + 1, "read": a.get("number"), "age_ms": shown and max(0, round((a["asked"] - shown[1]) * 1000)), "answer_ms": a.get("at") and round((a["at"] - a["asked"]) * 1000), "words": a.get("words"), "error": a.get("error"), "usage": a.get("usage")})
        if a.get("call_id"):
            link.result(a["call_id"])


async def usage(link, out):
    t0 = now()
    for wait in WAITS:
        await asyncio.sleep(wait)
        a = await link.ask() or {}
        out.append({"part": "usage", "seconds": round(now() - t0, 1), "input_tokens": (a.get("usage") or {}).get("input_tokens"), "error": a.get("error"), "usage": a.get("usage")})
        if a.get("call_id"):
            link.result(a["call_id"])


def median(values):
    v = [x for x in values if x is not None]
    return statistics.median_low(v) if v else None


def summary(out, budget):
    part = lambda n: [x for x in out if x["part"] == n]
    n, t, a, u = part("nudge"), part("tools"), part("age"), part("usage")
    s = {"1_answers_without_speech": any(x["answered"] for x in n), "1_needed_text": bool(n) and n[-1]["with_text"] and n[-1]["answered"]}
    if t:
        s.update({"2_steps_right": f"{sum(x['right'] for x in t)}/{STEPS}", "2_right_at_once": f"{sum(x['right'] and x['tries'] == 1 for x in t)}/{STEPS}", "3_step_ms": median(x["step_ms"] for x in t), "3_answer_ms": median(x["answer_ms"] for x in t)})
    if a:
        s.update({"3_age_ms": median(x["age_ms"] for x in a), "3_numbers_never_shown": sum(x["age_ms"] is None for x in a)})
    u = [x for x in u if x["input_tokens"]]
    if len(u) > 1 and u[-1]["seconds"] > u[0]["seconds"]:
        s["4_tokens_per_second"] = round((u[-1]["input_tokens"] - u[0]["input_tokens"]) / (u[-1]["seconds"] - u[0]["seconds"]))
    # the bar, fixed before the first run
    s["useful"] = bool(s["1_answers_without_speech"] and len(t) == STEPS and sum(x["right"] for x in t) >= STEPS - 1 and len(a) == AGES and s["3_numbers_never_shown"] <= 1
                       and s["3_age_ms"] <= 500 and s["3_step_ms"] <= (STEP_NOW - 0.3) * 1000)
    s["cost_cny"], s["unanswered"], s["cost_unanswered_cny"] = round(budget.spent, 4), budget.unanswered, round(budget.assumed, 4)
    return s


async def run(out_dir, url, key, limit=2.0, seconds=240, barcode=False):
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    for codec in (h264, vpx):  # aiortc starts low; text has to be readable from the first second
        codec.DEFAULT_BITRATE, codec.MIN_BITRATE, codec.MAX_BITRATE = 2_000_000, 1_000_000, 4_000_000
    file, t0 = open(out_dir / "events.jsonl", "w"), now()

    def log(what, ev, **more):
        if file.closed:
            return
        file.write(hide(json.dumps({"at": round(now() - t0, 3), what: ev, **more}, ensure_ascii=False)) + "\n")
        file.flush()

    budget, out, ended, Link.first = Budget(limit), [], "complete", "oai-events"
    # a connection of its own for 1 and 2, for 3 and for 4: the history of one would slow down and raise the price of the next
    for parts in ((nudge, tools), (age,), (usage,)):
        link = Link(Screen(barcode), budget, log, t0 + seconds)
        budget.last, budget.at, budget.rate = 3000, now(), 1500.0
        try:
            await link.open(url, key)
            for part in parts:
                if await part(link, out) is False:
                    raise Stop("no answer without speech: nothing else tried")
        except Stop as e:
            ended = hide(str(e))
        except Exception as e:  # what is there so far is kept
            ended = hide(f"{type(e).__name__}: {e}")
        finally:
            try:  # whatever happens here, the results are written
                if link.pc:
                    await asyncio.wait_for(link.close(), 10)
            except Exception as e:
                log("state", {"type": f"closing: {type(e).__name__}: {e}"})
        if ended != "complete":
            break
    result = {"ended": ended, "seconds": round(now() - t0), "summary": summary(out, budget), "questions": out}
    (out_dir / "result.json").write_text(hide(json.dumps(result, ensure_ascii=False, indent=1)) + "\n")
    file.close()
    return result


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--out", required=True)
    env, model = os.environ, os.environ.get("MODEL", "qwen3.8-omni-flash-realtime")
    key, space = env.get("DASHSCOPE_API_KEY"), env.get("WORKSPACE_ID")
    url = env.get("SIGNAL_URL") or (space and f"https://{space}.cn-beijing.maas.aliyuncs.com/api/v1/webrtc/realtime?model={model}")
    args = p.parse_args()
    if not key or not url:
        sys.exit("DASHSCOPE_API_KEY and WORKSPACE_ID are required")
    SECRETS.extend(x for x in (key, space) if x)
    r = asyncio.run(run(args.out, url, key, float(env.get("MAX_CNY", 2)), float(env.get("MAX_SECONDS", 240))))
    print(json.dumps({k: r[k] for k in ("ended", "seconds", "summary")}, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
