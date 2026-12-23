# realtime-agent

Lets a realtime vision model (`qwen3.8-omni-flash-realtime`) operate the phone: newest screenshot → model → one action
through the phone MCP lease gateway → next screenshot, until the task is done. An experiment: not part of the image, not
used by anything else. **It has never touched a real phone yet**; everything below is tested against a fake phone and a
fake model only.

What it may touch is decided in code (`lib/rules.js`), not in the prompt. When a rule refuses, the run ends.

## Start

Node.js ≥ 22.4, no dependencies.

```bash
export PHONE_MCP_URL=...   # the lease gateway, or an MCP gateway in front of it that forwards x-phone-holder
export PHONE_MCP_KEY=...   # only if that endpoint wants a bearer key
export REALTIME_URL=...    # wss://…/v1/realtime
export REALTIME_KEY=...
export REALTIME_MODEL=...  # optional: the same model with a provider prefix, e.g. openai/qwen3.8-omni-flash-realtime

node run.js --app taobao --goal "搜索抽纸，读出前三个商品的名称和价格" --ledger /tmp/test/ledger.jsonl --out /tmp/test/run1
```

| Option | Default | Highest |
|---|---|---|
| `--app` | required: `taobao` or `pinduoduo` | |
| `--goal` | required | |
| `--ledger` | required: **one file for all runs of a test**; the cost limit counts across them | |
| `--allow-cart` | off | |
| `--max-cart` | 1 item per run | 5 |
| `--max-steps` | 40 | 200 |
| `--max-minutes` | 10 | 30 |
| `--max-cost` | CNY 27, the whole ledger | 27 |
| `--out` | a new directory in the system's temp directory | |
| `--holder` | random per run; the same for the whole run | |

## Stop

Any of these ends the run at once and releases the phone: `SIGTERM` / `SIGINT` (Ctrl-C, `kubectl delete pod`), creating
the file `STOP` in the `--out` directory, the step / time / cost limit. An action already sent to the phone cannot be
recalled; none is sent after the stop. If the process is killed hard (`SIGKILL`), the gateway frees the phone after its
own idle time (`LEASE_IDLE_S`, 120 s).

Exit code: 0 done, 2 the model gave up, 3 refused by a rule, 4 stopped, 5 error, 6 phone busy, 7 the release was not
confirmed, 64 wrong usage.

## One step

1. Screenshot (JPEG, long side 1184, at most 226 KB as Base64), then the foreground app. Not the chosen app, or a known
   checkout / login activity: stop, the picture is not sent.
2. Text + silence + picture + `commit` + `response.create`; wait for the answer. Tool results are never sent back.
3. Foreground app, all elements, foreground app again, in one call. The rules judge **this** reading, not the screenshot.
4. The action, then the foreground app.

A new session starts after 20 turns, and after any error, close or timeout (3 reconnects in a row, then the run ends);
it gets the goal, the last 30 actions and the model's notes.

## Rules

| Refused | Rule |
|---|---|
| Order, pay, group-buy buttons: 提交订单, 立即购买, 去支付, 确认支付, 先用后付, 0 元下单, 免拼购买, 发起拼单 … also split over several texts, in a label, or on a box around the point | `order_button` |
| Anything else in the purchase bar, a price button at the bottom | `purchase_bar` |
| 去结算 | `checkout_entry` |
| Any action on a checkout / payment page | `checkout_page` |
| 确定, 提交, 继续 … (on some options sheets they order) and texts that mix cart and other words | `unclear_button` |
| No readable text under the point; a page with hardly any text | `unknown_target`, `page_unreadable` |
| 加入购物车 without `--allow-cart`, over the limit, or when product / options / quantity cannot be recorded | `cart_*` |
| Changing the quantity | `quantity` |
| Coupons, addresses, settings, deleting, contacting people, permissions, installs | `out_of_scope` |
| Another app in front | `foreign_app` |
| Captcha, login, SMS code, face, account risk | `verify_*`, `login` |
| The model says it is tapping an order button, whatever is there | `order_intent` |
| Typing anywhere but a focused search box | `unknown_target` |

Known limits:

- The word lists and the page recognition come from the notes in `../guide/`, not from a run of this program.
- Between the reading (step 3) and the tap there is a short gap in which the screen can change.
- An overlay without any text is invisible to the rules: the text below it is judged.
- On a search result **card** the words 先用后付, 0元下单, 拼单价, 万人团, 秒杀价, 定金 are taken for tags and do not block a tap on
  the card; a tap on the tag itself is refused, and so is the card when a purchase bar is on the screen.
- Pages whose elements cannot be read (the Taobao cart, for one) end the run.
- If the options sheet only offers 确定, adding to the cart is not possible.

## Records

In `--out`, mode 0600:

- `steps.jsonl`: per step `frame_ms`, `model_ms`, `check_ms`, `act_ms`, `total_ms`, the point, what was under it, the
  refusal, the cost so far
- `cart.jsonl`: written **before** each tap on 加入购物车 (product, options, quantity) and again with the outcome:
  `options_opened` (only the options sheet opened) or `maybe_added`. The list to clean up afterwards is `cart` in
  `summary.json`; it errs on the side of listing too much
- `summary.json`: result, whether the phone was released, totals

Screenshots stay in memory and are never written to disk. The files hold on-screen text: copy out what is needed, do not
publish them, delete them with the environment. stdout / stderr carry no on-screen text.

Cost is counted from the tokens the API reports. Each request is booked at a high estimate before it is sent and
corrected afterwards, so requests that were cut off still count.

## Tests

`.github/workflows/realtime-agent.yml`: `node --test "realtime-agent/test/*.test.js"`, with the real `../gateway.js`
between the program and the fake phone.
