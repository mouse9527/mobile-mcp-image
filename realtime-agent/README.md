# realtime-agent

Lets a realtime vision model (`qwen3.8-omni-flash-realtime`) look for products and prices in Taobao on the phone: newest
screenshot → model → one action through the phone MCP lease gateway → next screenshot, until the task is done. A trial, to
measure how long a step takes and how well the model hits: not part of the image, not used by anything else. **It has not
touched a real phone yet**; everything below is tested against a fake phone and a fake model only.

Browsing only. No cart, no options, no other app, and no switch to turn them on. What must not be touched is decided in code
(`lib/rules.js`), not in the prompt. Not every wrong tap is prevented, see *Known limits*.

## Start

Node.js ≥ 22.4, no dependencies.

```bash
export PHONE_MCP_URL=...   # the lease gateway, or an MCP gateway in front of it that forwards x-phone-holder
export PHONE_MCP_KEY=...   # only if that endpoint wants a bearer key
export REALTIME_URL=...    # wss://…/v1/realtime
export REALTIME_KEY=...
export REALTIME_MODEL=...  # optional: the same model with a provider prefix, e.g. openai/qwen3.8-omni-flash-realtime

node run.js --goal "搜索抽纸，读出前三个商品的名称和价格" --ledger /tmp/test/ledger.jsonl --out /tmp/test/run1
```

| Option | Default | Highest |
|---|---|---|
| `--goal` | required | |
| `--ledger` | required: **one file for all runs of a test**; the cost limit counts across them | |
| `--max-steps` | 40 | 200 |
| `--max-minutes` | 10 | 30 |
| `--max-cost` | CNY 27, the whole ledger | 27 |
| `--out` | a new directory in the system's temp directory | |
| `--holder` | random per run; the same for the whole run | |

Tools a restricted key has to allow: `mobile_list_available_devices`, `mobile_get_screen_size`, `mobile_get_foreground_app`,
`mobile_take_screenshot`, `mobile_batch_commands`, `lease_status`, `lease_release`. Every action goes through
`mobile_batch_commands`, one per call.

## Stop

Any of these ends the run and releases the phone: `SIGTERM` / `SIGINT` (Ctrl-C), creating the file `STOP` in the `--out`
directory, the step / time / cost limit.

- After a stop no further action is sent. The one already on its way cannot be recalled; the phone is released when it has
  ended (its request times out after 20 s).
- If an action is never confirmed (timeout, lost connection), the phone is not released: the tap might still arrive in the
  next user's screen. `summary.json` says so, the exit code is 7, and the gateway frees the phone by itself `LEASE_IDLE_S`
  (120 s) after that call has ended there. The same after `SIGKILL`.
- Cost: a request is sent only if the most it can cost still fits under the limit: the whole history again at the audio
  price, plus the longest answer the model can give (65,536 tokens, from the API documentation) at the text price. That is
  about CNY 0.4, so runs end somewhat below the limit. No request is sent unless the server confirms `max_tokens` and
  text-only output (in `output_modalities` if it is there, else in `modalities`). Usage above a booked bound, any output
  that is not text, or numbers that cannot be used end the run; what was booked is then not lowered.

Exit code: 0 done, 2 the model gave up, 3 ended by a rule, 4 stopped, 5 error, 6 phone busy, 7 the release was not
confirmed, 64 wrong usage. "Done" is what the model says; whether the prices are right is for a person to check.

## One step

1. Screenshot (JPEG, long side 1184, at most 226 KB as Base64), then the foreground app. Not Taobao, or a known checkout /
   login activity: the picture is not sent and the run ends.
2. Text + silence + picture + `commit` + `response.create`; wait for the answer. Tool results are never sent back.
3. One reading: all elements, then the foreground app. The rules judge the action on it.
4. The action, directly after that.

A new session starts after 20 turns, and after any error, close or timeout (3 reconnects in a row, then the run ends);
it gets the goal, the last 30 actions and the model's notes.

## Rules

**The run ends:**

| Seen | Rule |
|---|---|
| Another app or the notification shade in front | `foreign_app` |
| A checkout / payment page: by its texts, its activity, or the model says so | `checkout_page`, `checkout_seen` |
| Captcha, login, SMS code, face, account risk: likewise | `verify_*`, `login`, `*_seen` |
| Three refusals in a row at the same place | `repeated` |

**The action is not carried out**, the model is told why and goes on:

| Action | Rule |
|---|---|
| A tap in the lowest 12 % of the screen, on every page: that is where the purchase bar is (it begins at 91.5 % on a real product page). If a purchase button is found higher up, from there down | `bottom_band` |
| A tap on a text, or a button around it, about buying, ordering, paying, the cart, coupons or 领; or the model says that is what it taps | `buy_button` |
| Anything but 返回 while a popup is open: fewer than 3 texts can be read (so it is with Taobao's options sheet), 确定 / 取消 / 数量 … or a button of a popup Taobao is known to open by itself (淘金币 · 领, 开心收下 …) on the page, a second window, or the model says so | `popup_open` |
| 关闭, 跳过, 提交 … | `popup_button` |
| Addresses, settings, customer service, favourites, installs … | `out_of_scope` |
| Typing anywhere but a focused search box; into one that is not empty (nothing is erased: that would be many key presses after one reading) | `no_search_box`, `box_not_empty` |

## Known limits

Accepted for this trial:

- **Advertisements, floating pictures and unrelated pages may be tapped.** An element without text says nothing about what it
  does, and nothing tells a container from a layer over it.
- **A popup that is only a picture**, over a page that can be read, is noticed only if the model says so. Then its buttons
  could be tapped; the bottom band stays closed.
- A promotion block that looks like a search result (large, much text) is opened like one, even with 先用后付 or 领券 in it. Outright
  commands (立即购买, 去结算 …) in it are refused.
- **Between the reading and the tap** there is one round trip in which the screen can change.
- The texts of checkout and verification pages come from the notes in `../guide/`, not from a run of this program.

## Records

In `--out`, mode 0600:

- `steps.jsonl`: per step `frame_ms` (screenshot and foreground app), `model_ms`, `check_ms` (reading and rules), `act_ms`,
  `total_ms` (with the 0.7 s wait for the page to settle), the point, what the model
  aimed at (`target`) and what is written there (`landing`), the refusal, the cost so far
- `summary.json`: result, steps, actions, refusals per rule, the median of each time, cost, whether the phone was released

Screenshots stay in memory and are never written to disk. The two files hold on-screen text: do not publish them, delete them
with the environment. stdout / stderr carry no on-screen text.

## Tests

`.github/workflows/realtime-agent.yml`: `node --test "realtime-agent/test/*.test.js"`, with the real `../gateway.js`
between the program and the fake phone.
