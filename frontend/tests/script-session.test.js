// script.js: Connecting, ending and resuming a session, chat text, status and usage.
const test = require("node:test");
const assert = require("node:assert/strict");
const {
    FakeGeminiLiveAPI,
    FakeFrameSource,
    loadApp,
    flush,
    loadSession,
    reconnect,
    loadFunctionCalls,
    plainJson,
    recordDialogs,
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

    AppState.micLevelMeter.onLevel(0.5);
    assert.equal(element("micLevelBar").style.transform, "scaleY(0.500)");

    for (const listener of element("video").listeners.loadedmetadata) listener();
    assert.equal(element("previewPlaceholder").hidden, true);
});

test("connection changes are announced once each; model turns aren't", () => {
    const { context, element } = loadApp({
        LiveVideoOutputManager: class {
            getRecordings = () => [];
            clearRecordedChunks() {}
        },
    });
    const announcer = element("connection-announcer");
    const announced = [];
    Object.defineProperty(announcer, "textContent", {
        set: (text) => {
            announced.push(text);
        },
    });
    for (const status of ["connecting", "connected", "speaking", "connected", "speaking", "connecting", "connected"]) {
        context.setAppStatus(status);
    }
    context.setAppStatus("disconnected");
    context.setAppStatus("disconnected");
    assert.deepEqual(announced, ["Connecting", "Connected", "Connecting", "Connected", "Disconnected"]);
});

test("text typed before the server confirms setup stays in the box", () => {
    const { context, element, api, dialogText } = loadSession();
    const chat = [];
    element("text-chat").appendChild = (line) => chat.push(line.textContent);
    element("text-message").value = "hello";

    context.newUserMessage();
    assert.deepEqual(api.sent, []);
    assert.equal(element("text-message").value, "hello");
    assert.equal(dialogText(), "The session is still connecting. Try sending a message again once it's connected.");
    assert.deepEqual(chat, []);

    api.isSetupComplete = true;
    context.newUserMessage();
    assert.deepEqual(api.sent, [["text", "hello"]]);
    assert.equal(element("text-message").value, "");
    assert.deepEqual(chat, ["You: hello"]);
});

test("text with no session asks the user to connect", () => {
    const { context, element, api, dialogText } = loadSession();
    element("disconnected").hidden = false;
    element("text-message").value = "hello";
    context.newUserMessage();
    assert.deepEqual(api.sent, []);
    assert.equal(dialogText(), "Connect before sending a message.");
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

test("a session's last handle moves from the field into the chat when it ends", () => {
    const app = loadSession();
    const chat = [];
    app.element("text-chat").appendChild = (line) => chat.push(line.textContent);
    app.api.latestResumptionHandle = "server-handle";
    app.element("handle").value = "server-handle"; // RESUMPTION writes it there too.
    reconnect(app);
    assert.equal(app.element("handle").value, "");
    assert.deepEqual(chat, [
        "To resume this conversation later, enter this handle in Advanced Settings: server-handle",
    ]);

    reconnect(app); // Ending again (e.g. a late error) doesn't repeat it.
    assert.equal(chat.length, 1);
});

test("a new handle doesn't turn resumption back on for the next connection", () => {
    const { context, element } = loadSession();
    element("resumption").checked = false; // Unchecked during the session.
    context.handleReceiveResponse({ type: "RESUMPTION", data: "server-handle" });
    assert.equal(element("resumption").checked, false);
    assert.equal(element("handle").value, "server-handle");
});

test("a pasted handle stays in the field when Connect fails or is cancelled", () => {
    const app = loadSession();
    const chat = [];
    app.element("text-chat").appendChild = (line) => chat.push(line.textContent);
    // connect() clears the last session's handle; this one never got one.
    app.api.latestResumptionHandle = "";
    app.element("handle").value = "pasted-handle";
    reconnect(app);
    assert.equal(app.element("handle").value, "pasted-handle");
    assert.deepEqual(chat, []);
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

test("showUsage formats finite counts and ignores malformed usage payloads", () => {
    const { context, element } = loadSession();
    const usageText = () => element("usage-tokens").textContent;

    context.handleReceiveResponse({ type: "USAGE", data: { promptTokenCount: 1200, totalTokenCount: 3450 } });
    assert.equal(usageText(), `${(1200).toLocaleString()} in / ${(3450).toLocaleString()} total`);

    context.handleReceiveResponse({ type: "USAGE", data: { prompt_token_count: 10, total_token_count: 25 } });
    assert.equal(usageText(), "10 in / 25 total");

    for (const bad of [null, undefined, "bad", 42, [1, 2]]) {
        assert.doesNotThrow(() => context.handleReceiveResponse({ type: "USAGE", data: bad }));
        assert.equal(usageText(), "10 in / 25 total");
    }

    assert.doesNotThrow(() =>
        context.handleReceiveResponse({
            type: "USAGE",
            data: { promptTokenCount: { toLocaleString: 123 }, totalTokenCount: 5 },
        })
    );
    assert.equal(usageText(), "0 in / 5 total");

    assert.doesNotThrow(() =>
        context.handleReceiveResponse({
            type: "USAGE",
            data: { promptTokenCount: Number.NaN, totalTokenCount: Number.POSITIVE_INFINITY },
        })
    );
    assert.equal(usageText(), "0 in / 0 total");

    assert.doesNotThrow(() =>
        context.handleReceiveResponse({
            type: "USAGE",
            data: { promptTokenCount: "100", totalTokenCount: null },
        })
    );
    assert.equal(usageText(), "0 in / 0 total");
});

test("resumption, simulator, screen, and recording start errors handle null and empty-message rejections", async () => {
    // handleSessionResumptionReconnect: empty-message DOMException and null throw before api.resume().
    for (const [thrown, expected] of [
        [{ name: "InvalidStateError", message: "" }, "Could not resume the session: InvalidStateError"],
        [null, "Could not resume the session: unknown error"],
    ]) {
        const app = loadSession();
        const { context, api, dialogText } = app;
        api.transportMode = "websocket";
        api.latestResumptionHandle = "h1";
        api.resume = async () => {
            throw new Error("should not reach resume");
        };
        reconnect(app);
        context.AppState.liveVideoOutputManager.initMediaSource = () => {
            throw thrown;
        };
        await context.handleSessionResumptionReconnect();
        assert.equal(dialogText(), expected);
    }

    // simulateFunctionResponse: empty-message DOMException, blank/plain objects, null/undefined, and throwing toString.
    for (const [reason, expected] of [
        [{ name: "AbortError", message: "  " }, "AbortError"],
        [{ name: "  ", message: "  " }, "unknown error"],
        [{}, "unknown error"],
        [null, "unknown error"],
        [undefined, "unknown error"],
        [Object.create(null), "unknown error"],
        [{ toString() { throw new Error("nope"); } }, "unknown error"],
        [{ toString() { return "  custom failure  "; } }, "custom failure"],
        ["", "unknown error"],
        ["   ", "unknown error"],
    ]) {
        const { context, api, posts, chat } = loadFunctionCalls();
        const done = context.handleFunctionCallRequest([{ id: "c1", name: "failEdge", args: {} }]);
        posts[0].reject(reason);
        await done;
        assert.deepEqual(plainJson(api.sent), [
            {
                toolResponse: {
                    functionResponses: [{ id: "c1", name: "failEdge", response: { error: expected } }],
                },
            },
        ]);
        assert.ok(chat.includes(`Function failEdge failed: ${expected}`));
    }

    // startScreenCapture & handleRecordClick: null rejections don't crash on .name check.
    const { context } = loadApp({
        navigator: {
            mediaDevices: {
                getUserMedia: async () => {
                    throw null;
                },
            },
        },
        LiveScreenManager: class extends FakeFrameSource {
            async startCapture() {
                throw null;
            }
        },
    });
    const dialogs = recordDialogs(context);
    context.AppState.liveScreenManager = new context.LiveScreenManager();
    await context.startScreenCapture();
    assert.deepEqual(dialogs.splice(0), ["Could not share the screen: unknown error"]);

    context.openModal();
    context.AppUI.getElement("newVoiceName").value = "Kai";
    await context.handleRecordClick();
    assert.deepEqual(dialogs.splice(0), ["Could not start recording: unknown error"]);
});
