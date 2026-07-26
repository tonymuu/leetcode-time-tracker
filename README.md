# LeetCode Time Tracker

A Firefox extension that keeps track of how long you actually spend on LeetCode
problems, adds it up across every machine you use, and shows how far along you
are toward 10,000 hours.

It starts and stops on its own. There is no button to remember to press.

## What it does

- Starts a timer when a LeetCode problem page is open and you are looking at it.
- Stops when you navigate away, switch problems, close the tab, close the
  browser, or stop interacting with the page.
- Adds up the totals from your laptop, desktop and anything else signed in to
  the same Firefox Account.
- Keeps a running lifetime total with a progress bar toward 10,000 hours (or
  whatever target you set).

## Install for daily use

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on** and pick `manifest.json` from this folder.

Temporary add-ons are removed when Firefox restarts. For something permanent,
either sign the extension through
[addons.mozilla.org](https://addons.mozilla.org/developers/) and install the
signed `.xpi`, or use Firefox Developer Edition / Nightly with
`xpinstall.signatures.required` set to `false` in `about:config`.

Grant the host permission for `leetcode.com` when prompted. Firefox 127 and
later ask at install time. On older versions you may need to enable site access
manually from the add-on's entry in `about:addons`, otherwise the content script
never runs and nothing gets tracked.

## When the clock runs

The timer runs when all of these hold:

- a `leetcode.com/problems/...` page is open,
- that tab is the visible one,
- the browser window has focus (you can turn this requirement off), and
- you have typed, clicked, scrolled or moved the mouse within the idle timeout
  (5 minutes by default).

The clock stops, explicitly, on every one of these:

| What happens | How it is detected | Where the time stops |
| --- | --- | --- |
| You switch to another tab | `visibilitychange` | at that moment |
| You focus another window | `blur` | at that moment |
| You open a different problem | URL polling in the page | at that moment |
| You close the tab or window | `pagehide`, `tabs.onRemoved` | at that moment |
| You stop interacting | idle timer, plus the OS idle signal | rewound to your last keypress or click |
| You lock the screen | `idle.onStateChanged` | rewound to your last interaction |
| The tab crashes or is discarded | heartbeat goes silent | at the last heartbeat |
| The machine sleeps | heartbeat gap on wake | at the last heartbeat before sleeping |
| Firefox is force-quit | dangling session found at next startup | at the last heartbeat |

Anything under 15 seconds is thrown away, so a misclick does not end up in your
history.

Opening the toolbar popup does not pause the clock, even though doing so
technically moves focus off the page. Checking the timer should not stop the
timer.

### Why it does not over-count

The page sends a heartbeat every 15 seconds. Time is only ever credited up to
25 seconds past the last heartbeat received. If your laptop sleeps for eight
hours with a problem open, the session is closed at the last heartbeat before
the lid shut. You cannot accidentally bank a night's sleep as study time.

The flip side: any unclean ending can over-count by at most 25 seconds. That is
the deliberate trade, and it is why the numbers are honest rather than flattering.

## Your raw data

Every session is stored permanently on the device that recorded it, one record
per sitting:

```json
{
  "id": "8f2c...",
  "slug": "two-sum",
  "title": "Two Sum",
  "difficulty": "Easy",
  "start": 1772054400000,
  "end": 1772055720000,
  "ms": 1320000,
  "reason": "navigated-away",
  "device": "a1b2c3d4e5f6"
}
```

Nothing is ever trimmed or rolled up. Totals, per-day and per-problem numbers
are derived views, and all of them could be rebuilt from this log, so you are
free to aggregate it differently later: by hour of day, by weekday, by
difficulty over time, by how long a problem took the first time versus the
third.

The log is sharded one key per calendar month under `storage.local`, which has
no meaningful size limit and holds the `unlimitedStorage` permission. Sharding
is a write-cost decision: a single growing array would have to be re-serialized
on every commit, so at 40,000 sessions each finished problem would rewrite
megabytes. Per-month shards keep every write small no matter how long the
history gets.

Two exports from the settings page:

- **JSON backup**, the full state including totals and settings, restorable via
  Import.
- **CSV**, one row per session with ISO start and end timestamps, seconds and
  minutes, difficulty and how the session ended. Made for pandas or a
  spreadsheet.

Note that the raw log is per-device and does not travel over Sync, because
`storage.sync` is far too small for it. Each machine's aggregate hours do sync.
To get every session in one place, export from each machine.

## Cross-device sync

Sync uses `storage.sync`, which rides on Firefox Sync. Sign in to the same
Firefox Account on each machine and make sure add-ons are included in what Sync
transfers.

Adding up counters across devices is the part that usually goes wrong. If every
machine wrote a single shared "total" record, the last one to write would erase
the others. So each device owns a private set of keys, writes only its own, and
never touches another device's. Your real total is the sum of all the shards,
computed fresh on each read. Two machines can sync at the same instant and
neither loses anything. This is a grow-only counter, a G-Counter CRDT.

The extension always shows your own machine's numbers live from local storage,
and adds the other devices on top. That way the total on screen is never waiting
on a sync round trip.

Retired a machine? Remove it from the Devices panel on the dashboard. Its hours
come out of the total and its quota is freed.

### The 100 KB problem

`storage.sync` allows roughly 100 KB in total and 8 KB per item, which is not
much for years of history. The payload is compacted to fit: seconds rather than
milliseconds, difficulty as a small integer, titles dropped and rebuilt from the
slug, per-day detail for recent days with older days collapsed into months. Each
device gets an equal slice of the quota, and if it still does not fit, low-time
problems are merged into a single "other" bucket.

**Your grand total is never affected by any of this.** Trimming reduces detail,
never hours. Full per-session history always stays on the device that recorded
it, and `storage.local` has no meaningful size limit.

## Settings

| Setting | Default | Notes |
| --- | --- | --- |
| Pause after inactivity | 5 minutes | Time is rewound to your last interaction, not to when the timeout fired |
| Discard sessions shorter than | 15 seconds | Filters out accidental clicks |
| Only count while the window is focused | on | Turn off if you read in Firefox while working elsewhere |
| Strict mode | off | Counts only while the code editor has focus, so reading is excluded |
| Target hours | 10,000 | |
| Sync across devices | on | |

Settings also let you backfill hours you did before installing this, export JSON
or CSV, and reset a single device or everything everywhere.

## Development

There is no build step and no runtime dependencies. The source is what ships.

```bash
node tools/check.js   # static checks: syntax, manifest and HTML wiring, message plumbing
node test/run.js      # behavioural tests for the timer and sync logic
```

The tests run the real background script against a fake WebExtension API and a
clock you can move by hand, which is how scenarios like "the laptop slept for
eight hours" and "two devices synced simultaneously" get verified without
waiting eight hours or owning two laptops.

With Node installed you can also use `npm run verify`, and `npx web-ext run` to
launch a scratch Firefox profile with the extension loaded.

### Layout

```
manifest.json           MV3 manifest (event page, not a service worker)
src/common/             constants, helpers, storage, sync, stats, shared CSS
src/background/         session state machine, watchdog, message handlers
src/content/            page observer: attention, activity, SPA navigation
src/popup/              toolbar popup with the live timer
src/dashboard/          charts, problem table, session log, device management
src/options/            settings, manual entry, import and export
test/                   fake browser API and behavioural tests
tools/check.js          static checks
```

### Notes for anyone extending this

- Firefox MV3 does not support `background.service_worker`. This uses
  `background.scripts`, which Firefox runs as a non-persistent event page.
- Because that page can be unloaded at any moment, no session state is held in
  memory. `storage.local` is the only source of truth and every mutation is a
  queued read-modify-write.
- Elapsed time is always derived from timestamps. Nothing counts by ticking an
  interval, so being suspended mid-session cannot cause drift.
- The content script matches all of `leetcode.com`, not only `/problems/*`.
  Firefox decides what to inject from the URL at load time, so a narrower match
  would miss client-side navigation from the problem list into a problem.

## Known limits

- LeetCode's markup changes from time to time. Difficulty is read from the page
  with a fallback selector; if it stops resolving, times are still tracked
  correctly and only the difficulty label goes blank.
- Sync propagation is on Firefox Sync's schedule, not instant. Use **Sync now**
  if you want it immediately.
- Time spent in the LeetCode mobile app or on another browser is not tracked.
  Add it by hand from the settings page if you care about the total.

## License

MIT
