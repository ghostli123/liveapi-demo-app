// End-to-end checks of the app in headless Chrome, Firefox or WebKit against a running
// server and a real Live API endpoint. Needs credentials on the server and
// `npm install` (for playwright-core). Usage:
//
//   node scripts/browser_e2e.js [--server=http://localhost:8080]
//       [--environment=prod-us-rep] [--model=gemini-3.8-live]
//       [--browser=chromium|firefox|webkit] [--chrome=/path/to/chrome]
//       [--speech=sample.wav] [--mock]
//
// The default is the installed Chrome, or the one at --chrome or $CHROME_PATH.
// --browser=firefox runs Playwright's Firefox build (`npx playwright-core
// install firefox`) instead, and --browser=webkit its WebKit build, the engine
// of Safari, or the one at $WEBKIT_PATH.
// --speech feeds a WAV file to Chrome's fake microphone to test voice turns.
// --mock runs against scripts/mock_live_api.py instead, which needs no
// credentials: start the server with --common_bag_ws_port set to the mock's
// port. The environment defaults to autopush-common, which the server routes
// to that port. The mock sends no avatar video or WebRTC answer, so those
// checks become checks of the audio-only and WebSocket-fallback paths; the
// function-response simulator (a Gemini call) is answered in the browser; and
// the GoAway scenarios run, since only the mock can be told to send one. One
// scenario answers the WebRTC offer in the page, to have a connection to lose. A
// scenario that passes with some of its checks left out prints "PASS*" and
// says which.

/* global window, document, requestAnimationFrame, RTCPeerConnection, customElements, getComputedStyle, MutationObserver, OffscreenCanvas, createImageBitmap, MediaStream, AudioContext, MediaDevices, DataTransfer, DragEvent, WakeLock, AppState, AppUI, announce, handleSessionResumptionReconnect,
   addMessageToChat, axe, newTranscriptLine, pendingFunctionCalls, saveHandle -- used in page.evaluate() callbacks, which run in the app page */
const { chromium, firefox, webkit } = require("playwright-core");
const fs = require("fs");
const path = require("path");
const { usedIcons } = require("./build_fonts.js");

const FLAGS = ["server", "environment", "model", "browser", "chrome", "speech", "mock"];
const args = {};
for (const arg of process.argv.slice(2)) {
    const [name, value] = arg.replace(/^--/, "").split(/=(.*)/s);
    // A mistyped flag would otherwise run against the defaults (e.g. :8080).
    if (!arg.startsWith("--") || !FLAGS.includes(name)) {
        console.error(`unknown argument ${arg}; flags: ${FLAGS.map((f) => `--${f}`).join(" ")}`);
        process.exit(2);
    }
    // So would "--server 18731" or "--server=$UNSET".
    if (name === "mock" ? value !== undefined : !value) {
        console.error(name === "mock" ? "--mock takes no value" : `--${name} needs a value: --${name}=...`);
        process.exit(2);
    }
    args[name] = value;
}
const SERVER = (args.server || "http://localhost:8080").replace(/\/$/, "");
const MOCK = "mock" in args;
const ENVIRONMENT = args.environment || (MOCK ? "autopush-common" : "prod-us-rep");
const MODEL = args.model || "gemini-3.8-live";
const CHROME = args.chrome || process.env.CHROME_PATH;
const BROWSER = args.browser || "chromium";
if (!["chromium", "firefox", "webkit"].includes(BROWSER)) {
    console.error(`unknown --browser=${BROWSER}; use chromium, firefox or webkit`);
    process.exit(2);
}
const FC_DEFINITION = require(path.join(__dirname, "..", "fc_definition.json"));

const MAX_PAGE_LOAD_ATTEMPTS = 3;
// Some of Playwright's calls wait forever for a browser that hangs: page.evaluate(),
// newPage() and close(). A busy machine can take over 3 minutes for a scenario.
const EVALUATE_TIMEOUT_MS = 60000;
const SCENARIO_TIMEOUT_MS = 240000;
const CLOSE_TIMEOUT_MS = 10000;

// Rejects if the promise takes longer than ms. The error is made at the call, so
// that its stack says who called caller.
function within(ms, what, promise, caller = within) {
    const error = new Error(`${what} took longer than ${ms / 1000} s`);
    Error.captureStackTrace(error, caller);
    let timer;
    const late = new Promise((_, reject) => (timer = setTimeout(() => reject(error), ms)));
    return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

function isTimeoutError(error) {
    return Boolean(error && (error.name === "TimeoutError" || /Timeout \d+ms exceeded/.test(String(error.message))));
}

// Playwright's WebKit has no fake devices and refuses the real ones, so the page
// gets a moving picture and a tone. As in Safari, the devices have no IDs or
// names until a page load's first request. On the prototype, as WebKit may drop
// what is set on navigator.mediaDevices itself before the app uses it.
function fakeWebKitDevices() {
    let granted = false;
    MediaDevices.prototype.enumerateDevices = async () =>
        ["audioinput", "videoinput"].map((kind) => {
            const name = granted ? `fake ${kind}` : "";
            return { kind, deviceId: name, label: name, groupId: "", toJSON: () => ({}) };
        });
    MediaDevices.prototype.getUserMedia = async ({ audio, video }) => {
        granted = true;
        const stream = new MediaStream();
        if (audio) {
            const context = new AudioContext();
            const tone = context.createOscillator();
            const output = context.createMediaStreamDestination();
            tone.connect(output);
            tone.start();
            stream.addTrack(output.stream.getAudioTracks()[0]);
        }
        if (video) {
            const canvas = document.createElement("canvas");
            canvas.width = 640;
            canvas.height = 480;
            const context = canvas.getContext("2d");
            let frame = 0;
            setInterval(() => {
                context.fillStyle = `hsl(${(frame += 7) % 360} 80% 50%)`;
                context.fillRect(0, 0, canvas.width, canvas.height);
            }, 50);
            stream.addTrack(canvas.captureStream(20).getVideoTracks()[0]);
        }
        return stream;
    };
}

async function newPage(browser, pages) {
    for (let attempt = 1; attempt <= MAX_PAGE_LOAD_ATTEMPTS; attempt++) {
        const page = await browser.newPage();
        pages.push(page); // Closed by the runner, which ends a session a failed check left running.
        const evaluate = page.evaluate.bind(page);
        page.evaluate = (...params) => within(EVALUATE_TIMEOUT_MS, "page.evaluate()", evaluate(...params), page.evaluate);
        page.errors = [];
        page.on("console", (m) => {
            // Retried requests log while a server restarts; everything else is a bug.
            if (m.type() === "error" && !/ERR_CONNECTION_REFUSED/.test(m.text())) {
                page.errors.push(m.text().slice(0, 200));
            }
        });
        page.on("pageerror", (e) => page.errors.push(e.message));
        // Not every browser logs a Content-Security-Policy violation as an error.
        await page.addInitScript(() =>
            document.addEventListener("securitypolicyviolation", (e) =>
                console.error(`CSP violation: ${e.effectiveDirective} ${e.blockedURI}`)
            )
        );
        if (BROWSER === "webkit") await page.addInitScript(fakeWebKitDevices);
        try {
            await page.goto(`${SERVER}/`);
            await page.waitForFunction(() => customElements.get("md-outlined-select"));
            await page.evaluate(() => {
                localStorage.clear();
                sessionStorage.clear();
            });
            return page;
        } catch (error) {
            if (!isTimeoutError(error) || attempt === MAX_PAGE_LOAD_ATTEMPTS) {
                throw error;
            }
            const idx = pages.indexOf(page);
            if (idx !== -1) pages.splice(idx, 1);
            await page.close().catch(() => {});
        }
    }
}

// Selects a value, first adding an option for it if the page has none: the
// select ignores values it has no option for, which would silently run the
// scenario with the default. The page lists the mock's environment only with
// "?mock" in its address, and no model that doesn't exist.
async function choose(page, id, value) {
    await page.evaluate(
        ([id, value]) => {
            const select = document.getElementById(id);
            const options = [...select.querySelectorAll("md-select-option")];
            if (!options.some((option) => option.value === value)) {
                const option = document.createElement("md-select-option");
                option.value = value;
                select.appendChild(option);
            }
        },
        [id, value]
    );
    // A new option registers with the select asynchronously.
    await page
        .waitForFunction(
            ([id, value]) => {
                const select = document.getElementById(id);
                select.value = value;
                return select.value === value;
            },
            [id, value],
            { timeout: 5000 }
        )
        .catch(() => {
            throw new Error(`couldn't select ${id}=${value}`);
        });
}

async function connect(page, { transport, modality = "VIDEO", model = MODEL, before }) {
    await choose(page, "envApiHost", ENVIRONMENT);
    await choose(page, "liveApiModel", model);
    await choose(page, "transportMode", transport);
    await page.evaluate((modality) => {
        for (const radio of document.querySelectorAll('md-radio[name="responseModality"]')) {
            radio.checked = radio.value === modality;
        }
    }, modality);
    if (before) await page.evaluate(before);
    await page.click("#connectBtn");
}

const waitConnected = (page) =>
    page.waitForFunction(() => !document.getElementById("connected").hidden, null, { timeout: 30000 });

async function startSession(page, options) {
    await connect(page, options);
    await waitConnected(page);
}

const getSessionId = (page) => page.evaluate(() => AppState.geminiLiveApi.sessionId);

// The server sends the first handle after a turn; a session can't resume without one.
const waitForHandle = (page) =>
    page.waitForFunction(() => AppState.geminiLiveApi.latestResumptionHandle, null, { timeout: 15000 });

async function waitForNewSession(page, oldId, timeout = 15000) {
    try {
        await page.waitForFunction(
            (old) => AppState.geminiLiveApi.sessionId !== old && AppState.geminiLiveApi.isSetupComplete,
            oldId,
            { timeout }
        );
    } catch (error) {
        throw new Error(`the session wasn't resumed on a new connection: ${error.message}`, { cause: error });
    }
}

// Edits the server's replies to session requests before the page gets them.
async function editControlReplies(page, edit) {
    await page.route("**/api/control", async (route) => {
        const response = await route.fetch();
        const json = await response.json();
        edit(json);
        await route.fulfill({ response, json });
    });
}

async function resize(page, { width, height }) {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(300); // Let the layout settle.
}

async function send(page, text) {
    await page.fill("#text-message textarea", text).catch(() =>
        page.evaluate((t) => (document.getElementById("text-message").value = t), text)
    );
    await page.press("#text-message", "Enter");
}

// Sends text and waits for the end of the model's turn.
async function say(page, text) {
    await page.evaluate(() => {
        const api = AppState.geminiLiveApi;
        const receive = api.onReceiveResponse;
        window.turnEnded = false;
        api.onReceiveResponse = (message) => {
            receive(message);
            if (message.type !== "END_OF_TURN") return;
            window.turnEnded = true;
            api.onReceiveResponse = receive;
        };
    });
    await send(page, text);
    await page.waitForFunction(() => window.turnEnded, null, { timeout: 30000 }).catch((error) => {
        throw new Error(`the model's turn didn't end after "${text}": ${error.message}`, { cause: error });
    });
    // The Live API doesn't promise that transcripts come before the end of the turn.
    if (!MOCK) await page.waitForTimeout(1000);
}

const chat = (page) =>
    page.evaluate(() =>
        [...document.querySelectorAll("#text-chat > *")].map((p) => ({ kind: p.className, text: p.textContent }))
    );
const modelLines = async (page) => (await chat(page)).filter((l) => l.kind.includes("chat-model"));

// Says text and returns the model lines that came after it, joined. The chat
// keeps earlier replies across a resume, so the last line alone could be from
// before it.
async function reply(page, text) {
    const before = (await modelLines(page)).length;
    await say(page, text);
    return (await modelLines(page))
        .slice(before)
        .map((l) => l.text)
        .join(" ");
}

const dialog = (page) =>
    page.evaluate(() => (document.getElementById("dialog").open ? document.getElementById("dialogMessage").textContent : null));

function check(condition, message) {
    if (!condition) throw new Error(message);
}

const checkNoErrors = (page) => check(page.errors.length === 0, `console errors: ${page.errors}`);

// Disconnects and checks that it went quietly.
async function endSession(page) {
    await page.click("#disconnectBtn");
    await page.waitForTimeout(1000);
    check((await dialog(page)) === null, `disconnect showed: ${await dialog(page)}`);
    checkNoErrors(page);
}

// Checks that the session went on after a lost connection, then ends it.
async function checkResumedAfterLoss(page, cause = "Lost the connection to the server.") {
    check(
        (await chat(page)).some((l) => l.text === `${cause} Resuming the session...`),
        "the chat doesn't say why the session resumes"
    );
    const answer = await reply(page, "Hello again.");
    check(answer.length > 0, "no reply after the resume");
    await endSession(page);
}

// Answers the page's WebRTC offers with a peer in the page itself, as the Live
// API would. window.answerers holds the peers, the newest last. With blocked,
// they can't be reached, as on a network without UDP.
async function answerWebRtcInPage(page, { blocked = false } = {}) {
    // Browsers hide local addresses behind .local names from pages that don't use
    // the microphone, and WebKit's stand-in one doesn't count. Not every machine
    // can look the names up, and a Mac in CI may never finish making one, which
    // leaves the page without any address. Playwright has no public call for this.
    if (BROWSER === "webkit" && !blocked) {
        const { delegate } = page._connection.toImpl(page);
        await delegate._session.send("Page.overrideSetting", { setting: "ICECandidateFilteringEnabled", value: false });
    }
    await page.evaluate(async (blocked) => {
        window.capture = await navigator.mediaDevices.getUserMedia({ audio: true });
        window.answerers = [];
        const answer = async (offerSdp) => {
            const peer = new RTCPeerConnection();
            window.answerers.push(peer);
            await peer.setRemoteDescription({ type: "offer", sdp: offerSdp });
            await peer.setLocalDescription();
            // At most 3 s, like the app: WebKit on macOS may never say that it's complete.
            for (let i = 0; i < 60 && peer.iceGatheringState !== "complete"; i++) {
                await new Promise((resolve) => setTimeout(resolve, 50));
            }
            const { sdp } = peer.localDescription;
            if (blocked) peer.close();
            return sdp;
        };
        const api = AppState.geminiLiveApi;
        let answerSdp;
        const sendMessage = api.sendMessage.bind(api);
        api.sendMessage = (message) => {
            const offerSdp = message.setup?.rtc_setup?.offer_sdp;
            if (offerSdp) {
                window.offerer = api.webRtcManager.pc;
                answerSdp = answer(offerSdp);
            }
            return sendMessage(message);
        };
        const receive = api.onReceiveMessage.bind(api);
        api.onReceiveMessage = async (event) => {
            const message = JSON.parse(event.data);
            if (!message.setupComplete) return receive(event);
            message.setupComplete.rtcSetupComplete = { answerSdp: await answerSdp };
            receive({ data: JSON.stringify(message) });
        };
    }, blocked);
}

// Both ends of the newest connection of answerWebRtcInPage, for the error when it doesn't connect.
const describePeers = (page) =>
    page.evaluate(() => {
        const candidates = (sdp) => (sdp?.match(/^a=candidate:.*/gm) ?? []).map((c) => c.split(" ").slice(2, 8).join(" "));
        return [window.offerer, window.answerers.at(-1)]
            .map((pc) => pc && [pc.iceGatheringState, pc.iceConnectionState, pc.connectionState, ...candidates(pc.localDescription?.sdp)])
            .map((state, i) => `${i ? "answerer" : "app"}: ${state?.join(", ")}`)
            .join("; ");
    });

// Runs axe-core in the page and returns its WCAG 2.1 A/AA and best-practice
// violations, one line each. With colorsOnly, only the rules that a change of
// colors can break, which takes about half the time.
async function accessibilityViolations(page, { colorsOnly = false } = {}) {
    if (!(await page.evaluate(() => "axe" in window))) {
        await page.evaluate(fs.readFileSync(require.resolve("axe-core/axe.min.js"), "utf8"));
    }
    const runOnly = colorsOnly
        ? { type: "rule", values: ["color-contrast", "link-in-text-block"] }
        : { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"] };
    const violations = await page.evaluate(async (runOnly) => {
        // No preload: waiting for the page's videos makes these audits take three times as long.
        const result = await axe.run(document, { preload: false, runOnly });
        return result.violations.flatMap(({ id, nodes }) => {
            // md-dialog passes its label on to the <dialog> inside it, but axe still
            // reads it on the host, as text outside any landmark.
            const targets = nodes
                .map((n) => n.target.join(" "))
                .filter((target) => id !== "region" || target !== "#dialog");
            return targets.length ? [`${id} (${targets.join(", ")})`] : [];
        });
    }, runOnly);
    return violations;
}

// Launches the browser with a fake camera and microphone that need no
// permission prompt, and autoplay allowed. chromeArgs are added for Chrome.
function launch(chromeArgs = []) {
    if (BROWSER === "firefox") {
        return firefox.launch({
            firefoxUserPrefs: {
                "media.navigator.streams.fake": true,
                "media.navigator.permission.disabled": true,
                "media.autoplay.default": 0, // Allowed.
            },
        });
    }
    if (BROWSER === "webkit") return webkit.launch({ executablePath: process.env.WEBKIT_PATH });
    return chromium.launch({
        // Playwright knows where Chrome is installed on each system.
        ...(CHROME ? { executablePath: CHROME } : { channel: "chrome" }),
        args: [
            "--use-fake-ui-for-media-stream",
            "--use-fake-device-for-media-stream",
            "--autoplay-policy=no-user-gesture-required",
            ...chromeArgs,
        ],
    });
}

class Skip extends Error {}
const skip = (reason) => {
    throw new Skip(reason);
};

// Runs test on a page in a Chrome whose microphone plays the --speech file.
async function withSpeech(run, test) {
    if (MOCK) skip("the mock ignores audio");
    if (!args.speech) skip("pass --speech=file.wav");
    // Firefox's fake microphone plays a tone; only Chrome's takes a file.
    if (BROWSER !== "chromium") skip("--speech needs Chrome");
    const browser = await launch([`--use-file-for-fake-audio-capture=${path.resolve(args.speech)}%noloop`]);
    try {
        await test(await run.newPage(browser));
    } finally {
        await browser.close();
    }
}

// Stands in for the avatar video, at the size the API sends.
async function showAvatar(page, width = 704, height = 1280) {
    await page.evaluate(async ([width, height]) => {
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext("2d");
        setInterval(() => context.fillRect(0, 0, canvas.width, canvas.height), 50);
        const video = document.getElementById("video_player");
        video.muted = true;
        video.srcObject = canvas.captureStream(20);
        await video.play();
    }, [width, height]);
}

// Each scenario gets one of these: pages it opens are closed after it ends,
// and notes say which of its checks it left out.
class Run {
    pages = [];
    notes = [];
    newPage(browser) {
        return newPage(browser, this.pages);
    }
    notChecked(what) {
        this.notes.push(what);
    }
    async close() {
        await Promise.all(this.pages.map((page) => page.close().catch(() => {})));
    }
}

// In GitHub Actions, prints a failed scenario as an error annotation too: reading
// a job's log takes admin rights, but annotations are public (the check run's
// annotations API), so a failure can be diagnosed without them. Names the lines
// of this file the error passed through (a Playwright timeout doesn't say which
// wait it was), any dialog the app is showing, and the pages' first console
// errors.
async function annotateFailure(name, error, pages) {
    if (process.env.GITHUB_ACTIONS !== "true") return;
    const lines = [...(error.stack || "").matchAll(/browser_e2e\.js:(\d+)/g)].map((match) => match[1]);
    const readDialog = (page) => within(CLOSE_TIMEOUT_MS, "reading the dialog", dialog(page)).catch(() => null);
    const dialogs = (await Promise.all(pages.map(readDialog))).filter(Boolean);
    const consoleErrors = pages.flatMap((page) => page.errors || []).slice(0, 3);
    let message = error.message.slice(0, 1000);
    if (lines.length) message += `\nat browser_e2e.js lines ${[...new Set(lines)].join(", ")}`;
    if (dialogs.length) message += `\ndialog: ${dialogs.join(" | ")}`;
    if (consoleErrors.length) message += `\nconsole errors: ${consoleErrors.join(" | ")}`;
    // Workflow command escaping (as in @actions/core).
    const data = (text) => text.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
    const property = (text) => data(text).replace(/:/g, "%3A").replace(/,/g, "%2C");
    const properties = [`title=${property(`e2e (${BROWSER}): ${name}`)}`];
    if (lines.length) properties.push("file=scripts/browser_e2e.js", `line=${lines[0]}`);
    console.log(`::error ${properties.join(",")}::${data(message)}`);
}

// The page follows size changes when it draws, which a busy machine may not do for a second.
async function framesDrawn(page) {
    await page.waitForTimeout(300);
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
}

// Camera frames reach the server, and show new pictures also while the preview is out of view.
async function cameraKeepsSending(page, run) {
    // The page sends a frame only once the server has the one before.
    let received = 0;
    let pictures = [];
    let parts = ""; // Of a frame too long for one message.
    let inParts = 0;
    page.on("websocket", (webSocket) => {
        webSocket.on("framereceived", ({ payload }) => {
            if (String(payload).includes('"frame_received"')) received++;
        });
        webSocket.on("framesent", ({ payload }) => {
            const [, kind, text] = /^(frame_part:|frame_end:)?(.*)$/s.exec(String(payload));
            if (kind) parts += text;
            if (kind === "frame_part:") inParts++;
            if (kind !== "frame_end:") return;
            pictures.push(parts);
            parts = "";
        });
    });
    await startSession(page, { transport: "websocket", modality: "AUDIO" });
    await page.click("#cameraOffBtn md-filled-icon-button");
    const deadline = Date.now() + 20000;
    while (received < 4 && Date.now() < deadline) await page.waitForTimeout(200);
    check(received >= 4, `the server acknowledged ${received} camera frames in 20 s`);
    // The stand-in camera in WebKit draws pictures that fit in one part.
    const longest = Math.max(...pictures.map((picture) => picture.length));
    check(inParts > 0 || longest <= 8192, `a frame of ${longest} characters went out whole, which holds up speech`);
    // On a phone the settings are below the preview, which is out of view there. The fake camera's picture always moves.
    await page.setViewportSize({ width: 412, height: 915 });
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await page.waitForTimeout(1000);
    const bottom = await page.evaluate(() => document.getElementById("video").getBoundingClientRect().bottom);
    check(bottom < 0, `the preview is still in view, its bottom at ${bottom} px`);
    pictures = [];
    const scrolledDeadline = Date.now() + 20000;
    while (pictures.length < 4 && Date.now() < scrolledDeadline) await page.waitForTimeout(200);
    check(pictures.length >= 4, `${pictures.length} frames in 20 s with the preview out of view`);
    const different = new Set(pictures).size;
    if (BROWSER === "webkit" && process.platform === "linux") {
        // Its Linux build freezes about every third video of a stream from the start, in view or not, on any page.
        run.notChecked("that the camera's picture moves (WebKit's Linux video player can freeze)");
    } else {
        check(different >= 3, `${different} different pictures in ${pictures.length} frames with the preview out of view`);
    }
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.click("#cameraBtn md-filled-icon-button");
    await endSession(page);
}

const scenarios = {
    async "no accessibility violations (axe-core)"(browser, run) {
        const page = await run.newPage(browser);
        const desktop = page.viewportSize();
        const auditAt = async (state, options) => {
            const violations = await accessibilityViolations(page, options);
            check(violations.length === 0, `${state}: ${violations.join("; ")}`);
        };
        // axe skips what it can't scroll into view, and the desktop sidebar
        // scrolls on its own, so its lower settings go unchecked there. At
        // phone width the page scrolls as a whole, so axe sees all of them.
        const audit = async (state) => {
            await auditAt(state);
            await resize(page, { width: 412, height: 915 });
            await auditAt(`${state} at phone width`);
            await page.emulateMedia({ colorScheme: "dark" });
            await page.waitForTimeout(300); // Some Material colors fade.
            await auditAt(`${state} at phone width, dark`, { colorsOnly: true });
            await page.emulateMedia({ colorScheme: "light" });
            await resize(page, desktop);
        };
        await page.waitForTimeout(1000); // Let the Material components render.
        // Light text on a page that stayed white would fail the audits below, but
        // a page that ignores the dark theme altogether would pass them.
        const background = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
        const light = await background();
        await page.emulateMedia({ colorScheme: "dark" });
        check((await background()) !== light, "the page ignores the system's dark theme");
        await page.emulateMedia({ colorScheme: "light" });
        await audit("idle");
        // One status label shows at a time, and "connecting" and "model
        // speaking" don't stay up for an audit (the mock never speaks), so show
        // them all, with any animation at its first frame.
        const shown = await page.evaluate(() =>
            [...document.querySelectorAll(".state")].map((el) => {
                const wasHidden = el.hidden;
                el.hidden = false;
                el.getAnimations({ subtree: true }).forEach((a) => {
                    a.pause();
                    a.currentTime = 0;
                });
                return wasHidden;
            })
        );
        await audit("every status label");
        await page.evaluate((wasHidden) => {
            document.querySelectorAll(".state").forEach((el, i) => {
                el.hidden = wasHidden[i];
                el.getAnimations({ subtree: true }).forEach((a) => a.play());
            });
        }, shown);
        for (const card of await page.$$("details")) {
            await card.click({ position: { x: 5, y: 5 } }); // The whole closed card is the button.
            check(await card.evaluate((d) => d.open), "a click on a closed settings card's edge didn't open it");
        }
        await audit("settings open");
        await page.click("#createVoiceBtn");
        await audit("branded-voice dialog");
        await page.keyboard.press("Escape");
        check(
            await page.evaluate(() => document.activeElement?.id === "createVoiceBtn"),
            "Escape didn't close the dialog and return focus"
        );
        // Enter opens the message dialog, and must not also press its OK button.
        await page.evaluate(() => {
            const box = document.getElementById("text-message");
            box.value = "Sent before connecting.";
            box.focus();
        });
        await page.keyboard.press("Enter");
        await page.waitForTimeout(1000);
        check(/Connect before/.test(await dialog(page)), `Enter without a session showed: ${await dialog(page)}`);
        await audit("message dialog");
        await page.keyboard.press("Enter");
        await page.waitForTimeout(1000);
        check((await dialog(page)) === null, "Enter didn't close the message dialog");
        check(
            await page.evaluate(() => document.activeElement?.id === "text-message"),
            "the message dialog didn't return the focus"
        );
        await page.evaluate(() => (document.getElementById("text-message").value = ""));
        await startSession(page, { transport: "websocket" });
        await say(page, "Say hello in one short sentence.");
        // Enough lines, of every kind, that the chat scrolls: it has to be
        // reachable from the keyboard then.
        const scrolls = await page.evaluate(() => {
            const kinds = ["user", "model", "system", "error"];
            for (let i = 0; i < 40; i++) addMessageToChat(`Line ${i}`, kinds[i % kinds.length]);
            const textChat = document.getElementById("text-chat");
            return textChat.scrollHeight > textChat.clientHeight;
        });
        check(scrolls, "40 lines didn't make the chat scroll");
        check((await page.getByRole("log", { name: "Chat messages" }).count()) === 1, "the chat has no role or name");
        await audit("connected, with a long chat");
        await endSession(page);
    },

    async "the chat fills its card and keeps the newest line in view"(browser, run) {
        const page = await run.newPage(browser);
        await page.setViewportSize({ width: 1600, height: 1200 });
        const chat = () =>
            page.evaluate(() => {
                const textChat = document.getElementById("text-chat");
                const card = document.getElementById("chat-container");
                const input = document.querySelector(".text-input-area");
                return {
                    height: textChat.clientHeight,
                    hidden: textChat.scrollHeight - textChat.scrollTop - textChat.clientHeight,
                    space: card.getBoundingClientRect().bottom - input.getBoundingClientRect().bottom,
                };
            });
        const tall = await chat();
        check(tall.space < 20, `${tall.space} px are empty below the message box`);
        await page.evaluate(() => {
            for (let i = 0; i < 60; i++) addMessageToChat(`Line ${i}`, "model");
        });
        await framesDrawn(page);
        // The input preview takes the room as a line arrives, so the line's
        // scroll event comes after the chat has shrunk.
        await page.evaluate(() => {
            addMessageToChat("The newest line", "model");
            document.querySelector(".input-container").style.height = "400px";
        });
        await framesDrawn(page);
        const short = await chat();
        check(short.height < tall.height, "a taller input preview didn't shrink the chat");
        check(short.hidden < 24, `the newest line is ${short.hidden} px below the chat's view`);
        // The resize handle sets an inline height.
        await page.evaluate(() => {
            document.querySelector(".input-container").style.height = "";
            document.getElementById("text-chat").style.height = "120px";
        });
        await framesDrawn(page);
        const dragged = await chat();
        check(dragged.height < 150, `the chat is ${dragged.height} px high after being dragged to 120 px`);
        check(dragged.hidden < 24, "the newest line went out of view after dragging the chat's handle");
    },

    async "a message sent after scrolling up the chat shows, and so does its answer"(browser, run) {
        const page = await run.newPage(browser);
        await startSession(page, { transport: "websocket" });
        const hidden = (change) =>
            page.evaluate((change) => {
                const textChat = document.getElementById("text-chat");
                if (change === "scroll up") {
                    for (let i = 0; i < 60; i++) addMessageToChat(`Line ${i}`, "model");
                    textChat.scrollTop = 0;
                } else if (change) {
                    addMessageToChat(change);
                }
                return textChat.scrollHeight - textChat.scrollTop - textChat.clientHeight;
            }, change);
        const above = await hidden("scroll up");
        check(above > 200, `the chat scrolled up only ${above} px`);
        await framesDrawn(page);
        check((await hidden("A line the user didn't ask for")) > above, "a system line moved the chat the user is reading");
        await say(page, "Say hello in one short sentence.");
        await framesDrawn(page);
        const below = await hidden();
        check(below < 24, `the message and its answer are ${below} px below the chat's view`);
        await endSession(page);
    },

    async "the chat stays in view beside a portrait avatar"(browser, run) {
        const page = await run.newPage(browser);
        await showAvatar(page);
        await page.evaluate(() => {
            // Real device names are longer than the fake ones, and widen their menus.
            navigator.mediaDevices.enumerateDevices = async () => [
                { kind: "videoinput", deviceId: "camera", label: "FaceTime HD Camera (05ac:8514)" },
                { kind: "audioinput", deviceId: "mic", label: "Default - MacBook Pro Microphone (Built-in)" },
            ];
            navigator.mediaDevices.dispatchEvent(new Event("devicechange"));
        });
        await page.waitForFunction(() => /MacBook/.test(document.getElementById("audioSource").displayText));
        for (const { minVideo = 300, ...size } of [
            { width: 820, height: 1106 }, // iPads, upright and on their side
            { width: 1024, height: 1292 },
            { width: 1080, height: 735 },
            { width: 1024, height: 768 },
            { width: 1100, height: 800 },
            { width: 1101, height: 701, minVideo: 500 },
            { width: 1280, height: 720, minVideo: 500 }, // Laptops
            { width: 1440, height: 900, minVideo: 580 },
            { width: 1920, height: 1080, minVideo: 640 },
        ]) {
            await resize(page, size);
            const shown = await page.evaluate(() => {
                const box = (selector) => document.querySelector(selector).getBoundingClientRect();
                const avatar = box(".avatar-output-container");
                return {
                    video: box("#video_player").height,
                    videoBottom: box("#video_player").bottom,
                    chat: box("#text-chat").width,
                    messageBottom: box(".text-input-area").bottom,
                    covered: [".media-controls", ".input-container", "#chat-container"].filter((selector) => {
                        if (getComputedStyle(document.querySelector(selector)).opacity === "0") return false;
                        const other = box(selector);
                        return (
                            Math.min(other.right, avatar.right) - Math.max(other.left, avatar.left) > 1 &&
                            Math.min(other.bottom, avatar.bottom) - Math.max(other.top, avatar.top) > 1
                        );
                    }),
                };
            });
            const at = `at ${size.width}x${size.height}: ${JSON.stringify(shown)}`;
            check(shown.video > minVideo, `the avatar video is too small ${at}`);
            check(Math.max(shown.messageBottom, shown.videoBottom) <= size.height, `the page needs scrolling ${at}`);
            check(shown.covered.length === 0, `the avatar overlaps its neighbors ${at}`);
            check(shown.chat > 250, `the chat is too narrow ${at}`);
        }
    },

    async "a landscape avatar gets most of the width, and the chat stays in view"(browser, run) {
        const page = await run.newPage(browser);
        await showAvatar(page, 1280, 704);
        for (const [width, height, minVideo, minChat = 250] of [
            [768, 1024, 700],
            [820, 1106, 400], // iPads, upright and on their side
            [1024, 1292, 600],
            [820, 700, 400, 400], // Here too it is above the controls and the chat.
            [960, 950, 500, 500], // Half of a full HD screen.
            [1024, 768, 500, 500],
            [1366, 625, 550], // Low laptop windows; in this one the chat is beside the avatar.
            [1280, 660, 500, 500], // From here on it is below.
            [1280, 720, 500, 500],
            [1280, 1310, 750, 750], // Half of a 2560x1440 screen: above the chat again.
            [1440, 900, 600, 600],
            [1536, 776, 650, 650],
            [1920, 1080, 700, 700],
        ]) {
            await resize(page, { width, height });
            const shown = await page.evaluate(() => {
                const box = (selector) => document.querySelector(selector).getBoundingClientRect();
                const [avatar, chat] = [box(".avatar-output-container"), box("#chat-container")];
                return {
                    video: box("#video_player").width,
                    chat: box("#text-chat").width,
                    clear: chat.top >= avatar.bottom || chat.right <= avatar.left,
                    messageBottom: box(".text-input-area").bottom,
                };
            });
            const at = `at ${width}x${height}: ${JSON.stringify(shown)}`;
            check(shown.video >= minVideo, `the avatar video is too narrow ${at}`);
            check(shown.chat > minChat, `the chat is too narrow ${at}`);
            check(shown.clear, `the avatar overlaps the chat ${at}`);
            check(shown.messageBottom <= height, `the message box is below the window ${at}`);
        }
    },

    async "on phones, upright tablets and in low windows the chat stays in view, with the camera's picture over the avatar"(browser, run) {
        const page = await run.newPage(browser);
        await startSession(page, { transport: "websocket", modality: "AUDIO" });
        await showAvatar(page); // Connecting resets the video.
        const layout = () =>
            page.evaluate(() => {
                const box = (selector) => document.querySelector(selector).getBoundingClientRect();
                const [preview, avatar] = [box(".input-container"), box(".avatar-output-container")];
                return {
                    video: box("#video_player").height,
                    chat: box("#text-chat").height,
                    messageBottom: box(".text-input-area").bottom,
                    preview: getComputedStyle(document.querySelector(".input-container")).opacity,
                    // WebKit loads no picture in a video with visibility: hidden.
                    loads: getComputedStyle(document.getElementById("video")).visibility === "visible",
                    previewCard: preview.height - box("#video").height,
                    clear: [".media-controls", "#chat-container"].every(
                        (selector) => box(selector).top >= avatar.bottom || box(selector).right <= avatar.left,
                    ),
                    inAvatar:
                        preview.left >= avatar.left &&
                        preview.right <= avatar.right &&
                        preview.top >= avatar.top &&
                        preview.bottom <= avatar.bottom,
                };
            });
        const sizes = [
            { width: 412, height: 839 },
            { width: 600, height: 960 },
            { width: 800, height: 900 },
            { width: 820, height: 1106 },
            { width: 430, height: 739 }, // With the browser's bars
            { width: 390, height: 664 },
            { width: 360, height: 600, minVideo: 220 },
            { width: 360, height: 512, minVideo: 130 }, // A 640 px high phone with the browser's bars
            { width: 360, height: 480, minVideo: 100 },
            { width: 667, height: 375 }, // Held sideways
            { width: 844, height: 390 },
            { width: 820, height: 600 },
            { width: 820, height: 701 },
            { width: 900, height: 701 },
            { width: 1024, height: 768 }, // A tablet held sideways
            { width: 1366, height: 625 }, // A small laptop
        ];
        for (const camera of ["off", "on"]) {
            if (camera === "on") {
                await page.click("#cameraOffBtn md-filled-icon-button");
                await page.waitForFunction(() => document.getElementById("video").videoWidth > 0);
            }
            for (const size of sizes) {
                await resize(page, size);
                const shown = await layout();
                const at = `at ${size.width}x${size.height}, camera ${camera}: ${JSON.stringify(shown)}`;
                const [minVideo, minChat] = size.height > 820 ? [240, 100] : [200, 72];
                check(shown.messageBottom <= size.height, `the message box is below the window ${at}`);
                check(shown.video >= (size.minVideo ?? minVideo) && shown.chat >= minChat, `the avatar or the chat is squashed ${at}`);
                check(shown.clear, `the avatar covers the controls or the chat ${at}`);
                check(shown.preview === (camera === "on" ? "1" : "0"), `wrong preview state ${at}`);
                check(shown.loads, `the camera's picture won't load in WebKit ${at}`);
                check(shown.inAvatar, `the preview is outside the avatar's card ${at}`);
                check(shown.previewCard < 5, `the preview's card is bigger than its picture ${at}`);
            }
        }
        await page.click("#cameraBtn md-filled-icon-button");
        await endSession(page);
    },

    async "Connect and Disconnect are in view without scrolling, and cover nothing in use"(browser, run) {
        const page = await run.newPage(browser);
        const sizes = [
            { width: 320, height: 480 },
            { width: 320, height: 568 }, // The smallest iPhone
            { width: 360, height: 640 },
            { width: 390, height: 664 },
            { width: 412, height: 839 },
            { width: 560, height: 820 },
            { width: 667, height: 375 }, // Held sideways
            { width: 844, height: 390 },
            { width: 768, height: 1024 },
            { width: 1366, height: 625 },
        ];
        const look = async (id, status) => {
            await page.waitForTimeout(300);
            return page.evaluate(([id, status]) => {
                const box = (element) => element.getBoundingClientRect();
                const button = document.getElementById(id);
                const { left, top, right, bottom } = box(button);
                const overlaps = (selector) => {
                    const other = box(document.querySelector(selector));
                    return other.left < right && other.right > left && other.top < bottom && other.bottom > top;
                };
                return {
                    top,
                    bottom,
                    onTop: button.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2)),
                    covers: [`#${status}`, ".media-controls", ".avatar-output-container"].filter(overlaps),
                    coversMessage: overlaps(".text-input-area"),
                };
            }, [id, status]);
        };
        for (const size of sizes) {
            await page.setViewportSize(size);
            const shown = await look("connectBtn", "disconnected");
            const at = `at ${size.width}x${size.height}: ${JSON.stringify(shown)}`;
            check(shown.top >= 0 && shown.bottom <= size.height && shown.onTop, `Connect is out of view ${at}`);
            check(shown.covers.length === 0, `Connect covers something ${at}`);
        }
        await startSession(page, { transport: "websocket", modality: "AUDIO" });
        for (const size of sizes) {
            await page.setViewportSize(size);
            const shown = await look("disconnectBtn", "connected");
            const at = `at ${size.width}x${size.height}: ${JSON.stringify(shown)}`;
            check(shown.covers.length === 0 && !shown.coversMessage, `Disconnect covers something in use ${at}`);
            check(shown.top >= 0 && shown.bottom <= size.height && shown.onTop, `Disconnect is out of view ${at}`);
        }
        await endSession(page);
    },

    async "the branded-voice dialog fits small windows, or scrolls"(browser, run) {
        const page = await run.newPage(browser);
        await page.click("#createVoiceBtn");
        const small = await page.evaluate(() =>
            ["voice-dropdown", "newVoiceName"].filter(
                (id) => parseFloat(getComputedStyle(document.getElementById(id)).fontSize) < 16
            )
        );
        check(small.length === 0, `iPhones would zoom into the page at: ${small.join(", ")}`);
        for (const size of [
            { width: 1280, height: 720 },
            { width: 844, height: 390 }, // A phone held sideways
            { width: 412, height: 839 },
            { width: 320, height: 480 },
        ]) {
            await resize(page, size);
            const outside = await page.evaluate(({ width, height }) => {
                const dialog = document.querySelector("#brandedVoiceModal .modal-content");
                const isOutside = (selector) => {
                    const box = document.querySelector(selector).getBoundingClientRect();
                    return box.top < 0 || box.left < 0 || box.bottom > height || box.right > width;
                };
                dialog.scrollTop = 0;
                const parts = ["#brandedVoiceModal .modal-content", "#closeModalBtn", "#newVoiceName"].filter(isOutside);
                dialog.scrollTop = dialog.scrollHeight;
                if (isOutside("#recordButton")) parts.push("#recordButton");
                return parts;
            }, size);
            check(outside.length === 0, `at ${size.width}x${size.height}, out of reach: ${outside.join(", ")}`);
        }
        if (await page.evaluate(() => !("MediaRecorder" in window))) {
            run.notChecked("a recording (Playwright's WebKit has no MediaRecorder on Linux)");
            checkNoErrors(page);
            return;
        }
        // A tap on a button that is only half in view doesn't scroll to it, unlike Playwright's click.
        await page.setViewportSize({ width: 667, height: 375 });
        await page.fill("#newVoiceName", "Test");
        await page.evaluate(() => {
            document.querySelector("#brandedVoiceModal .modal-content").scrollTop = 0;
            document.getElementById("recordButton").click();
        });
        await page.waitForFunction(() => document.getElementById("recordTime").textContent !== "");
        const hidden = await page.evaluate(() => {
            const dialog = document.querySelector("#brandedVoiceModal .modal-content").getBoundingClientRect();
            return ["recordButton", "recordTime", "recordStatus"].filter((id) => {
                const box = document.getElementById(id).getBoundingClientRect();
                return box.top < dialog.top || box.bottom > dialog.bottom + 1;
            });
        });
        check(hidden.length === 0, `out of view while recording: ${hidden.join(", ")}`);
        const avatarMuted = () => page.evaluate(() => document.getElementById("video_player").muted);
        check(await avatarMuted(), "the avatar can be heard in the recording");
        await page.keyboard.press("Escape");
        check(!(await avatarMuted()), "the avatar stayed muted after the recording");
        checkNoErrors(page);
    },

    async "the input preview and the chat share the window without the avatar pane"(browser, run) {
        const page = await run.newPage(browser);
        await page.click("#enableAvatarMode");
        for (const size of [
            { width: 412, height: 839 },
            { width: 800, height: 900 },
            { width: 820, height: 701 },
            { width: 1024, height: 768 },
            { width: 1280, height: 720 },
            { width: 1440, height: 900 },
            { width: 2560, height: 1440 },
            { width: 390, height: 664 },
            { width: 360, height: 512 },
            { width: 844, height: 390 },
            { width: 1366, height: 625 },
        ]) {
            await resize(page, size);
            const shown = await page.evaluate(() => {
                const box = (selector) => document.querySelector(selector).getBoundingClientRect();
                return {
                    avatar: box(".avatar-output-container").height,
                    preview: box("#video-preview-container").height,
                    cutOff: box("#video").bottom - box("#video-preview-container").bottom,
                    chat: box("#text-chat").height,
                    messageBottom: box(".text-input-area").bottom,
                };
            });
            const at = `at ${size.width}x${size.height}: ${JSON.stringify(shown)}`;
            check(shown.avatar === 0, `the avatar pane still shows ${at}`);
            check(shown.preview >= 140 && shown.chat >= 80, `the preview or the chat is squashed ${at}`);
            check(shown.preview < 340, `the preview takes the chat's room ${at}`);
            check(shown.cutOff < 1, `the preview's bottom edge is cut off ${at}`);
            check(shown.messageBottom <= size.height, `the page needs scrolling ${at}`);
        }
    },

    async "a large avatar image is scaled down and keeps its transparency"(browser, run) {
        const page = await run.newPage(browser);
        // Noise doesn't compress: 6 MB, more than the Live API takes. Its left half is transparent.
        const png = await page.evaluate(async () => {
            const canvas = new OffscreenCanvas(1440, 2560);
            const context = canvas.getContext("2d");
            const image = context.createImageData(canvas.width, canvas.height);
            for (let i = 0; i < image.data.length; i++) image.data[i] = i % 4 === 3 ? 255 : Math.random() * 256;
            context.putImageData(image, 0, 0);
            context.clearRect(0, 0, canvas.width / 2, canvas.height);
            const bytes = new Uint8Array(await (await canvas.convertToBlob()).arrayBuffer());
            let binary = "";
            for (let i = 0; i < bytes.length; i += 32768) binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
            return btoa(binary);
        });
        const buffer = Buffer.from(png, "base64");
        check(buffer.length > 5e6, `the test image is only ${buffer.length} bytes`);
        const name = `${"long_name_without_spaces_".repeat(4)}.png`;
        await page.setInputFiles("#avatarFileInput", { name, mimeType: "image/png", buffer });
        await page.waitForFunction(() => AppState.customAvatar.image, null, { timeout: 15000 });
        const sent = await page.evaluate(async () => {
            const { image, mimeType } = AppState.customAvatar;
            const bytes = Uint8Array.from(atob(image), (c) => c.charCodeAt(0));
            const bitmap = await createImageBitmap(new Blob([bytes], { type: mimeType }));
            const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d");
            context.drawImage(bitmap, 0, 0);
            const alphaAt = (x) => context.getImageData(Math.floor(bitmap.width * x), 700, 1, 1).data[3];
            return {
                bytes: bytes.length,
                mimeType,
                size: `${bitmap.width}x${bitmap.height}`,
                alpha: [alphaAt(0.25), alphaAt(0.75)],
                label: document.getElementById("avatarName").textContent,
            };
        });
        check(
            sent.bytes < 5e6 && sent.mimeType === "image/png" && sent.size === "831x1478" &&
                sent.alpha[0] === 0 && sent.alpha[1] === 255 &&
                sent.label === `Avatar: ${name} (scaled to 831x1478)`,
            JSON.stringify(sent)
        );
        const overflow = await page.evaluate(() => {
            const note = document.getElementById("avatarName");
            return note.scrollWidth - note.clientWidth;
        });
        check(overflow <= 0, `the file name runs ${overflow} px out of its card`);
        checkNoErrors(page);
    },

    async "the page needs no other site"(browser, run) {
        // Requests to other sites get no answer at all, as behind some firewalls:
        // a stylesheet or script from one would keep the page blank.
        const page = await browser.newPage();
        run.pages.push(page);
        const others = [];
        await page.route(
            (url) => url.origin !== new URL(SERVER).origin,
            (route) => void others.push(route.request().url())
        );
        await page.goto(SERVER, { waitUntil: "commit" });
        await page
            .waitForFunction(() => document.readyState === "complete", null, { timeout: 15000 })
            .catch(() => check(false, `the page didn't load without ${others.join(", ")}`));
        check(others.length === 0, `requests to other sites: ${others.join(", ")}`);
        const loaded = await page.evaluate(async () => (await document.fonts.load("500 14px Roboto", "Connect")).length);
        check(loaded > 0, "Roboto isn't in the app's fonts");
    },

    async "Connect works before the fonts have loaded"(browser, run) {
        // The page is complete without them, and a slow network can take seconds.
        const page = await browser.newPage();
        run.pages.push(page);
        await page.route("**/*.woff2", () => {});
        await page.goto(SERVER, { waitUntil: "domcontentloaded" });
        await startSession(page, { transport: "websocket" });
        const state = await page.evaluate(() => document.readyState);
        check(state === "interactive", `the page had loaded ("${state}"), so this checked nothing`);
    },

    async "a page without Material's script hides the raw controls, says so and keeps the chat"(browser, run) {
        const page = await run.newPage(browser);
        await page.waitForFunction(() => AppState.preferredTransport);
        await page.evaluate(() => {
            AppUI.getControl("handle").value = "kept-handle";
            newTranscriptLine("input").append("my old question");
            saveHandle();
        });
        const chatShows = (text) =>
            page.waitForFunction((text) => document.getElementById("text-chat").innerText.includes(text), text);
        const script = new Promise((resolve) => page.route("**/material-web.js", resolve));
        await page.reload({ waitUntil: "commit" });
        await page.waitForFunction(() => document.getElementById("dialog") && document.styleSheets.length >= 2);
        const text = await page.evaluate(() => document.body.innerText);
        check(text.includes("Gemini Live"), "the page shows nothing while the script is on its way");
        const raw = ["WebSocket (TCP)", "Disconnect", "opened by default"].filter((part) => text.includes(part));
        check(raw.length === 0, `text of elements that aren't ready: ${raw.join(", ")}`);
        await (await script).abort();
        await chatShows("controls couldn't be loaded");
        await page.unroute("**/material-web.js");
        await page.reload();
        await page.waitForFunction(() => AppState.preferredTransport);
        await chatShows("my old question");
    },

    async "a page without one of the app's scripts says so, and a reload keeps the chat"(browser, run) {
        const loadWithout = async (script) => {
            const page = await browser.newPage();
            run.pages.push(page);
            await page.goto(SERVER);
            await page.waitForFunction(() => AppState.preferredTransport);
            check((await page.locator("#page-loading").count()) === 0, "a page that has started still says it's loading");
            await page.evaluate(() => {
                AppUI.getControl("handle").value = "kept-handle";
                newTranscriptLine("input").append("my old question");
                saveHandle();
            });
            await page.route(`**/${script}`, (route) => route.abort());
            await page.reload();
            const line = await page.evaluate(() => ({
                opacity: getComputedStyle(document.getElementById("page-loading")).opacity,
                ms: performance.now(),
            }));
            check(line.opacity === "0" || line.ms > 4000, `the line shows after only ${Math.round(line.ms)} ms`);
            await page.waitForFunction(() => getComputedStyle(document.getElementById("page-loading")).opacity === "1");
            await page.unroute(`**/${script}`);
            await page.reload();
            await page.waitForFunction(() => AppState.preferredTransport);
            const chat = await page.locator("#text-chat").innerText();
            check(chat.includes("my old question"), `the reload without ${script} lost the chat: "${chat}"`);
            check(!chat.includes("still loading"), "the line came back with the chat");
        };
        await Promise.all(["gemini-live-api.js", "live-media-manager.js", "script.js"].map(loadWithout));
    },

    async "every icon is in the app's icon fonts"(browser, run) {
        const page = await run.newPage(browser);
        // An icon is a ligature one em wide. A name its font lacks, or a font
        // that didn't load, draws the name as text, which is wider.
        const [icons, symbols] = usedIcons(); // Includes those script.js sets later.
        const listed = [
            ...icons.map((name) => ['"Material Icons"', name]),
            ...symbols.map((name) => ['"Material Symbols Outlined"', name]),
        ];
        const asText = await page.evaluate(async (listed) => {
            const context = document.createElement("canvas").getContext("2d");
            const shown = [...document.querySelectorAll(".material-icons, .material-symbols-outlined")].map(
                (icon) => [getComputedStyle(icon).fontFamily, icon.textContent.trim()]
            );
            const asText = [];
            for (const [family, name] of [...listed, ...shown]) {
                context.font = `24px ${family}`;
                await document.fonts.load(context.font, name);
                if (Math.abs(context.measureText(name).width - 24) > 0.5) asText.push(`${name} (${family})`);
            }
            return asText;
        }, listed);
        check(asText.length === 0, `drawn as text: ${asText.join(", ")}`);
    },

    async "a page without the icon fonts keeps its layout"(browser, run) {
        const page = await run.newPage(browser);
        await page.setViewportSize({ width: 390, height: 844 });
        let refused = 0;
        await page.route(/material-(icons|symbols-outlined)\.woff2/, (route) => {
            refused++;
            return route.abort();
        });
        await page.reload();
        await page.waitForFunction(() => AppState.preferredTransport);
        const { spread, sideways } = await page.evaluate(() => ({
            spread: [...document.querySelectorAll(".material-icons, .material-symbols-outlined")]
                .filter((icon) => icon.offsetWidth > parseFloat(getComputedStyle(icon).fontSize) + 1)
                .map((icon) => `${icon.textContent.trim()} (${icon.offsetWidth} px)`),
            sideways: document.documentElement.scrollWidth - window.innerWidth,
        }));
        check(refused > 0, "the page didn't ask for the icon fonts");
        check(spread.length === 0, `icon names spread out as text: ${spread.join(", ")}`);
        check(sideways <= 0, `the page is ${sideways} px too wide`);
    },

    async "page translation leaves the names in the menus alone"(browser, run) {
        const page = await run.newPage(browser);
        // Firefox ignores translate="no" on custom elements, so it has to be on the plain ones inside.
        const open = await page.evaluate(async () => {
            const menus = [...document.querySelectorAll("md-outlined-select[translate=no]")];
            await Promise.all(menus.map((menu) => menu.updateComplete));
            return menus.flatMap((menu) =>
                [menu.shadowRoot.querySelector("#label"), ...menu.querySelectorAll("md-select-option > *")]
                    .filter((name) => name.getAttribute("translate") !== "no")
                    .map((name) => `${menu.id}: ${name.textContent.trim()}`)
            );
        });
        check(open.length === 0, `would be translated: ${open.join(", ")}`);
    },

    async "status icons hold still with reduced motion"(browser, run) {
        const page = await run.newPage(browser);
        // Counts running animations on the status labels, all shown at once.
        const running = () =>
            page.evaluate(() =>
                [...document.querySelectorAll(".state")].reduce((count, el) => {
                    el.hidden = false;
                    return count + el.getAnimations({ subtree: true }).filter((a) => a.playState === "running").length;
                }, 0)
            );
        const normal = await running();
        check(normal > 0, "no status icon animates at the default motion setting");
        await page.emulateMedia({ reducedMotion: "reduce" });
        const reduced = await running();
        check(reduced === 0, `${reduced} status animations still run with prefers-reduced-motion: reduce`);
    },

    async "the mic level and the recording dialog show in forced colors"(browser, run) {
        if (BROWSER === "webkit") skip("WebKit has no forced colors");
        const page = await run.newPage(browser);
        await page.emulateMedia({ forcedColors: "active" });
        // Chrome can match the media query before it replaces the colors.
        await page.waitForFunction(() => {
            const probe = document.body.appendChild(document.createElement("div"));
            probe.style.color = "rgb(1, 2, 3)";
            const { color } = getComputedStyle(probe);
            probe.remove();
            return color !== "rgb(1, 2, 3)";
        });
        const styles = await page.evaluate(() => {
            const style = (selector) => getComputedStyle(document.querySelector(selector));
            const button = document.getElementById("recordButton");
            const enabled = getComputedStyle(button).color;
            button.setAttribute("aria-disabled", "true");
            return {
                page: style("body").backgroundColor,
                bar: style("#micLevelBar").backgroundColor,
                meter: style("#micLevel").outlineStyle,
                dialog: style(".modal-content").borderTopWidth,
                button: style("#recordButton").borderTopWidth,
                enabled,
                disabled: style("#recordButton").color,
            };
        });
        check(styles.bar !== styles.page, `the mic level has the page's color, ${styles.bar}`);
        check(styles.meter === "solid", "the mic level meter has no outline");
        check(styles.dialog === "1px", "the recording dialog has no border");
        check(styles.button === "1px", "the record button has no border");
        check(styles.disabled !== styles.enabled, "an unavailable Stop looks like an available one");
    },

    async "settings survive a reload, and can be reset"(browser, run) {
        const page = await run.newPage(browser);
        const restored = () => page.waitForFunction(() => AppState.preferredTransport);
        // The handle isn't kept, the speaker has a scenario of its own, and the environment and the model
        // change each other.
        const read = () =>
            page.evaluate(() => {
                const controls = document.querySelectorAll(
                    ["md-outlined-select", "md-outlined-text-field", "md-checkbox"].map((name) => `aside ${name}`).join()
                );
                return [...controls]
                    .filter(({ id }) => !["handle", "speaker", "envApiHost", "liveApiModel"].includes(id))
                    .map(({ id, localName, checked, value, disabled }) => ({
                        id,
                        value: localName === "md-checkbox" ? checked : value,
                        disabled,
                    }));
            });
        await restored();
        const voices = await page.evaluate(() => {
            const { displayText, options } = document.getElementById("voiceName");
            return { displayText, count: new Set(options.map(({ value }) => value)).size, listed: options.length };
        });
        check(
            voices.displayText === "Puck (upbeat)" && voices.count === 30 && voices.listed === 30,
            `not Puck of 30 voices: ${JSON.stringify(voices)}`
        );
        const locales = await page.evaluate(() => {
            const { value, options } = document.getElementById("voiceLocale");
            return { value, count: new Set(options.map((o) => o.value)).size, listed: options.length };
        });
        check(
            locales.value === "en-US" && locales.count === 81 && locales.listed === 81,
            `not en-US of 81 languages: ${JSON.stringify(locales)}`
        );
        const before = await read();
        const saved = () => page.evaluate(() => localStorage.getItem("liveapi-demo-settings"));
        await page.evaluate(() => window.saveSettings()); // newPage() cleared them.
        const defaults = await saved();
        await page.evaluate((ids) => {
            for (const id of ids) {
                const control = document.getElementById(id);
                if (control.localName === "md-checkbox") control.checked = !control.checked;
                else if (control.options) control.value = control.options.find((o) => o.value !== control.value).value;
                else control.value = control.type === "number" ? "150" : "changed";
                control.dispatchEvent(new Event("change", { bubbles: true }));
            }
        }, before.map(({ id }) => id));
        const set = await read();
        const unchanged = set.filter(({ value }, i) => value === before[i].value).map(({ id }) => id);
        check(unchanged.length === 0, `not changed by the test: ${unchanged.join(", ")}`);
        // The test checked "Disable Audio Endpointing Detection", which leaves these without effect.
        const usable = set.filter(({ id, disabled }) => /^(startSensitivity|endSensitivity|endPause)$/.test(id) && !disabled);
        check(usable.length === 0, `not disabled with the detection: ${usable.map(({ id }) => id).join(", ")}`);
        await page.reload();
        await restored();
        const after = await read();
        const lost = after.filter((control, i) => JSON.stringify(control) !== JSON.stringify(set[i])).map(({ id }) => id);
        check(lost.length === 0, `different after the reload: ${lost.join(", ")}`);

        await page.evaluate(() => {
            document.getElementById("resetSettingsBtn").closest("details").open = true;
        });
        const reset = async (answer) => {
            page.once("dialog", (question) => question[answer]());
            await page.click("#resetSettingsBtn");
        };
        await reset("dismiss");
        check(JSON.stringify(await read()) === JSON.stringify(set), "a canceled reset changed the settings");
        await reset("accept");
        for (const when of ["after the reset", "after the reset and a reload"]) {
            const now = await read();
            const kept = now.filter((control, i) => JSON.stringify(control) !== JSON.stringify(before[i])).map(({ id }) => id);
            check(kept.length === 0, `not the default ${when}: ${kept.join(", ")}`);
            check((await saved()) === defaults, `other settings were saved ${when}: ${await saved()}`);
            await page.reload();
            await restored();
        }

        // What the setup leaves out can't be changed.
        const unused = () =>
            page.evaluate(() => ["voiceName", "audioBitrate", "videoBitrate"].filter((id) => AppUI.getControl(id).disabled).join());
        await page.evaluate(() => {
            document.getElementById("audio-radio").closest("details").open = true;
        });
        await page.click("#audio-radio");
        check((await unused()) === "audioBitrate,videoBitrate", `disabled without an avatar: ${await unused()}`);
        await page.click("#video-radio");
        await page.evaluate(() => window.addBrandedVoice("Ann", "UklGRg=="));
        check((await unused()) === "voiceName", `disabled with a branded voice: ${await unused()}`);
        await page.selectOption("#voice-dropdown", "");
        check((await unused()) === "", `disabled by default: ${await unused()}`);
    },

    async "the mouse wheel over a number field scrolls and keeps the number"(browser, run) {
        const page = await run.newPage(browser);
        await page.evaluate(() => (document.getElementById("resetSettingsBtn").closest("details").open = true));
        const ids = await page.$$eval('md-outlined-text-field[type="number"]', (fields) => fields.map(({ id }) => id));
        check(ids.length > 0, "no number fields");
        for (const id of ids) {
            const field = page.locator(`#${id}`);
            await field.click();
            await page.keyboard.press("ControlOrMeta+a");
            await page.keyboard.type("500");
            await field.hover();
            const { y } = await field.boundingBox();
            await page.mouse.wheel(0, -100);
            const state = await page.waitForFunction(
                ([id, y]) => {
                    const field = document.getElementById(id);
                    const scrolled = field.getBoundingClientRect().y !== y;
                    return (scrolled || field.value !== "500") && { scrolled, value: field.value };
                },
                [id, y]
            );
            const { scrolled, value } = await state.jsonValue();
            check(scrolled && value === "500", `${id} after the wheel: ${value}, scrolled: ${scrolled}`);
        }
    },

    async "a file can be dropped on its upload button, and nowhere else"(browser, run) {
        const page = await run.newPage(browser);
        // What the page does with the two events that a browser sends for a drag.
        const drop = (selector, type, data) =>
            page.evaluate(
                ([selector, type, data]) => {
                    const dataTransfer = new DataTransfer();
                    if (type === "file") dataTransfer.items.add(new File([data], "dropped.json"));
                    else dataTransfer.setData("text/plain", data);
                    const init = { dataTransfer, bubbles: true, cancelable: true, composed: true };
                    // Left alone, the browser opens the file or puts the text into the field.
                    return ["dragover", "drop"].map((name) =>
                        document.querySelector(selector).dispatchEvent(new DragEvent(name, init)) ? "browser" : "page"
                    );
                },
                [selector, type, data]
            );
        const declarations = JSON.stringify([{ name: "dropped_function" }]);
        const note = () => page.textContent("#fcFileName");
        for (const selector of ["#text-chat", "#text-message", "body"]) {
            const handled = (await drop(selector, "file", declarations)).join();
            check(handled === "page,page", `a file on ${selector} is handled by: ${handled}`);
        }
        const text = (await drop("#text-message", "text", "some words")).join();
        check(text === "browser,browser", `text on the message box is handled by: ${text}`);
        check((await note()) === "", `a file dropped elsewhere was used: ${await note()}`);
        await drop("#fcUploadBtn", "file", declarations);
        await page.waitForFunction(() => document.getElementById("fcFileName").textContent.includes("dropped_function"));
    },

    async "a setting changed during a session says when it applies"(browser, run) {
        const page = await run.newPage(browser);
        const notes = async () =>
            (await chat(page)).filter(({ text }) => text.includes("applies from the next connection")).length;
        const pickVoice = async (name) => {
            await page.click("#voiceName");
            await page.click(`#voiceName md-select-option:has-text("${name}")`);
            await page.waitForFunction((name) => document.getElementById("voiceName").value === name, name);
        };
        await pickVoice("Kore");
        for (const session of ["first", "second"]) {
            await startSession(page, { transport: "websocket", modality: "TEXT" });
            await page.click("#enableAvatarMode"); // This one acts at once.
            check((await notes()) === (session === "first" ? 0 : 1), `a note too early in the ${session} session`);
            await page.click("#saveAvatarVideo");
            await pickVoice(session === "first" ? "Puck" : "Kore");
            check((await notes()) === (session === "first" ? 1 : 2), `not one note in the ${session} session`);
            await endSession(page);
        }
    },

    async "system instructions changed during a session reach the model, also after a resume"(browser, run) {
        if (!MOCK) skip("needs --mock");
        const page = await run.newPage(browser);
        const write = async (text) => {
            await page.fill("#systemInstructions textarea", text);
            await page.press("#systemInstructions textarea", "Tab");
        };
        const lines = async (text) => (await chat(page)).filter((l) => l.text.includes(text)).length;
        await page.evaluate(() => (document.getElementById("systemInstructions").closest("details").open = true));
        await write("Answer in English.");
        await startSession(page, { transport: "websocket", modality: "AUDIO", model: "gemini-3.8-live" });
        check((await lines("new system instructions")) === 0, "the chat says so before a session");
        check(/Answer in English\./.test(await reply(page, "/instructions")), "the setup has other instructions");
        await write("Answer in French.");
        check((await lines("new system instructions")) === 1, "the chat doesn't say that they were sent");
        check(/Answer in French\./.test(await reply(page, "/instructions")), "the model has the old instructions");
        await waitForHandle(page);
        const sessionId = await getSessionId(page);
        await send(page, "/goaway 1");
        await waitForNewSession(page, sessionId);
        check(/Answer in French\./.test(await reply(page, "/instructions")), "the resume sent the old instructions");
        await write("");
        check((await lines("applies from the next connection")) === 1, "no note for instructions that were cleared");
        await endSession(page);
    },

    async "function declarations changed during a session reach the model, also after a resume"(browser, run) {
        if (!MOCK) skip("needs --mock");
        const page = await run.newPage(browser);
        const posted = [];
        await page.route("**/api/post_endpoint", (route) => {
            const { objective } = route.request().postDataJSON();
            posted.push(objective);
            return objective === "fr_generate"
                ? route.fulfill({ json: { response: '{"appointment_id": "APT-1234"}' } })
                : route.continue();
        });
        const upload = async () => {
            await page.setInputFiles("#fcFileInput", path.join(__dirname, "..", "fc_definition.json"));
            await page.waitForFunction(() => document.getElementById("dialog").open, null, { timeout: 5000 });
            const message = await dialog(page);
            await page.click("#dialogOkBtn");
            await page.waitForFunction(() => !document.getElementById("dialog").open, null, { timeout: 5000 });
            return message;
        };
        // The mock calls a function that a turn names, if it is declared.
        const calls = async () => /APT-1234/.test(await reply(page, "Use create_appointment now."));
        await startSession(page, { transport: "websocket", modality: "AUDIO", model: "gemini-3.8-live" });
        check(!(await calls()), "a function call before the upload");
        const message = await upload();
        check(/The model can use them now/.test(message), `the dialog after the upload: ${message}`);
        check(await calls(), "no function call after the upload");
        check(posted.join() === "fc_definition,fr_generate", `requests to the simulator: ${posted.join()}`);
        await waitForHandle(page);
        const sessionId = await getSessionId(page);
        await send(page, "/goaway 1");
        await waitForNewSession(page, sessionId);
        check(await calls(), "no function call after the resume");
        await page.evaluate(() => document.getElementById("fcRemove").click());
        check(!(await calls()), "a function call after Remove");
        const notes = (await chat(page)).filter((l) => /next connection/.test(l.text)).length;
        check(notes === 0, "the chat says that the change applies from the next connection");
        await endSession(page);
        const later = await upload();
        check(/apply from the next connection/.test(later), `the dialog without a session: ${later}`);
    },

    async "function declarations in OpenAI's two formats work"(browser, run) {
        if (!MOCK) skip("needs --mock");
        const page = await run.newPage(browser);
        await page.route("**/api/post_endpoint", (route) => route.fulfill({ json: { response: '{"ok": "APT-1234"}' } }));
        const parameters = {
            type: "object",
            properties: { city: { type: ["string", "null"] } },
            required: ["city"],
            additionalProperties: false,
        };
        const tools = [
            { type: "function", function: { name: "get_weather", parameters, strict: true } }, // Chat Completions
            { type: "function", name: "get_time", parameters, strict: true }, // Responses
        ];
        const buffer = Buffer.from(JSON.stringify(tools));
        await page.setInputFiles("#fcFileInput", { name: "tools.json", mimeType: "application/json", buffer });
        await page.waitForFunction(() => document.getElementById("dialog").open, null, { timeout: 5000 });
        check(/^Loaded 2 function/.test(await dialog(page)), `the dialog after the upload: ${await dialog(page)}`);
        await page.click("#dialogOkBtn");
        await page.waitForFunction(() => !document.getElementById("dialog").open, null, { timeout: 5000 });
        await startSession(page, { transport: "websocket", modality: "AUDIO" });
        for (const name of ["get_weather", "get_time"]) {
            check(/APT-1234/.test(await reply(page, `Use ${name} now.`)), `${name} wasn't called`);
        }
    },

    async "the Speaker menu switches where the model plays"(browser, run) {
        const page = await run.newPage(browser);
        await startSession(page, { transport: "websocket", modality: "AUDIO" });
        // Starting the microphone is what lets the page see the speakers.
        await page.click("#micOffBtn md-filled-icon-button");
        await page.waitForFunction(() => !document.getElementById("micBtn").hidden);
        if (BROWSER !== "chromium") {
            await page.waitForFunction(() => document.getElementById("audioSource").options.length > 0);
            check(!(await page.isVisible("#speaker")), `the menu shows, but ${BROWSER} can't switch the audio player`);
            return;
        }
        await page.click("#speaker");
        await page.click('#speaker md-select-option:has-text("Fake Audio Output 2")');
        await page.waitForFunction(() => {
            const { value } = document.getElementById("speaker");
            const { audioContext } = AppState.liveAudioOutputManager;
            return (
                value &&
                value !== "default" &&
                /** @type {any} */ (audioContext).sinkId === value &&
                audioContext.state === "running" &&
                document.getElementById("video_player").sinkId === value
            );
        });
        check(
            !(await chat(page)).some(({ text }) => text.includes("applies from the next connection")),
            "the chat says that the speaker applies later"
        );
    },

    async "an open device menu stays usable when a device is plugged in, and a picked one comes back"(browser, run) {
        const page = await run.newPage(browser);
        const menu = (property) => page.evaluate((name) => document.getElementById("audioSource")[name], property);
        const plugIn = async (...labels) => {
            await page.evaluate((labels) => {
                navigator.mediaDevices.enumerateDevices = async () =>
                    labels.map((label) => ({ kind: "audioinput", deviceId: label, label }));
                navigator.mediaDevices.dispatchEvent(new Event("devicechange"));
            }, labels);
            await page.waitForFunction(
                (count) => document.getElementById("audioSource").options.length === count,
                labels.length
            );
            await page.waitForTimeout(500);
        };
        await plugIn("Built-in", "USB");
        await page.focus("#audioSource");
        await page.keyboard.press("Enter");
        await page.waitForTimeout(500);
        await plugIn("Built-in", "USB", "Headset");
        check(await menu("open"), "the menu closed");
        await page.keyboard.press("End");
        await page.keyboard.press("Enter");
        await page.waitForTimeout(500);
        check((await menu("displayText")) === "Headset", `the menu shows ${await menu("displayText")}`);
        await plugIn("Built-in", "USB");
        check((await menu("displayText")) === "Built-in", `unplugged, the menu shows ${await menu("displayText")}`);
        await plugIn("Built-in", "USB", "Headset");
        check((await menu("displayText")) === "Headset", `plugged in again, it shows ${await menu("displayText")}`);
        checkNoErrors(page);
    },

    async "the picked microphone and speaker come back after a reload"(browser, run) {
        const page = await run.newPage(browser);
        await page.addInitScript(() => {
            const { getUserMedia } = MediaDevices.prototype;
            MediaDevices.prototype.getUserMedia = function (constraints) {
                /** @type {any} */ (window).askedFor = constraints;
                return getUserMedia.call(this, constraints);
            };
        });
        const reload = async () => {
            await page.reload();
            await page.waitForFunction(() => AppState.preferredTransport); // The settings are restored.
        };
        await reload();
        const micOn = async () => {
            await startSession(page, { transport: "websocket", modality: "AUDIO" });
            await page.click("#micOffBtn md-filled-icon-button");
            await page.waitForFunction(
                () => !document.getElementById("micBtn").hidden && document.getElementById("audioSource").value
            );
        };
        const menus = () =>
            page.evaluate(() => ["audioSource", "speaker"].map((id) => document.getElementById(id).value));
        await micOn();
        // Firefox and WebKit have one fake microphone, and no Speaker menu.
        const menuIds = BROWSER !== "chromium" ? ["audioSource"] : ["audioSource", "speaker"];
        await page.evaluate((menuIds) => {
            for (const id of menuIds) {
                const menu = document.getElementById(id);
                menu.value = menu.options[menu.options.length - 1].value;
                menu.dispatchEvent(new Event("change", { bubbles: true }));
            }
        }, menuIds);
        const picked = await menus();
        await endSession(page);
        await reload();
        await micOn();
        check(JSON.stringify(await menus()) === JSON.stringify(picked), `picked ${picked}, now ${await menus()}`);
        // Firefox and WebKit don't list their devices before the first request.
        const asked = await page.evaluate(() => /** @type {any} */ (window).askedFor.audio.deviceId);
        const expected = { [BROWSER !== "chromium" ? "ideal" : "exact"]: picked[0] };
        check(JSON.stringify(asked) === JSON.stringify(expected), `asked for ${JSON.stringify(asked)}`);
        if (BROWSER === "chromium") {
            const sinkId = await page.evaluate(
                () => /** @type {any} */ (AppState.liveAudioOutputManager.audioContext).sinkId
            );
            check(sinkId === picked[1], `the model plays on "${sinkId}"`);
        }
        await endSession(page);

        await page.evaluate(() => {
            document.getElementById("resetSettingsBtn").closest("details").open = true;
        });
        page.once("dialog", (question) => question.accept());
        await page.click("#resetSettingsBtn");
        await page.waitForFunction((menuIds) => menuIds.every((id) => {
            const { options, value } = document.getElementById(id);
            return value === options[0].value;
        }), menuIds);
        const saved = await page.evaluate(() => localStorage.getItem("liveapi-demo-settings"));
        check(JSON.stringify(JSON.parse(saved).devices) === "{}", `the reset kept a device: ${saved}`);
    },

    async "a reload during a session asks first"(browser, run) {
        const page = await run.newPage(browser);
        const questions = [];
        let answer = "dismiss";
        page.on("dialog", (question) => {
            questions.push(question.type());
            question[answer]();
        });
        const loaded = () => page.waitForFunction(() => customElements.get("md-outlined-select") && window.AppState);
        await startSession(page, { transport: "websocket", modality: "TEXT" });
        const sessionId = await getSessionId(page);
        await page.evaluate(() => window.location.reload());
        await page.waitForTimeout(1000);
        check(questions.join() === "beforeunload", `a reload in a session asked: ${questions.join() || "nothing"}`);
        const kept = (await reply(page, "Are you still there?")).length > 0 && (await getSessionId(page)) === sessionId;
        check(kept, "the session didn't go on after staying");
        await endSession(page);
        await page.reload();
        await loaded();
        check(questions.length === 1, "a reload after Disconnect asked");

        const continues = async () => (await chat(page)).some(({ text }) => text.startsWith("Connect will continue"));
        check(!(await continues()), "the page offers to continue a conversation that was ended");
        await page.setInputFiles("#fcFileInput", path.join(__dirname, "..", "fc_definition.json"));
        await page.waitForFunction(() => document.getElementById("dialog").open, null, { timeout: 5000 });
        await page.click("#dialogOkBtn");
        await page.waitForFunction(() => !document.getElementById("dialog").open, null, { timeout: 5000 });
        await page.evaluate(() => document.getElementById("avatarSampleLink").click());
        await page.waitForFunction(() => AppState.customAvatar.image, null, { timeout: 5000 });
        const avatar = await page.evaluate(() => AppState.customAvatar.image);
        await startSession(page, { transport: "websocket", modality: "TEXT" });
        await say(page, "My favorite color is teal.");
        await waitForHandle(page);
        await page.evaluate(() => (document.getElementById("handle").closest("details").open = true));
        await page.click("#handle");
        await page.keyboard.type("another");
        check(
            await page.evaluate(() => document.getElementById("handle").value === AppState.geminiLiveApi.latestResumptionHandle),
            "the field takes another handle during the session, which the next turn overwrites"
        );
        answer = "accept";
        await page.reload();
        await loaded();
        check(questions.length === 2, "a reload in the second session didn't ask");
        check(!(await page.evaluate(() => document.getElementById("disconnected").hidden)), "still connected after leaving");
        await page.waitForFunction(() => document.getElementById("handle").value, null, { timeout: 5000 });
        check(await continues(), "the chat doesn't say that Connect continues the conversation");
        const log = (await chat(page)).map(({ text }) => text);
        check(log.includes("You: My favorite color is teal."), `the chat after the reload: ${log.join(" | ")}`);
        check(/^Gemini: ./.test(log[log.indexOf("You: My favorite color is teal.") + 1]), "the answer is gone from the chat");
        // Firefox closes the WebSocket before the page is gone.
        check(!log.some((text) => /closed by the server/.test(text)), "the chat blames the server for the reload");
        check(!log.some((text) => /may be lost/.test(text)), "the chat says that a finished turn may be lost");
        await startSession(page, { transport: "websocket", modality: "TEXT" });
        const keptAvatar = await page.evaluate(() => AppState.geminiLiveApi.customizedAvatarData);
        check(avatar && keptAvatar === avatar, "the session lost its avatar image");
        const tools = await page.evaluate(() => AppState.geminiLiveApi.functionCallDefinition);
        check(JSON.stringify(tools) === JSON.stringify(FC_DEFINITION), "the session lost its function declarations");
        const answered = await reply(page, "What is my favorite color?");
        check(/teal/i.test(answered), `the conversation didn't go on after the reload: ${answered}`);

        // Without the answer, however fast it comes.
        await page.evaluate(() => (AppState.geminiLiveApi.onReceiveResponse = () => {}));
        await send(page, "My favorite animal is the otter.");
        await page.reload();
        await loaded();
        await page.waitForFunction(() => document.getElementById("handle").value, null, { timeout: 5000 });
        const [lost, last] = (await chat(page)).slice(-2).map(({ text }) => text);
        check(/may be lost/.test(lost), `the chat doesn't say that the reload cut off a turn: ${lost}`);
        check(last.startsWith("Connect will continue"), `the last line after a reload during a turn: ${last}`);
        await startSession(page, { transport: "websocket", modality: "TEXT" });
        await endSession(page);
        await page.reload();
        await loaded();
        await page.waitForTimeout(1000);
        check((await chat(page)).length === 0, "the chat came back after Disconnect");
    },

    async "a page that a phone drops in the background keeps the chat"(browser, run) {
        const page = await run.newPage(browser);
        // No "beforeunload" then, nor on an iPhone's reload.
        await page.addInitScript(() => {
            window.addEventListener("beforeunload", (event) => event.stopImmediatePropagation(), true);
        });
        await page.reload();
        await startSession(page, { transport: "websocket", modality: "TEXT" });
        await say(page, "My favorite color is teal.");
        await waitForHandle(page);
        await page.evaluate(() => (AppState.geminiLiveApi.onReceiveResponse = () => {})); // No answer.
        await send(page, "My favorite animal is the otter.");
        await page.evaluate(() => {
            Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
            document.dispatchEvent(new Event("visibilitychange"));
        });
        await page.reload();
        await page.waitForFunction(() => document.getElementById("handle").value, null, { timeout: 10000 });
        const [said, lost, last] = (await chat(page)).slice(-3).map(({ text }) => text);
        check(said === "You: My favorite animal is the otter.", `the message sent last is gone from the chat: ${said}`);
        check(/may be lost/.test(lost), `the chat doesn't say that a turn was cut off: ${lost}`);
        check(last.startsWith("Connect will continue"), `the last line: ${last}`);
    },

    async "a page that is left while it connects frees its place on the server"(browser, run) {
        const page = await run.newPage(browser);
        // No WebSocket yet, as with a large function file on a slow network.
        await page.evaluate(() => (AppState.geminiLiveApi.setupFuncDeclarationToService = () => new Promise(() => {})));
        const [registered] = await Promise.all([page.waitForResponse("**/api/control"), page.click("#connectBtn")]);
        const { session_id } = registered.request().postDataJSON();
        await page.reload();
        await page.waitForTimeout(1000);
        const reply = await page.request.post(`${SERVER}/api/control`, { data: { command: "disconnect", session_id } });
        check((await reply.json()).removed === false, "the server still holds the session of the page before the reload");
    },

    async "Connect continues a session that ended by itself, not one ended with Disconnect"(browser, run) {
        if (!MOCK) skip("needs --mock");
        const page = await run.newPage(browser);
        const start = () => startSession(page, { transport: "websocket", modality: "TEXT" });
        const knowsColor = async () => /teal/i.test(await reply(page, "What is my favorite color?"));
        await start();
        await say(page, "My favorite color is teal.");
        await waitForHandle(page);
        for (const ending of ["the first session", "the continued one"]) {
            await send(page, "/close 1011 Internal");
            await page.waitForFunction(() => document.getElementById("dialog").open, null, { timeout: 10000 });
            const [before, last] = (await chat(page)).slice(-2).map(({ text }) => text);
            check(last.startsWith("Connect will continue"), `the last line after ${ending} ended: ${last}`);
            // "/close" itself had no answer.
            check(/may be lost/.test(before), `the chat doesn't say that the last message may be lost: ${before}`);
            await page.evaluate(() => document.getElementById("dialog").close());
            await page.waitForTimeout(1000);
            await start();
            check(await knowsColor(), `the conversation didn't go on after ${ending} ended`);
        }
        await endSession(page);
        await start();
        check(!(await knowsColor()), "the conversation went on after Disconnect");
        await endSession(page);
    },

    async "text turn over WebSocket with avatar video"(browser, run) {
        const page = await run.newPage(browser);
        await startSession(page, { transport: "websocket" });
        await say(page, "Say hello in one short sentence.");
        check((await modelLines(page)).length > 0, "no model reply");
        if (MOCK) {
            run.notChecked("avatar video (the mock sends none)");
        } else {
            await page
                .waitForFunction(() => document.getElementById("video_player").currentTime > 0, null, { timeout: 10000 })
                .catch(() => {}); // The check below says what the video did.
            const video = await page.evaluate(() => {
                const v = document.getElementById("video_player");
                return { width: v.videoWidth, time: v.currentTime };
            });
            check(video.width > 0 && video.time > 0, `avatar video not playing: ${JSON.stringify(video)}`);
        }
        await endSession(page);
        const ended = await page.evaluate(() => document.getElementById("webrtc-state").textContent);
        check(ended === "n/a", `WebRTC state after a WebSocket session: ${ended}`);
    },

    async "a screen reader gets the session's state and text answers, not transcripts of speech"(browser, run) {
        const page = await run.newPage(browser);
        for (const modality of ["AUDIO", "TEXT"]) {
            await page.evaluate(() => {
                window.announced = [];
                window.announcerWatch?.disconnect();
                window.announcerWatch = new MutationObserver((records) => {
                    for (const { addedNodes } of records) window.announced.push(...[...addedNodes].map((node) => node.textContent));
                });
                window.announcerWatch.observe(document.querySelector("[aria-live=polite]#announcer"), { childList: true });
            });
            await startSession(page, { transport: "websocket", modality });
            await say(page, "Say hello in one short sentence.");
            const lines = await modelLines(page);
            await endSession(page);
            const announced = await page.evaluate(() => window.announced);
            for (const state of ["Connecting.", "Connected.", "Disconnected."]) {
                const times = announced.join(" ").split(state).length - 1;
                check(times === 1, `${modality}: "${state}" was announced ${times} times: ${announced}`);
            }
            const answer = lines.at(-1).text.replace("Gemini: ", "");
            const times = announced.join("\n").split(answer).length - 1;
            check(times === (modality === "TEXT" ? 1 : 0), `${modality}: the answer was announced ${times} times: ${announced}`);
        }
        const live = await page.evaluate(() => document.getElementById("text-chat").getAttribute("aria-live"));
        check(live === "off", "the chat log is a live region, which reads out every transcript fragment");
        // Orca ignores text put directly into a role="status" element.
        const ignored = await page.evaluate(() => [...document.querySelectorAll("[role=status]")].map(({ id }) => id));
        check(ignored.length === 0, `Orca doesn't read ${ignored}`);
        // Chrome reports what a live region holds as new at page load and whenever a dialog closes.
        const reread = await page.evaluate(() =>
            [...document.querySelectorAll("[aria-live=polite]:not(#announcer)")].filter((e) => e.textContent.trim()).map(({ id }) => id)
        );
        check(reread.length === 0, `${reread} would be read again after each dialog`);
        await page.evaluate(() => {
            announce("Before the dialog.");
            setTimeout(() => AppUI.showModal("A message."), 300);
        });
        await page.waitForFunction(() => document.getElementById("dialog").open);
        const beforeDialog = await page.textContent("#announcer");
        await page.evaluate(() => announce("During the dialog."));
        await page.waitForTimeout(500);
        await page.locator("#dialogOkBtn").click();
        await page.waitForFunction(() => document.getElementById("announcer").textContent.includes("During"));
        const afterDialog = await page.textContent("#announcer");
        check(
            beforeDialog.endsWith("Before the dialog.") && afterDialog === "During the dialog.",
            `announced before the dialog: ${beforeDialog}; after it: ${afterDialog}`
        );
    },

    async "a screen reader gets each menu's choice, and Tab skips the input preview"(browser, run) {
        const page = await run.newPage(browser);
        await page.waitForFunction(() => AppState.preferredTransport);
        const picked = "Kore";
        await page.evaluate((voice) => (document.getElementById("voiceName").value = voice), picked);
        await framesDrawn(page);
        const menus = await page.evaluate(() =>
            [...document.querySelectorAll("md-outlined-select")].map((select) => {
                const id = select.shadowRoot.querySelector("[role=combobox]").getAttribute("aria-describedby");
                const description = select.shadowRoot.getElementById(id)?.textContent.trim();
                return { id: select.id, description, shown: select.displayText.trim() };
            })
        );
        check(menus.find(({ id }) => id === "voiceName").shown.startsWith(picked), `the voice menu doesn't show ${picked}`);
        // Chrome says the choice by itself, and would say it again.
        const wrong = menus.filter(({ description, shown }) => description !== (BROWSER === "firefox" ? shown : ""));
        check(wrong.length === 0, `descriptions of menus: ${JSON.stringify(wrong)}`);

        await page.locator("#metrics-icon").focus();
        await page.keyboard.press("Tab");
        const next = await page.evaluate(() => document.activeElement.id);
        check(next === "video_player", `Tab goes from the metrics to ${next}`);
    },

    async "Arabic text runs right to left, and a translation has its language"(browser, run) {
        const page = await run.newPage(browser);
        await page.click("label[for=enableS2ST]"); // Its default target is Arabic.
        const usable = await page.evaluate(() =>
            ["voiceLocale", "s2stTargetLanguage"].filter((id) => !document.getElementById(id).disabled).join()
        );
        check(usable === "s2stTargetLanguage", `language menus to pick from while translating: ${usable}`);
        await startSession(page, { transport: "websocket" });
        const text = "\u0645\u0631\u062d\u0628\u0627 \u0628\u0643."; // "Marhaba bik."
        await page.fill("#text-message textarea", text);
        const box = () =>
            page.evaluate(() => getComputedStyle(document.querySelector("#text-message").shadowRoot.querySelector("textarea")).direction);
        check((await box()) === "rtl", "the message box is left to right");
        await page.press("#text-message", "Enter");
        const lines = await page.evaluate((text) => {
            window.handleReceiveResponse({ type: "END_OF_TURN" }); // So that the next line is a new one.
            for (const data of [text.slice(0, 4), text.slice(4)]) {
                window.handleReceiveResponse({ type: "OUTPUT_TRANSCRIPTION", data });
            }
            const left = (node, i) => {
                const range = document.createRange();
                range.setStart(node, i);
                range.setEnd(node, i + 1);
                return range.getBoundingClientRect().left;
            };
            return [".chat-user", ".chat-model"].map((selector) => {
                const line = [...document.querySelectorAll(selector)].pop();
                line.normalize();
                const words = line.lastChild.firstChild ?? line.lastChild;
                const start = words.data.indexOf(text);
                const { lang } = line.querySelector("bdi");
                return { selector, lang, first: left(words, start), period: left(words, start + text.length - 1) };
            });
        }, text);
        const langs = lines.map(({ lang }) => lang).join();
        check(langs === ",ar", `the languages of the user's and the model's text: "${langs}"`);
        for (const { selector, first, period } of lines) {
            check(period < first, `${selector}: the period is at ${period}, right of the first letter at ${first}`);
        }
        check((await box()) === "ltr", "the emptied message box is still right to left");
        // A translation that doesn't wait for the user to finish.
        const streamed = await page.evaluate(() => {
            window.handleReceiveResponse({ type: "END_OF_TURN" });
            const chat = document.getElementById("text-chat");
            const before = chat.children.length;
            for (let i = 1; i <= 30; i++) {
                window.handleReceiveResponse({ type: "INPUT_TRANSCRIPTION", data: `Sentence ${i} is` });
                window.handleReceiveResponse({ type: "OUTPUT_TRANSCRIPTION", data: `Translation ${i} is` });
                window.handleReceiveResponse({ type: "INPUT_TRANSCRIPTION", data: " here. " });
                window.handleReceiveResponse({ type: "OUTPUT_TRANSCRIPTION", data: " here. " });
            }
            const lines = [...chat.children].slice(before).map((line) => line.textContent.trim());
            return { lines, below: chat.scrollHeight - chat.scrollTop - chat.clientHeight };
        });
        const pairs = Array.from({ length: 30 }, (_, i) => [
            `You: Sentence ${i + 1} is here.`,
            `Gemini: Translation ${i + 1} is here.`,
        ]);
        check(streamed.lines.join() === pairs.join(), `the streamed translation's lines: ${streamed.lines.join(" | ")}`);
        check(streamed.below < 24, `the chat stopped following the translation ${streamed.below} px above its end`);
    },

    async "a model without an avatar answers with audio, from an endpoint that has it"(browser, run) {
        const page = await run.newPage(browser);
        const requested = [];
        if (MOCK) {
            // The model's endpoint is a real one; the mock stands in for it.
            await page.route("**/api/control", (route) => {
                const request = route.request().postDataJSON();
                if (request.command !== "connect") return route.continue();
                requested.push(`${request.endpoint},${request.location}`);
                return route.continue({ postData: JSON.stringify({ ...request, endpoint: ENVIRONMENT }) });
            });
        }
        const model = "gemini-live-2.5-flash-native-audio";
        await page.click("#liveApiModel");
        await page.click(`#liveApiModel md-select-option[value="${model}"]`);
        await page.waitForFunction(() => document.getElementById("envApiHost").value === "prod", null, { timeout: 5000 });
        await page.click("#connectBtn"); // With Video picked, the default.
        await waitConnected(page);
        const asked = [...new Set(requested)].join(";");
        if (MOCK) check(asked === "aiplatform.googleapis.com,us-central1", `asked for ${asked}`);
        const lines = (await chat(page)).map(({ text }) => text).join("\n");
        check(lines.includes(`${model} has no avatar`), `the chat doesn't say why there is no avatar: ${lines}`);
        check(!lines.includes("doesn't support WebRTC"), "the chat is about WebRTC, which nobody picked");
        await say(page, "Say hello in one short sentence.");
        check((await modelLines(page)).length > 0, "no answer");
        await endSession(page);

        await page.click("#transportMode");
        await page.click('#transportMode md-select-option[value="webrtc"]');
        await page.waitForFunction(() => document.getElementById("transportMode").value === "webrtc", null, { timeout: 5000 });
        await page.click("#connectBtn");
        await waitConnected(page);
        const said = (await chat(page)).some(({ text }) => text.includes("doesn't support WebRTC"));
        check(said, "the chat doesn't say why the WebRTC just picked isn't used");
        await endSession(page);
    },

    async "the translation model gets its own endpoint and setup, and goes on after a GoAway"(browser, run) {
        const page = await run.newPage(browser);
        const pick = async (id, value) => {
            await page.click(`#${id}`);
            await page.click(`#${id} md-select-option[value="${value}"]`);
            await page.waitForFunction(([id, value]) => document.getElementById(id).value === value, [id, value]);
        };
        const endpoint = () =>
            page.evaluate(() => ["envApiHost", "location"].map((id) => document.getElementById(id).value).join());
        const before = await endpoint();
        await pick("liveApiModel", "gemini-4-live-translate");
        check((await endpoint()) === "prod,global", `the model's endpoint: ${await endpoint()}`);
        // Its own languages, with Spanish picked, in place of the other models'.
        const menu = await page.evaluate(() => {
            const { options, displayText, offsetHeight } = document.getElementById("translatorLanguage");
            const other = document.getElementById("s2stTargetLanguage").offsetHeight;
            return { count: new Set(options.map((o) => o.value)).size, displayText, shown: offsetHeight > 0 && other === 0 };
        });
        check(JSON.stringify(menu) === '{"count":78,"displayText":"Spanish (es)","shown":true}', `languages: ${JSON.stringify(menu)}`);
        await page.click("#translatorLanguage");
        // By code: the names are the browser's, and macOS has its own.
        await page.click('#translatorLanguage md-select-option:has-text("(zh-Hant)")');
        await page.waitForFunction(() => document.getElementById("translatorLanguage").value === "zh-Hant");
        await page.click("label[for=echoTargetLanguage]");
        const voice = () => page.evaluate(() => document.getElementById("translatorVoice").displayText);
        check((await voice()) === "Your own voice", `the voice at first: ${await voice()}`);
        await page.click("#translatorVoice");
        await page.click('#translatorVoice md-select-option:has-text("Kore")');
        await page.waitForFunction(() => document.getElementById("translatorVoice").displayText === "Kore (firm)");

        // The model has no tools, so a server that refuses the declarations doesn't matter.
        const uploads = [];
        await page.route("**/api/post_endpoint", (route) => {
            uploads.push(route.request().postDataJSON().objective);
            return route.fulfill({ status: 500, json: { error: "refused" } });
        });
        await page.setInputFiles("#fcFileInput", path.join(__dirname, "..", "fc_definition.json"));
        await page.waitForFunction(() => document.getElementById("dialog").open, null, { timeout: 5000 });
        await page.click("#dialogOkBtn");
        await page.waitForFunction(() => !document.getElementById("dialog").open, null, { timeout: 5000 });

        const requested = [];
        const setups = [];
        page.on("websocket", (socket) =>
            socket.on("framesent", ({ payload }) => {
                const { setup } = JSON.parse(payload);
                if (setup) setups.push(setup);
            })
        );
        if (MOCK) {
            // The model's only endpoint is a real one; the mock stands in for it.
            await page.route("**/api/control", (route) => {
                const request = route.request().postDataJSON();
                if (request.command !== "connect") return route.continue();
                requested.push(`${request.endpoint},${request.location}`);
                return route.continue({ postData: JSON.stringify({ ...request, endpoint: ENVIRONMENT }) });
            });
        }
        await page.click("#connectBtn");
        await waitConnected(page);
        // Without a reply within a second, the page asks again.
        const asked = [...new Set(requested)].join(";");
        if (MOCK) check(asked === "aiplatform.googleapis.com,global", `asked for ${asked}`);
        const { model, ...setup } = setups[0];
        check(model.endsWith("/locations/global/publishers/google/models/gemini-4-live-translate"), `model: ${model}`);
        const expected = {
            generation_config: {
                response_modalities: ["AUDIO"],
                translation_config: { target_language_code: "zh-Hant", echo_target_language: true },
                speech_config: { voice_config: { prebuilt_voice_config: { voice_name: "Kore" } } },
            },
            input_audio_transcription: {},
            output_audio_transcription: {},
        };
        check(JSON.stringify(setup) === JSON.stringify(expected), `setup: ${JSON.stringify(setup)}`);
        const greeting = (await chat(page)).map(({ text }) => text).join();
        const picked = await page.evaluate(() => document.getElementById("translatorLanguage").displayText);
        check(greeting.includes(`into ${picked.replace(" (zh-Hant)", "")}.`), `the chat doesn't name ${picked}: ${greeting}`);
        const usable = await page.evaluate(() =>
            ["micOffBtn", "cameraOffBtn", "screenBtn"].filter(
                (id) => !document.getElementById(id).querySelector("md-filled-icon-button").softDisabled
            )
        );
        check(usable.join() === "micOffBtn", `usable buttons: ${usable.join()}`);

        if (MOCK) {
            // The page doesn't send a translator text, so the mock's command goes around it.
            const oldId = await getSessionId(page);
            await page.evaluate(() => AppState.geminiLiveApi.sendTextMessage("/goaway 5"));
            await waitForNewSession(page, oldId);
            check(JSON.stringify(setups[1]) === JSON.stringify(setups[0]), `setup after GoAway: ${JSON.stringify(setups[1])}`);
        }
        check(uploads.length === 0, `uploaded to the function call service: ${uploads.join()}`);
        await endSession(page);
        await pick("liveApiModel", MODEL);
        check((await endpoint()) === before, `the endpoint after leaving the model: ${await endpoint()}, not ${before}`);
        for (const id of ["echoTargetLanguage", "translatorVoice"]) {
            check(!(await page.isVisible(`#${id}`)), `another model has the translator's ${id}`);
        }
    },

    async "an answer from Google Search lists its sources, also after a reload"(browser, run) {
        if (!MOCK) skip("needs --mock"); // Whether the model searches is up to it.
        const page = await run.newPage(browser);
        await startSession(page, { transport: "websocket", modality: "AUDIO" });
        await say(page, "Please search for tea & cake");
        await waitForHandle(page);
        const links = () =>
            page.evaluate(() =>
                [...document.querySelectorAll("#text-chat a")].map((a) => `${a.parentElement.textContent} ${a.href}`)
            );
        const expected = [
            "Sources: example.com https://example.com/found",
            "Google searches: Please search for tea & cake " +
                "https://www.google.com/search?q=Please%20search%20for%20tea%20%26%20cake",
        ];
        check(JSON.stringify(await links()) === JSON.stringify(expected), `links: ${await links()}`);
        const lines = (await chat(page)).map((l) => l.text);
        const answer = lines.findIndex((text) => text.startsWith("Gemini: "));
        check(lines[answer + 1].startsWith("Sources: "), `the sources don't follow the answer: ${lines}`);
        const [download] = await Promise.all([page.waitForEvent("download"), page.click("#saveChatBtn")]);
        const saved = fs.readFileSync(await download.path(), "utf8");
        check(saved.includes("\nSources: example.com <https://example.com/found>\n"), `the saved chat says: ${saved}`);
        const violations = await accessibilityViolations(page);
        check(violations.length === 0, `axe: ${violations}`);
        const hidden = await page.evaluate(() => {
            for (let i = 0; i < 40; i++) window.addMessageToChat(`Line ${i}`);
            const pages = Array.from({ length: 30 }, (_, i) => ({ title: `site-${i}.example.com`, uri: `https://example.com/${i}` }));
            window.handleReceiveResponse({ type: "SOURCES", data: { pages, queries: [] } });
            const box = document.getElementById("text-chat");
            const hidden = box.scrollHeight - box.scrollTop - box.clientHeight;
            box.replaceChildren(...[...box.children].slice(0, -41));
            return hidden;
        });
        check(hidden < 24, `${hidden} px of a long list of sources are below the chat's view`);
        page.once("dialog", (question) => question.accept().catch(() => {}));
        await page.reload();
        await page.waitForFunction(() => AppState.preferredTransport && document.querySelector("#text-chat a"));
        check(JSON.stringify(await links()) === JSON.stringify(expected), `links after a reload: ${await links()}`);
        checkNoErrors(page);
    },

    async "a blocked answer is reported in the chat, and the session goes on"(browser, run) {
        if (!MOCK) skip("needs --mock");
        const page = await run.newPage(browser);
        await startSession(page, { transport: "websocket", modality: "AUDIO" });
        await say(page, "/block PROHIBITED_INPUT_CONTENT");
        const last = (await chat(page)).pop();
        check(
            last.kind.includes("chat-error") && last.text.includes("(PROHIBITED_INPUT_CONTENT)"),
            `the last line after a blocked answer: ${last.text}`
        );
        const lines = (await chat(page)).length;
        await say(page, "/block NEED_MORE_INPUT");
        const added = (await chat(page)).slice(lines).map((l) => l.text);
        check(added.length === 1 && added[0].startsWith("You: "), `after a deliberate silence: ${added}`);
        check((await reply(page, "Hello.")).includes("Hello."), "no reply after the blocked answer");
        await endSession(page);
    },

    async "without WebRTC in the browser, a session uses the WebSocket"(browser, run) {
        const page = await run.newPage(browser);
        await page.addInitScript(() => delete window.RTCPeerConnection); // As with Firefox's setting for it.
        await page.reload();
        await page.waitForFunction(() => AppState.preferredTransport);
        await startSession(page, { transport: "webrtc", modality: "AUDIO" });
        check((await chat(page)).some((l) => /^WebRTC is turned off/.test(l.text)), "the chat doesn't say why");
        check((await reply(page, "Hello.")).length > 0, "no model reply");
        await endSession(page);
        checkNoErrors(page);
    },

    async "text turn over WebRTC"(browser, run) {
        const page = await run.newPage(browser);
        await startSession(page, { transport: "webrtc" });
        await say(page, "Say hello in one short sentence.");
        check((await modelLines(page)).length > 0, "no model reply");
        const state = await page.evaluate(() => ({
            transport: document.getElementById("active-transport").textContent,
            webrtc: document.getElementById("webrtc-state").textContent,
        }));
        if (MOCK) {
            // The mock sends no SDP answer, so media falls back to the WebSocket.
            check(
                state.transport === "WebSocket" && state.webrtc === "n/a",
                `after fallback: ${JSON.stringify(state)}`
            );
            const lines = await chat(page);
            check(lines.some((l) => /didn't accept WebRTC/.test(l.text)), "no fallback message");
            run.notChecked("WebRTC media (the mock sends no answer; checked the fallback to WebSocket)");
        } else {
            check(state.webrtc === "connected", `WebRTC state ${state.webrtc}`);
        }
        await endSession(page);
        // Media that fell back to the WebSocket never had a peer connection to close.
        const ended = await page.evaluate(() => document.getElementById("webrtc-state").textContent);
        const expected = MOCK ? "n/a" : "closed";
        check(ended === expected, `WebRTC state after Disconnect: ${ended}, expected ${expected}`);
    },

    async "resumption keeps the conversation"(browser, run) {
        const page = await run.newPage(browser);
        await startSession(page, { transport: "websocket", modality: "AUDIO" });
        await say(page, "My favorite fruit is mango. Just say OK.");
        await waitForHandle(page);
        await page.evaluate(() => handleSessionResumptionReconnect()); // As on GoAway.
        await waitConnected(page);
        await page.waitForTimeout(1000);
        const answer = await reply(page, "What is my favorite fruit? One word.");
        check(/mango/i.test(answer), `reply after resume: ${answer || "none"}`);
        await endSession(page);
    },

    async "function calling"(browser, run) {
        const page = await run.newPage(browser);
        if (MOCK) {
            // The simulator is a Gemini call, which needs credentials.
            run.notChecked("the function-response simulator (answered in the browser)");
            await page.route("**/api/post_endpoint", (route) =>
                route.request().postDataJSON().objective === "fr_generate"
                    ? route.fulfill({ json: { response: '{"appointment_id": "APT-1234"}' } })
                    : route.continue()
            );
        }
        await startSession(page, {
            transport: "websocket",
            modality: "AUDIO",
            before: `AppState.functionCallDefinition = ${JSON.stringify(FC_DEFINITION)};
                     document.getElementById("enableGoogleSearch").checked = false;`,
        });
        await say(
            page,
            "Call create_appointment now: client Jane Doe, client id JD-42, type haircut, " +
                "2026-12-01 at 15:30:00, location Main Street Salon, duration 30 minutes. " +
                "Do not ask questions."
        );
        // The answer gets a line of its own below the result, also when the model
        // spoke before the call. It may end its turn there and answer in another one.
        const answered = await page
            .waitForFunction(() => {
                const lines = [...document.querySelectorAll("#text-chat > *")];
                const result = lines.findIndex((l) => l.textContent.startsWith("Simulated result of"));
                return result >= 0 && lines.slice(result).some((l) => l.classList.contains("chat-model"));
            }, null, { timeout: 15000 })
            .catch(() => null); // The checks below say what is missing.
        const lines = await chat(page);
        check(lines.some((l) => l.text.startsWith("Function call: create_appointment")), "no function call");
        check(!lines.some((l) => l.kind.includes("chat-error")), "function call failed");
        const result = lines.find((l) => l.text.startsWith("Simulated result of create_appointment: "));
        check(result && (!MOCK || result.text.includes("APT-1234")), `simulated result: ${result?.text || "none"}`);
        check(answered, "no reply below the function's result");
        if (MOCK) {
            // The mock's answer quotes the response as it arrived.
            check(
                lines.some((l) => l.text.includes('create_appointment returned {"appointment_id": "APT-1234"}')),
                "the model didn't get the simulator's JSON object as the response"
            );
        }
        const replies = await modelLines(page);
        // The mock's reply quotes the function response it got.
        check(!MOCK || /APT-1234/.test(replies.pop().text), "the reply doesn't use the function response");
        await endSession(page);
    },

    async "text typed during a function call cancels it and gets its own answer"(browser, run) {
        if (!MOCK) skip("needs --mock"); // A real function call may be answered before the text arrives.
        const page = await run.newPage(browser);
        await page.route("**/api/post_endpoint", async (route) => {
            if (route.request().postDataJSON().objective !== "fr_generate") return route.continue();
            await new Promise((resolve) => setTimeout(resolve, 3000));
            // The page has given up on it by then.
            await route.fulfill({ json: { response: '{"appointment_id": "APT-1234"}' } }).catch(() => {});
        });
        await startSession(page, {
            transport: "websocket",
            modality: "AUDIO",
            before: `AppState.functionCallDefinition = ${JSON.stringify(FC_DEFINITION)};`,
        });
        await send(page, "Use create_appointment now.");
        await page.waitForFunction(() => pendingFunctionCalls.size > 0, null, { timeout: 15000 });
        // "Let me check." has set the latency already.
        await page.evaluate(() => (document.getElementById("response-latency").textContent = "none"));
        await send(page, "What time is it?");
        const has = (text) =>
            page.waitForFunction(
                (text) => document.getElementById("text-chat").textContent.includes(text),
                text,
                { timeout: 15000 }
            );
        await has("Function calls cancelled: create_appointment");
        await has("You said: What time is it?");
        const latency = await page.evaluate(() => document.getElementById("response-latency").textContent);
        check(/after text$/.test(latency), `the latency of the answer is ${latency}`);
        await page.waitForTimeout(3500); // The simulator's answer comes too late to matter.
        const late = (await chat(page)).filter((l) => /Simulated result|returned/.test(l.text));
        check(late.length === 0, `the cancelled call was answered: ${late.map((l) => l.text).join()}`);
        checkNoErrors(page);
        await endSession(page);
    },

    async "a function call repeated while the first one runs is ignored"(browser, run) {
        if (!MOCK) skip("needs --mock"); // The real model seldom repeats one.
        const page = await run.newPage(browser);
        let simulated = 0;
        let finish;
        const finished = new Promise((resolve) => (finish = resolve));
        await page.route("**/api/post_endpoint", async (route) => {
            if (route.request().postDataJSON().objective !== "fr_generate") return route.continue();
            simulated++;
            await finished;
            await route.fulfill({ json: { response: '{"appointment_id": "APT-1234"}' } });
        });
        await choose(page, "toolBehavior", "NON_BLOCKING");
        await startSession(page, {
            transport: "websocket",
            modality: "AUDIO",
            before: `AppState.functionCallDefinition = ${JSON.stringify(FC_DEFINITION)};`,
        });
        const has = (text) =>
            page.waitForFunction(
                (text) => document.getElementById("text-chat").textContent.includes(text),
                text,
                { timeout: 15000 }
            );
        // The mock calls the function for each text that names it, with the same arguments.
        await send(page, "Use create_appointment now.");
        await has("Function call: create_appointment(");
        await send(page, "Did create_appointment work?");
        await has("Ignored a repeated function call");
        finish();
        await has("create_appointment returned");
        check(simulated === 1, `the function ran ${simulated} times`);
        const results = (await chat(page)).filter((l) => l.text.startsWith("Simulated result of"));
        check(results.length === 1, `${results.length} results in the chat`);
        checkNoErrors(page);
        await endSession(page);
    },

    async "?mock in the address is enough to talk to the mock"(browser, run) {
        if (!MOCK) skip("needs --mock");
        const page = await run.newPage(browser);
        await page.waitForFunction(() => AppState.preferredTransport);
        await choose(page, "envApiHost", "prod");
        await page.evaluate(() => document.getElementById("envApiHost").dispatchEvent(new Event("change")));
        await page.goto(`${SERVER}/?mock`);
        await page.waitForFunction(() => document.getElementById("envApiHost").displayText === "Mock Live API (no login)");
        await page.click("#connectBtn");
        await waitConnected(page);
        const answer = await reply(page, "Is anyone there?");
        check(/You said: Is anyone there\?/.test(answer), `the answer was: ${answer || "none"}`);
        await page.setInputFiles("#fcFileInput", path.join(__dirname, "..", "fc_definition.json"));
        await page.waitForFunction(() => document.getElementById("dialog").open, null, { timeout: 5000 });
        await page.click("#dialogOkBtn");
        await page.waitForFunction(() => !document.getElementById("dialog").open, null, { timeout: 5000 });
        const booked = await reply(page, "Use create_appointment now.");
        check(/create_appointment succeeded/.test(booked), `the answer after a function call was: ${booked || "none"}`);
        await endSession(page);
        // Models that only some real endpoints serve stay on the mock, too.
        for (const model of ["gemini-3.5-live-early-exp", "gemini-4-live-translate"]) {
            await page.click("#liveApiModel");
            await page.click(`#liveApiModel md-select-option[value="${model}"]`);
            await page.waitForFunction((model) => document.getElementById("liveApiModel").value === model, model);
            await page.click("#connectBtn");
            await waitConnected(page);
            await endSession(page);
        }
        await page.goto(`${SERVER}/`);
        await page.waitForFunction(() => AppState.preferredTransport);
        const environment = await page.evaluate(() => document.getElementById("envApiHost").value);
        check(environment === "prod", `after ?mock the environment is ${environment || "empty"}, not the one picked before`);
        checkNoErrors(page);
    },

    async "upstream errors are shown with their reason"(browser, run) {
        const page = await run.newPage(browser);
        await connect(page, { transport: "websocket", model: "no-such-model" });
        await page.waitForFunction(() => document.getElementById("dialog").open, null, { timeout: 20000 });
        const message = await dialog(page);
        check(/code 1008/.test(message) && /no-such-model/.test(message), `dialog: ${message}`);
        checkNoErrors(page);
    },

    async "GoAway resumes the session"(browser, run) {
        if (!MOCK) skip("needs --mock");
        const page = await run.newPage(browser);
        // The screen stays on from Connect to Disconnect. On the prototype, as
        // WebKit may drop what is set on navigator.wakeLock itself.
        await page.evaluate(() => {
            window.wakeLocks = [];
            const { request } = WakeLock.prototype;
            WakeLock.prototype.request = async function (type) {
                const lock = await request.call(this, type);
                window.wakeLocks.push(lock);
                return lock;
            };
        });
        const wakeLocks = () => page.evaluate(() => window.wakeLocks.map((lock) => (lock.released ? "released" : "held")).join());
        await startSession(page, { transport: "websocket", modality: "AUDIO" });
        await say(page, "My favorite fruit is mango.");
        await waitForHandle(page);
        const sessionId = await getSessionId(page);
        // The mock sends goAway, then closes the connection 1 s later.
        await send(page, "/goaway 1");
        await waitForNewSession(page, sessionId);
        await page.waitForTimeout(2000); // Past the old connection's close.
        check((await wakeLocks()) === "held", `wake locks after the resume: ${(await wakeLocks()) || "none"}`);
        const answer = await reply(page, "What is my favorite fruit?");
        check(/mango/i.test(answer), `reply after resume: ${answer || "none"}`);
        check((await dialog(page)) === null, `GoAway showed: ${await dialog(page)}`);
        await endSession(page);
        check((await wakeLocks()) === "released", `wake locks after Disconnect: ${await wakeLocks()}`);
    },

    async "a GoAway during a turn waits for the answer"(browser, run) {
        if (!MOCK) skip("needs --mock");
        const page = await run.newPage(browser);
        await startSession(page, { transport: "websocket", modality: "AUDIO" });
        const sessionId = await getSessionId(page);
        // The mock doesn't answer this, so the turn stays open until the next one ends.
        // It is the first one, so there is no handle yet either.
        await send(page, "/goaway 60");
        await page.waitForTimeout(2000);
        check((await getSessionId(page)) === sessionId, "the page resumed during the turn");
        const answer = await reply(page, "My favorite fruit is mango.");
        check(/mango/.test(answer), `reply before the resume: ${answer || "none"}`);
        await waitForNewSession(page, sessionId);
        check(/mango/.test(await reply(page, "What is my favorite fruit?")), "the resume lost the last turn");
        const lost = (await chat(page)).filter((l) => /may be lost/.test(l.text));
        check(lost.length === 0, "the chat says that the last turn may be lost");
        await endSession(page);
    },

    async "input during a GoAway resume waits for the new session"(browser, run) {
        if (!MOCK) skip("needs --mock");
        const page = await run.newPage(browser);
        await startSession(page, {
            transport: "websocket",
            modality: "AUDIO",
            // Shows "Start speaking", which sends activity_start/activity_end.
            before: () => (document.getElementById("disableDetection").checked = true),
        });
        const clipped = await page.evaluate(() => {
            // Not scrollWidth: that counts the buttons' touch targets, which are wider than the buttons.
            const row = document.querySelector(".media-controls");
            const right = Math.max(...Array.from(row.children, (control) => control.getBoundingClientRect().right));
            return Math.round(right - row.getBoundingClientRect().right);
        });
        check(clipped <= 0, `the media controls run ${clipped} px out of their row`);
        await say(page, "Hello.");
        await waitForHandle(page);
        // Press "Start speaking" and send text right after resume() drops the
        // old connection, before the new one is set up.
        await page.evaluate(() => {
            const api = AppState.geminiLiveApi;
            const resume = api.resume.bind(api);
            api.resume = (handle) => {
                const resumed = resume(handle);
                const dialogText = () => document.getElementById("dialogMessage").textContent;
                const before = dialogText();
                const turnBtn = document.getElementById("turnBtn");
                turnBtn.click();
                window.duringResume = { silent: dialogText() === before, disabled: turnBtn.softDisabled };
                document.getElementById("text-message").value = "Sent too early.";
                document.getElementById("sendMessageBtn").click();
                window.duringResume.text = dialogText();
                return resumed;
            };
        });
        await send(page, "/goaway 1");
        await page
            .waitForFunction(() => window.duringResume && AppState.geminiLiveApi.isSetupComplete, null, {
                timeout: 15000,
            })
            .catch(() => {
                throw new Error("no new connection after GoAway");
            });
        const during = await page.evaluate(() => window.duringResume);
        check(during.disabled, "Start speaking wasn't disabled while resuming");
        check(during.silent, "Start speaking showed a dialog while resuming");
        check(/still connecting.*sending/.test(during.text), `text while resuming showed: ${during.text}`);
        const turnText = () => page.evaluate(() => document.getElementById("turnBtn").textContent);
        check((await turnText()) === "Start speaking", `turn button while resuming: ${await turnText()}`);
        check(
            (await page.evaluate(() => document.getElementById("text-message").value)) === "Sent too early.",
            "the text sent while resuming left the box"
        );
        check(
            !(await chat(page)).some((l) => l.text.includes("Sent too early.")),
            "the text sent while resuming is in the chat"
        );

        // Both work once the new session is set up.
        await page.evaluate(() => document.getElementById("dialog").close());
        await page.click("#turnBtn");
        await page.waitForFunction(() => document.getElementById("turnBtn").textContent === "Done speaking", null, {
            timeout: 5000,
        });
        await page.click("#turnBtn");
        const answer = await reply(page, "Hello again.");
        check(answer.length > 0, "no reply after resume");
        await endSession(page);
    },

    async "keyboard shortcuts for the microphone and a spoken turn"(browser, run) {
        const page = await run.newPage(browser);
        await page.evaluate(() => {
            window.addEventListener("keydown", (event) => {
                // The timer runs after every other listener, to see what the page did with the key.
                if (event.code === "KeyD") setTimeout(() => (window.leftAlone = !event.defaultPrevented));
            }, { capture: true });
            const api = AppState.geminiLiveApi;
            const send = api.sendVoiceActivityMessage.bind(api);
            window.turns = [];
            api.sendVoiceActivityMessage = (start) => {
                window.turns.push(start);
                return send(start);
            };
        });
        const isMicOn = () => page.evaluate(() => !document.getElementById("micBtn").hidden);
        // Command on a Mac, where Ctrl+D deletes text.
        const modifier = await page.evaluate(() => (/^Mac/.test(navigator.platform) ? "Meta" : "Control"));
        /** Resolves to whether the page left the key to the browser. */
        const press = async (key) => {
            await page.evaluate(() => {
                window.leftAlone = null;
            });
            await page.keyboard.press(key);
            await page.waitForFunction(() => window.leftAlone !== null);
            return page.evaluate(() => window.leftAlone);
        };

        await startSession(page, {
            transport: "websocket",
            modality: "AUDIO",
            before: () => (document.getElementById("disableDetection").checked = true),
        });
        // On the button that takes the focus: screen readers don't read the tooltip around it.
        const announced = await page.evaluate(() =>
            ["#micBtn md-filled-icon-button", "#micOffBtn md-filled-icon-button", "#turnBtn"].map((selector) => {
                const button = document.querySelector(selector);
                return button.shadowRoot.querySelector("button").getAttribute("aria-keyshortcuts");
            })
        );
        const expected = [`${modifier}+D`, `${modifier}+D`, `${modifier}+Shift+D`];
        check(announced.join() === expected.join(), `shortcuts on the buttons: ${announced}`);
        await page.fill("#text-message textarea", "A draft");
        check(!(await press(`${modifier}+d`)), "Ctrl+D also went to the browser");
        check(await isMicOn(), "Ctrl+D in the message box didn't turn the microphone on");
        // A letter typed on a menu picks an option: D is Danish here.
        await page.focus("#voiceLocale");
        await press(`${modifier}+d`);
        check(!(await isMicOn()), "Ctrl+D on a menu didn't turn the microphone off");
        const locale = await page.evaluate(() => document.getElementById("voiceLocale").value);
        check(locale === "en-US", `Ctrl+D on the Voice Locale menu picked ${locale}`);
        // A menu that got the key would wait for more letters, and Enter wouldn't open it.
        await page.keyboard.press("Enter");
        await page
            .waitForFunction(() => document.getElementById("voiceLocale").open, null, { timeout: 5000 })
            .catch(() => {
                throw new Error("the Voice Locale menu doesn't open after Ctrl+D on it");
            });
        await page.keyboard.press("Escape");
        await page.waitForFunction(() => !document.getElementById("voiceLocale").open);

        await press(`${modifier}+Shift+d`);
        const turnShows = (text) =>
            page.waitForFunction((t) => document.getElementById("turnBtn").textContent === t, text, { timeout: 10000 });
        await turnShows("Done speaking");
        check(await isMicOn(), "Ctrl+Shift+D didn't turn the microphone on for the turn");
        await press(`${modifier}+Shift+d`);
        await turnShows("Start speaking");
        const turns = await page.evaluate(() => window.turns);
        check(turns.join() === "true,false", `activity messages: ${turns}`);
        const draft = await page.evaluate(() => document.getElementById("text-message").value);
        check(draft === "A draft", `the message box has: ${draft}`);
        await endSession(page);
        check(await press(`${modifier}+d`), "Ctrl+D without a session was kept from the browser");
        check(!(await isMicOn()), "Ctrl+D without a session turned the microphone on");
    },

    async "repeated GoAways stop resuming after the limit"(browser, run) {
        if (!MOCK) skip("needs --mock");
        const page = await run.newPage(browser);
        await startSession(page, { transport: "websocket", modality: "AUDIO" });
        await say(page, "Hello.");
        await waitForHandle(page);
        const sessionIds = [];
        for (let i = 0; i < 4; i++) {
            sessionIds.push(await getSessionId(page));
            // The last connection isn't resumed, so let the mock close it soon.
            // With over 10 s left, the page would wait for an answer to this turn.
            await send(page, i < 3 ? "/goaway 10" : "/goaway 1");
            if (i === 3) break;
            await waitForNewSession(page, sessionIds[i]);
        }
        await page.waitForFunction(() => document.getElementById("dialog").open, null, { timeout: 15000 });
        check((await getSessionId(page)) === sessionIds[3], "the fourth GoAway in a minute resumed");
        const lines = await chat(page);
        check(
            lines.some((l) => l.kind.includes("chat-error") && /won't be resumed/.test(l.text)),
            "no error for the GoAway that wasn't resumed"
        );
        check(/code 1001/.test(await dialog(page)), `dialog: ${await dialog(page)}`);
        check(!(await page.evaluate(() => document.getElementById("connectBtn").softDisabled)), "Connect is disabled");
        checkNoErrors(page);
    },

    async "a dropped connection resumes the session"(browser, run) {
        if (!MOCK) skip("needs --mock");
        const page = await run.newPage(browser);
        await startSession(page, { transport: "websocket", modality: "AUDIO" });
        await say(page, "Hello.");
        await waitForHandle(page);
        // A page can't drop its own TCP connection, so report the close a
        // browser gives for one: code 1006, no reason.
        const oldId = await page.evaluate(() => {
            const { webSocket, sessionId } = AppState.geminiLiveApi;
            const { onclose } = webSocket;
            webSocket.close();
            onclose.call(webSocket, new CloseEvent("close", { code: 1006 }));
            return sessionId;
        });
        await waitForNewSession(page, oldId);
        await checkResumedAfterLoss(page);
    },

    async "a dropped connection to the Live API resumes the session"(browser, run) {
        if (!MOCK) skip("needs --mock");
        const page = await run.newPage(browser);
        await startSession(page, { transport: "websocket", modality: "AUDIO" });
        await say(page, "Hello.");
        await waitForHandle(page);
        const oldId = await getSessionId(page);
        // The first tries to resume fail too.
        await send(page, "/drop 3");
        await waitForNewSession(page, oldId);
        await checkResumedAfterLoss(page, "The server lost its connection to the Live API.");
    },

    async "a connection that goes silent resumes the session"(browser, run) {
        if (!MOCK) skip("needs --mock");
        const page = await run.newPage(browser);
        // Promises the page a heartbeat every 2 s on the first connection, more
        // often than the server sends one, so the quiet after a reply looks
        // like a dead link.
        let connects = 0;
        await editControlReplies(page, (json) => {
            if ("heartbeat_s" in json && connects++ === 0) json.heartbeat_s = 2;
        });
        await startSession(page, { transport: "websocket", modality: "AUDIO" });
        const sessionId = await getSessionId(page);
        await send(page, "Hello.");
        await waitForNewSession(page, sessionId, 30000);
        await checkResumedAfterLoss(page);
    },

    async "the network coming back resumes the session only if its connection is dead"(browser, run) {
        if (!MOCK) skip("needs --mock");
        const page = await run.newPage(browser);
        const answers = [];
        let asked = false;
        page.on("websocket", (socket) => {
            socket.on("framesent", ({ payload }) => (asked ||= payload === '{"ping":{}}'));
            socket.on("framereceived", ({ payload }) => asked && answers.push(payload));
        });
        await startSession(page, { transport: "websocket", modality: "AUDIO" });
        const sessionId = await getSessionId(page);
        await say(page, "Hello.");
        await waitForHandle(page);
        const comeBack = () => page.evaluate(() => void window.dispatchEvent(new Event("online")));
        await comeBack();
        await page.waitForTimeout(5000); // The page gives the server 4 s.
        check(answers[0] === '{"heartbeat": {}}', `the server answered with ${answers[0]}`);
        check((await getSessionId(page)) === sessionId, "a connection that still works was replaced");
        // Without a close, as when the computer's address changed.
        await page.evaluate(() => (AppState.geminiLiveApi.webSocket.onmessage = null));
        await comeBack();
        await waitForNewSession(page, sessionId, 9000); // The heartbeats alone take 20 s or more.
        await checkResumedAfterLoss(page);
    },

    async "a WebRTC connection that fails resumes the session"(browser, run) {
        if (!MOCK) skip("needs --mock");
        const page = await run.newPage(browser);
        await answerWebRtcInPage(page);
        await startSession(page, { transport: "webrtc", modality: "AUDIO" });
        const waitForMedia = () =>
            page
                .waitForFunction(() => document.getElementById("webrtc-state").textContent === "connected", null, {
                    timeout: 15000,
                })
                .catch(async () => check(false, `WebRTC didn't connect: ${await describePeers(page)}`));
        // The newest peer gets the camera's frames.
        const waitForCamera = () =>
            page.waitForFunction(
                async () => {
                    const stats = [...(await window.answerers.at(-1).getStats()).values()];
                    return stats.some((s) => s.type === "inbound-rtp" && s.framesDecoded > 1);
                },
                null,
                { timeout: 15000 }
            );
        await waitForMedia();
        await page.click("#cameraOffBtn md-filled-icon-button");
        await waitForCamera();
        await say(page, "Hello.");
        await waitForHandle(page);
        const oldId = await getSessionId(page);
        await page.evaluate(() => document.getElementById("video_player").pause());
        // Only the media stops, as when UDP does; the WebSocket stays up. The
        // browser takes 15-30 s to give up on the connection.
        await page.evaluate(() => window.answerers.at(-1).close());
        await waitForNewSession(page, oldId, 45000);
        await waitForMedia();
        await waitForCamera();
        check(
            await page.evaluate(() => document.getElementById("video_player").paused),
            "the resume started the avatar that the user had paused"
        );
        // Firefox logs an error for it.
        page.errors = page.errors.filter((text) => !/WebRTC: ICE failed/.test(text));
        await checkResumedAfterLoss(page);
    },

    async "WebRTC that can't connect goes on over the WebSocket"(browser, run) {
        if (!MOCK) skip("needs --mock");
        const page = await run.newPage(browser);
        const received = { audio: 0, image: 0 };
        page.on("websocket", (socket) => {
            socket.on("framesent", ({ payload }) => {
                if (String(payload).includes('"audio/pcm;rate=16000"')) received.audio++;
                if (String(payload).includes('"image/jpeg"')) received.image++;
            });
        });
        // Gets a conversation to continue first: Firefox may give up on WebRTC
        // before the server has sent the next session a handle.
        await startSession(page, { transport: "websocket", modality: "AUDIO" });
        await say(page, "Hello.");
        await waitForHandle(page);
        const handle = await page.evaluate(() => AppState.geminiLiveApi.latestResumptionHandle);
        await endSession(page);
        await page.evaluate((value) => (document.getElementById("handle").value = value), handle);
        await answerWebRtcInPage(page, { blocked: true });
        await startSession(page, { transport: "webrtc", modality: "AUDIO" });
        const oldId = await getSessionId(page);
        await page.click("#micOffBtn md-filled-icon-button");
        await page.click("#cameraOffBtn md-filled-icon-button");
        // The page gives WebRTC 15 s to connect.
        await waitForNewSession(page, oldId, 30000);
        await page.waitForTimeout(3000);
        check(received.image > 0, "no camera frames went over the WebSocket");
        const mic = await page.evaluate(
            () => AppState.liveAudioInputManager.stream?.getAudioTracks()[0].readyState
        );
        check(mic === "live", `the WebSocket's microphone is ${mic}`);
        // Firefox processes no audio on a machine without a sound device, as in CI.
        // WebKit starts the microphone's AudioContext this long after a click only
        // while the page uses a real one.
        if (BROWSER === "webkit") run.notChecked("the audio sent over the WebSocket (WebKit has a stand-in microphone)");
        else if (BROWSER !== "firefox") check(received.audio > 0, "no audio went over the WebSocket");
        const shown = await page.evaluate(() => [
            document.getElementById("active-transport").textContent,
            document.getElementById("webrtc-state").textContent,
            document.getElementById("transportMode").value,
        ]);
        check(shown.join() === "WebSocket,n/a,webrtc", `transport, state and menu: ${shown}`);
        check((await chat(page)).some((l) => /^WebRTC couldn't connect/.test(l.text)), "the chat doesn't say why");
        const answer = await reply(page, "Hello again.");
        check(/Earlier you said: Hello\./.test(answer), `the conversation started over: ${answer}`);
        // Firefox logs an error for it.
        page.errors = page.errors.filter((text) => !/WebRTC: ICE failed/.test(text));
        await endSession(page);

        // The next Connect doesn't wait for WebRTC again, unless it is picked again.
        const connectAgain = async () => {
            await page.click("#connectBtn");
            await waitConnected(page);
            const mode = await page.evaluate(() => AppState.geminiLiveApi.transportMode);
            await endSession(page);
            return mode;
        };
        check((await connectAgain()) === "websocket", "the next Connect tried WebRTC again");
        check((await chat(page)).some((l) => /^WebRTC couldn't connect earlier/.test(l.text)), "the chat doesn't say why");
        await page.click("#transportMode");
        await page.keyboard.press("Escape");
        await page.waitForTimeout(500); // The menu closes with an animation.
        check((await connectAgain()) === "websocket", "closing the menu counted as picking WebRTC");
        await page.click("#transportMode");
        await page.click('#transportMode md-select-option[value="webrtc"]');
        await page.waitForTimeout(500);
        check((await connectAgain()) === "webrtc", "picking WebRTC again didn't try it");
    },

    async "the camera keeps sending frames"(_, run) {
        // Chrome's own autoplay rules, unlike in the other scenarios: they pause a preview that is out of view.
        const browser = await launch(["--autoplay-policy=document-user-activation-required"]);
        try {
            await cameraKeepsSending(await run.newPage(browser), run);
        } finally {
            await browser.close();
        }
    },

    async "a message keeps its line breaks, and the box grows with it"(browser, run) {
        const page = await run.newPage(browser);
        await startSession(page, { transport: "websocket" });
        const height = () => page.evaluate(() => document.getElementById("text-message").offsetHeight);
        const oneLine = await height();
        await page.fill("#text-message textarea", "First line\n- second line");
        await page.press("#text-message", "Shift+Enter");
        await page.keyboard.type("- third line");
        const threeLines = await height();
        check(threeLines > oneLine + 40, `the box is ${oneLine} px high with one line, ${threeLines} with three`);
        await page.press("#text-message", "Enter");
        await page.waitForTimeout(500);
        const sent = (await chat(page)).filter((l) => /chat-user/.test(l.kind)).map((l) => l.text);
        check(sent.join() === "You: First line\n- second line\n- third line", `the chat shows: ${JSON.stringify(sent)}`);
        const lineHeight = await page.evaluate(() => document.querySelector(".chat-user").offsetHeight);
        check(lineHeight > 50, `the message is ${lineHeight} px high in the chat, too low for three lines`);
        check((await height()) === oneLine, `the emptied box is ${await height()} px high, not ${oneLine}`);
        await page.fill("#text-message textarea", "line\n".repeat(30));
        const full = await height();
        check(full <= oneLine + 4 * 24 + 1, `30 lines made the box ${full} px high`);
        const enterKey = await page.evaluate(
            () => document.getElementById("text-message").shadowRoot.querySelector("textarea").enterKeyHint
        );
        check(enterKey === "send", `phone keyboards label Enter "${enterKey}"`);
        await endSession(page);
    },

    async "Save chat downloads the messages as text"(browser, run) {
        const page = await run.newPage(browser);
        const disabled = () => page.evaluate(() => document.getElementById("saveChatBtn").softDisabled);
        check(await disabled(), "Save chat is available with nothing to save");
        await startSession(page, { transport: "websocket", modality: "AUDIO" });
        await say(page, "Is \u0645\u0631\u062d\u0628\u0627 a greeting?");
        await endSession(page);
        check(!(await disabled()), "Save chat is disabled after a conversation");
        const [download] = await Promise.all([page.waitForEvent("download"), page.click("#saveChatBtn")]);
        const name = download.suggestedFilename();
        check(/^chat_\d+\.txt$/.test(name), `the file is called ${name}`);
        const saved = fs.readFileSync(await download.path(), "utf8");
        check(/^You: Is \u0645\u0631\u062d\u0628\u0627 a greeting\?\nGemini: /m.test(saved), `the file says: ${saved}`);
        const shown = (await chat(page)).map((l) => `${l.text}\n`).join("");
        check(saved === shown, `the file says: ${saved}, but the chat: ${shown}`);
        checkNoErrors(page);
    },

    async "the keyboard focus stays on the controls it uses"(browser, run) {
        const page = await run.newPage(browser);
        // An icon button has no ID; the span around it does.
        const focused = () => page.evaluate(() => document.activeElement?.closest("[id]")?.id || "nothing");
        const pressEnter = async (expected) => {
            const before = await focused();
            await page.keyboard.press("Enter");
            await page.waitForTimeout(300);
            const after = await focused();
            check(after === expected, `Enter on ${before} moved the focus to ${after}, expected ${expected}`);
        };
        await choose(page, "envApiHost", ENVIRONMENT);
        await choose(page, "liveApiModel", MODEL);
        await choose(page, "transportMode", "websocket");
        await page.focus("#connectBtn");
        await pressEnter("connectBtn");
        await waitConnected(page);
        const sessionId = await getSessionId(page);
        await pressEnter("connectBtn"); // Disabled now, so this does nothing.
        // The browser's screen picker can't be answered from here.
        await page.evaluate(() => {
            navigator.mediaDevices.getDisplayMedia = async () => {
                const canvas = document.createElement("canvas");
                canvas.getContext("2d");
                return canvas.captureStream();
            };
        });
        const buttons = [["micOffBtn", "micBtn"], ["cameraOffBtn", "cameraBtn"], ["screenBtn", "stopScreenBtn"]];
        for (const [off, on] of buttons) {
            await page.focus(`#${off} md-filled-icon-button`);
            await pressEnter(on);
            await pressEnter(off);
        }
        check(await page.evaluate(() => !AppState.liveScreenManager.stream), "Stop sharing left the share on");
        check((await getSessionId(page)) === sessionId, "Enter on the disabled Connect started another session");
        await page.focus("#disconnectBtn");
        await pressEnter("disconnectBtn");
        check(await page.evaluate(() => !document.getElementById("disconnected").hidden), "still connected");
        check((await dialog(page)) === null, `dialog: ${await dialog(page)}`);
        checkNoErrors(page);
    },

    async "a text answer is shown, also without output transcripts, and not played"(browser, run) {
        const page = await run.newPage(browser);
        for (const modality of ["AUDIO", "TEXT"]) {
            await page.evaluate((modality) => {
                document.getElementById("outputTranscript").checked = modality === "AUDIO";
                window.chunksPlayed = 0;
                const manager = AppState.liveAudioOutputManager;
                delete manager.playAudioChunk;
                const play = manager.playAudioChunk;
                manager.playAudioChunk = (chunk) => {
                    window.chunksPlayed++;
                    play.call(manager, chunk);
                };
            }, modality);
            await startSession(page, { transport: "websocket", modality });
            check((await reply(page, "Say hello in one short sentence.")).length > 0, `${modality}: no answer in the chat`);
            const played = await page.evaluate(() => window.chunksPlayed);
            check(played > 0 === (modality === "AUDIO"), `${modality}: played ${played} chunks of sound`);
            await endSession(page);
        }
        checkNoErrors(page);
    },

    async "an idle session ends with a reason"(browser, run) {
        const page = await run.newPage(browser);
        // Shortens the server's --idle_timeout_s (default 15 minutes) to 5 s.
        await editControlReplies(page, (json) => {
            if ("idle_timeout_s" in json) json.idle_timeout_s = 5;
        });
        await startSession(page, { transport: "websocket", modality: "AUDIO" });
        await send(page, "Say hi.");
        const saidAt = Date.now();
        await page.waitForFunction(() => document.getElementById("dialog").open, null, { timeout: 30000 });
        const elapsed = Date.now() - saidAt;
        check(elapsed >= 4500, `ended ${elapsed} ms after the last message`);
        check((await modelLines(page)).length > 0, "no model reply before the timeout");
        check(
            (await dialog(page)) === "Disconnected after 5 seconds without activity.",
            `dialog: ${await dialog(page)}`
        );
        check(!(await page.evaluate(() => document.getElementById("connectBtn").softDisabled)), "Connect is disabled");
        checkNoErrors(page);
    },

    async "voice turn from the microphone"(browser, run) {
        await withSpeech(run, async (page) => {
            await startSession(page, { transport: "webrtc", modality: "AUDIO" });
            // "hearing you" follows the server's voice activity frames.
            await page.evaluate(() => {
                const badge = document.getElementById("hearing");
                window.hearingShown = 0;
                new MutationObserver(() => (window.hearingShown += badge.hidden ? 0 : 1)).observe(badge, {
                    attributes: true,
                    attributeFilter: ["hidden"],
                });
            });
            await page.click("#micOffBtn md-filled-icon-button");
            await page.waitForTimeout(25000);
            const lines = await chat(page);
            check(lines.some((l) => l.kind.includes("chat-user")), "no input transcript");
            check(lines.some((l) => l.kind.includes("chat-model")), "no model reply");
            const hearing = await page.evaluate(() => ({
                shown: window.hearingShown,
                hidden: document.getElementById("hearing").hidden,
            }));
            check(hearing.shown > 0, "'hearing you' never showed");
            check(hearing.hidden, "'hearing you' still shows after the speech ended");
            // Timed from the server's voiceActivity ACTIVITY_END, not a transcript.
            const latency = await page.evaluate(() => document.getElementById("response-latency").textContent);
            check(/^[\d,]+ ms after end of speech/.test(latency), `response latency: ${latency}`);
        });
    },

    // With automatic activity detection the server waits for quiet audio to end
    // the turn; Mic off mid-sentence must tell it the audio stopped
    // (audio_stream_end), or the words before it get no answer.
    async "Mic off mid-sentence over WebSocket still gets an answer"(browser, run) {
        await withSpeech(run, async (page) => {
            await startSession(page, { transport: "websocket", modality: "AUDIO" });
            await page.click("#micOffBtn md-filled-icon-button");
            await page.waitForTimeout(4000);
            await page.click("#micBtn md-filled-icon-button");
            await page.waitForTimeout(15000);
            const lines = await chat(page);
            check(lines.some((l) => l.kind.includes("chat-user")), "no input transcript");
            check(lines.some((l) => l.kind.includes("chat-model")), "no model reply");
        });
    },
};

(async () => {
    let browser = await launch();
    console.log(`${BROWSER} ${browser.version()}`);
    const counts = { PASS: 0, "PASS*": 0, SKIP: 0, FAIL: 0 };
    for (const [name, scenario] of Object.entries(scenarios)) {
        const started = Date.now();
        const run = new Run();
        let line;
        try {
            await within(SCENARIO_TIMEOUT_MS, "the scenario", scenario(browser, run));
            const ms = ` (${Date.now() - started} ms)`;
            line = run.notes.length ? ["PASS*", `${ms}; not checked: ${run.notes.join("; ")}`] : ["PASS", ms];
        } catch (error) {
            line = [error instanceof Skip ? "SKIP" : "FAIL", `: ${error.message}`];
            if (!(error instanceof Skip)) await annotateFailure(name, error, run.pages);
        }
        const closed = await within(CLOSE_TIMEOUT_MS, "closing the pages", run.close()).then(
            () => true,
            () => false
        );
        if (line[0] === "FAIL" || !closed) {
            // It may hang, and the next scenarios with it.
            await within(CLOSE_TIMEOUT_MS, "closing the browser", browser.close()).catch(() => {});
            browser = await launch();
        }
        counts[line[0]]++;
        console.log(`${line[0].padEnd(5)} ${name}${line[1]}`);
    }
    await within(CLOSE_TIMEOUT_MS, "closing the browser", browser.close()).catch(() => {});
    console.log(
        `${counts.PASS + counts["PASS*"]} passed (${counts["PASS*"]} partly), ` +
            `${counts.SKIP} skipped, ${counts.FAIL} failed`
    );
    process.exit(counts.FAIL ? 1 : 0);
})();
