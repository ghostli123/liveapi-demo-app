// script.js: Connecting, ending and resuming a session, chat text, status and usage.
const test = require("node:test");
const assert = require("node:assert/strict");
const {
    FakeGeminiLiveAPI,
    fakeStorage,
    loadApp,
    flush,
    loadSession,
    reconnect,
    recordChat,
    showChat,
} = require("./script-helpers");

test("the managers exist once the script has loaded, wired to the session", () => {
    const { context, element } = loadApp();
    const { AppState } = context;
    const api = AppState.geminiLiveApi;
    assert.ok(api instanceof FakeGeminiLiveAPI);
    assert.deepEqual(api.args, ["ws://localhost:1234/ws", "/api/control", "/api/post_endpoint"]);
    assert.equal(api.onReceiveResponse, context.handleReceiveResponse);

    // Camera and screen sharing share the preview elements.
    for (const source of [AppState.liveVideoManager, AppState.liveScreenManager]) {
        assert.equal(source.previewVideoElement, element("video"));
        assert.equal(source.previewCanvasElement, element("canvas"));
    }

    AppState.liveAudioInputManager.onNewAudioRecordingChunk("pcm");
    AppState.liveVideoManager.onNewFrame("camera-jpeg");
    AppState.liveScreenManager.onNewFrame("screen-jpeg");
    assert.deepEqual(api.sent, [
        ["audio", "pcm"],
        ["image", "camera-jpeg"],
        ["image", "screen-jpeg"],
    ]);

    const chat = element("text-chat");
    for (const source of [AppState.liveVideoManager, AppState.liveScreenManager]) {
        chat.children = [];
        source.onFramesBlocked();
        assert.match(chat.children[0].textContent, /^The model can't see your camera or screen yet: .* address bar/);
    }

    api.frameInFlight = {};
    for (const source of [AppState.liveVideoManager, AppState.liveScreenManager]) {
        assert.equal(source.isSendingFrame(), true);
        source.sendDueFrame = () => api.sent.push("due");
    }
    api.sent = [];
    api.onFrameReceived();
    assert.deepEqual(api.sent, ["due", "due"]);

    AppState.micLevelMeter.onLevel(0.5);
    assert.equal(element("micLevelBar").style.transform, "scaleY(0.500)");

    for (const listener of element("video").listeners.loadedmetadata) listener();
    assert.equal(element("previewPlaceholder").hidden, true);
});

test("the layout follows the avatar's shape, and keeps it while a resume empties the video", () => {
    const { element } = loadApp();
    const [video, container] = [element("video_player"), element("video-preview-container")];
    const landscapeAt = (videoWidth, videoHeight) => {
        Object.assign(video, { videoWidth, videoHeight });
        for (const listener of video.listeners.resize) listener();
        return container.classList.contains("landscape");
    };
    assert.equal(landscapeAt(704, 1280), false);
    assert.equal(landscapeAt(1280, 704), true);
    assert.equal(landscapeAt(0, 0), true);
    assert.equal(landscapeAt(704, 1280), false);
});

test("connection changes are announced once each; model turns aren't", () => {
    const { context } = loadApp({
        LiveVideoOutputManager: class {
            getRecordings = () => [];
            clearRecordedChunks() {}
        },
    });
    const announced = [];
    context.announce = (text) => announced.push(text);
    for (const status of ["connecting", "connected", "speaking", "connected", "speaking", "connecting", "connected"]) {
        context.setAppStatus(status);
    }
    context.setAppStatus("disconnected");
    context.setAppStatus("disconnected");
    assert.deepEqual(announced, ["Connecting.", "Connected.", "Connecting.", "Connected.", "Disconnected."]);
});

test("lines announced together are one paragraph, wait for an open dialog to close, and go after 10 s", () => {
    const timers = new Map();
    let ids = 0;
    const { context, element } = loadApp({
        setTimeout: (callback, ms) => (timers.set(++ids, { callback, ms }), ids),
        clearTimeout: (id) => timers.delete(id),
    });
    const fire = (delay) => {
        const due = [...timers].filter(([, { ms }]) => ms === delay);
        assert.equal(due.length, 1, `timers of ${delay} ms`);
        timers.delete(due[0][0]);
        due[0][1].callback();
    };
    const said = () => element("announcer").children.map((line) => line.textContent);
    context.newSystemMessage("One.");
    context.newSystemMessage("Two.");
    fire(100);
    assert.deepEqual(said(), ["One. Two."]);
    context.newSystemMessage("Three.");
    fire(100);
    assert.deepEqual(said(), ["One. Two.", "Three."]);

    element("dialog").open = true;
    context.newSystemMessage("Four.");
    fire(100);
    assert.deepEqual(said(), ["One. Two.", "Three."]);
    context.clearAnnouncer(); // The dialog's "close" event, then "closed".
    element("dialog").open = false;
    context.sayAnnouncedSoon();
    fire(100);
    assert.deepEqual(said(), ["Four."]);

    fire(10000);
    assert.deepEqual(said(), []);
});

test("text typed before the server confirms setup stays in the box", () => {
    const { context, element, api, dialogText } = loadSession();
    const chat = recordChat(element);
    element("text-message").value = "hello";

    context.newUserMessage();
    assert.deepEqual(api.sent, []);
    assert.equal(element("text-message").value, "hello");
    assert.equal(dialogText(), "The session is still connecting. Try sending a message again once it's connected.");
    assert.deepEqual(chat.text(), []);

    api.isSetupComplete = true;
    context.newUserMessage();
    assert.deepEqual(api.sent, [["text", "hello"]]);
    assert.equal(element("text-message").value, "");
    assert.deepEqual(chat.text(), ["You: hello"]);
});

test("Enter sends the text, except with Shift or to confirm a word in an input method", () => {
    const { context, element, api } = loadSession();
    api.isSetupComplete = true;
    context.initDOMEventListeners();
    const press = (keys) => {
        const event = { key: "Enter", keyCode: 13, preventDefault() { this.defaultPrevented = true; }, ...keys };
        for (const listener of element("text-message").listeners.keydown) listener(event);
        return Boolean(event.defaultPrevented);
    };
    element("text-message").value = "\u65e5\u672c";
    assert.equal(press({ shiftKey: true }), false);
    assert.equal(press({ isComposing: true, keyCode: 229 }), false); // Chrome and Firefox
    assert.equal(press({ isComposing: false, keyCode: 229 }), false); // Safari
    assert.deepEqual(api.sent, []);
    assert.equal(press({ isComposing: false }), true);
    assert.deepEqual(api.sent, [["text", "\u65e5\u672c"]]);
});

test("a text box runs in the direction of its first letter", () => {
    const { context, element } = loadSession();
    const field = element("text-message");
    for (const [text, direction] of [
        ["\u0645\u0631\u062d\u0628\u0627 Gemini", "rtl"], // Arabic
        ["(3) \u05e9\u05dc\u05d5\u05dd", "rtl"], // Hebrew
        ["Gemini \u0645\u0631\u062d\u0628\u0627", ""],
        ["\u0663 dogs", ""], // An Arabic digit isn't a letter.
        ["", ""],
    ]) {
        field.value = text;
        context.matchTextDirection("text-message");
        assert.equal(field.textDirection, direction, text);
    }
});

test("text with no session asks the user to connect", () => {
    const { context, element, api, dialogText } = loadSession();
    element("disconnected").hidden = false;
    element("text-message").value = "hello";
    element("dialog").show = () => {};
    context.newUserMessage();
    assert.deepEqual(api.sent, []);
    assert.equal(dialogText(), "Connect before sending a message.");
    // Read out when the dialog opens, with the focus on its OK button.
    assert.equal(element("dialog").ariaLabel, "Connect before sending a message.");
});

test("connection age stops when a GoAway resume drops the connection and restarts with the new one", () => {
    const clock = { now: 0 };
    const intervals = new Map();
    let nextId = 1;
    const { context, element, api } = loadSession({
        performance: { now: () => clock.now },
        setInterval: (tick) => {
            intervals.set(nextId, tick);
            return nextId++;
        },
        clearInterval: (id) => intervals.delete(id),
    });
    const tick = (ms) => {
        clock.now = ms;
        for (const run of intervals.values()) run();
    };
    const age = () => element("connection-age").textContent;
    const resumes = [];
    api.goAwayAction = () => "resume";
    api.resume = async (handle) => resumes.push(handle);
    api.latestResumptionHandle = "handle-1";
    context.AppState.liveVideoOutputManager.initMediaSource = () => {};

    context.handleReceiveResponse({ type: "SETUP COMPLETE" });
    tick(75000);
    assert.equal(age(), "1:15");

    context.handleReceiveResponse({ type: "GO_AWAY", data: "10s" });
    assert.deepEqual(resumes, ["handle-1"]);
    assert.equal(age(), "--");
    assert.equal(intervals.size, 0);
    tick(80000); // Still resuming: the old connection's age doesn't come back.
    assert.equal(age(), "--");

    context.handleReceiveResponse({ type: "SETUP COMPLETE" });
    assert.equal(age(), "0:00");
    tick(83000);
    assert.equal(age(), "0:03");
    assert.equal(intervals.size, 1);
});

/** A session in a browser with this `wakeLock`; `connect()` clicks Connect and lets the server confirm setup. */
function loadWakeLockSession(wakeLock, globals = {}) {
    const app = loadSession({
        ...globals,
        navigator: { wakeLock },
        getAvatarVideoElement: () => null,
        // connectBtnClick configures the session through many setters.
        GeminiLiveAPI: class extends FakeGeminiLiveAPI {
            constructor(...args) {
                super(...args);
                return new Proxy(this, { get: (target, name) => (name in target ? target[name] : () => {}) });
            }
        },
    });
    app.context.AppState.liveAudioOutputManager.resume = () => {};
    app.element("location").value = "us";
    const connect = () => {
        app.context.connectBtnClick();
        app.api.onConnectionStarted();
    };
    const setVisibility = (state) => {
        app.document.visibilityState = state;
        for (const listener of app.document.listeners.visibilitychange) listener();
    };
    return { ...app, connect, setVisibility };
}

test("Connect moves a model from a multi-region location however the user typed it", () => {
    const { connect, element } = loadWakeLockSession(undefined);
    element("envApiHost").value = "prod";
    element("liveApiModel").value = "gemini-live-2.5-flash-native-audio";
    element("location").value = " US";
    connect();
    assert.equal(element("location").value, "us-central1");
});

test("Connect uses the WebSocket where WebRTC isn't served, though the user picked WebRTC, and the chat says so", () => {
    for (const [environment, transport] of [["prod", "websocket"], ["prod-us-rep", "webrtc"]]) {
        const { context, connect, element, api } = loadWakeLockSession(undefined);
        context.AppState.liveVideoOutputManager.initMediaSource = () => {};
        const chat = recordChat(element);
        let used;
        api.setTransportMode = (mode) => (used = mode);
        element("envApiHost").value = environment;
        element("transportMode").value = "webrtc";
        connect();
        assert.equal(used, transport, environment);
        assert.equal(element("transportMode").value, transport, environment);
        assert.equal(chat.text().join().includes("doesn't support WebRTC"), transport === "websocket", environment);
    }
});

test("Connect uses the WebSocket in a browser without WebRTC, and the chat says so", () => {
    for (const [RTCPeerConnection, transport] of [[undefined, "websocket"], [class {}, "webrtc"]]) {
        const { context, connect, element, api } = loadWakeLockSession(undefined, { RTCPeerConnection });
        context.AppState.liveVideoOutputManager.initMediaSource = () => {};
        const chat = recordChat(element);
        let used;
        api.setTransportMode = (mode) => (used = mode);
        element("transportMode").value = "webrtc";
        connect();
        assert.equal(used, transport);
        assert.equal(chat.text().join().includes("WebRTC is turned off in this browser"), transport === "websocket");
    }
});

test("Text asks for an audio answer with its transcript, as the Live API refuses TEXT", () => {
    for (const [picked, modality, transcript] of [["VIDEO", "VIDEO", false], ["AUDIO", "AUDIO", false], ["TEXT", "AUDIO", true]]) {
        const app = loadWakeLockSession(undefined);
        app.document.querySelectorAll = (selector) =>
            selector.startsWith("md-radio") ? [{ value: picked, checked: true }] : [];
        app.element("outputTranscript").checked = false;
        app.api.setTranscript = (input, output) => (app.api.enableOutputTranscript = output);
        app.connect();
        assert.deepEqual([...app.api.responseModalities], [modality]);
        assert.equal(app.api.enableOutputTranscript, transcript, picked);
        assert.equal(app.api.textAnswers, picked === "TEXT");
    }
});

test("the model without an avatar is asked for audio when Video is picked, and the chat says so", () => {
    for (const [model, modality] of [["gemini-live-2.5-flash-native-audio", "AUDIO"], ["gemini-3.8-live", "VIDEO"]]) {
        const app = loadWakeLockSession(undefined);
        app.document.querySelectorAll = (selector) =>
            selector.startsWith("md-radio") ? [{ value: "VIDEO", checked: true }] : [];
        const chat = recordChat(app.element);
        app.element("liveApiModel").value = model;
        app.element("envApiHost").value = "prod";
        app.connect();
        assert.deepEqual([...app.api.responseModalities], [modality]);
        assert.equal(chat.text().join().includes("has no avatar"), modality === "AUDIO");
    }
});

test("the screen stays on from Connect to the session's end, also after the page was hidden", async () => {
    const locks = [];
    const app = loadWakeLockSession({
        async request(type) {
            const lock = { type, held: true, release: async () => (lock.held = false) };
            locks.push(lock);
            return lock;
        },
    });
    const held = () => locks.filter((lock) => lock.held).map((lock) => lock.type);

    app.setVisibility("visible");
    await flush();
    assert.equal(locks.length, 0); // No session yet.

    app.context.connectBtnClick(); // Safari grants it only soon after the click.
    await flush();
    assert.deepEqual(held(), ["screen"]);
    app.api.onConnectionStarted();
    app.api.onConnectionStarted(); // A resume.
    await flush();
    assert.deepEqual(held(), ["screen"]);
    assert.equal(locks.length, 1);

    locks[0].held = false; // What the browser does to a hidden page.
    app.setVisibility("hidden");
    await flush();
    assert.deepEqual(held(), []);
    app.setVisibility("visible");
    await flush();
    assert.deepEqual(held(), ["screen"]);

    reconnect(app); // Disconnect
    await flush();
    app.setVisibility("visible");
    await flush();
    assert.deepEqual(held(), []);
    assert.equal(locks.length, 2);
});

test("a wake lock granted after the session ended is released", async () => {
    const grant = Promise.withResolvers();
    const app = loadWakeLockSession({ request: () => grant.promise });
    app.connect();
    reconnect(app);
    let released = 0;
    grant.resolve({ release: async () => released++ });
    await flush();
    assert.equal(released, 1);
});

test("a session runs without a wake lock where the browser refuses it or has none", async () => {
    const refuse = { request: () => Promise.reject(new Error("NotAllowedError")) };
    for (const wakeLock of [refuse, undefined]) {
        const app = loadWakeLockSession(wakeLock);
        app.connect();
        app.setVisibility("visible");
        await flush(); // An unhandled rejection would fail the test.
        assert.equal(app.element("connected").hidden, false);
        assert.equal(app.dialogText(), undefined);
        reconnect(app);
        await flush();
    }
});

test("a page that is left while it connects gives its session up", () => {
    const app = loadWakeLockSession();
    reconnect(app);
    const calls = [];
    app.api.sessionId = "s-1";
    app.api.abandonSession = (sessionId) => calls.push(sessionId);
    app.api.disconnect = () => calls.push("disconnect");
    const leave = () => app.context.window.dispatchEvent(new Event("pagehide"));

    leave();
    assert.deepEqual(calls, []);
    app.context.connectBtnClick();
    leave();
    assert.deepEqual(calls, ["s-1", "disconnect"]);
    assert.equal(app.element("disconnected").hidden, false); // For a page that comes back.

    app.context.connectBtnClick();
    app.api.onConnectionStarted();
    leave(); // The closing WebSocket tells the server.
    assert.equal(calls.length, 2);
});

test("the browser asks before the page is left only during a session", () => {
    const app = loadWakeLockSession();
    const asks = () => !app.context.window.dispatchEvent(new Event("beforeunload", { cancelable: true }));

    assert.equal(asks(), false);
    app.context.connectBtnClick();
    assert.equal(asks(), false); // Nothing to lose yet.
    app.api.onConnectionStarted();
    assert.equal(asks(), true);
    app.api.onConnectionStarted(); // A resume.
    assert.equal(asks(), true);
    reconnect(app); // Disconnect
    assert.equal(asks(), false);
});

test("the pause that ends a turn is kept in the server's range, and blank leaves it to the server", () => {
    const app = loadWakeLockSession();
    app.context.document.querySelector = (selector) => app.element(selector.slice(1));
    app.context.initDOMEventListeners();
    const field = app.element("endPause");
    let sent;
    app.api.setVad = (...args) => (sent = args.at(-1));
    for (const [typed, shown, used] of [["800", "800", 800], ["5000", "2000", 2000], ["", "", 0], ["-5", "", 0]]) {
        field.value = typed;
        app.context.connectBtnClick(); // Also before the field's change event.
        assert.equal(sent, used);
        for (const listener of field.listeners.change) listener({ target: field });
        assert.equal(field.value, shown);
        reconnect(app);
    }
});

test("after WebRTC couldn't connect, Connect uses the WebSocket until WebRTC is picked again or the network is back", () => {
    const app = loadWakeLockSession();
    app.context.document.querySelector = (selector) => app.element(selector.slice(1));
    app.context.initDOMEventListeners();
    const menu = app.element("transportMode");
    menu.value = "webrtc";
    app.api.resume = async () => {};
    app.context.AppState.liveVideoOutputManager.initMediaSource = () => {};
    let used;
    app.api.setTransportMode = (mode) => (used = mode);
    const connect = () => {
        app.context.connectBtnClick();
        reconnect(app);
        return used;
    };
    const fire = (type, detail) => menu.listeners[type].forEach((listener) => listener({ target: menu, detail }));

    let checks = 0;
    app.api.checkConnection = () => checks++;

    app.api.onTransportFallback(); // The endpoint has no WebRTC; another one may.
    assert.equal(connect(), "webrtc");
    for (const retry of [
        () => fire("change"),
        () => fire("close-menu", { reason: { kind: "click-selection" } }), // It was still selected.
        () => app.context.window.dispatchEvent(new Event("online")),
    ]) {
        app.api.onTransportFallback("handle");
        assert.equal(connect(), "websocket");
        fire("close-menu", { reason: { kind: "keydown", key: "Escape" } });
        assert.equal(connect(), "websocket");
        assert.equal(app.element("active-transport").textContent, "WebSocket");
        assert.equal(menu.value, "webrtc");
        retry();
        assert.equal(connect(), "webrtc");
    }
    assert.equal(checks, 1); // A session's connection may not have survived.
});

/** A `loadSession()` app with `handle` in the field, its chat, and Disconnect. */
function loadSessionWithHandle(handle) {
    const app = loadSession();
    app.element("resumption").checked = true;
    app.element("handle").value = handle;
    const chat = recordChat(app.element);
    reconnect(app);
    app.context.document.querySelector = (selector) => app.element(selector.slice(1));
    app.context.initDOMEventListeners();
    const disconnect = () => app.element("disconnectBtn").listeners.click.forEach((listener) => listener());
    return { ...app, chat, disconnect };
}

test("Disconnect moves the session's last handle from the field into the chat", () => {
    const moved = ["To resume this conversation later, enter this handle in Advanced Settings: server-handle"];
    const app = loadSessionWithHandle("server-handle"); // RESUMPTION writes it there too.
    app.api.latestResumptionHandle = "server-handle";
    app.disconnect();
    assert.equal(app.element("handle").value, "");
    assert.deepEqual(app.chat.text(), moved);

    // A session that continued a conversation and has no handle of its own yet.
    const continued = loadSessionWithHandle("server-handle");
    Object.assign(continued.api, { enableSessionResumption: true, resumptionHandle: "server-handle" });
    continued.disconnect();
    assert.equal(continued.element("handle").value, "");
    assert.deepEqual(continued.chat.text(), moved);
});

test("a session that ends by itself keeps its handle, and the chat says that Connect continues it", () => {
    for (const callback of ["onErrorMessage", "onIdleTimeout"]) {
        const app = loadSessionWithHandle("server-handle");
        app.api.latestResumptionHandle = "server-handle";
        app.api[callback]("It ended.");
        assert.equal(app.element("handle").value, "server-handle");
        const [reason, next, ...more] = app.chat.text();
        assert.equal(reason, "It ended.");
        assert.match(next, /^Connect will continue your last conversation\. To start a new one, first clear /);
        assert.deepEqual(more, []);
    }

    const none = loadSessionWithHandle("");
    none.api.onErrorMessage("It ended.");
    const off = loadSessionWithHandle("server-handle");
    off.element("resumption").checked = false; // Connect won't use the handle.
    off.api.onErrorMessage("It ended.");
    for (const { chat } of [none, off]) assert.deepEqual(chat.text(), ["It ended."]);
});

test("a reload during a session keeps its handle and says so; one after Disconnect doesn't", async () => {
    const items = new Map();
    const load = async ({ resumption = true } = {}) => {
        items.delete("liveapi-demo-settings"); // Or the last load's checkbox comes back.
        const app = loadSession({ sessionStorage: fakeStorage(items) });
        const chat = recordChat(app.element);
        app.element("resumption").checked = resumption;
        app.context.document.querySelector = (selector) => app.element(selector.slice(1));
        app.context.initDOMEventListeners();
        await app.context.restoreSettings();
        return { ...app, chat, handle: app.element("handle") };
    };
    const first = await load();
    assert.deepEqual(first.chat.text(), []);
    first.context.handleReceiveResponse({ type: "RESUMPTION", data: "handle-1" });
    first.context.handleReceiveResponse({ type: "RESUMPTION", data: "handle-2" });

    const second = await load();
    assert.equal(second.handle.value, "handle-2");
    assert.equal(second.chat.lines.length, 1);
    assert.match(second.chat.text()[0], /^Connect will continue your last conversation\./);

    const off = await load({ resumption: false }); // Connect won't use the handle.
    assert.equal(off.handle.value, "handle-2");
    assert.deepEqual(off.chat.text(), []);

    // Firefox closes the WebSocket, which ends the session, before the page is gone.
    second.api.latestResumptionHandle = "handle-2";
    reconnect(second);
    assert.equal((await load()).handle.value, "handle-2");

    for (const listener of second.element("disconnectBtn").listeners.click) listener();
    const third = await load();
    assert.ok(!third.handle.value);
    assert.deepEqual(third.chat.text(), []);
});

/** The page as (re)loaded in a tab that has `storage`. */
async function loadTab(storage) {
    const app = loadSession({ sessionStorage: storage });
    const chat = recordChat(app.element);
    showChat(app.document, chat);
    app.element("resumption").checked = true;
    app.element("hearing").hidden = true;
    await app.context.restoreSettings();
    return { ...app, chat, receive: (type, data) => app.context.handleReceiveResponse({ type, data }) };
}

test("a reload keeps the chat log for as long as the handle", async () => {
    const storage = fakeStorage();
    const first = await loadTab(storage);
    Object.assign(first.api, { enableS2ST: true, s2stTargetLanguage: "ar" });
    first.receive("INPUT_TRANSCRIPTION", "Good morning.");
    first.receive("OUTPUT_TRANSCRIPTION", "صباح ");
    first.receive("OUTPUT_TRANSCRIPTION", "الخير.");
    first.receive("END_OF_TURN");
    first.context.newErrorMessage("Function f failed.");
    const uri = "https://example.com/a";
    first.receive("SOURCES", { pages: [{ uri, title: "example.com" }, { uri: `${uri}b`, title: "B: b" }], queries: [] });
    const said = ["You: Good morning.", "Gemini: صباح الخير.", "Function f failed.", "Sources: example.com, B: b"];
    first.receive("RESUMPTION", "handle-1");
    first.context.newSystemMessage("After the handle.");
    first.context.saveChatLogOnLeaving();

    // Twice: "Connect will continue" isn't kept, so it doesn't pile up.
    let app;
    for (let i = 0; i < 2; i++) {
        app = await loadTab(storage);
        const lines = app.chat.text();
        assert.match(lines.pop(), /^Connect will continue/);
        assert.deepEqual(lines, [...said, "After the handle."]);
        const kept = app.chat.lines.slice(0, 5);
        assert.deepEqual(
            kept.map((line) => line.className),
            ["user", "model", "error", "system", "system"].map((kind) => `chat-line chat-${kind}`)
        );
        // The browser's page translation would change what the log keeps.
        assert.deepEqual(kept.map((line) => line.translate !== false), [false, false, true, false, true]);
        assert.equal(kept[1].words.lang, "ar");
        assert.deepEqual(kept[3].links.map((link) => link.href), [uri, `${uri}b`]);
        app.context.sayAnnounced();
        const announced = app.element("announcer").children.map((line) => line.textContent);
        assert.match(announced.join("\n"), /^Connect will continue.*$/); // Not the restored lines.
        app.context.saveChatLogOnLeaving();
    }

    app.element("handle").value = ""; // As Disconnect leaves it.
    app.context.saveHandle();
    assert.equal(storage.items.get("liveapi-demo-chat"), "");
    assert.deepEqual((await loadTab(storage)).chat.text(), []);
});

test("after a reload during a turn the chat says that it may be lost, but not if the user stayed", async () => {
    const storage = fakeStorage();
    const { context, element, chat, receive } = await loadTab(storage);
    receive("RESUMPTION", "handle-1");
    receive("TEXT", "X is");
    context.saveChatLogOnLeaving();
    assert.deepEqual(chat.text(), ["Gemini: X is"]); // The user can still stay.
    for (let i = 0; i < 2; i++) {
        const app = await loadTab(storage); // Still there after another reload, once.
        const [answer, lost, continues, ...more] = app.chat.text();
        assert.equal(answer, "Gemini: X is");
        assert.match(lost, /may be lost/);
        assert.match(continues, /^Connect will continue/);
        assert.deepEqual(more, []);
        app.context.saveChatLogOnLeaving();
    }

    element("resumption").checked = false; // Connect would start over.
    context.saveChatLogOnLeaving();
    assert.doesNotMatch(storage.items.get("liveapi-demo-chat"), /may be lost/);
    element("resumption").checked = true;
    receive("END_OF_TURN");
    context.saveChatLogOnLeaving();
    assert.doesNotMatch(storage.items.get("liveapi-demo-chat"), /may be lost/);
});

test("a reload after the session ended doesn't say that it cut off a turn", async () => {
    const storage = fakeStorage();
    const app = await loadTab(storage);
    app.receive("RESUMPTION", "handle-1");
    app.receive("TEXT", "X is");
    reconnect(app); // It says so itself when an error ends the session.
    app.context.saveChatLogOnLeaving();
    assert.deepEqual(JSON.parse(storage.items.get("liveapi-demo-chat")).map(({ text }) => text), ["Gemini: X is"]);
});

test("a session's chat is kept when the page is hidden, as a phone may drop it there", async () => {
    const storage = fakeStorage();
    const { context, document, element, receive } = await loadTab(storage);
    const setVisibility = (state) => {
        document.visibilityState = state;
        for (const listener of document.listeners.visibilitychange) listener();
    };
    const kept = () => JSON.parse(storage.items.get("liveapi-demo-chat")).map(({ text }) => text);
    element("disconnected").hidden = true;
    receive("RESUMPTION", "handle-1");
    receive("TEXT", "X is");
    setVisibility("visible");
    assert.deepEqual(kept(), []);
    setVisibility("hidden");
    assert.equal(kept()[0], "Gemini: X is");
    assert.match(kept()[1], /may be lost/);

    setVisibility("visible");
    receive("TEXT", " 4.");
    receive("END_OF_TURN");
    receive("RESUMPTION", "handle-2");
    assert.deepEqual(kept(), ["Gemini: X is 4."]);

    element("disconnected").hidden = false;
    context.newErrorMessage("The session was closed by the server.");
    setVisibility("hidden"); // As Firefox does when the page is left.
    assert.deepEqual(kept(), ["Gemini: X is 4."]);
});

test("after a reload the chat names the uploads the session used that didn't fit in the tab's storage", async () => {
    const wakeLock = { request: async () => ({ release: async () => {} }) };
    for (const [quota, lost] of [
        [10_000, null],
        [1_000, "avatar image"],
        [200, "avatar image and branded voice"],
    ]) {
        const items = new Map();
        const storage = fakeStorage(items, quota);
        const app = loadWakeLockSession(wakeLock, { sessionStorage: storage });
        app.context.addBrandedVoice("Ann", "v".repeat(500));
        app.context.keepInTab("liveapi-demo-avatar", "an earlier, smaller image");
        app.context.AppState.customAvatar = { image: "a".repeat(2_000), mimeType: "image/png" };
        app.context.keepInTab("liveapi-demo-avatar", JSON.stringify({ avatar: app.context.AppState.customAvatar, note: "" }));
        app.connect();
        app.context.handleReceiveResponse({ type: "RESUMPTION", data: "handle-1" });

        const reloaded = loadSession({ sessionStorage: storage });
        const chat = recordChat(reloaded.element);
        reloaded.element("resumption").checked = true;
        await reloaded.context.restoreSettings();
        const [, note, ...more] = chat.text();
        if (lost) assert.ok(note.startsWith(`A reload doesn't keep your ${lost}: choose again`), note);
        else assert.equal(note, undefined);
        assert.deepEqual(more, []);
        // Not the earlier image either.
        assert.equal(reloaded.context.AppState.customAvatar.image.length, lost ? 0 : 2_000);
    }
});

test("a handle the user cleared stays cleared after a reload", async () => {
    const items = new Map();
    const app = loadSession({ sessionStorage: fakeStorage(items) });
    app.context.document.querySelector = (selector) => app.element(selector.slice(1));
    app.context.initDOMEventListeners();
    app.context.handleReceiveResponse({ type: "RESUMPTION", data: "handle-1" });
    app.element("handle").value = "";
    for (const listener of app.element("handle").listeners.input) listener({ target: app.element("handle") });

    const reloaded = loadSession({ sessionStorage: fakeStorage(items) });
    await reloaded.context.restoreSettings();
    assert.ok(!reloaded.element("handle").value);
});

test("a new handle doesn't turn resumption back on for the next connection", () => {
    const { context, element } = loadSession();
    element("resumption").checked = false; // Unchecked during the session.
    context.handleReceiveResponse({ type: "RESUMPTION", data: "server-handle" });
    assert.equal(element("resumption").checked, false);
    assert.equal(element("handle").value, "server-handle");
});

test("the handle can't be edited during a session that writes its own there", () => {
    for (const resumption of [true, false]) {
        const app = loadWakeLockSession();
        const handle = app.element("handle");
        app.element("resumption").checked = resumption;
        app.api.setResumption = (enabled) => (app.api.enableSessionResumption = enabled);
        app.context.connectBtnClick();
        assert.equal(handle.readOnly, resumption);
        assert.equal(handle.supportingText !== "", resumption);
        reconnect(app); // Ends this session first.
        assert.equal(handle.readOnly, false);
        assert.equal(handle.supportingText, "");
    }
});

test("a pasted handle stays in the field when Connect is cancelled", () => {
    const app = loadSessionWithHandle("pasted-handle");
    Object.assign(app.api, { enableSessionResumption: true, resumptionHandle: "pasted-handle", isSetupComplete: false });
    // connect() clears the last session's handle; this one never got one.
    app.api.latestResumptionHandle = "";
    app.disconnect();
    assert.equal(app.element("handle").value, "pasted-handle");
    assert.deepEqual(app.chat.text(), []);
});

test("a throw before api.resume() during resumption ends the session instead of sticking in connecting", async () => {
    const app = loadSession();
    const { context, element, api, dialogText } = app;
    const chat = [];
    element("text-chat").appendChild = (line) => chat.push([line.className, line.textContent]);
    let resumed = 0;
    let disconnected = 0;
    api.transportMode = "websocket";
    api.latestResumptionHandle = "h1";
    api.resume = async () => resumed++;
    reconnect(app);
    api.disconnect = () => {
        disconnected++;
        api.isSetupComplete = false;
    };
    context.AppState.liveVideoOutputManager.initMediaSource = () => {
        throw new Error("MediaSource failed");
    };

    // 1001 close path (via onReconnectNeeded -> handleSessionResumptionReconnect).
    await context.handleSessionResumptionReconnect();

    assert.equal(resumed, 0);
    assert.equal(disconnected, 1);
    assert.equal(element("connecting").hidden, true);
    assert.equal(element("disconnected").hidden, false);
    assert.equal(element("connectBtn").softDisabled, false);
    assert.equal(element("disconnectBtn").softDisabled, true);
    assert.equal(dialogText(), "Could not resume the session: MediaSource failed");
    assert.ok(
        chat.some(
            ([cls, text]) =>
                cls.includes("chat-error") && text === "Could not resume the session: MediaSource failed"
        ),
        `expected error line in chat, got: ${JSON.stringify(chat)}`
    );

    // GO_AWAY path: calling handleReceiveResponse(GO_AWAY) must also end cleanly without an unhandled rejection.
    api.goAwayAction = () => "resume";
    api.latestResumptionHandle = "h2";
    context.setAppStatus("connected");
    context.handleReceiveResponse({ type: "GO_AWAY", data: "10s" });
    await flush();

    assert.equal(resumed, 0);
    assert.equal(disconnected, 2);
    assert.equal(element("connecting").hidden, true);
    assert.equal(element("disconnected").hidden, false);
});

test("onErrorMessage and onIdleTimeout end the session even if showModal throws", () => {
    for (const [callback, expectedClass] of [
        ["onErrorMessage", "chat-error"],
        ["onIdleTimeout", "chat-system"],
    ]) {
        const app = loadSession();
        const { context, element, api } = app;
        const chat = [];
        element("text-chat").appendChild = (line) => chat.push([line.className, line.textContent]);
        let disconnected = 0;
        reconnect(app);
        api.disconnect = () => {
            disconnected++;
            api.isSetupComplete = false;
        };
        context.setAppStatus("connected");
        element("dialog").show = () => {
            throw new Error("dialog broken");
        };

        assert.throws(() => api[callback]("session ended"), /dialog broken/);
        assert.equal(disconnected, 1, `${callback} should disconnect before showModal`);
        assert.equal(element("disconnected").hidden, false, `${callback} should show disconnected`);
        assert.equal(element("connectBtn").softDisabled, false, `${callback} should re-enable Connect`);
        assert.ok(
            chat.some(([cls, text]) => cls.includes(expectedClass) && text === "session ended"),
            `${callback} should log message in chat before showModal`
        );
    }
});

test("showUsage shows the token counts, and 0 for one the server leaves out", () => {
    const { context, element } = loadSession();
    const usageText = (data) => {
        context.handleReceiveResponse({ type: "USAGE", data });
        return element("usage-tokens").textContent;
    };
    assert.equal(
        usageText({ promptTokenCount: 1200, totalTokenCount: 3450 }),
        `${(1200).toLocaleString()} in / ${(3450).toLocaleString()} total`
    );
    assert.equal(usageText({ prompt_token_count: 10, total_token_count: 25 }), "10 in / 25 total");
    assert.equal(usageText({ totalTokenCount: 5 }), "0 in / 5 total");
});
