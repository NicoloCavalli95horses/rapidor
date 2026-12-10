# RAPIDOR


RAPIDOR is a fully automated solution for detecting **IDOR/BOLA vulnerabilities** in React applications, in cases where unauthorized users gain access to paid resources (subscription bypass).

The tool takes advantage of a SPA crawler that explores a site by **clicking**, not just by following links. For each site, it builds a `state → click → state` graph, where a *state* is a distinct UI configuration (page, open menu, modal, selected tab...).

Alongside exploration, it loads an instrumeted React DevTools browser extension, to capture React component state as it clicks around, correlates that state with the HTTP traffic it observes, and forges alternative requests (and, for SPA routes that never hit the network, replays the page's own client-side routing) to check whether paid resources previewed to unauthorized users are accessible.

Based on [Crawlee](https://crawlee.dev) and [Playwright](https://playwright.dev) (Chromium), written in TypeScript.

## Requirements

RAPIDOR was developed and evaluated on:

| | Tested configuration |
| --- | --- |
| OS | Ubuntu 24.04.5 LTS (`noble`), kernel 6.x/7.x, x86-64 |
| Node.js | **20.20.0** (`engines: >=20 <23`) |
| npm | 11.10.0 |
| Browser | Chromium 156 (build 1248, `chromium` channel, installed by Playwright 1.64.1 — *not* the headless shell) |
| Toolchain | python3 3.12 + `build-essential` (g++ 13.3) — **required**: `better-sqlite3` publishes no prebuilt binary for Node 20 (ABI 115), so it is compiled from source |
| Disk | ~3.5 GB (`node_modules` 2.6 GB, of which ~1.7 GB of ONNX models, + ~0.7 GB of Playwright browsers) |

Any Linux distribution with a supported Node should work; macOS is untested. The Node major matters: `better-sqlite3` is a native module and its prebuilt binaries are ABI-bound to it, so an unsupported Node is the most likely cause of an install failure.

## Install

```bash
./install.sh
```

One idempotent command that checks the Node version, installs the npm dependencies from the committed lockfile, installs the full Playwright Chromium (the default headless shell cannot load the Chrome extension RAPIDOR needs), pre-downloads the two `@huggingface/transformers` models used by the authorization gate (~2 GB, otherwise fetched lazily mid-analysis — skip with `SKIP_MODELS=true`), and creates `.env` from `.env.example`. Verify with `npm run typecheck`, or `npm test` for the full suite (slow, drives a real browser).

**Why no container image?** It would not buy reproducibility since the analysis is live against third-party production apps, so the targets move regardless, and what *is* meant to be reproducible is the offline replay below, which needs neither browser nor network. It would also get in the way: crawling a protected area requires a human logging in once in a visible browser window, which inside a container means passing in an X11 socket (Linux-only) or embedding a VNC server. The dependency surface is small and already pinned (`package-lock.json`, `engines`), so we pin and document the environment instead.

## Quick Start

```bash
# explores a single site
START_URL=https://example.com npm start

# same as above, with the browser window visible
HEADLESS=false npm start

# log in by hand once, saving cookies/tokens into a persistent browser profile (see Authentication below)
USER_DATA_DIR=$HOME/.crawler-profile DEBUG_NO_CRAWLING=true HEADLESS=false npm start

# crawl states/edges + IDOR findings + per-site stats from the last run(s), straight from SQLite
npm run stats

# tests (run with a real browser)
npm test

# execute TS type check
npm run typecheck
```

## How It Works

Exploration is a **Depth-First Search (DFS)** over UI states:

1. the page loads and waits until it is **stable**;
2. the state is **captured**: clickable elements, visible texts, URL → an ID (fingerprint);
3. for each unattempted clickable element: the starting state is **restored**,
a **click** is performed, it waits for stability, and the resulting state is captured;
4. the edge is added to the graph; if the state is new, it is saved and recursed upon.

The visit stops when reaching `maxDepth`, `maxStates`, or `maxDurationSecs`:
termination is guaranteed even on very rich UIs. An error on an element only costs its own branch.

States and elements are identified by **geometry and text**, never by framework-generated IDs or classes (which may change on every load). The viewport is fixed and Crawlee's random fingerprinting is disabled. With `tabsPerSite > 1` several tabs share one state store and graph, each claiming `(state, element)` pairs exclusively.

While this happens, three more things run unconditionally for every site:

* **`NetworkObserver`** captures same-site `fetch`/XHR traffic directly via Playwright (`page.on('requestfinished'/'requestfailed')`), deduplicated into `http_events`.
* **`ReactStateHooks`** reads `window.__RAPIDOR__getLatestState()` (exposed by the RAPIDOR extension, see below) after each action and persists it into `react_states`, immediately re-indexing the interesting prop values it contains (`preindexed_values`).
* **`AnalysisPipeline`** runs once per site, at the end of its exploration.

### The IDOR analysis

`AnalysisPipeline` correlates the captured React state with the captured HTTP traffic: preindex → segment extraction → match finding → **GET-only** request forging → response evaluation (with an embedding-based authorization classifier), plus a **client-side-routing** probe for identifiers an SPA only ever reads client-side. In short: for every captured HTTP event it looks for a sibling React component instance carrying a different value at the same prop path, forges the corresponding request, and flags a vulnerability when the response looks authorized *and* the differing props are themselves authorization-relevant (`free: true -> false`, `lock`, `premium`, …).

## Configuration

Every setting lives in [src/config.ts](src/config.ts). Among the most important configurations:

| Key | Default | Description |
| --- | --- | --- |
| `startUrl` | `$START_URL` or `https://example.com` | Site to explore with `npm start`. Protocol is required. |
| `startUrls` | `$START_URLS` (comma- or newline-separated) or `[]` | Several sites explored in one `npm start` run. When empty, only `startUrl` is explored. |
| `maxDepth` / `maxStates` / `maxDurationSecs` | `4` / `500` / `2700` | Exploration limits. `maxStates` applies to each tab. `maxDurationSecs` is a per-phase budget: the exploration gets it, then the end-of-crawl analysis gets it again. `maxDepth` defaults to `4` for the intended workflow — a single, manually-chosen target page explored *deeply* — since a lesson/exercise flow sits several clicks down; `MAX_DEPTH=2` for a quick shallow run. |
| `ignoreClickablesWithin` | `['nav', 'footer']` | CSS selectors whose descendants are never treated as clickable — chrome the crawler should not click, so a single target page stays the page under exploration instead of navigating away. **Keep `header` OUT**: these apps (busuu) render primary content, including lesson cards, inside `<header>`. `[]` explores everything. |
| `blocklist` | `logout, log out, sign out, quit, delete` | Substrings (case-insensitive) of text, `aria-label` or `href` of elements that must never be clicked. |
| `concurrency` / `tabsPerSite` | `1` / `5` | Sites explored in parallel, and tabs exploring one site together (shared context, so shared cookies). `concurrency` must stay `1` when using a persistent profile. |
| `headless` | `true` | `HEADLESS=false` opens the browser window to watch the crawler in action. |
| `db.path` | `storage/rapidor.db` | Shared SQLite file for the whole run — every table the crawler writes. |
| `analysis.maxConcurrentRequests` / `analysis.timeBetweenRequestsMs` | `3` / `250` | Bound and pace the forged requests against the site under test. |
| `analysis.ablationMode` | `false` (`$ABLATION_MODE`) | Runs the ablation study alongside the main analysis. Off by default: it roughly doubles the forged-request traffic. |

The remaining settings are detector internals (fingerprinting and stability windows, the client-routing probe's timing and escalation, the authorization gate, the segment/param blacklists and the candidate caps).

## Authentication (protected areas)

Log in **once by hand** into a persistent Chromium profile, and every later run reuses it:

```bash
# opens a real, visible browser on startUrl and waits for you to close it — log in there
USER_DATA_DIR=$HOME/.crawler-profile DEBUG_NO_CRAWLING=true HEADLESS=false START_URL=https://example.com/login npm start

# later runs just point at the same profile; cookies/local storage/tokens are already there
USER_DATA_DIR=$HOME/.crawler-profile START_URL=https://example.com/dashboard npm start
```

* `userDataDir` requires `concurrency: 1` (a profile cannot be shared between browsers running at once).
* Do not point it at the Chrome profile you actually use day-to-day: it gets locked, and Chrome 136+ forbids automating it anyway. Use a dedicated folder (or a copy of one).
* `debugNoCrawling: true` (`DEBUG_NO_CRAWLING=true`) skips exploration entirely: the browser opens on `startUrl` and stays open until you close it — exactly the window you need to log in by hand.

## Browser extension (instrumented React DevTools)

The crawler loads an instrumented React DevTools Chrome extension to read React component state as it explores. The extension only exposes `window.__RAPIDOR__getLatestState()`, which emit the current React state's snaposhot.

Declared in [src/config.ts](src/config.ts):

```ts
extension: {
  path: '../rapidor/packages/react-devtools-extensions/chrome/build/unpacked', // folder containing manifest.json
  calls: [
    // clears the extension's shared IndexedDB once, so a run on a persistent profile starts clean
    { fn: '__RAPIDOR__reset', when: 'start' },
    // before/after each click: force-settle so the crawler never reads a half-updated React tree
    { fn: '__RAPIDOR__waitToAction', when: 'before-action', args: [{ timeoutMs: 3000 }] },
    { fn: '__RAPIDOR__waitToAction', when: 'after-action', args: [{ timeoutMs: 8000 }] },
    // kept only to surface extension runtime errors to the crawler log
    { fn: '__RAPIDOR__getData', when: 'end' },
  ],
},
```

* `start`: before the first state is captured. `before-action`/`after-action`: around every click on a clickable element. `end`: after the last state (also when the exploration stops on an error), on the page as it was left by the last click.
* The functions must live in the page's `MAIN` world: declare the content script with `"world": "MAIN"` in `manifest.json`, otherwise `window` does not see them.
* A missing function (waits up to `actionTimeoutMs`) or a failing call logs a warning and never stops the crawl.
* With an extension, each site gets its own Chromium with a temporary profile (isolation is the same as incognito, but memory use is higher). Headless uses Chromium's new headless mode (`npx playwright install chromium`).

## Statistics

```bash
npm run stats                              # per-site crawl + IDOR stats, cross-site averages, flagged vulnerabilities
npm run stats -- --db storage/other-run.db # or any other SQLite file in that shape
npm run paper-stats                        # paper-support numbers: per-app table + cross-app mean/median/mode + Fig. 4 matrix, and CSVs under reports/
```

`npm run compare-ablation` (same `--db` flag) compares these against the ablation study's own tables, when `analysis.ablationMode` was on for that run.

`npm run paper-stats` reads `analysis_stats` + `vulnerabilities` and prints one row per application. The split counts unique HTTP events, HTTP forges vs client-routing probes, findings per detection class, clickables per state mean/median, exploration/compute/wait/analysis times. Plus a cross-application mean/median/mode for every metric, and the identifier-position × value-type matrix.

## Reproducible demo (offline, deterministic)

The analysis is **live** (ie, the HTTP path forges requests against the real server and the client-routing probe drives the real app) so its results can change over time.
For reproducibility, a frozen snapshot of one site's data lets anyone re-derive the **HTTP** findings deterministically and offline, with no crawl and no authenticated session:

```bash
npm run build-demo -- https://www.busuu.com/dashboard   # storage/rapidor.db -> demo/rapidor.db (one site's HTTP inputs + recorded responses)
npm run run-demo   -- https://www.busuu.com/dashboard   # replay the real detection offline from demo/rapidor.db (no browser, no network)
```

Every forged request is served from the snapshot's recorded cache (a miss throws rather than hitting the network), and the live-only client-routing phase is skipped (the demo is HTTP-only by construction). The full datasets are published on FigShare at: xxx.
