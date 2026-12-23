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

Any of these ends the run and releases the phone: `SIGTERM` / `SIGINT` (Ctrl-C, `kubectl delete pod`), creating the file
`STOP` in the `--out` directory, the step / time / cost limit.

- Every change (tap, swipe, one key, the text) is its own request. After a stop no further one is sent; the one already on
  its way cannot be recalled. **The phone is released only when that one has ended** (its request times out after 20 s).
- If a change is never confirmed (timeout, lost connection, an error instead of an answer), the phone is not released:
  the tap might still arrive in the next user's screen. `summary.json` says `released: false` and why, the exit code is 7,
  and the gateway frees the phone by itself `LEASE_IDLE_S` (120 s) after that call has ended there. The same after `SIGKILL`.
- Cost: a request is sent only if the most it can cost still fits under the limit: the whole history again at the audio
  price, plus the longest answer the model can give (65,536 tokens, from the API documentation) at the text price. That is
  about CNY 0.4 at the start of a session, so runs end somewhat below the limit. `max_tokens` is set to 2048 as well, and
  the run does not start unless the server confirms it and text-only output. Usage above a booked bound ends the run.

Exit code: 0 done, 2 the model gave up, 3 refused by a rule, 4 stopped, 5 error, 6 phone busy, 7 the release was not
confirmed, 64 wrong usage.

## One step

1. Read the page (foreground app, then all elements), take the picture (JPEG, long side 1184, at most 226 KB as Base64),
   read the page again. Both readings must be allowed pages and nearly the same; otherwise the picture is thrown away and
   taken again (4 tries), or the run ends. Only then it is sent.
2. Text + silence + picture + `commit` + `response.create`; wait for the answer. Tool results are never sent back. With
   every answer the model has to say what kind of page the picture shows; anything but a normal page or a popup ends the run.
3. Read the page a third time. It must still be allowed, still be the page of the picture, and for a tap the elements under
   the point must be exactly the same ones as then (for typing: the same field with the same text). The rules judge this
   reading, and the change is sent directly after it. "Done" counts only after this reading, too, and only on a normal page.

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
| No text under the point | `unknown_target` |
| Anything without text under the point, in any size and order, except scrolling containers and window frames with an id: it may be what gets the tap | `unknown_receiver` |
| More than one text under the point: every one of them has to pass all rules | the rule that objects |
| The text the model copied from the picture is not the text of the element | `target_mismatch` |
| A page with hardly any text, web content that cannot be read, a large picture over texts | `page_unreadable` |
| Notification shade, heads-up notification, system dialog | `system_overlay` |
| With a focused text field: a tap in the lower part, a swipe (the keyboard is not in the element list) | `keyboard` |
| The model sees a verification, login or checkout page, or does not know; "done" with a popup open | `*_seen`, `screen_unknown`, `done_unclear` |
| 加入购物车 without `--allow-cart`, over the limit, outside the options sheet, or when product / options / quantity are not certain | `cart_*` |
| Changing the quantity | `quantity` |
| Coupons, addresses, settings, deleting, contacting people, permissions, installs | `out_of_scope` |
| Another app in front; page, spot or text field not the same as in the picture; a page that never settles | `foreign_app`, `screen_changed`, `screen_unstable` |
| Captcha, login, SMS code, face, account risk | `verify_*`, `login` |
| The model says it is tapping an order button, whatever is there | `order_intent` |
| Typing anywhere but a focused search box | `unknown_target` |

Known limits:

- The word lists and the page recognition come from the notes in `../guide/`, not from a run of this program.
- **Many real pages may not be operable at all.** The element list says neither which element takes a tap nor what contains
  what: mobile-mcp 1.0.12 leaves out the `clickable` mark and the nesting that mobilecli reports. A title inside a
  clickable box without text is therefore refused like a title under a transparent layer. `unknown_receiver` records type, id
  and size of the element in the way. Passing those two facts through the gateway would solve this properly.
- An element with neither text nor id that is not marked clickable but takes taps anyway is not in the list at all.
- Between the third reading and the tap there is one round trip in which the screen can still change.
- A picture is not taken in the same instant as the readings around it. Something that comes and goes between them is missed.
- A verification drawn as a picture only is not in the element list: only the model's own statement can stop the run.
- Icons and pictures without text are never tapped. Popups without a readable close button are left to 返回.
- On a search result **card** the words 先用后付, 0元下单, 拼单价, 万人团, 秒杀价, 定金 are taken for tags and do not block a tap on
  the card; a tap on the tag itself is refused, and so is the card when a purchase bar is on the screen.
- Pages whose elements cannot be read (the Taobao cart, for one) end the run.
- Adding to the cart works only for a product opened from a search result that begins with the whole title of the product
  page, through the 已选 / 选择规格 row, on a sheet that shows 已选…, a quantity of 1 and 加入购物车. A second text on the product
  page that begins like the title is enough to refuse. Everything else (only 确定 on the sheet, no options, a popup closed with
  返回 on the product page) ends the run instead.

## Records

In `--out`, mode 0600:

- `steps.jsonl`: per step `frame_ms` (picture with the readings around it), `model_ms`, `check_ms` (reading before the action), `act_ms`, `total_ms`, the point, what was under it, the
  refusal, the cost so far
- `cart.jsonl`, and `cart` in `summary.json`: product, chosen options, quantity of every tap on 加入购物车, written **before** the
  tap. Whether the app accepted it is not checked: the list may name too much, not too little
- `summary.json`: result, whether the phone was released, totals

Screenshots stay in memory and are never written to disk. The files hold on-screen text: copy out what is needed, do not
publish them, delete them with the environment. stdout / stderr carry no on-screen text.

Cost is counted from the tokens the API reports. Each request is booked at its upper bound before it is sent and corrected
afterwards, so requests that were cut off still count.

## Tests

`.github/workflows/realtime-agent.yml`: `node --test "realtime-agent/test/*.test.js"`, with the real `../gateway.js`
between the program and the fake phone.
