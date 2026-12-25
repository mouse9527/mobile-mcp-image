# Skydive

A service that works on a screen by itself: pictures of the screen stream in, an agent inside decides on the next step, the
action goes back to the device, the next picture shows what happened. Give it a goal over HTTP; it finishes it or says that it
cannot. A trial. Nothing else in this repository uses it, and it uses nothing else here.

```
goal / stop --HTTP--> server.js -- lib/agent.js <--WebSocket--> realtime model
                                      |    ^
                 tap swipe type key   v    |  newest picture (JPEG, width, height)
                                   devices/x11.js <--> virtual desktop (Xvfb + XFCE)
```

Two devices so far, chosen with `DEVICE`: `x11`, a throw-away virtual desktop in the same container, and `android`, a phone over
the network (below). Another one is another file in `devices/` with the same few functions (listed at the top of `lib/agent.js`).

**There is no protection against wrong taps.** What the model says is done. If the picture did not change after an action, the
model is told so with the next picture, nothing more (`lib/compare.js`). With every action the model
writes down what it sees; that goes along when a new session starts. "Done" with an answer that is written on the picture ends the
task. Any other "done" is checked: asked once more, in a new session with a new picture; only a second one with the same numbers ends
the task. The answer is in `reason`. An answer that is only words is asked for again more plainly, then in new sessions; after four in a row the task
ends as `gave_up`. There is a stop, and limits on steps, time and
cost.

## Run

```bash
docker build -t skydive skydive
docker run --rm --name skydive -e REALTIME_URL=wss://…/v1/realtime -e REALTIME_KEY=… -v "$PWD/out:/work" skydive

docker exec skydive curl -s localhost:8080/tasks -d '{"goal": "打开设置管理器，进入「外观」，再回到全部设置"}'   # -> id
docker exec skydive curl -s localhost:8080/tasks/<id>                 # progress
docker exec skydive curl -s -X POST localhost:8080/tasks/<id>/stop    # stop, answers when it has ended

docker exec skydive node handshake.js   # only checks the connection to the model, generates nothing
```

| Variable | Default | |
|---|---|---|
| `REALTIME_URL`, `REALTIME_KEY` | required | realtime WebSocket endpoint and its key |
| `REALTIME_MODEL` | `qwen3.8-omni-flash-realtime` | with a provider prefix if the gateway wants one |
| `MAX_CNY` | 5 | cost limit over all tasks in `OUT_DIR` (`ledger.jsonl`), at the list price |
| `MAX_STEPS`, `MAX_SECONDS` | 40, 300 | per task; `max_steps` and `max_seconds` in the request can only lower them |
| `SCREEN` | `720x1184` | size of the virtual desktop |
| `HOST`, `PORT` | `127.0.0.1`, 8080 | there is no login: do not open it to a network |

A request is sent only if the most it can cost (about CNY 0.3) still fits under the limit, so tasks end somewhat below it.

## An Android phone

`devices/android.js` uses the server part of [scrcpy](https://github.com/Genymobile/scrcpy) 5.2 (Apache-2.0): the screen as a video
stream, touches, keys and text on the same connection. The desktop is not needed:

```bash
docker run --rm --init --name skydive -e DEVICE=android -e ANDROID_ADDRESS=<phone>:5555 -e ADB_KEY=/keys/adbkey -v <directory with the key>:/keys:ro \
  -e REALTIME_URL=… -e REALTIME_KEY=… -v "$PWD/out:/work" --entrypoint node skydive server.js
```

- **Connected only while a task runs.** It starts with waking the screen and the first page of the home screen, and ends with the connection closed,
  after a stop too. Other adb connections to the phone go on. A lock screen that asks for a code has to be opened by hand.
- **Nothing is installed, no setting is changed.** One file goes to `/data/local/tmp`; scrcpy deletes it as soon as it has started,
  and its processes end with the connection. Text that is not ASCII goes through the phone's clipboard and replaces what was there.
- **Volume up and down are pressed once at the start**, 4 s after the screen is lit: Xiaomi phones lock the touch screen when
  something covers the sensor at the top, and volume up ends that. The volume is put back then and at the end. It takes about 13 s
  until the first picture goes to the model. If the lock comes later, the model can press `volume_up` itself.
- The key has to be one the phone already trusts (debugging allowed for it). Xiaomi phones also need "USB debugging (Security
  settings)" for taps.
- The recording shows everything that is on the screen.

## Records

`OUT_DIR/<id>/screen.mp4` is the recording, `task.json` the steps. Times per step: `connect_ms` (new sessions only), `wait_ms`
(0.5 s after an action, at least 1.1 s between two pictures), `frame_ms` (until a picture in which nothing moves, at most about
3 s), `compare_ms` (with the picture before the action), `model_ms`, `act_ms`, `total_ms`. `unchanged`: so many actions in a row changed nothing. `said`:
what the model answered instead of an action.

## Bench

`bench/run.js` puts recorded pictures with known answers to the model, to compare ways of asking and other models without a device;
`bench/probe.js` holds three small experiments with the realtime API. Both cost money and stop at `MAX_CNY`. The pictures are not in
this repository.

## Tests

`.github/workflows/skydive.yml` runs `test/` inside the image: the desktop is real, the model is a fake with a fixed script. It
shows that the chain works, not that a model finds its way. A second job does the same on an Android emulator, with settings →
display → back, while another adb connection is in use, and compares the phone's settings, files and processes before and after.
Recordings are in the artifacts `skydive-recordings` and `skydive-android`.
