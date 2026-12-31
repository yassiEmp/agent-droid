# agent-droid

**An `agent-browser` for Android.** Drive a real device or emulator over `adb`
with a tight **snapshot → ref → act** loop: snapshot the on-screen accessibility
tree into ref-tagged interactive elements, then tap/type/swipe by ref — or by
visible text. Built to be driven by AI agents (machine-readable `--json`, single
self-contained commands) and pleasant for humans too.

```bash
agent-droid snapshot
# @e5 [input]  "you@example.com" (720,2180)
# @e6 [input]  "********" [password] (720,2426)
# @e7 [button] "Sign In" (720,2612)

agent-droid type @e5 "you@example.com"
agent-droid type @e6 "hunter2"
agent-droid tap  "Sign In"          # target by visible text — no ref lookup needed
```

## Why

Raw `adb shell input tap X Y` is brittle: you eyeball pixels off a scaled
screenshot, and the tap misses the moment the soft keyboard or a re-layout moves
things. `agent-droid` instead resolves every action against the live view
hierarchy and **re-finds the target by node identity** (class / content-desc /
text) right before acting — so taps survive layout shifts. Two more things make
it agent-friendly:

- **Animation-proof snapshots.** Plain `uiautomator dump` waits for the UI to go
  *idle* and fails with `could not get idle state` on any screen with a
  continuous animation (common in React Native / Reanimated / game loops).
  `agent-droid setup` installs a tiny on-device UiAutomator instrumentation that
  dumps with the idle-wait disabled, so snapshots work mid-animation. It emits
  the identical XML schema, so nothing else changes.
- **One call, not four.** `tap "Sign In"` resolves visible text against a fresh
  snapshot and taps it — no snapshot → read → pick-ref → tap round-trip. `--json`
  gives exact, parseable output. `--then` (opt-in) echoes the next screen.

## Requirements

- **Node.js ≥ 18**
- **`adb`** on your `PATH` (Android Platform Tools), with a device/emulator
  connected (`adb devices` shows it as `device`).
- For the animation-proof dumper: nothing to build — prebuilt APKs are bundled
  and installed by `agent-droid setup`. (To rebuild them yourself you need a JDK
  17 + Android SDK; see [MAINTAINING.md](./MAINTAINING.md).)

Works on macOS, Linux, and Windows. The driver is **app-agnostic** — it dumps
whatever app is in the foreground.

## Install

```bash
npm install -g agent-droid      # provides `agent-droid` and the short alias `droid`
agent-droid setup               # one-time per device: installs the dumper
agent-droid doctor              # sanity check: device, foreground app, dumper status
```

Or run without installing:

```bash
npx agent-droid doctor
```

## Remote mode: Wi-Fi or 4G, no cable

Same commands, phone anywhere. Install the small **agent-droid Link** app on the
phone (it dials out to your relay, so it works on 4G and survives reboots), run
`agent-droid relay` on any always-on box, then:

```bash
agent-droid --remote https://<relay> --token "$T" snapshot
agent-droid --remote https://<relay> --token "$T" tap "Sign In"
agent-droid --remote adb://100.x.y.z:5555 logs      # fallback: adb over Tailscale
```

Setup takes about 2 minutes on the phone with no computer. See **[REMOTE.md](./REMOTE.md)**.

## The loop

1. `agent-droid snapshot` — print the interactive elements as `@eN` refs.
2. Act on one: `tap @e7`, `type @e5 "…"`, `key ENTER`, `swipe up`.
3. `agent-droid snapshot` **again** after every screen change — refs are
   per-snapshot.
4. Verify with `wait "text"` (blocks until it appears) or `logs`.

## Fast mode and Jev: the LLM reasons, Jev acts quick

Round trips to a model are the slow part of phone agents. So the model plans a
few steps, and **Jev** runs them next to the phone, checking the screen after
each one. It only comes back to the model when a check fails, with the failing
step and the current screen so the model can re-plan.

```bash
# one action + its check, one round trip
agent-droid act tap "Sign in" --expect "Inbox"

# a whole plan (exit code 2 + screen when something unexpected happens)
cat > plan.json <<'JSON'
[
  {"key": "HOME"},
  {"open": "https://example.com", "expect": {"text": "documentation examples", "timeoutMs": 8000}},
  {"swipe": "up"},
  {"swipe": "down", "expect": "documentation examples"},
  {"key": "HOME"}
]
JSON
agent-droid jev plan.json

# fast screenshot: a .jpg name gives a ~120 KB JPEG instead of a ~1 MB PNG
agent-droid screenshot screen.jpg

# MCP server (tools: devices, snapshot, read, act, jev, screenshot)
agent-droid mcp
```

In remote mode the plan runs **on the relay** (`POST /batch`), so each step costs
one relay→phone hop. Measured on a Galaxy S10+ over Wi-Fi in France, Cloudflare
relay pinned to `weur`: a key press ~50–60 ms, a screen read ~180 ms, a 540 px
JPEG screenshot ~0.4–0.5 s, a 5-step open-browser-and-scroll plan with checks ~2 s.

## Reading and acting in social feeds

Feeds are the hard case for phone agents: post text isn't tappable (so a
snapshot of refs doesn't show it), every post has its own "Like", and a fast
swipe flings the list several screens away. Four tools cover it:

- **`read`**: every visible text and icon label in reading order, with
  coordinates. The model reads posts without a screenshot.
- **`scroll down|up [amount]`**: a slow drag down the left edge that moves about
  `amount` of the screen and stops, with no fling, so the next `read` picks up
  where the last one ended. `scrollTo` scrolls until a text appears.
- **`near`**: `tap "Like" --near "post text"` takes the "Like" under that post.
  If that post's button is still off screen it fails instead of tapping the
  post above it.
- **`expect` with `near`**: `{"text": "Undo Like", "near": "post text"}` checks
  the like landed on *that* post, not on another one that was already liked.

Recorded on X (Android) on a Galaxy S10+ over the Cloudflare relay:

```bash
agent-droid open "https://x.com/search?q=SEO%20workflow&f=top"   # search by deep link
agent-droid read                       # judge the posts on screen
agent-droid scroll down                # ~1.4–1.8 s, ~1,400 px, no fling
cat > like-and-reply.json <<'JSON'
[
  {"tap": "Like", "near": "Every AI agent runs on 3 layers", "expect": {"text": "Undo Like", "near": "Every AI agent runs on 3 layers"}},
  {"tap": "Post your reply", "expect": "Reply"},
  {"type": "A specific, useful reply", "expect": "useful reply"},
  {"tap": "Reply", "near": "useful reply", "expect": {"text": "Reply sent", "timeoutMs": 8000}}
]
JSON
agent-droid jev like-and-reply.json
```

Typing goes through accessibility, so a 220-character reply lands in about
0.2–1.2 s, accents and emoji included. Some screens draw long text outside the
accessibility tree (X's expanded post and post detail): `read` shows the
preview there, and `screenshot shot.jpg` shows the rest.

**One driver at a time.** The Cloudflare relay queues plans and actions per
phone, so two agents never interleave taps; reads don't wait. A caller stuck
behind another run for more than 30 s gets HTTP 409 "phone busy".

### Human-like typing in social apps

When the app in front is a social app (Instagram, X, TikTok, Facebook, LinkedIn, Threads, Reddit, YouTube…), `type` goes key by key with an uneven rhythm and a few short pauses, about 10–15 s for a comment. Every other app gets the text pasted at once. Force it with `AGENT_DROID_HUMAN_TYPING=1`, or turn it off with `=0`.

## Watching reels, reading comments, and learning from it

For short video (Instagram Reels, X video, TikTok), the model watches the live
screen instead of downloading anything:

1. **`watch 2.5`**: 2–3 frames over the first seconds, plus the screen text at
   each frame (author, caption start, comment count). Not on topic, or a
   "Comment X and I'll DM you" lead magnet? `swipe up` right away.
2. **On topic:** `watch 6 --every 2000` to see where it goes, then tap the
   caption and `read` it in full.
3. **Worth a comment and the thread is alive:** `comments --pages 4` pages
   through the sheet and saves one frame per page. Instagram draws comment text
   itself (it isn't in the accessibility tree), so the model reads the frames.
   Work out why the comments with likes or creator hearts work (length, tone,
   what they point at) before writing anything.
4. **Only then draft**, modeled on what works there, type it, post it.
5. **`log`** the whole decision to `~/.agent-droid/dataset/decisions.jsonl`:
   what was seen, the verdict and why, the comments read, the comment written.
   Days later, `log --outcome <id> '{"likes":3,"replies":1}'`. `dataset` prints
   it all folded, one row per decision: training data for a commenting model.

Measured on a Galaxy S10+ over the relay: `watch 2.5` → 3 frames in 3.0 s;
`comments --pages 4` → 10–13 s; typing a 150-character comment ~1.2 s.

**Sound.** `watch 3 --audio` (or `listen 5`) records what the phone is
*playing*, inside Android (AudioPlaybackCapture): not the microphone, so it
works with the volume down or muted, and the volume is never changed. The
first time in a session, Android asks to allow capture ("Start now"); the Link
app answers that prompt itself, and Android shows a "listening to app audio"
notification while it's allowed. Speech is transcribed by ElevenLabs Scribe
(`ELEVENLABS_API_KEY`, needs the speech_to_text permission), OpenAI
(`OPENAI_API_KEY`), or locally with `pip install faster-whisper`
(`AGENT_DROID_WHISPER=base|small`). Music-only stretches come back as "no
speech". Needs Link 0.2.0+ and Android 10+. Apps can opt out of capture;
Instagram reels allow it.

Measured on the S10+: `watch 3 --audio` → 3 frames + 3 s of sound + transcript
in 5–8 s (local whisper base on CPU).

**Limits.** Frames are capped at about one per second. Instagram's like button
doesn't expose its state, so check a like on a frame (red heart), and don't tap
Like twice: the second tap unlikes. Instagram's feed view can start muted
inside the app ("Turn sound on"): tap it; that's Instagram's own toggle, the
phone volume stays down. Link 0.2.1+ re-reads the screen fresh on every
snapshot (older versions could show the first reel's author after swipes).

## Real-run safety: prompts, dead taps, ignored text, human pacing

Learned from weeks of daily posting and community runs on a real phone. All of it is on by default in `act` and `jev`, except `--human`.

- **Blocking prompts:** when a target is missing, Jev first looks for a permission dialog or a "rate / notifications / update" prompt, answers it with the refusing choice ("Don't allow", "Not now", "Ne pas autoriser", "Plus tard"…), then retries. It never answers "Allow", and never acts on a prompt unless the target was missing. Turn off with `"dismiss": false`.
- **Dead taps:** a tap with no `expect` is checked: if the screen didn't change at all after ~1 s, it's tapped once more and the step says `retried`. Like buttons and account switchers that ignore the first tap stop silently failing. Turn off with `"verifyTaps": false`.
- **Ignored text:** after `type`, the text must show up on screen. Web and React editors (Medium, some Pinterest boxes) can accept accessibility text without registering it; the step now fails with "typed text did not appear" instead of looking sent. Turn off with `"verifyType": false`.
- **Locked or dark screen:** an empty screen triggers one `wake` before giving up; if it's still empty the error says SCREEN_LOCKED, which needs a person to unlock.
- **Human pacing (`--human`, or `"human": true` in a plan, or `AGENT_DROID_HUMAN=1`):** taps land at a slightly different point inside the element every time, and steps are spaced like someone reading (median ~0.55 s, 0.2–2.6 s). Combine with the key-by-key typing social apps already get.

**Habits that pair with this (for agents):** start every write session with a `wait` on the signed-in account's handle, so nothing is liked or posted from the wrong account; open web URLs with the full `https://` (Chrome treats bare domains as a search); batch a whole screen's steps into one `jev` plan instead of snapshot → act → snapshot.

## Commands

| Command | Purpose |
|---|---|
| `doctor` | Devices + foreground app + dumper status. Never throws. |
| `setup` | One-time per device: install the animation-proof dumper. |
| `snapshot [query]` | Dump the tree as `@eN` refs; `query` filters by name substring. |
| `tap <@eN \| "text" \| X Y>` | Tap a ref, a visible-text match, or raw coordinates. `--near "anchor"` picks one of several same-named targets. |
| `type <@eN \| "text"> "value"` | Focus the target, **clear it**, then type. |
| `key <NAME\|code>` | Keyevent: `BACK ENTER TAB HOME DEL SEARCH ESCAPE` or a raw keycode. |
| `swipe <up\|down\|left\|right>` | Fast swipe/fling gesture. |
| `scroll <down\|up> [amount]` | Slow drag, ~`amount` of the screen (default 0.45), no fling. For reading lists and feeds. |
| `watch [seconds]` | Frames from the live screen (~1/s) + screen text per frame. `--every ms`, `--dir D`. |
| `watch … --audio`, `listen [s] [file]` | Record + transcribe app audio (any volume). |
| `comments [--pages N]` | Open the comment sheet and save a frame per page. |
| `log '<json>'` / `log --outcome <id> '<json>'` / `dataset` | The commenting dataset. |
| `read` | Visible text and icon labels in reading order, with coordinates. |
| `wait "text" [ms]` | Poll until text appears (default 8000ms). |
| `current` | Foreground `package/activity`. |
| `logs [filter] [tail]` | Tail app logcat. `--tag <T>` (default `ReactNativeJS`; `'*'` = all). |
| `screenshot [file]` | Save a PNG (default `droid-shot.png`). |
| `open <package\|url>` | Launch an app, or open a URL / deep link. |
| `wake` | Turn the screen on. |
| `devices` | List devices (in remote link mode: connected phones). |
| `relay` | Run the remote-mode relay ([REMOTE.md](./REMOTE.md)). |
| `pair` / `tcpip` | adb wireless pairing / network mode for remote adb. |
| `--help` | Full reference. |

### Targeting: refs vs. text

`@eN` refs are the **primary, exact** handles — they carry node identity and
survive layout shifts. Visible-`"text"` targeting is a **convenience addon**: it
resolves against a fresh snapshot in one call (picking the most specific match
when several share the text). Reach for a ref when the text is ambiguous or
duplicated.

### Flags

- `--serial <id>` — target a specific device (default: first online).
- `--remote <url>` — remote mode: `https://relay` (Link app) or `adb://ip:5555`.
  Or set `AGENT_DROID_REMOTE` (and `AGENT_DROID_TOKEN`) once.
- `--token <T>` — the relay token for link mode.
- `--tag <T>` — logcat tag for `logs` (default `ReactNativeJS`; `'*'` for all).
- `--json` — machine-readable output (no human text); ideal for agents.
- `--then` — **off by default.** After an action, re-snapshot and print the new
  screen. Opt in only when you want the result echoed — it adds a full snapshot
  to the output.

## Example: machine-readable, one call per step

```bash
agent-droid tap "Sign In" --json
# {"action":"tap","ref":"e7","name":"Sign In","cx":720,"cy":2612,"stale":false}

agent-droid snapshot --json | node -e 'JSON.parse(require("fs").readFileSync(0)).forEach(r=>console.log(r.ref,r.name))'
```

## Limitations

- **iOS is not supported** — `adb` is Android-only.
- **Remote link mode:** no `logs` or raw keycodes (use remote adb for those);
  screenshots need Android 11+; a PIN/pattern lock stays the human's job.
- **Soft-keyboard occlusion:** when the IME covers a field, the dump may return
  only the keyboard window; `type` then falls back to cached coordinates. Dismiss
  the keyboard or scroll the field into view if a `type` doesn't land.
- `logs` defaults to the `ReactNativeJS` tag (handy for RN apps). For other apps
  pass `--tag <YourTag>` or `--tag '*'`.

## How the animation-proof dumper works (short version)

`agent-droid setup` installs two tiny APKs: an empty host app and a UiAutomator
instrumentation test. The test sets `Configurator.setWaitForIdleTimeout(0)` and
calls `dumpWindowHierarchy(...)`, returning the XML through an `am instrument`
status Bundle (the one transport that works on every device — file writes are
blocked by scoped storage, and test stdout isn't forwarded). `UiAutomation` reads
the whole screen system-wide, so it dumps **any** foreground app. Full rationale,
build steps, and the debugging guide are in [MAINTAINING.md](./MAINTAINING.md).

## License

[MIT](./LICENSE)
