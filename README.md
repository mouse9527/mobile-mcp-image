# mobile-mcp-image

Container image for [mobile-next/mobile-mcp](https://github.com/mobile-next/mobile-mcp), which has no published image,
bundled with `adb` so it can drive an Android phone over Wi-Fi adb from a Kubernetes Pod or any container host.

- **Unmodified upstream**: `@mobilenext/mobile-mcp` from npm, every dependency pinned by `package-lock.json`
  (version + sha512). This repo only adds an entrypoint.
- **adb**: Google [Android SDK Platform-Tools](https://developer.android.com/tools/releases/platform-tools), pinned by sha256.
- **Runtime**: `gcr.io/distroless/nodejs22-debian13` — no shell, no package manager; runs as uid 1000.
- **Image**: `ghcr.io/mouse9527/mobile-mcp-image:sha-<short commit>` (linux/amd64; built only from `main`; no `latest`).

| Component | Version |
|---|---|
| mobile-mcp | 1.0.12 (mobilecli 1.0.21) |
| platform-tools (adb) | 37.0.1 |
| Node.js | 22 (distroless, Debian 13) |

## What the entrypoint does

1. Refuses to start unless `MOBILEMCP_AUTH` is set (mobile-mcp otherwise serves without authentication),
   or `MOBILEMCP_AUTH_DISABLED=1` explicitly allows that (for use behind an authenticating proxy). Setting both is an error.
2. Copies `$ADB_KEY_DIR/adbkey` to `~/.android/adbkey` with mode 0600, so the phone's pairing survives restarts.
   adb derives the public key from the private key; no `adbkey.pub` is needed.
3. Starts the adb server with mDNS off (`ADB_MDNS=0`; container networks usually drop multicast).
4. If `PHONE_ADDR` is set, checks every `KEEPALIVE_SECONDS` whether the phone is connected and runs
   `adb connect` on each of `PHONE_ADB_PORTS` until one works. It logs one line only when the state changes.
5. Starts mobile-mcp's Streamable HTTP server on `MCP_LISTEN` (`/mcp`), in the same process.

Telemetry (PostHog, scarf.sh) is off by default (`MOBILEMCP_DISABLE_TELEMETRY=1`).

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `MOBILEMCP_AUTH` | — (**required** unless disabled) | Bearer token clients must send |
| `MOBILEMCP_AUTH_DISABLED` | unset | `1` = serve without authentication. Only behind something that enforces access (authenticating proxy + network policy) |
| `PHONE_ADDR` | empty | Phone host name or IP. Empty = do not connect (the MCP server still starts) |
| `PHONE_ADB_PORTS` | `5555` | Ports to try, space separated. `5555` after `adb tcpip 5555`; Android 11+ wireless debugging uses a random port |
| `KEEPALIVE_SECONDS` | `20` | Reconnect check interval (minimum 5) |
| `ADB_KEY_DIR` | empty | Directory containing `adbkey` (RSA private key, PEM). Mount a secret here |
| `MCP_LISTEN` | `0.0.0.0:8931` | `[host:]port` for the MCP endpoint |
| `HOME` | `/tmp/home` | Must be writable (adb key copy, mobilecli daemon socket) |
| `MOBILEMCP_ALLOW_UNSAFE_URLS` | unset | mobile-mcp: set `1` to let `mobile_open_url` open app deep links (non-http schemes) |
| `MOBILEMCP_DISABLE_TELEMETRY` | `1` | mobile-mcp telemetry switch |
| `LOG_FILE` | unset | mobile-mcp: also append each tool call, with timestamps, to this file |

Writable paths needed with a read-only root filesystem: `$HOME` (default `/tmp/home`) — mount an `emptyDir` on `/tmp`.

## Run

```bash
# generate a key once and keep it; pairing is bound to it
openssl genrsa -traditional -out adbkey 2048

docker run --rm -p 8931:8931 \
  -e MOBILEMCP_AUTH="$(openssl rand -hex 32)" \
  -e PHONE_ADDR=<phone host or IP> \
  -e ADB_KEY_DIR=/keys -v "$PWD/adbkey:/keys/adbkey:ro" \
  ghcr.io/mouse9527/mobile-mcp-image:sha-<short commit>
```

Pair the phone once from inside the container (Android 11+: Developer options → Wireless debugging → Pair device with pairing code):

```bash
docker exec -it <container> adb pair <phone>:<pairing port>     # enter the 6-digit code
docker exec -it <container> adb connect <phone>:<debug port>
docker exec -it <container> adb -s <phone>:<debug port> tcpip 5555   # switch to a fixed port
```

After a phone reboot `tcpip 5555` is lost: re-enable Wireless debugging and run the last two commands again with the new port.

## Lease gateway (optional, `PHONE_LEASE=1`)

When several agents share one phone through an MCP gateway that opens a new upstream session for every tool call
(LiteLLM does), per-session locking is useless and multi-step tasks interleave (agent A reads the screen, agent B
opens another app, agent A taps). With `PHONE_LEASE=1` the entrypoint puts a small gateway (`gateway.js`, same
process, no dependencies) on `MCP_LISTEN` and moves mobile-mcp to `LEASE_INNER_LISTEN` (default `127.0.0.1:8932`).
mobile-mcp itself is unchanged; with the variable unset nothing changes.

- **One holder at a time.** A holder's tool call takes the phone if it is free and nobody is queued; every call extends
  the lease to now + `LEASE_IDLE_S`. Others wait FIFO inside their call for up to `LEASE_WAIT_S`, then get a tool error
  (`isError`) saying the phone is busy and their queue position (kept `LEASE_TICKET_S`, while someone holds the phone).
  When the lease ends, the first caller still **waiting** in a call gets it, reserved `LEASE_GRACE_S` for its next call;
  queued callers that are not waiting any more are skipped, so the phone is never parked for someone who left. State is in memory: a restart frees the phone.
- **Who is the holder** (first match): `x-phone-holder` header (set by the client's MCP config) > `x-openwebui-chat-id`
  (Open WebUI) > the client's MCP session id at the gateway in front, forwarded as `mcp-session-id` (mobile-mcp is
  stateless, so it is on every request) > nothing (call-level exclusion only, never keeps the phone). A client session
  seen for the first time only gets `LEASE_SESSION_FIRST_IDLE_S`, so callers that open a new session per call do not
  wait behind themselves. LiteLLM: list `mcp-session-id`, `x-openwebui-chat-id`, `x-phone-holder` in the server's
  `extra_headers`.
- **Extra tools** in `tools/list`: `phone_guide` (see below), `lease_status`, `lease_hold` (`seconds`, keep the phone
  while waiting for the user to tap something within the same turn, capped at `LEASE_HOLD_MAX_S`; the tool description
  is built from that value), `lease_release` (call it before replying). `LEASE_TOKENS=1` also adds `lease_acquire` and an optional `lease`
  argument on every tool, for callers that cannot be identified otherwise (off by default: it changes tool schemas).
- **A hold across chat turns.** The holder is only as stable as the id that identifies it. If the client gets a new MCP
  session id for every turn (a chat turn = a new client process), a `lease_hold` made to wait for the user is held by a
  session that no longer exists: the next turn is "someone else", cannot use the phone until the hold ends (at most
  `LEASE_HOLD_MAX_S`) and cannot release it. The proper fix is an id that is stable across turns (`x-phone-holder`, set
  per chat in the client's MCP config). Meanwhile: the busy / `lease_status` texts say when the holder is a `lease_hold`
  and for how long; `lease_release` answers "not yours, unchanged" instead of "released" when the caller is not the holder
  (and "already free" when nobody holds); `lease_release` with `force=true` ends **a hold** left by someone else (for the
  user's explicit "clean it up" — never a caller that is simply working; those expire after `LEASE_IDLE_S`). A forced
  release is logged as `lease_force_released` (hashed holder and hashed caller).
- **Logs**: one JSON line per event on stderr (`"src":"lease"`): time, event, a sha256 prefix of the holder, how it was
  identified, tool name, wait time. Never arguments, results or raw holder ids.

| Variable | Default |
|---|---|
| `LEASE_IDLE_S` | `120` |
| `LEASE_SESSION_FIRST_IDLE_S` | `30` |
| `LEASE_WAIT_S` | `45` |
| `LEASE_TICKET_S` | `90` |
| `LEASE_GRACE_S` | `30` |
| `LEASE_HOLD_MAX_S` | `120` |
| `LEASE_TOKENS` | unset (off) |
| `LEASE_INNER_LISTEN` | `127.0.0.1:8932` |
| `GUIDE_DIR` | `/app/guide` (the guide in the image) |
| `GUIDE_TTL_S` | `1800` |

## Usage guide (with the lease gateway)

The phone's usage guide (hard rules, call order, lease rules, how to use each app) ships with the gateway, so every
client of the phone MCP gets it without installing anything else. Source: `guide/*.md` (Chinese, for the model).

- `phone_guide(topic?)`: no topic = `guide/core.md` plus the list of topics; `topic` = another file's name
  (`captcha`, `input`, `screen`, `speed`), `app:<id>` for `guide/app-<id>.md`, or an app's name as in its title (`淘宝`).
  Unknown topic = tool error with the list. Needs no lease and never waits for the phone.
- **First call per holder**: when a holder (see above) calls a phone tool and has not had the core guide within
  `GUIDE_TTL_S`, the call runs as usual and the core guide is appended to its result as an extra text item (log event
  `guide_appended`). Reading `phone_guide()` first counts. Callers identified by nothing (`anon`) never get it appended.
  State is in memory.
- **Numbers live in one place**: the guide writes `{{LEASE_IDLE_S}}`, `{{LEASE_HOLD_MAX_S}}`, `{{LEASE_WAIT_S}}`, filled
  from the settings at start-up; `smoke/guide_check.py` (CI) refuses a bare 120 / 600 and unknown placeholders.
- **Changing the guide**: edit `guide/`, open a PR (run `scripts/preflight.sh` before pushing: this repository is
  public) → merged to `main` builds and pushes a new image (guide changes trigger the build) → deploy that image.
  `GUIDE_DIR` can point at a mounted directory instead, to change the text without a new image.

## Screen helpers (optional, with the lease gateway)

- `PHONE_WAKE=1`: before a tool that needs the screen, the gateway checks `dumpsys power` (at most every `WAKE_CHECK_S`,
  default 15 s, also refreshed by every successful call). If the screen is not `Awake`: `KEYCODE_WAKEUP`, `wm
  dismiss-keyguard` (only dismisses a keyguard that asks for no credential; a no-op otherwise), wait `WAKE_SETTLE_MS`
  (800), check again; read as `Awake`, check once more after `WAKE_CONFIRM_MS` (1000; 0 = off). Read back as off
  (`Asleep` / `Dozing`; e.g. MIUI pocket detection switches a covered screen off 0.1–1.4 s after `KEYCODE_WAKEUP`, but
  not after the power button): `KEYCODE_POWER` once, dismiss-keyguard, wait, check again. POWER toggles, so it is never
  pressed on a screen read as on (`Awake` / `Dreaming`) or when the state cannot be read, and never more than once.
  Waking runs one call at a time: a call that waited reads the state again first and presses nothing when the screen
  is already on. While a wake is under way, other calls that need the screen (also reads within `WAKE_CHECK_S`) wait
  for it and check again: a short-lived `Awake` before the POWER fallback does not let them through. Still off → a clear tool error, mobile-mcp is not called. `screen_woken` logs
  `from`, `to` and `via` (`wakeup` | `power`; with `power` also `wakeup_to`, the state `KEYCODE_WAKEUP` left).
  A read-only call (elements, foreground app, screenshot) that still finds no UI hierarchy gets one recovery round
  (screen on: VOLUME_UP + VOLUME_DOWN, which ends MIUI's pocket mode; screen off: WAKEUP again; no POWER fallback here)
  and one retry, then a clear error. Uses the adb server of the container.
- `ELEMENTS_TRIM=1`: shorter `mobile_list_elements_on_screen` text (also inside `mobile_batch_commands`): identical
  overlapping elements listed once, zero-size ones dropped, resource ids without the package prefix, a label equal to the
  text written once, centre point `c=x,y` instead of the top-left corner. No visible string is dropped and refs keep their
  original numbers (taps by ref re-read the screen). `format=json` is not touched.
- Both off unless set; with both off tool calls are passed through unchanged. Log events: `screen_woken`,
  `screen_recover`, `screen_still_no_ui`, `screen_check_failed`.

## Screen structure and checked actions (optional, `PHONE_GUARD=1`, with the lease gateway)

For programs that drive the phone (not for a model reading element lists). Two more tools (`guard.js`); every other tool
keeps its name, arguments and replies. Unset = the tools do not exist. Both need the phone like any other phone tool (queueing,
waking, first-call guide), and return one JSON object as the first text item. `outcome` is `done`, `refused` (nothing was sent
to the phone) or `unknown` (sent, not confirmed: read the screen again, do not simply repeat). Anything but `done` is also an
MCP error (`isError`).

**`phone_screen(device)`** → `screen`: `app` (`package`, `activity`, `window` = the window with the input focus), `stable`
(`false`: the focus or the windows changed while reading), `page` (the `window` number of the focused window in `elements`;
`null`: not known, `page_why` says why), `windows` and `elements`.

`windows`: every window that takes touches, front to back, from Android's input dispatcher: `name`, `rect`, `touch` (its
touchable rectangles), `focused`, `same_app` (same app as the focused one). Windows whose content cannot be read are listed here
although they are missing in `elements`. Not numbered like `elements`.

`elements`, depth first:

| Field | Meaning |
|---|---|
| `i`, `parent` | position in this list, and the element that contains it (`null` = root of a window). Valid for this reading only; not an `@ref` |
| `window` | 0 = the topmost window that could be read. The soft keyboard counts as a window |
| `clickable`, `editable`, `focused`, `selected`, `checked` | listed only when true |
| `enabled`, `visible` | listed only when false |
| `unknown` | listed only when true: a flag or text is missing, or it is a web view, whose page may not be in the tree |
| `type`, `text`, `label`, `hint`, `id`, `pane`, `rect` | class, text, content description, hint, full resource id, pane title, `[x, y, width, height]` |

**`phone_act(device, action, expect, …)`** reads the screen again, checks, acts and reads once more, all in one call:

```json
{"device": "…", "action": "tap",
 "expect": {"app": "com.shop.app", "activity": "com.shop.app.DetailActivity", "elements": [{"text": "Size"}]},
 "target": {"text": "Blue", "id": "com.shop.app:id/name", "rect": [40, 700, 500, 60]},
 "receiver": {"type": "android.widget.FrameLayout", "rect": [20, 690, 560, 80]}}
```

- `action`: `tap` | `swipe` (`direction`, `distance`) | `type` (`text`) | `key` (`BACK`, `ENTER`, `BACKSPACE`).
- `expect.app` and `expect.activity` must be the focused window, before and after the elements are read. Both come from
  the activity the focused window itself belongs to, and the window must carry the same name. A window title alone proves
  nothing, nor does the activity in front on the display: a floating layer without an activity can have the focus. `expect.elements` (at
  least one) must be in the focused window with nothing over their centre (empty layers do not count, see below): one activity
  can show many pages, so name what tells this one.
- `target` (fields `text`, `label`, `id`, `type`, `rect`; all given ones must be equal) must match one element of the focused
  window. Required for everything but `BACK`. `x`, `y` (on the target; default its centre) is where to tap or start the swipe.
- The tree of the focused window is found by the list of windows Android's accessibility service keeps, which is the one
  mobilecli walks: same order, the focused one marked. If the content of any window in it could not be read, the numbers do not
  match and everything is refused (`window_unread`); position and size are never used to guess.
- The focused window must be the same before and after reading, and be the one the input dispatcher sends keys to.
- That point must belong to the focused window: the first window of `windows` whose `touch` contains it. This also finds popups
  and floating layers whose content cannot be read. Nothing in other windows can be tapped (keys, popups without focus).
- Any element of the same window at that point that neither contains the target nor is contained in it is a refusal,
  **whether it is over or under it**: Android does not tell (below). The exception are empty layers, which apps stack over the
  whole page: the element does not count if nothing in its whole branch, at the point or elsewhere, is clickable or editable, has a
  text, description, hint or pane title, or is `unknown`. This is one rule for where a tap lands, where a swipe starts and
  `expect.elements`.
- A tap goes to the first clickable element from the target outwards. If that is not the target itself, it must be named in
  `receiver`. A clickable element inside the target at that point is a refusal.
- `type`, `ENTER`, `BACKSPACE`: the target must be editable and the only thing with the input focus.
- `BACK`: refused while another window of the same app that takes touches is in front of the page.
- A refusal has `reason`, `detail`, `about` (the `i` of the elements it is about) and `screen` as it was. `done` has `target`,
  `receiver`, `point` and the `screen` afterwards (`read_after: false` skips that reading).
- `timing` (ms): `read_ms`, `check_ms`, `act_ms`, `read_after_ms`, `total_ms`.

**While switched on**, calls that can change the screen or what is typed (also rotation, folding and the clipboard) are sent to
the phone one at a time, so none falls between a check and its action. A call still waiting for its turn is dropped with an
error if by then the caller has released the phone or its connection is closed, also if it holds the phone again.

**Known limits.** `phone_act` makes a wrong tap less likely; it does not prove which view handles it. From the sources of
mobilecli 1.0.21 and Android 13 to 16, not confirmed on a phone:

| Not known, or not covered | What can happen |
|---|---|
| Whether a container intercepts the touch, or a view reacts without saying it is clickable. `clickable` is what the app declares | The tap does something else than the element says, although every check passed and the screen stood still |
| Which of two overlapping elements of one window is in front (Android sorts them by position, mobilecli does not pass on `getDrawingOrder()`) | Refused although the target may be on top, e.g. on a panel drawn in the page's own window, unless what overlaps is empty (above) |
| **A picture over the target that takes taps, but is neither marked clickable nor has a description.** It looks like an empty layer | **The tap goes to that picture**, whatever it does, also a purchase button made that way. The caller sees it only afterwards. Accepted, because with every overlap refused hardly anything can be tapped |
| **A popup made of pictures without marks and descriptions lies over the page.** It looks like an empty layer, and the page before it is still in the tree underneath, so `expect.elements` are found there and the page seems unchanged | **Tap**: goes to whatever the popup has at that point, not to the target. **Swipe**: moves something in the popup, or nothing, instead of the list. **`BACK`**: closes the popup, or leaves the page underneath, as the app decides. `type`, `ENTER` and `BACKSPACE` go to the field that has the focus. The caller sees it only in the `screen` afterwards, and there only if the popup changes what is in the tree |
| An empty list or other view that takes touches without doing anything with them, over the target | The tap is lost; `outcome` is `done` all the same |
| A layer that the app leaves out of its accessibility tree, draws itself, or whose node could not be read, in the page's own window | Not seen. The tap goes to that layer |
| What changes between reading and the tap arriving (`check_ms` plus part of `act_ms`; not measured on a phone). Windows are looked at last, elements before them | A layer or moved content in the same window is missed; a window appearing after the last look too |
| What a swipe passes over after its start, and what `BACK` does in the app | Only the start point and the page are checked |
| Windows that only watch touches (`SPY`, e.g. the system's gesture navigation) can take a gesture over | A swipe starting at the edge of the screen may become a system gesture |
| Which window it is whose content could not be read | Refused (`window_unread`) as long as Android lists any such window, also one far from the target |
| Landscape: the window list is in portrait coordinates | Refused (`window_unread`) |
| An app stopped responding (ANR) since the phone was started: Android then prints the windows of that moment as well, and where the current list ends is not certain | Every action is refused until the phone is restarted |
| A phone whose `dumpsys input` or `dumpsys accessibility` looks different, in a single line, or mobilecli falling back to `uiautomator dump` (one window) | Reading fails; nothing is sent |

To check this on a real phone without deploying anything or touching the screen: `smoke/guard_probe.js` (one reading, prints
counts and positions, nothing an app can name itself; `landing` = the place is fine, `let_through` = phone_act could tap it). It runs neither `adb` nor `mobilecli`, because these start or replace their
servers when missing or outdated; it only talks to servers that are already up, and stops with a fixed `step` / `reason` otherwise.
If Android's window lists are not understood (`windows_format`), it adds `formats`: which list and which
known field, whether that is missing, moved, preceded by another one or written differently, in how many rows, and whether the
phone tells which activity the focused window belongs to (`unknown` when that is not certain). Only words from the probe itself,
fixed kinds and counts are printed, nothing out of the lists. The screen's content is then not read.

Logs: one `guard` event per call with outcome, reason and timings, never texts, ids or positions.

## Security notes

- Anyone holding the Bearer token can fully control the phone (tap, type, install / uninstall apps, open any URL scheme).
  Keep the endpoint on a private network and restrict who can reach it.
- The adb server listens only inside the container; do not publish adb ports.

## Upgrading

- **mobile-mcp**: change the version in `package.json`, then regenerate the lockfile from the public npm registry:
  `npm install --package-lock-only --ignore-scripts --omit=dev --registry https://registry.npmjs.org`.
  Check the upstream changelog for new tools and update the expected tool count in `smoke.sh`.
- **platform-tools**: change `PLATFORM_TOOLS_VERSION` and `PLATFORM_TOOLS_SHA256` in the Dockerfile.
  Google's repository manifest (`https://dl.google.com/android/repository/repository2-3.xml`) lists sha1 only;
  download the zip, check its sha1 against the manifest, then record its sha256.
- **Base images**: update the digests in `NODE_IMAGE` / `RUNTIME_IMAGE`; keep both on the same Debian release.

## Personal-data check (this repository is public)

Nothing in this repository may carry personal data (phone numbers, addresses, places, statements about the phone's
security settings or whereabouts). The rules and scripts are copied from `mouse9527/skills`; keep them in step.

```bash
git config --worktree core.hooksPath scripts/hooks   # once per checkout (plain `git config` if not a worktree)
scripts/preflight.sh                                  # before every push: clean tree -> public rules -> private scan
```

- `scripts/validate.py`: public rules (`policy/rules.py`) on every file; symlinks and binary files are refused. Run by CI
  (`.github/workflows/validate.yml`).
- `scripts/pii_scan.py` (via `scripts/preflight.sh`): the final tree and every commit in `origin/main..HEAD` (identity,
  message, every file version it adds) with the public rules **and a private term list kept outside every repository**
  (`$PII_TERMS`, else `$SKILLS_PII_TERMS`, default `~/.config/assistant-config/pii-terms.txt`, mode 0600). A missing,
  empty or group/world-readable list is a failure. Output names commit / file / line / kind only, never the match.
- `scripts/hooks/pre-push`: refuses a push unless preflight passed for exactly that commit.
- **CI green does not mean the private check passed**: CI never has the term list.

## CI

`.github/workflows/image.yml`: build linux/amd64 → `audit.sh` (no adb keys, credentials or `.git` in the image;
file list and hashes uploaded as an artifact) → `smoke.sh` (refuses to start without a token, 401 without token,
33 tools, adb ≥ 37, uid 1000, no shell, telemetry off; lease gateway with `PHONE_LEASE=1`: queueing, release, FIFO,
hold, holder identity, first-call probation, honest release / forced release of a hold, `phone_guide` and the
first-call guide — `smoke/lease_test.py`; `PHONE_GUARD=1` with a fake phone — `smoke/guard_test.js`; guide content — `smoke/guide_check.py`; defaults: hold cap 120 s, guide
loaded from the image) → push to
ghcr from `main` only. The lease test also runs without docker or a phone: `smoke/run_lease_local.sh` (gateway.js against
`smoke/fake_upstream.js`).

## License

MIT for the files in this repository (`LICENSE`). The image also contains third-party software under its own
licenses; see `NOTICE.md`.
