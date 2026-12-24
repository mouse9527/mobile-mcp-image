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

The first device is a throw-away virtual desktop in the same container. Another device is another file in `devices/` with the
same few functions (listed at the top of `lib/agent.js`), chosen with `DEVICE`.

**There is no protection against wrong taps.** What the model says is done. If the picture did not change after an action, the
model is told so with the next picture, nothing more (`lib/compare.js`). There is a stop, and limits on steps, time and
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

## Records

`OUT_DIR/<id>/screen.mp4` is the recording, `task.json` the steps. Times per step: `wait_ms` (0.7 s for the screen to settle, at
least 1.1 s between two pictures), `connect_ms` (new sessions only), `frame_ms` (until the next picture), `compare_ms` (with
the picture before the action), `model_ms`, `act_ms`, `total_ms`. `unchanged`: so many actions in a row changed nothing.

## Tests

`.github/workflows/skydive.yml` runs `test/` inside the image: the desktop is real, the model is a fake with a fixed script. It
shows that the chain works, not that a model finds its way. Recordings are in the artifact `skydive-recordings`.
