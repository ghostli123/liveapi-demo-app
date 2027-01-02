# Development

- [Checks](#checks)
- [The mock Live API](#the-mock-live-api)
- [Browser checks](#browser-checks)
- [Smoke test](#smoke-test)
- [Frontend conventions](#frontend-conventions)
- [Vendored components and fonts](#vendored-components-and-fonts)
- [Continuous integration](#continuous-integration)

## Checks

```sh
pip install -r backend/requirements-dev.txt
python -m pytest                          # backend tests
ruff check backend scripts && ruff format --check backend scripts
pyright                                   # type check (config in pyproject.toml)
node --test frontend/tests/*.test.js      # frontend tests (Node 22+)
npm install && npm run lint               # ESLint on the frontend and scripts
npm run typecheck                         # TypeScript check of the frontend (tsconfig*.json)
```

The tests for `script.js` are split by feature into `script-session`, `script-turns`, `script-media`, `script-functions`, `script-voice` and `script-settings`, each ending in `.test.js`. Their shared fakes are in `script-helpers.js`.

`backend/tests/test_docs.py` checks that the links in these documents work, that every server option is in [Running the server](server.md#options), and that the controls the [user guide](user-guide.md) names in bold are on the page.

## The mock Live API

`scripts/mock_live_api.py` stands in for the Live API, so sessions run without credentials or quota. The backend reaches the `autopush-common` environment at a local port, so point that at the mock:

```sh
python scripts/mock_live_api.py --port=8765 &
python backend/main.py --common_bag_ws_port=8765
```

Open http://localhost:8080/?mock, click **Connect** and type a message. `?mock` adds the mock to the **Environment** menu and picks it; without it, the menu has only the real endpoints. The page keeps the mock's settings and conversation apart from your own.

The browser checks use the mock when run with `--mock`:

```sh
npm run e2e -- --server=http://localhost:8080 --mock
```

The mock answers each text turn with a short tone, a transcript that repeats the conversation so far, and a resumption handle. It ignores audio, and sends no avatar video and no WebRTC answer, so the page uses the WebSocket. Some turns make it do more:

| Turn | What the mock does |
| --- | --- |
| names a declared function | Says a few words and calls it. With `?mock`, the page answers the call with a fixed result. The browser checks also answer it themselves, because the simulator needs a login. |
| contains "search" | Sends a source and a search query, if Google Search is on |
| `/goaway [seconds]` | Announces that it will close the connection |
| `/close <code> [reason]` | Closes the connection |
| `/drop [seconds]` | Loses the connection without a close, and refuses new ones for that long |
| `/block <reason>` | Ends the turn without an answer |
| `/instructions` | Answers with the session's system instructions |

It also rejects models named `no-such-*` with close code 1008.

## Browser checks

`scripts/browser_e2e.js` drives the app in a headless browser against a running server. Without `--mock` it uses a real endpoint:

```sh
npm install
npm run e2e -- --server=http://localhost:8080 --speech=sample.wav
```

| Flag | Effect |
| --- | --- |
| `--browser=firefox`, `--browser=webkit` | Another browser than Chrome. Install it once with `npx playwright-core install firefox` or `npx playwright-core install --with-deps webkit`. |
| `--chrome=...` | The path of Chrome, if it isn't installed in its usual place, or of another Chromium browser such as Edge. |
| `--speech=file.wav` | Adds spoken turns through Chrome's fake microphone. Needs a real endpoint. |
| `--environment=...`, `--model=...` | What to connect to. The default is `prod-us-rep` and the page's model. |
| `--mock` | Uses the mock, and adds scenarios for lost connections, GoAway and failing WebRTC. |

The scenarios cover accessibility (axe-core and what a screen reader is told), the layout from small phones to desktops, settings and reloads, text turns over both transports, resumption, function calling, and error reporting. Each one also fails on browser console errors and Content-Security-Policy violations. `PASS*` marks a scenario that passed with some checks left out, and names them.

WebKit is Safari's engine, but Playwright's build of it isn't Safari. It gets a stand-in camera and microphone, and Apple's permission code and all of iOS stay untested.

## Smoke test

`scripts/smoke_test.py` runs one session through a running server, the way the browser does, and reports setup latency, media received, and the transcript:

```sh
python scripts/smoke_test.py --environment=prod-us-rep --model=gemini-3.8-live --modality=VIDEO
```

## Frontend conventions

- **No build step.** The frontend files are classic scripts sharing one global scope. A class that one file uses from another is declared in `/* global */` and `/* exported */` comments at the top of each.
- **No inline handlers.** The Content-Security-Policy blocks inline `<script>` and `on*` attributes. Attach handlers in `initDOMEventListeners()` in `frontend/script.js`. A new script or font host has to be added to the policy in `backend/main.py`.
- **Types.** `npm run typecheck` reports errors only in files that start with `// @ts-check`. A new script needs that line and an entry in the `include` of `tsconfig.json`, or of `tsconfig.worklet.json` for an audio worklet, which has no DOM.
- **Material controls** have no types here, so `script.js` reads their `value` and `checked` through `AppUI.getControl()`.

## Vendored components and fonts

The page loads nothing from other sites. Commit the result of these commands; CI fails if it is out of date.

- **After using another Material Web component**: add it to the list in `scripts/build_material_web.js`, then run `npm run build:material`. Do the same after updating `@material/web` or `esbuild`.
- **After using a new icon**: make it a `<span>` with `translate="no"`, or the browser's page translation turns its name into text (Firefox ignores the attribute on custom elements such as `md-icon`). Then run `npm run build:fonts`, which downloads Roboto, Material Icons and Material Symbols from Google Fonts again, cut down to the icons the page uses.

## Continuous integration

On every push, GitHub Actions runs:

- `CI`: lint, type checks and unit tests; the browser checks in Chrome, Firefox and WebKit and the smoke test, all against the mock; the smoke test with the server on Windows; and a container build.
- `macOS`: the smoke test, the browser checks in WebKit and the backend's unit tests on Apple silicon and Intel Macs. It fails without having run anything when GitHub has no Mac free, so read its annotations before looking for a bug.
- `Windows`: the browser checks in Chrome, Edge and Firefox and the backend's unit tests on Windows.

A failed browser scenario and the server's last warnings also appear as annotations on the run, which anyone can read, unlike the job log. The checks against a real endpoint run only locally.

The lint, type-check and test tools are pinned, so a new release can't turn CI red on its own. Dependabot proposes updates monthly.
