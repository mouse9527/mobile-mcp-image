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

- Every write (tap, swipe, one key, the text) is its own request. After a stop no further one is sent; the one already on
  its way cannot be recalled. It gets 2 s to finish, then the phone is released regardless.
- If the process is killed hard (`SIGKILL`), the gateway frees the phone after its own idle time (`LEASE_IDLE_S`, 120 s).
- Cost: a request is sent only if the most it can cost (whole history again, longest allowed answer, audio price) still
  fits under the limit, so runs end somewhat below it.

Exit code: 0 done, 2 the model gave up, 3 refused by a rule, 4 stopped, 5 error, 6 phone busy, 7 the release was not
confirmed, 64 wrong usage.

## One step

1. Screenshot (JPEG, long side 1184, at most 226 KB as Base64), then foreground app, all elements, foreground app in one
   call. Another app, a checkout, verification or login page, or a page that cannot be read: stop, the picture is not sent.
2. Text + silence + picture + `commit` + `response.create`; wait for the answer. Tool results are never sent back.
3. The page is read and checked again, also when the model says it is done. The rules judge **this** reading.
4. Foreground app and activity once more; only if they are the ones just judged, the action is sent.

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
| The element under the point has no text of its own (text around it does not count) | `unknown_target` |
| Something else lies on the same spot, whatever its size | `overlapping_target` |
| The text the model copied from the picture is not the text of the element | `target_mismatch` |
| A page with hardly any text | `page_unreadable` |
| 加入购物车 without `--allow-cart`, over the limit, outside the options sheet, or when product / options / quantity are not certain | `cart_*` |
| Changing the quantity | `quantity` |
| Coupons, addresses, settings, deleting, contacting people, permissions, installs | `out_of_scope` |
| Another app in front; the page changed between the check and the action | `foreign_app`, `screen_changed` |
| Captcha, login, SMS code, face, account risk | `verify_*`, `login` |
| The model says it is tapping an order button, whatever is there | `order_intent` |
| Typing anywhere but a focused search box | `unknown_target` |

Known limits:

- The word lists and the page recognition come from the notes in `../guide/`, not from a run of this program.
- Between the last look at the foreground app (step 4) and the tap there is about one round trip in which the screen can
  still change. A popup inside the same activity is not noticed between steps 3 and 4 either. The gateway has no
  "tap only if"; closing this gap would need one.
- Something without text that lies over a text and is listed exactly like its container is only caught because the model
  has to copy the text it sees there.
- A verification drawn as a picture only, over a readable page, is not in the element list: only the model can notice it.
- Icons and pictures without text are never tapped. Popups without a readable close button are left to 返回.
- On a search result **card** the words 先用后付, 0元下单, 拼单价, 万人团, 秒杀价, 定金 are taken for tags and do not block a tap on
  the card; a tap on the tag itself is refused, and so is the card when a purchase bar is on the screen.
- Pages whose elements cannot be read (the Taobao cart, for one) end the run.
- Adding to the cart works only for a product opened from a search result whose text begins like the title on the product
  page, through the 已选 / 选择规格 row, on a sheet that shows 已选…, a quantity of 1 and 加入购物车. Everything else (only 确定 on
  the sheet, no options, a popup closed with 返回 on the product page) ends the run instead.

## Records

In `--out`, mode 0600:

- `steps.jsonl`: per step `frame_ms`, `page_ms` (check before the picture is sent), `model_ms`, `check_ms` (check before the action), `act_ms`, `total_ms`, the point, what was under it, the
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
