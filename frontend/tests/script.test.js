const test = require("node:test");
const assert = require("node:assert/strict");
const { loadScript } = require("./load-script");

// script.js uses these live-media-manager.js helpers as they are.
const mediaHelpers = (({ parseIntervalMs, stopStreamTracks, AUDIO_INTERVAL_MS, VIDEO_INTERVAL_MS }) => ({
    parseIntervalMs,
    stopStreamTracks,
    AUDIO_INTERVAL_MS,
    VIDEO_INTERVAL_MS,
}))(
    loadScript("live-media-manager.js", [
        "parseIntervalMs",
        "stopStreamTracks",
        "AUDIO_INTERVAL_MS",
        "VIDEO_INTERVAL_MS",
    ])
);

// Stand-ins for the classes gemini-live-api.js and live-media-manager.js
// define; they record what script.js does with them.
class FakeGeminiLiveAPI {
    constructor(...args) {
        this.args = args;
        this.webRtcManager = null;
        this.sent = [];
    }
    sendAudioMessage(data) {
        this.sent.push(["audio", data]);
        return Boolean(this.isSetupComplete);
    }
    sendImageMessage(data) {
        this.sent.push(["image", data]);
    }
    // Like the real class, input is only sent once the server confirmed setup.
    sendTextMessage(text) {
        if (!this.isSetupComplete) return false;
        this.sent.push(["text", text]);
        return true;
    }
    sendVoiceActivityMessage(start) {
        if (!this.isSetupComplete) return false;
        this.sent.push(["activity", start]);
        return true;
    }
    sendAudioStreamEnd() {
        if (!this.isSetupComplete) return false;
        this.sent.push(["audio_stream_end"]);
        return true;
    }
    noteActivity() {}
}
class FakeManager {}
class FakeMicLevelMeter {
    constructor(onLevel) {
        this.onLevel = onLevel;
    }
}
class FakeFrameSource {
    constructor(previewVideoElement, previewCanvasElement) {
        this.previewVideoElement = previewVideoElement;
        this.previewCanvasElement = previewCanvasElement;
        this.sendingFrames = false;
    }

    startSendingFrames() {
        if (this.stream) this.sendingFrames = true; // Like the real one: a no-op until started.
    }
}

function fakeElement(id) {
    return {
        id,
        hidden: false,
        style: {},
        classList: {
            names: new Set(),
            add(name) {
                this.names.add(name);
            },
            remove(name) {
                this.names.delete(name);
            },
            contains(name) {
                return this.names.has(name);
            },
        },
        dataset: {},
        listeners: {},
        addEventListener(type, listener) {
            (this.listeners[type] ||= []).push(listener);
        },
        attributes: {},
        setAttribute(name, value) {
            this.attributes[name] = value;
        },
        replaceChildren() {},
        appendChild() {},
        focus() {},
        querySelector: () => null,
    };
}

/** A localStorage stand-in; `items` survives a reload of the app. */
function fakeStorage(items = new Map()) {
    return {
        items,
        getItem: (key) => items.get(key) ?? null,
        setItem: (key, value) => items.set(key, String(value)),
    };
}

/** `radios` are what the page's responseModality radio query returns. */
function loadApp(globals = {}, { radios = [] } = {}) {
    const elements = new Map();
    const getElementById = (id) => {
        if (!elements.has(id)) {
            const element = fakeElement(id);
            element.focus = () => {
                document.activeElement = element;
            };
            elements.set(id, element);
        }
        return elements.get(id);
    };
    const document = {
        getElementById,
        addEventListener() {},
        querySelector: () => null,
        querySelectorAll: () => radios,
        createElement: () => fakeElement(""),
        createTextNode: () => ({}),
        cookie: "",
        /** @type {object | null} */
        activeElement: null,
    };
    const exportNames = [
        "AppState",
        "handleReceiveResponse",
        "appendTranscript",
        "setMaterialSelect",
        "bufferToWave",
        "toVoiceSample",
        "addBrandedVoice",
        "selectBrandedVoice",
        "BrandedVoices",
        "handleRecordClick",
        "stopRecording",
        "openModal",
        "closeModal",
        "loadSavedSettings",
        "restoreSettings",
        "offersValue",
        "handleEnvironmentChange",
        "handleModelChange",
        "newSystemMessage",
        "newUserMessage",
        "startAudioInput",
        "turnBtnClick",
        "micOffBtnClick",
        "handleFunctionCallRequest",
        "startConnectionTimer",
        "stopConnectionTimer",
        "handleSessionResumptionReconnect",
        "initApplicationManagers",
        "addElementListener",
        "initDOMEventListeners",
        "setMetricsOpen",
        "initMetricsDisclosure",
        "announceConnectionStatus",
        "showIntervalUsed",
        "startCameraCapture",
        "startScreenCapture",
        "setAppStatus",
        "connectBtnClick",
        "handleAudioFileInputChange",
        "handleAvatarFileInputChange",
        "handleFcFileInputChange",
        "useSampleAvatar",
        "useStockAvatar",
        "removeFunctionDeclarations",
        "AppUI",
        "ChatState",
        "LatencyState",
        "toggleSchedulingDisable",
        "endSession",
        "refreshDeviceLists",
        "abortPendingFunctionCalls",
        "cancelFunctionCalls",
        "simulateFunctionResponse",
        "getResponseModalityRadios",
        "getSelectedResponseModality",
        "getOfflineAudioContextConstructor",
        "isInsecureContext",
        "recorderMimeType",
        "toggleAvatarMode",
        "formatMinutes",
        "formatMegabytes",
        "formatKilobytes",
        "blobToBase64",
        "setAvatarImage",
        "activeFunctionCalls",
        "pendingFunctionCalls",
        "isWebRtcTransport",
        "webRtcManagerIfActive",
        "sendFramesIfWebSocket",
        "endAudioStream",
        "globalThis",
    ];
    const context = loadScript("script.js", exportNames, {
        window: { location: { protocol: "http:", host: "localhost:1234" }, addEventListener() {} },
        document,
        localStorage: fakeStorage(),
        customElements: { whenDefined: () => Promise.resolve() },
        GeminiLiveAPI: FakeGeminiLiveAPI,
        LiveAudioOutputManager: FakeManager,
        LiveVideoOutputManager: FakeManager,
        LiveAudioInputManager: FakeManager,
        MicLevelMeter: FakeMicLevelMeter,
        LiveVideoManager: class extends FakeFrameSource {},
        LiveScreenManager: class extends FakeFrameSource {},
        ...mediaHelpers,
        ...globals,
    });
    return { context, element: getElementById, document };
}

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

test("bufferToWave writes a 16-bit PCM WAV, clamping samples", async () => {
    const { context } = loadApp();
    const samples = Float32Array.from([0, 1, -1, 2]);
    const blob = context.bufferToWave({
        numberOfChannels: 1,
        length: samples.length,
        sampleRate: 24000,
        getChannelData: () => samples,
    });
    assert.equal(blob.type, "audio/wav");
    const view = new DataView(await blob.arrayBuffer());
    const tag = (offset) => String.fromCharCode(...new Uint8Array(view.buffer, offset, 4));
    assert.equal(view.byteLength, 44 + 2 * samples.length);
    assert.equal(tag(0), "RIFF");
    assert.equal(view.getUint32(4, true), view.byteLength - 8);
    assert.equal(tag(8), "WAVE");
    assert.equal(tag(12), "fmt ");
    assert.equal(view.getUint16(20, true), 1); // PCM
    assert.equal(view.getUint16(22, true), 1); // Channels
    assert.equal(view.getUint32(24, true), 24000);
    assert.equal(view.getUint32(28, true), 48000); // Bytes per second
    assert.equal(view.getUint16(34, true), 16); // Bits per sample
    assert.equal(tag(36), "data");
    assert.equal(view.getUint32(40, true), 2 * samples.length);
    const pcm = [0, 1, 2, 3].map((i) => view.getInt16(44 + 2 * i, true));
    assert.deepEqual(pcm, [0, 32767, -32768, 32767]);
});

/**
 * A getUserMedia that answers when the test says, and a MediaRecorder that
 * records what happens to it; for the branded-voice recording dialog.
 * `timers` holds the callbacks script.js scheduled.
 */
function fakeRecordingDevices({ deferStop = false } = {}) {
    const prompts = [];
    const recorders = [];
    const timers = [];
    const getUserMedia = () =>
        new Promise((resolve, reject) => {
            const track = { stopped: false, stop() { this.stopped = true; } };
            const stream = { track, getTracks: () => [track] };
            prompts.push({
                track,
                grant: () => resolve(stream),
                deny: (err = Object.assign(new Error("Permission denied"), { name: "NotAllowedError" })) =>
                    reject(err),
            });
        });
    class FakeMediaRecorder {
        constructor(stream) {
            this.stream = stream;
            this.state = "inactive";
            recorders.push(this);
        }
        start() {
            this.state = "recording";
        }
        stop() {
            this.state = "inactive";
            if (!deferStop) queueMicrotask(() => this.onstop());
        }
        finishStop() {
            return this.onstop();
        }
    }
    return {
        prompts,
        recorders,
        timers,
        globals: {
            navigator: { mediaDevices: { getUserMedia } },
            MediaRecorder: FakeMediaRecorder,
            setTimeout: (callback, ms) => timers.push({ callback, ms }) - 1,
            clearTimeout: (id) => {
                if (timers[id]) timers[id].cleared = true;
            },
        },
    };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test("a double-click on Record leaves one recording, and closing the dialog frees the mic", async () => {
    const devices = fakeRecordingDevices();
    const { context, element } = loadApp(devices.globals);
    context.openModal();
    element("newVoiceName").value = "Kai";

    const clicks = [context.handleRecordClick(), context.handleRecordClick()];
    for (const prompt of devices.prompts) prompt.grant();
    await Promise.all(clicks);
    const recording = devices.recorders.filter((r) => r.state === "recording");
    assert.equal(recording.length, 1);
    assert.equal(context.AppState.mediaRecorder, recording[0]);

    context.closeModal();
    await flush();
    assert.ok(devices.prompts.length > 0);
    for (const prompt of devices.prompts) assert.equal(prompt.track.stopped, true);
    assert.equal(context.AppState.isRecording, false);
});

test("a mic granted after the recording dialog closed is released, not recorded", async () => {
    const devices = fakeRecordingDevices();
    const { context, element } = loadApp(devices.globals);
    context.openModal();
    element("newVoiceName").value = "Kai";

    const click = context.handleRecordClick();
    context.closeModal(); // While the permission prompt is open.
    devices.prompts[0].grant();
    await click;
    assert.equal(devices.prompts[0].track.stopped, true);
    assert.equal(devices.recorders.length, 0);
    assert.equal(context.AppState.isRecording, false);
});

test("the branded-voice dialog takes focus, makes the page inert, and gives focus back on Escape", () => {
    const { context, element, document } = loadApp();
    context.initDOMEventListeners();
    const modal = element("brandedVoiceModal");
    const opener = element("createVoiceBtn");
    opener.focus();
    const recordButtonParts = [];
    element("recordButton").appendChild = (child) => recordButtonParts.push(child);

    context.openModal();
    assert.equal(modal.style.display, "flex");
    assert.equal(document.activeElement, element("newVoiceName"));
    assert.equal(element("appHeader").inert, true);
    assert.equal(element("appContainer").inert, true);
    // The icon's ligature text ("mic") isn't part of the button's name.
    assert.equal(recordButtonParts[0].textContent, "mic");
    assert.equal(recordButtonParts[0].attributes["aria-hidden"], "true");

    // Reopened after a failed recording: focus still goes back to the opener.
    context.openModal();
    const press = (key) => {
        const event = { key, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
        for (const listener of modal.listeners.keydown) listener(event);
        return event;
    };
    assert.equal(press("Enter").defaultPrevented, false);
    assert.equal(modal.style.display, "flex");
    assert.equal(press("Escape").defaultPrevented, true);
    assert.equal(modal.style.display, "none");
    assert.equal(element("appHeader").inert, false);
    assert.equal(element("appContainer").inert, false);
    assert.equal(document.activeElement, opener);

    // Closing it again (a finished recording after Escape) leaves focus alone.
    element("text-message").focus();
    context.closeModal();
    assert.equal(document.activeElement, element("text-message"));
});

test("a drag between the voice name and the backdrop doesn't close the dialog or stop the recording", async () => {
    const devices = fakeRecordingDevices();
    const { context, element } = loadApp(devices.globals);
    context.initDOMEventListeners();
    const modal = element("brandedVoiceModal");
    const name = element("newVoiceName");
    const fire = (type, target) => {
        for (const listener of modal.listeners[type] || []) listener({ target });
    };
    // Chrome sends the click of a drag to the common ancestor, the backdrop.
    const gesture = (pressOn, releaseOn, clickOn = modal) => {
        fire("pointerdown", pressOn);
        fire("pointerup", releaseOn);
        fire("click", clickOn);
    };

    context.openModal();
    name.value = "Kai";
    const click = context.handleRecordClick();
    devices.prompts[0].grant();
    await click;

    gesture(name, modal);
    gesture(modal, name);
    gesture(name, name, name);
    assert.equal(modal.style.display, "flex");
    assert.equal(devices.recorders[0].state, "recording");

    // A plain click on the backdrop still closes it.
    gesture(modal, modal);
    assert.equal(modal.style.display, "none");
    assert.equal(context.AppState.isRecording, false);
});

test("disabling a Material select also sets aria-disabled, so axe treats it as inactive", () => {
    const { context, element } = loadApp();
    const scheduling = element("fcScheduling");
    element("toolBehavior").value = "BLOCKING";
    context.toggleSchedulingDisable();
    assert.equal(scheduling.disabled, true);
    assert.equal(scheduling.attributes["aria-disabled"], "true");
    element("toolBehavior").value = "NON_BLOCKING";
    context.toggleSchedulingDisable();
    assert.equal(scheduling.disabled, false);
    assert.equal(scheduling.attributes["aria-disabled"], "false");

    context.AppUI.setSelectDisabled("s2stTargetLanguage", false);
    assert.equal(element("s2stTargetLanguage").attributes["aria-disabled"], "false");
    context.AppUI.setSelectDisabled("missing", true); // No element: no throw.
});

test("the metrics icon toggles its panel from the keyboard and closes on Escape or focus leaving", () => {
    const { context, element, document } = loadApp();
    const icon = element("metrics-icon");
    const panel = element("metrics-panel");
    const container = fakeElement("metrics-container");
    container.contains = (node) => node === container || node === icon || node === panel;
    icon.parentElement = container;
    context.initDOMEventListeners();
    const fire = (target, type, props = {}) => {
        const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...props };
        for (const listener of target.listeners[type] || []) listener(event);
        return event;
    };
    const isOpen = () => panel.classList.contains("open");
    assert.equal(isOpen(), false);

    assert.equal(fire(icon, "keydown", { key: "Enter" }).defaultPrevented, true);
    assert.equal(isOpen(), true);
    assert.equal(icon.attributes["aria-expanded"], "true");
    // Space toggles too, without scrolling the page.
    assert.equal(fire(icon, "keydown", { key: " " }).defaultPrevented, true);
    assert.equal(isOpen(), false);
    assert.equal(icon.attributes["aria-expanded"], "false");
    assert.equal(fire(icon, "keydown", { key: "Tab" }).defaultPrevented, false);
    assert.equal(isOpen(), false);

    fire(icon, "click");
    assert.equal(isOpen(), true);
    // Escape from inside the panel closes it and puts focus back on the icon.
    document.activeElement = panel;
    assert.equal(fire(container, "keydown", { key: "Escape" }).defaultPrevented, true);
    assert.equal(isOpen(), false);
    assert.equal(document.activeElement, icon);
    // With the panel closed, Escape is left to others.
    assert.equal(fire(container, "keydown", { key: "Escape" }).defaultPrevented, false);

    fire(icon, "click");
    fire(container, "focusout", { relatedTarget: panel }); // Selecting the session ID.
    assert.equal(isOpen(), true);
    fire(container, "focusout", { relatedTarget: element("text-message") });
    assert.equal(isOpen(), false);
    fire(icon, "click");
    fire(container, "focusout", { relatedTarget: null }); // A click on the page background.
    assert.equal(isOpen(), false);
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

const SETTINGS_KEY = "liveapi-demo-settings";

/** Loads the app with the page's transport and environment selects and restores `storage`. */
async function loadWithSettings(storage) {
    const app = loadApp({ localStorage: storage });
    const select = (id, value, values) =>
        Object.assign(app.element(id), { value, options: values.map((v) => ({ value: v })) });
    select("transportMode", "webrtc", ["webrtc", "websocket"]);
    select("envApiHost", "autopush", ["autopush", "prod", "prod-us-rep"]);
    app.element("liveApiModel").value = "gemini-3.1-flash-live-preview-04-2026";
    await app.context.restoreSettings();
    return app;
}

test("leaving a WebSocket-only environment returns to the default or restored transport", async () => {
    const storage = fakeStorage();
    const { context, element } = await loadWithSettings(storage);
    const switchTo = (env) => {
        element("envApiHost").value = env;
        context.handleEnvironmentChange();
        return element("transportMode").value;
    };
    // WebRTC is the default; the user never picked it, so no change event fired.
    assert.equal(switchTo("prod"), "websocket");
    assert.equal(switchTo("autopush"), "webrtc");

    // The choice also survives a reload while a WebSocket-only environment is selected.
    switchTo("prod");
    const saved = JSON.parse(storage.getItem(SETTINGS_KEY));
    assert.equal(saved.transportMode, "websocket");
    assert.equal(saved.preferredTransport, "webrtc");
    const reloaded = await loadWithSettings(fakeStorage(storage.items));
    assert.equal(reloaded.element("envApiHost").value, "prod");
    assert.equal(reloaded.element("transportMode").value, "websocket");
    reloaded.element("envApiHost").value = "prod-us-rep";
    reloaded.context.handleEnvironmentChange();
    assert.equal(reloaded.element("transportMode").value, "webrtc");
});

test("handleModelChange syncs transportMode to websocket when switching prod-us-rep to prod", async () => {
    const storage = fakeStorage(
        new Map([[SETTINGS_KEY, JSON.stringify({ envApiHost: "prod-us-rep", transportMode: "webrtc" })]])
    );
    const { context, element } = await loadWithSettings(storage);
    element("location").value = "europe-west4";
    element("liveApiModel").value = "gemini-3.5-live-early-exp";
    context.handleModelChange();

    assert.equal(element("location").value, "us-central1");
    assert.equal(element("envApiHost").value, "prod");
    assert.equal(element("transportMode").value, "websocket");
    const saved = JSON.parse(storage.getItem(SETTINGS_KEY));
    assert.equal(saved.envApiHost, "prod");
    assert.equal(saved.transportMode, "websocket");
    assert.equal(saved.preferredTransport, "webrtc");

    // Switching back to prod-us-rep (even after a reload) restores webrtc.
    const reloaded = await loadWithSettings(fakeStorage(storage.items));
    assert.equal(reloaded.element("envApiHost").value, "prod");
    assert.equal(reloaded.element("transportMode").value, "websocket");
    reloaded.element("envApiHost").value = "prod-us-rep";
    reloaded.context.handleEnvironmentChange();
    assert.equal(reloaded.element("transportMode").value, "webrtc");

    // Works before restoreSettings populates preferredTransport too.
    const fresh = loadApp({ localStorage: fakeStorage() });
    fresh.element("envApiHost").value = "prod-us-rep";
    fresh.element("transportMode").value = "webrtc";
    fresh.element("liveApiModel").value = "gemini-3.5-live-early-exp";
    fresh.context.handleModelChange();
    assert.equal(fresh.element("envApiHost").value, "prod");
    assert.equal(fresh.element("transportMode").value, "websocket");
    assert.equal(fresh.context.AppState.preferredTransport, "webrtc");
});

test("restoreSettings reconciles a saved WebSocket-only environment with webrtc transport", async () => {
    const storage = fakeStorage(
        new Map([[SETTINGS_KEY, JSON.stringify({ envApiHost: "prod", transportMode: "webrtc" })]])
    );
    const { context, element } = await loadWithSettings(storage);

    assert.equal(element("envApiHost").value, "prod");
    assert.equal(element("transportMode").value, "websocket");
    const saved = JSON.parse(storage.getItem(SETTINGS_KEY));
    assert.equal(saved.transportMode, "websocket");
    assert.equal(saved.preferredTransport, "webrtc");

    element("envApiHost").value = "prod-us-rep";
    context.handleEnvironmentChange();
    assert.equal(element("transportMode").value, "webrtc");
});

test("an unknown saved response type keeps the page's default selected", async () => {
    const radios = ["VIDEO", "AUDIO", "TEXT"].map((value) => ({
        ...fakeElement(`${value}-radio`),
        value,
        checked: value === "VIDEO",
    }));
    const storage = fakeStorage(new Map([[SETTINGS_KEY, JSON.stringify({ responseModality: "IMAGE" })]]));
    const { context } = loadApp({ localStorage: storage }, { radios });
    await context.restoreSettings();
    assert.deepEqual(
        radios.map((radio) => radio.checked),
        [true, false, false]
    );
    assert.equal(JSON.parse(storage.getItem(SETTINGS_KEY)).responseModality, "VIDEO");

    // A response type the page offers is still restored.
    storage.setItem(SETTINGS_KEY, JSON.stringify({ responseModality: "TEXT" }));
    await loadApp({ localStorage: storage }, { radios }).context.restoreSettings();
    assert.deepEqual(
        radios.map((radio) => radio.checked),
        [false, false, true]
    );
});

test("a malformed old settings cookie is skipped and deleted; restore goes on", async () => {
    const storage = fakeStorage();
    const app = loadApp({ localStorage: storage });
    const writes = [];
    Object.defineProperty(app.document, "cookie", {
        get: () => "CookieJar_systemInstructions=%E0%A4%A; CookieJar_location=us-east5",
        set: (value) => {
            writes.push(value);
        },
    });
    app.element("location").value = "us-central1";
    app.element("systemInstructions").value = "Page default";
    await app.context.restoreSettings();

    assert.deepEqual(
        writes.map((cookie) => cookie.split("=")[0]),
        ["CookieJar_systemInstructions", "CookieJar_location"]
    );
    assert.ok(writes.every((cookie) => cookie.includes("expires=Thu, 01 Jan 1970")));
    assert.equal(app.element("systemInstructions").value, "Page default");
    assert.equal(app.element("location").value, "us-east5");
    // Change listeners are attached, so later edits are saved.
    app.element("systemInstructions").value = "Edited";
    for (const listener of app.element("systemInstructions").listeners.input) listener();
    assert.equal(JSON.parse(storage.getItem(SETTINGS_KEY)).systemInstructions, "Edited");
});

test("loadSavedSettings ignores non-object localStorage JSON and preserves cookie migration", async () => {
    for (const raw of ["123", '"abc"', "true", "[1,2]", "null", "false", "0", '""']) {
        const storage = fakeStorage(new Map([[SETTINGS_KEY, raw]]));
        const app = loadApp({ localStorage: storage });
        const saved = app.context.loadSavedSettings();
        assert.equal(typeof saved, "object", `raw=${raw} should yield an object`);
        assert.notEqual(saved, null, `raw=${raw} should not yield null`);
        assert.equal(Array.isArray(saved), false, `raw=${raw} should not yield an array`);
        assert.deepEqual(JSON.parse(JSON.stringify(saved)), {});

        const writes = [];
        Object.defineProperty(app.document, "cookie", {
            get: () => "CookieJar_location=europe-west1; CookieJar_systemInstructions=Be%20brief",
            set: (value) => {
                writes.push(value);
            },
        });
        Object.assign(app.element("location"), {
            value: "us-central1",
            options: [{ value: "us-central1" }, { value: "europe-west1" }],
        });
        app.element("systemInstructions").value = "Page default";

        await app.context.restoreSettings();
        assert.equal(app.element("location").value, "europe-west1", `raw=${raw} dropped CookieJar_location`);
        assert.equal(
            app.element("systemInstructions").value,
            "Be brief",
            `raw=${raw} dropped CookieJar_systemInstructions`
        );
        assert.deepEqual(
            writes.map((cookie) => cookie.split("=")[0]),
            ["CookieJar_systemInstructions", "CookieJar_location"]
        );
        const persisted = JSON.parse(storage.getItem(SETTINGS_KEY));
        assert.equal(persisted.location, "europe-west1");
        assert.equal(persisted.systemInstructions, "Be brief");
    }

    // A valid saved object still takes precedence over legacy cookies.
    const validStorage = fakeStorage(
        new Map([[SETTINGS_KEY, JSON.stringify({ location: "us-west1", enableAvatarMode: false })]])
    );
    const validApp = loadApp({ localStorage: validStorage });
    validApp.document.cookie = "CookieJar_location=europe-west1; CookieJar_systemInstructions=From%20cookie";
    const merged = validApp.context.loadSavedSettings();
    assert.deepEqual(JSON.parse(JSON.stringify(merged)), {
        location: "us-west1",
        enableAvatarMode: false,
        systemInstructions: "From cookie",
    });
});

test("loadSavedSettings and restoreSettings survive throwing or non-string document.cookie", async () => {
    const securityError = () => Object.assign(new Error("The document is sandboxed."), { name: "SecurityError" });

    // 1. document.cookie getter throws SecurityError; localStorage values and listeners still restore.
    const storage = fakeStorage(
        new Map([
            [
                SETTINGS_KEY,
                JSON.stringify({
                    envApiHost: "prod",
                    transportMode: "webrtc",
                    systemInstructions: "Saved instructions",
                }),
            ],
        ])
    );
    const getThrowApp = loadApp({ localStorage: storage });
    Object.defineProperty(getThrowApp.document, "cookie", {
        get() {
            throw securityError();
        },
        set() {
            throw securityError();
        },
    });
    Object.assign(getThrowApp.element("envApiHost"), {
        value: "prod-us-rep",
        options: [{ value: "prod-us-rep" }, { value: "prod" }],
    });
    Object.assign(getThrowApp.element("transportMode"), {
        value: "webrtc",
        options: [{ value: "webrtc" }, { value: "websocket" }],
    });
    getThrowApp.element("systemInstructions").value = "Page default";

    const fromStorage = getThrowApp.context.loadSavedSettings();
    assert.deepEqual(JSON.parse(JSON.stringify(fromStorage)), {
        envApiHost: "prod",
        transportMode: "webrtc",
        systemInstructions: "Saved instructions",
    });

    await getThrowApp.context.restoreSettings();
    assert.equal(getThrowApp.element("systemInstructions").value, "Saved instructions");
    assert.equal(getThrowApp.element("transportMode").value, "websocket");
    assert.equal(getThrowApp.context.AppState.preferredTransport, "webrtc");
    // Listeners were still attached, so later edits persist.
    getThrowApp.element("systemInstructions").value = "Edited after restore";
    for (const listener of getThrowApp.element("systemInstructions").listeners.input) listener();
    assert.equal(JSON.parse(storage.getItem(SETTINGS_KEY)).systemInstructions, "Edited after restore");

    // 2. Both localStorage and document.cookie throw SecurityError (sandboxed iframe without allow-same-origin).
    const blockedStorage = {
        getItem() {
            throw securityError();
        },
        setItem() {
            throw securityError();
        },
    };
    const sandboxApp = loadApp({ localStorage: blockedStorage });
    Object.defineProperty(sandboxApp.document, "cookie", {
        get() {
            throw securityError();
        },
    });
    sandboxApp.element("systemInstructions").value = "Default instructions";
    assert.deepEqual(JSON.parse(JSON.stringify(sandboxApp.context.loadSavedSettings())), {});
    await sandboxApp.context.restoreSettings();
    assert.equal(sandboxApp.element("systemInstructions").value, "Default instructions");
    assert.ok(sandboxApp.element("systemInstructions").listeners.input.length > 0);

    // 3. document.cookie getter succeeds with both legacy cookies, setter throws SecurityError.
    const setThrowStorage = fakeStorage();
    const setThrowApp = loadApp({ localStorage: setThrowStorage });
    Object.defineProperty(setThrowApp.document, "cookie", {
        get: () => "CookieJar_systemInstructions=Legacy%20sys; CookieJar_location=europe-west1",
        set() {
            throw securityError();
        },
    });
    Object.assign(setThrowApp.element("location"), {
        value: "us-central1",
        options: [{ value: "us-central1" }, { value: "europe-west1" }],
    });
    setThrowApp.element("systemInstructions").value = "Page default";

    await setThrowApp.context.restoreSettings();
    assert.equal(setThrowApp.element("systemInstructions").value, "Legacy sys");
    assert.equal(setThrowApp.element("location").value, "europe-west1");
    const persisted = JSON.parse(setThrowStorage.getItem(SETTINGS_KEY));
    assert.equal(persisted.systemInstructions, "Legacy sys");
    assert.equal(persisted.location, "europe-west1");

    // 4. Non-string document.cookie (e.g. undefined in partial DOM) returns localStorage values cleanly.
    const partialStorage = fakeStorage(new Map([[SETTINGS_KEY, JSON.stringify({ location: "us-west1" })]]));
    const partialApp = loadApp({ localStorage: partialStorage });
    partialApp.document.cookie = undefined;
    assert.deepEqual(JSON.parse(JSON.stringify(partialApp.context.loadSavedSettings())), {
        location: "us-west1",
    });
});

/** The "Start speaking" / text input path, with a microphone that starts when the test says. */
function loadSession(globals = {}) {
    const mic = { starts: [], fails: [] };
    const app = loadApp({
        navigator: {},
        performance,
        clearInterval, // Disconnect stops the connection timer.
        ...globals,
        requestAnimationFrame: () => 0, // Device lists refresh once the mic starts.
        LiveAudioInputManager: class {
            updateAudioInterval() {
                return new Promise((resolve, reject) => {
                    mic.starts.push(resolve);
                    mic.fails.push(reject);
                });
            }
            disconnectMicrophone() {
                mic.stops = (mic.stops || 0) + 1;
            }
            recordChunk() {}
        },
        MicLevelMeter: class {
            start() {}
            stop() {}
        },
    });
    const api = app.context.AppState.geminiLiveApi;
    api.transportMode = "websocket";
    app.element("disconnected").hidden = true; // A session is starting or running.
    return { ...app, api, mic, dialogText: () => app.element("dialogMessage").textContent };
}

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

/** A session whose clock the test sets, and a way to deliver server events at a time. */
function loadLatencySession() {
    const clock = { now: 0 };
    const session = loadSession({ performance: { now: () => clock.now } });
    session.api.isSetupComplete = true;
    const at = (ms, type, data = "", extra = {}) => {
        clock.now = ms;
        session.context.handleReceiveResponse({ type, data, ...extra });
    };
    return { ...session, clock, at, latency: () => session.element("response-latency").textContent };
}

test("response latency counts from the server's end of speech; transcripts around it don't move it", () => {
    const { at, latency } = loadLatencySession();
    // As the real endpoint sends them: the transcript just before ACTIVITY_END.
    at(0, "VOICE_ACTIVITY", "ACTIVITY_START");
    at(1000, "INPUT_TRANSCRIPTION", "How much wood");
    at(1010, "VOICE_ACTIVITY", "ACTIVITY_END");
    at(1300, "INPUT_TRANSCRIPTION", " would a woodchuck chuck?"); // A trailing transcript.
    at(1560, "TEXT", "A lot.");
    assert.equal(latency(), "550 ms after end of speech");
});

test("speech that starts again before the model answers moves the end of the turn", () => {
    const { context, element, at, clock, latency } = loadLatencySession();
    at(0, "VOICE_ACTIVITY", "ACTIVITY_START");
    at(1000, "VOICE_ACTIVITY", "ACTIVITY_END");
    at(1500, "VOICE_ACTIVITY", "ACTIVITY_START"); // A pause, not the end.
    at(1600, "INPUT_TRANSCRIPTION", "and then");
    at(3000, "VOICE_ACTIVITY", "ACTIVITY_END");
    at(3400, "TEXT", "So?");
    assert.equal(latency(), "400 ms after end of speech");

    // A typed message the model never answered doesn't count for the speech after it.
    at(4000, "END_OF_TURN");
    clock.now = 4500;
    element("text-message").value = "hello?";
    context.newUserMessage();
    at(5000, "VOICE_ACTIVITY", "ACTIVITY_START");
    at(6000, "VOICE_ACTIVITY", "ACTIVITY_END");
    at(6250, "TEXT", "ok");
    assert.equal(latency(), "250 ms after end of speech");
});

test("with Start speaking, latency counts from Done speaking, not the server's echoed end of speech", async () => {
    const { context, element, at, clock, latency } = loadLatencySession();
    element("micBtn").hidden = false; // The mic is already on.
    await context.turnBtnClick();
    at(100, "VOICE_ACTIVITY", "ACTIVITY_START");
    clock.now = 2000;
    await context.turnBtnClick(); // Done speaking.
    at(2150, "INPUT_TRANSCRIPTION", "hello");
    at(2200, "VOICE_ACTIVITY", "ACTIVITY_END");
    at(2600, "TEXT", "Hi.");
    assert.equal(latency(), "600 ms after Done speaking");
});

test("without voice activity frames, latency counts from the last input transcript", () => {
    const { at, latency } = loadLatencySession();
    at(1000, "INPUT_TRANSCRIPTION", "hello");
    at(1200, "INPUT_TRANSCRIPTION", " there");
    at(1500, "TEXT", "Hi.");
    assert.equal(latency(), "300 ms after last transcript");
});

test("speech over the model that it answers without an interruption gets its own latency", () => {
    const { context, at, latency } = loadLatencySession();
    context.AppState.liveAudioOutputManager.playAudioChunk = () => {};
    at(0, "VOICE_ACTIVITY", "ACTIVITY_START");
    at(1000, "VOICE_ACTIVITY", "ACTIVITY_END");
    at(1200, "AUDIO", "AAAA");
    assert.equal(latency(), "200 ms after end of speech");
    // With interruption off, the user talks over the answer, which goes on.
    at(2000, "VOICE_ACTIVITY", "ACTIVITY_START");
    at(2500, "INPUT_TRANSCRIPTION", "wait");
    at(3000, "VOICE_ACTIVITY", "ACTIVITY_END");
    at(3100, "INPUT_TRANSCRIPTION", ", stop"); // A trailing transcript.
    at(3200, "AUDIO", "AAAA"); // Still the first answer.
    assert.equal(latency(), "200 ms after end of speech");
    at(4000, "END_OF_TURN");
    at(4700, "AUDIO", "AAAA");
    assert.equal(latency(), "1,700 ms after end of speech");
    // Its own trailing transcripts don't start a turn.
    at(4800, "INPUT_TRANSCRIPTION", " please");
    at(5000, "END_OF_TURN");
    at(5500, "TEXT", "Anything else?");
    assert.equal(latency(), "1,700 ms after end of speech");
});

test("speech over the model whose end arrives before the interruption gets its own latency", () => {
    const { context, at, latency } = loadLatencySession();
    context.AppState.liveAudioOutputManager.clear = () => {};
    at(0, "TEXT", "Once upon a time");
    at(500, "VOICE_ACTIVITY", "ACTIVITY_START");
    at(1500, "VOICE_ACTIVITY", "ACTIVITY_END");
    at(1550, "INTERRUPT");
    at(1900, "TEXT", "Yes?");
    assert.equal(latency(), "400 ms after end of speech");

    // The usual order: the interruption while the user is still speaking.
    at(3000, "VOICE_ACTIVITY", "ACTIVITY_START");
    at(3100, "INTERRUPT");
    at(4000, "VOICE_ACTIVITY", "ACTIVITY_END");
    at(4250, "TEXT", "Sure.");
    assert.equal(latency(), "250 ms after end of speech");
});

test("an answer ended without speech over it leaves no turn end for the next answer", () => {
    const { at, latency } = loadLatencySession();
    at(0, "VOICE_ACTIVITY", "ACTIVITY_START");
    at(1000, "VOICE_ACTIVITY", "ACTIVITY_END");
    at(1300, "TEXT", "Hi.");
    at(1400, "END_OF_TURN");
    at(5000, "TEXT", "Still there?"); // Unprompted; nothing to time it from.
    assert.equal(latency(), "300 ms after end of speech");
});

test("Start speaking over the model counts from Done speaking for the next answer", async () => {
    const { context, element, at, clock, latency } = loadLatencySession();
    element("micBtn").hidden = false; // The mic is already on.
    at(0, "TEXT", "Once upon a time");
    clock.now = 500;
    await context.turnBtnClick();
    clock.now = 1500;
    await context.turnBtnClick(); // Done speaking, before the server's echo.
    at(1600, "VOICE_ACTIVITY", "ACTIVITY_END");
    at(1700, "TEXT", " there was"); // With interruption off, the answer goes on.
    at(2000, "END_OF_TURN");
    at(2300, "TEXT", "Yes?");
    assert.equal(latency(), "800 ms after Done speaking");
});

/** Types and sends `text` at `ms` on a loadLatencySession() session. */
function typeAt({ context, element, clock }, ms, text) {
    clock.now = ms;
    element("text-message").value = text;
    context.newUserMessage();
}

test("text typed over the model's answer is timed when the model answers it after the interruption", () => {
    const session = loadLatencySession();
    const { context, at, latency } = session;
    context.AppState.liveAudioOutputManager.playAudioChunk = () => {};
    context.AppState.liveAudioOutputManager.clear = () => {};
    at(0, "VOICE_ACTIVITY", "ACTIVITY_START");
    at(500, "VOICE_ACTIVITY", "ACTIVITY_END");
    at(800, "AUDIO", "AAAA");
    assert.equal(latency(), "300 ms after end of speech");
    typeAt(session, 1000, "wait, what about X?");
    at(1050, "AUDIO", "AAAA"); // Still the old answer.
    assert.equal(latency(), "300 ms after end of speech");
    at(1100, "INTERRUPT");
    at(1600, "AUDIO", "AAAA");
    assert.equal(latency(), "600 ms after text");
});

test("text typed over the model's answer is timed when the model answers it after the old answer ends", () => {
    const session = loadLatencySession();
    const { context, at, latency } = session;
    context.AppState.liveAudioOutputManager.playAudioChunk = () => {};
    at(0, "TEXT", "Once upon a time");
    typeAt(session, 1000, "and X?");
    at(1500, "TEXT", " there was"); // With interruption off, the answer goes on.
    at(2000, "END_OF_TURN");
    at(2600, "AUDIO", "AAAA"); // The answer to the text.
    assert.equal(latency(), "1,600 ms after text");
});

test("'hearing you' shows while the server hears speech, also over the model", () => {
    const { context, element, at } = loadLatencySession();
    const hearing = () => !element("hearing").hidden;
    context.AppState.liveAudioOutputManager.clear = () => {};
    element("hearing").hidden = true;
    element("connected").hidden = false;
    at(0, "VOICE_ACTIVITY", "ACTIVITY_START");
    assert.equal(hearing(), true);
    at(1000, "VOICE_ACTIVITY", "ACTIVITY_END");
    assert.equal(hearing(), false);

    at(1500, "TEXT", "Well,");
    assert.equal(element("speaking").hidden, false);
    at(2000, "VOICE_ACTIVITY", "ACTIVITY_START"); // The user talks over the model.
    assert.equal(hearing(), true);
    at(2100, "INTERRUPT"); // Still speaking: only ACTIVITY_END says it stopped.
    assert.equal(hearing(), true);
    at(3000, "VOICE_ACTIVITY", "ACTIVITY_END");
    assert.equal(hearing(), false);
});

test("'hearing you' clears when no ACTIVITY_END will come: Mic off, a GoAway resume, Disconnect", () => {
    const app = sessionWithBufferedAudio();
    const { context, element, api } = app;
    const hearing = () => !element("hearing").hidden;
    const start = () => context.handleReceiveResponse({ type: "VOICE_ACTIVITY", data: "ACTIVITY_START" });

    start();
    assert.equal(hearing(), true);
    context.micBtnClick();
    assert.equal(hearing(), false);
    start(); // Sent before the mic stopped: nothing will end it over WebRTC.
    assert.equal(hearing(), false);
    context.showMicState(true);

    start();
    assert.equal(hearing(), true);
    api.goAwayAction = () => "resume";
    api.resume = async () => {};
    context.AppState.liveVideoOutputManager.initMediaSource = () => {};
    context.handleReceiveResponse({ type: "GO_AWAY", data: "10s" });
    assert.equal(hearing(), false);

    start();
    assert.equal(hearing(), true);
    reconnect(app);
    assert.equal(hearing(), false);
});

test("late ACTIVITY_START after Mic off or Done speaking doesn't clear turnEndedAt or re-show hearing you", async () => {
    const { context, element, api, at, clock, latency } = loadLatencySession();
    const hearing = () => !element("hearing").hidden;
    element("hearing").hidden = true;
    element("connected").hidden = false;
    element("micBtn").hidden = false;
    api.disableDetection = true;

    // Manual turn ended by Mic off before the server's echoed ACTIVITY_START arrives.
    clock.now = 1000;
    await context.turnBtnClick();
    clock.now = 1050;
    context.micBtnClick();
    at(1250, "VOICE_ACTIVITY", "ACTIVITY_START");
    assert.equal(hearing(), false);
    at(1450, "VOICE_ACTIVITY", "ACTIVITY_END");
    at(1650, "TEXT", "Hi.");
    assert.equal(latency(), "600 ms after Done speaking");

    // Manual turn ended by Done speaking (mic stays on) before the echoed ACTIVITY_START arrives.
    at(1700, "END_OF_TURN");
    context.showMicState(true);
    clock.now = 2000;
    await context.turnBtnClick();
    clock.now = 2100;
    await context.turnBtnClick();
    at(2250, "VOICE_ACTIVITY", "ACTIVITY_START");
    assert.equal(hearing(), false);
    at(2350, "VOICE_ACTIVITY", "ACTIVITY_END");
    at(2600, "TEXT", "Sure.");
    assert.equal(latency(), "500 ms after Done speaking");

    // Automatic detection: late ACTIVITY_START after Mic off doesn't wipe a recorded transcript end.
    at(2700, "END_OF_TURN");
    api.disableDetection = false;
    at(3000, "VOICE_ACTIVITY", "ACTIVITY_START");
    at(3100, "INPUT_TRANSCRIPTION", "hello");
    clock.now = 3150;
    context.micBtnClick();
    at(3200, "VOICE_ACTIVITY", "ACTIVITY_START");
    assert.equal(hearing(), false);
    at(3500, "TEXT", "Hey.");
    assert.equal(latency(), "400 ms after last transcript");
});

test("empty OUTPUT_TRANSCRIPTION frames don't mark model speaking or responding, but still close finished output lines", () => {
    const { element, at, latency } = loadLatencySession();
    const lines = [];
    element("text-chat").appendChild = (line) => {
        line.isConnected = true;
        lines.push(line);
    };
    element("connected").hidden = false;
    element("speaking").hidden = true;

    // Empty output transcription while the user is speaking doesn't close the
    // open input line, show "model speaking", or consume the pending turn end.
    at(0, "VOICE_ACTIVITY", "ACTIVITY_START");
    at(500, "INPUT_TRANSCRIPTION", "hello");
    at(600, "OUTPUT_TRANSCRIPTION", "", { finished: false });
    assert.equal(element("speaking").hidden, true);
    assert.equal(element("connected").hidden, false);
    at(700, "INPUT_TRANSCRIPTION", " world");
    at(800, "VOICE_ACTIVITY", "ACTIVITY_END");
    at(850, "OUTPUT_TRANSCRIPTION", "", { finished: true });
    assert.equal(element("speaking").hidden, true);
    assert.deepEqual(lines.map((l) => l.textContent), ["You: hello world"]);

    // First real output transcript measures latency, closes input, and marks speaking.
    at(1100, "OUTPUT_TRANSCRIPTION", "Hi there.", { finished: false });
    assert.equal(latency(), "300 ms after end of speech");
    assert.equal(element("speaking").hidden, false);
    assert.equal(element("connected").hidden, true);

    // An empty finish-only frame mid-turn still closes the output transcript line.
    at(1200, "OUTPUT_TRANSCRIPTION", "", { finished: true });
    assert.equal(element("speaking").hidden, false);
    at(1300, "OUTPUT_TRANSCRIPTION", "More.", { finished: false });
    assert.deepEqual(lines.map((l) => l.textContent), [
        "You: hello world",
        "Gemini: Hi there.",
        "Gemini: More.",
    ]);

    // After END_OF_TURN, a trailing empty finish-only frame must not re-enable
    // "model speaking" or set responding=true (which would drop the next turn's latency).
    at(1400, "END_OF_TURN");
    assert.equal(element("speaking").hidden, true);
    assert.equal(element("connected").hidden, false);
    at(1500, "OUTPUT_TRANSCRIPTION", "", { finished: true });
    assert.equal(element("speaking").hidden, true);
    assert.equal(element("connected").hidden, false);

    // Next user turn still records its latency cleanly.
    at(2000, "VOICE_ACTIVITY", "ACTIVITY_START");
    at(2500, "VOICE_ACTIVITY", "ACTIVITY_END");
    at(2750, "OUTPUT_TRANSCRIPTION", "Next.", { finished: true });
    assert.equal(latency(), "250 ms after end of speech");
    assert.equal(element("speaking").hidden, false);
    assert.deepEqual(lines.map((l) => l.textContent), [
        "You: hello world",
        "Gemini: Hi there.",
        "Gemini: More.",
        "Gemini: Next.",
    ]);
});

test("empty OUTPUT_TRANSCRIPTION finish frame after INTERRUPT leaves speaking badge off and next turn timed", () => {
    const { context, element, at, latency } = loadLatencySession();
    context.AppState.liveAudioOutputManager.clear = () => {};
    element("connected").hidden = false;
    element("speaking").hidden = true;

    at(0, "VOICE_ACTIVITY", "ACTIVITY_START");
    at(500, "VOICE_ACTIVITY", "ACTIVITY_END");
    at(800, "OUTPUT_TRANSCRIPTION", "First answer", { finished: false });
    assert.equal(element("speaking").hidden, false);
    assert.equal(latency(), "300 ms after end of speech");

    at(1000, "INTERRUPT");
    assert.equal(element("speaking").hidden, true);
    assert.equal(element("connected").hidden, false);
    at(1050, "OUTPUT_TRANSCRIPTION", "", { finished: true });
    assert.equal(element("speaking").hidden, true);
    assert.equal(element("connected").hidden, false);

    at(1500, "VOICE_ACTIVITY", "ACTIVITY_START");
    at(2000, "VOICE_ACTIVITY", "ACTIVITY_END");
    at(2200, "OUTPUT_TRANSCRIPTION", "Second answer", { finished: true });
    assert.equal(latency(), "200 ms after end of speech");
    assert.equal(element("speaking").hidden, false);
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

test("Start speaking while the session resumes doesn't start a turn", async () => {
    const { context, element, api, mic, dialogText } = loadSession();
    element("micBtn").hidden = false; // The mic is already on.
    await context.turnBtnClick();
    assert.deepEqual(api.sent, []);
    assert.equal(context.AppState.userTurnActive, false);
    assert.equal(element("turnBtn").textContent, undefined);
    assert.equal(dialogText(), "The session is still connecting. Try speaking again once it's connected.");
    assert.equal(mic.starts.length, 0);

    api.isSetupComplete = true;
    await context.turnBtnClick();
    assert.deepEqual(api.sent, [["activity", true]]);
    assert.equal(element("turnBtn").textContent, "Done speaking");
});

test("a resume during the microphone prompt doesn't start a turn", async () => {
    const { context, element, api, mic, dialogText } = loadSession();
    api.isSetupComplete = true;
    element("micBtn").hidden = true; // The mic is off, so the click starts it.
    const click = context.turnBtnClick();
    assert.equal(mic.starts.length, 1);
    api.isSetupComplete = false; // A GoAway: resume() replaces the connection.
    mic.starts[0]();
    await click;
    assert.deepEqual(api.sent, []);
    assert.equal(context.AppState.userTurnActive, false);
    assert.equal(context.AppState.turnStarting, false);
    assert.equal(dialogText(), "The session is still connecting. Try speaking again once it's connected.");
});

/** Disconnect, then Connect again, in a `loadSession()` app; the new session is set up. */
function reconnect({ context, element, api }) {
    api.disconnect = () => {
        api.isSetupComplete = false;
    };
    const { AppState } = context;
    AppState.micLevelMeter.stop = () => {};
    AppState.liveVideoManager.stopWebcam = () => {};
    AppState.liveScreenManager.stopCapture = () => {};
    AppState.liveAudioOutputManager.clear = () => {};
    AppState.liveAudioOutputManager.close = () => {};
    Object.assign(AppState.liveVideoOutputManager, {
        getRecordings: () => [],
        clearRecordedChunks() {},
        resetPlayer() {},
    });
    context.endSession();
    element("disconnected").hidden = true;
    api.isSetupComplete = true;
}

test("Start speaking works in the next session while the last one's microphone prompt is still open", async () => {
    const app = loadSession();
    const { context, element, api, mic, dialogText } = app;
    api.isSetupComplete = true;
    element("micBtn").hidden = true; // The mic is off, so the click starts it.
    const stale = context.turnBtnClick();
    assert.equal(mic.starts.length, 1);
    reconnect(app);
    assert.equal(element("micBtn").hidden, true);

    const click = context.turnBtnClick();
    assert.equal(mic.starts.length, 2, "the click in the new session starts the microphone");
    mic.starts[1]();
    await click;
    assert.deepEqual(api.sent, [["activity", true]]);
    assert.equal(context.AppState.userTurnActive, true);
    assert.equal(element("turnBtn").textContent, "Done speaking");

    // The old prompt settling changes nothing in the new session.
    mic.starts[0]();
    await stale;
    assert.deepEqual(api.sent, [["activity", true]]);
    assert.equal(context.AppState.userTurnActive, true);
    assert.equal(context.AppState.turnStarting, false);
    assert.equal(dialogText(), undefined);
});

test("a microphone prompt from the last session doesn't start a turn in the next one", async () => {
    const app = loadSession();
    const { context, element, api, mic, dialogText } = app;
    api.isSetupComplete = true;
    element("micBtn").hidden = true;
    const stale = context.turnBtnClick();
    reconnect(app);
    element("micBtn").hidden = false; // The user turned the mic on in the new session.
    element("micOffBtn").hidden = true;

    mic.starts[0]();
    await stale;
    assert.deepEqual(api.sent, []);
    assert.equal(context.AppState.userTurnActive, false);
    assert.equal(context.AppState.turnStarting, false);
    assert.equal(dialogText(), undefined);

    await context.turnBtnClick(); // A click of its own still starts a turn.
    assert.deepEqual(api.sent, [["activity", true]]);
});

test("turning the mic off cancels a pending Start speaking prompt and ignores it if Mic On follows", async () => {
    const { context, element, api, mic, dialogText } = loadSession();
    api.isSetupComplete = true;
    element("micBtn").hidden = true;
    element("micOffBtn").hidden = false;

    const first = context.turnBtnClick();
    assert.equal(mic.starts.length, 1);
    assert.equal(context.AppState.turnStarting, true);

    // Cancelling with Mic Off clears turnStarting immediately so a new Start speaking click works.
    context.micBtnClick();
    assert.equal(context.AppState.turnStarting, false);

    const second = context.turnBtnClick();
    assert.equal(mic.starts.length, 2, "a new Start speaking click starts a fresh mic prompt");
    assert.equal(context.AppState.turnStarting, true);

    // The first prompt settling while the second is pending doesn't send activity_start or clear turnStarting.
    mic.starts[0]();
    await first;
    assert.deepEqual(api.sent, []);
    assert.equal(context.AppState.userTurnActive, false);
    assert.equal(context.AppState.turnStarting, true);

    // Cancel the second prompt and turn the mic on normally; the stale second prompt must not start a turn.
    context.micBtnClick();
    assert.equal(context.AppState.turnStarting, false);
    context.micOffBtnClick();
    assert.equal(mic.starts.length, 3);

    mic.starts[1]();
    await second;
    assert.deepEqual(api.sent, []);
    assert.equal(context.AppState.userTurnActive, false);
    assert.equal(context.AppState.turnStarting, false);
    assert.equal(dialogText(), undefined);

    mic.starts[2]();
    await Promise.resolve();
    assert.deepEqual(api.sent, []);
    assert.equal(context.AppState.userTurnActive, false);
});

test("a GoAway resume cancels a pending Start speaking prompt so it doesn't start a turn on the new connection", async () => {
    const { context, element, api, mic, dialogText } = loadSession();
    api.isSetupComplete = true;
    api.resume = async () => {
        api.isSetupComplete = false;
    };
    context.AppState.liveVideoOutputManager.initMediaSource = () => {};
    element("micBtn").hidden = true;
    element("micOffBtn").hidden = false;

    const stale = context.turnBtnClick();
    assert.equal(mic.starts.length, 1);
    assert.equal(context.AppState.turnStarting, true);

    await context.handleSessionResumptionReconnect();
    assert.equal(context.AppState.turnStarting, false);

    // New connection finishes setup before the pre-resume mic prompt is answered.
    api.isSetupComplete = true;
    mic.starts[0]();
    await stale;
    assert.deepEqual(api.sent, []);
    assert.equal(context.AppState.userTurnActive, false);
    assert.equal(context.AppState.turnStarting, false);
    assert.equal(dialogText(), undefined);

    // A fresh Start speaking click on the resumed connection works normally.
    await context.turnBtnClick();
    assert.deepEqual(api.sent, [["activity", true]]);
    assert.equal(context.AppState.userTurnActive, true);
});

test("switching the microphone cancels a pending Start speaking prompt", async () => {
    const { context, element, api, mic, dialogText } = loadSession();
    api.isSetupComplete = true;
    element("micBtn").hidden = true;
    element("micOffBtn").hidden = false;

    const stale = context.turnBtnClick();
    assert.equal(mic.starts.length, 1);
    assert.equal(context.AppState.turnStarting, true);

    element("audioSource").value = "mic-2";
    context.newMicSelected();
    assert.equal(mic.starts.length, 2);
    assert.equal(context.AppState.turnStarting, false);

    // Stale prompt #0 resolves before prompt #1: must not start a turn.
    mic.starts[0]();
    await stale;
    assert.deepEqual(api.sent, []);
    assert.equal(context.AppState.userTurnActive, false);
    assert.equal(context.AppState.turnStarting, false);
    assert.equal(dialogText(), undefined);

    // Prompt #1 resolves; a fresh Start speaking click now starts the turn.
    mic.starts[1]();
    await Promise.resolve();
    await context.turnBtnClick();
    assert.deepEqual(api.sent, [["activity", true]]);
    assert.equal(context.AppState.userTurnActive, true);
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

test("a microphone that stops on its own ends the turn, turns the mic off and says why", async () => {
    const { context, element, api, mic, dialogText } = loadSession();
    api.isSetupComplete = true;
    api.disableDetection = true; // "Start speaking" is only shown then.
    element("micBtn").hidden = false;
    element("micOffBtn").hidden = true;
    await context.turnBtnClick();
    assert.deepEqual(api.sent, [["activity", true]]);
    mic.stops = 0;

    context.AppState.liveAudioInputManager.onMicrophoneEnded(); // Unplugged.
    assert.deepEqual(api.sent, [["activity", true], ["activity", false]]);
    assert.equal(context.AppState.userTurnActive, false);
    assert.equal(element("micBtn").hidden, true);
    assert.equal(element("micOffBtn").hidden, false);
    assert.equal(mic.stops, 1);
    assert.match(dialogText(), /^The microphone stopped: it was unplugged/);
});

test("a failed capture worklet turns the mic off and says why; a failed player is reported in the chat", () => {
    const { context, element, mic, dialogText } = loadSession();
    const chat = [];
    element("text-chat").appendChild = (line) => chat.push(line.textContent);
    element("micBtn").hidden = false;
    element("micOffBtn").hidden = true;
    mic.stops = 0;

    context.AppState.liveAudioInputManager.onMicrophoneFailed();
    assert.equal(element("micBtn").hidden, true);
    assert.equal(element("micOffBtn").hidden, false);
    assert.equal(mic.stops, 1);
    assert.match(dialogText(), /^The microphone stopped: the browser's audio processing for it failed/);

    context.AppState.liveAudioOutputManager.onPlayerError("The audio player stopped.");
    assert.deepEqual(chat, ["The audio player stopped."]);

    // Once disconnected, late player errors do not append into the ended session's chat.
    element("disconnected").hidden = false;
    context.AppState.liveAudioOutputManager.onPlayerError("Late post-disconnect player error.");
    assert.deepEqual(chat, ["The audio player stopped."]);
});

test("endSession() closes the audio output manager and suppresses post-disconnect player errors", () => {
    const app = loadSession();
    const { context, element, api } = app;
    const chat = [];
    element("text-chat").appendChild = (line) => chat.push(line.textContent);
    let closed = 0;
    let cleared = 0;
    api.disconnect = () => {
        api.isSetupComplete = false;
    };
    const { AppState } = context;
    AppState.micLevelMeter.stop = () => {};
    AppState.liveVideoManager.stopWebcam = () => {};
    AppState.liveScreenManager.stopCapture = () => {};
    AppState.liveAudioOutputManager.clear = () => {
        cleared++;
    };
    AppState.liveAudioOutputManager.close = () => {
        closed++;
    };
    Object.assign(AppState.liveVideoOutputManager, {
        getRecordings: () => [],
        clearRecordedChunks() {},
        resetPlayer() {},
    });

    context.endSession();
    assert.equal(closed, 1);
    assert.equal(cleared, 0);
    assert.equal(element("disconnected").hidden, false);

    AppState.liveAudioOutputManager.onPlayerError("The audio player stopped.");
    assert.deepEqual(chat, []);
});

test("the avatar video recording limit is reported in the chat", () => {
    const { context, element } = loadSession();
    const chat = [];
    element("text-chat").appendChild = (line) => chat.push([line.className, line.textContent]);
    context.AppState.liveVideoOutputManager.onRecordingLimit("Stopped saving the avatar video at 512 MB.");
    assert.equal(chat.length, 1);
    assert.match(chat[0][0], /chat-system/);
    assert.equal(chat[0][1], "Stopped saving the avatar video at 512 MB.");
});

test("switching to a microphone that fails mid-turn ends the turn and turns the mic off", async () => {
    const { context, element, api, mic, dialogText } = loadSession();
    api.isSetupComplete = true;
    api.disableDetection = true; // "Start speaking" is only shown then.
    element("micBtn").hidden = false;
    element("micOffBtn").hidden = true;
    await context.turnBtnClick();
    assert.deepEqual(api.sent, [["activity", true]]);

    context.newMicSelected();
    mic.fails[0](new Error("Constraints could not be satisfied."));
    await flush();
    assert.deepEqual(api.sent, [["activity", true], ["activity", false]]);
    assert.equal(context.AppState.userTurnActive, false);
    assert.equal(element("turnBtn").textContent, "Start speaking");
    assert.equal(element("micBtn").hidden, true);
    assert.equal(dialogText(), "Could not start the microphone: Constraints could not be satisfied.");
});

/** A `loadSession()` app whose mic has `buffered` audio waiting for the next send. */
function sessionWithBufferedAudio() {
    const app = loadSession();
    const { context, element, api } = app;
    api.isSetupComplete = true;
    element("micBtn").hidden = false; // The mic is on.
    element("micOffBtn").hidden = true;
    const input = context.AppState.liveAudioInputManager;
    input.processor = {}; // Its capture node is connected: audio is being sent.
    input.buffered = true;
    input.recordChunk = () => {
        if (input.buffered) api.sent.push(["audio", "buffered"]);
        input.buffered = false;
    };
    return app;
}

test("Mic off sends the buffered audio and then audio_stream_end, so the last words get an answer", () => {
    const { context, element, api } = sessionWithBufferedAudio();
    context.micBtnClick();
    assert.deepEqual(api.sent, [["audio", "buffered"], ["audio_stream_end"]]);
    assert.equal(element("micBtn").hidden, true);

    // Already off (e.g. Disconnect after Mic off): nothing more is sent.
    context.micBtnClick();
    assert.equal(api.sent.length, 2);
});

test("a microphone that stops on its own ends the audio stream too", () => {
    const { context, api, dialogText } = sessionWithBufferedAudio();
    context.AppState.liveAudioInputManager.onMicrophoneEnded();
    assert.deepEqual(api.sent, [["audio", "buffered"], ["audio_stream_end"]]);
    assert.match(dialogText(), /^The microphone stopped: it was unplugged/);
});

test("audio_stream_end is only sent for WebSocket media with automatic activity detection", () => {
    // Manual activity: activity_end ends the turn instead.
    let app = sessionWithBufferedAudio();
    app.api.disableDetection = true;
    app.context.micBtnClick();
    assert.deepEqual(app.api.sent, []);

    // WebRTC: the audio is on the peer connection, whose track stopping ends it.
    app = sessionWithBufferedAudio();
    app.api.transportMode = "webrtc";
    app.api.webRtcManager = { stopMicrophone() {} };
    app.context.micBtnClick();
    assert.deepEqual(app.api.sent, []);

    // During a resume nothing can be sent; the new connection starts a new stream.
    app = sessionWithBufferedAudio();
    app.api.isSetupComplete = false;
    app.context.micBtnClick();
    assert.deepEqual(app.api.sent, []);
});

test("switching microphones sends the old one's buffered audio first", async () => {
    const { context, api, mic } = sessionWithBufferedAudio();
    context.newMicSelected();
    assert.deepEqual(api.sent, [["audio", "buffered"]]);
    mic.starts[0]();
    await flush();
    assert.deepEqual(api.sent, [["audio", "buffered"]], "the stream continues on the new mic");
});

test("a failed microphone switch ends the old mic's audio stream", async () => {
    const { context, element, api, mic, dialogText } = sessionWithBufferedAudio();
    context.newMicSelected();
    mic.fails[0](new Error("Constraints could not be satisfied."));
    await flush();
    assert.deepEqual(api.sent, [["audio", "buffered"], ["audio_stream_end"]]);
    assert.equal(element("micBtn").hidden, true);
    assert.equal(dialogText(), "Could not start the microphone: Constraints could not be satisfied.");
});

test("a microphone that fails to start sends no audio_stream_end: no audio was sent", async () => {
    const { context, element, api, mic, dialogText } = loadSession();
    api.isSetupComplete = true; // Automatic activity detection, WebSocket media.
    element("micBtn").hidden = true; // The mic is off.
    element("micOffBtn").hidden = false;
    context.micOffBtnClick();
    assert.equal(element("micBtn").hidden, false, "shown as on during the permission prompt");
    mic.fails[0](new Error("Permission denied"));
    await flush();
    assert.deepEqual(api.sent, []);
    assert.equal(element("micBtn").hidden, true);
    assert.equal(dialogText(), "Could not start the microphone: Permission denied");

    // A later Mic off click (already off) sends nothing either.
    context.micBtnClick();
    assert.deepEqual(api.sent, []);
});

test("overlapped WebSocket mic switches still send audio_stream_end when the replacement fails", async () => {
    const { context, element, api, mic, dialogText } = sessionWithBufferedAudio();
    const input = context.AppState.liveAudioInputManager;
    // Like the real LiveAudioInputManager: updateAudioInterval() disconnects the
    // old capture node (clearing processor) before awaiting the replacement mic.
    let gen = 0;
    input.disconnectMicrophone = () => {
        gen++;
        input.processor = null;
        mic.stops = (mic.stops || 0) + 1;
    };
    input.updateAudioInterval = () => {
        input.disconnectMicrophone();
        const myGen = gen;
        return new Promise((resolve, reject) => {
            mic.starts.push(() => {
                if (myGen === gen) input.processor = {};
                resolve();
            });
            mic.fails.push((err) => {
                if (myGen !== gen) return resolve();
                reject(err);
            });
        });
    };

    // Switch A -> B: disconnects A (processor becomes null) without ending the stream.
    context.newMicSelected();
    assert.equal(input.processor, null);
    assert.deepEqual(api.sent, [["audio", "buffered"]]);

    // While B is pending, switch to C which fails: A's open stream must still end.
    context.newMicSelected();
    mic.fails[1](namedError("OverconstrainedError"));
    await flush();
    assert.deepEqual(api.sent, [["audio", "buffered"], ["audio_stream_end"]]);
    assert.equal(element("micBtn").hidden, true);
    assert.equal(dialogText(), "Could not start the microphone: the selected device isn't available");

    // Superseded B settling later leaves no active stream, so a new failed start sends none.
    mic.starts[0]();
    await flush();
    assert.equal(input.processor, null);
    context.micOffBtnClick();
    mic.fails[2](new Error("Permission denied"));
    await flush();
    assert.deepEqual(api.sent, [["audio", "buffered"], ["audio_stream_end"]]);
});

test("Mic off during a pending switch ends the active stream, not a pending initial start", async () => {
    // Pending initial start cancelled with Mic off: no audio was sent.
    let app = loadSession();
    app.api.isSetupComplete = true;
    app.element("micBtn").hidden = true;
    app.element("micOffBtn").hidden = false;
    app.context.micOffBtnClick();
    app.context.micBtnClick();
    assert.deepEqual(app.api.sent, []);

    // Pending switch from an active mic cancelled with Mic off: ends the old mic's stream.
    app = sessionWithBufferedAudio();
    const input = app.context.AppState.liveAudioInputManager;
    const origUpdate = input.updateAudioInterval.bind(input);
    input.updateAudioInterval = () => {
        input.processor = null;
        return origUpdate();
    };
    app.context.newMicSelected();
    assert.equal(input.processor, null);
    app.context.micBtnClick();
    assert.deepEqual(app.api.sent, [["audio", "buffered"], ["audio_stream_end"]]);
});

test("a GoAway resume while a mic switch is pending doesn't send audio_stream_end on the new connection", async () => {
    const app = sessionWithBufferedAudio();
    const { context, api, mic } = app;
    const input = context.AppState.liveAudioInputManager;
    const origUpdate = input.updateAudioInterval.bind(input);
    input.updateAudioInterval = () => {
        input.processor = null;
        return origUpdate();
    };
    api.resume = async () => {};
    context.AppState.liveVideoOutputManager.initMediaSource = () => {};

    // Start switching from active Mic A to pending Mic B.
    context.newMicSelected();
    assert.deepEqual(api.sent, [["audio", "buffered"]]);

    // Session resumes on a fresh connection before B finishes; A never streamed on it.
    await context.handleSessionResumptionReconnect();
    api.isSetupComplete = true;

    mic.fails[0](new Error("Permission denied"));
    await flush();
    assert.deepEqual(api.sent, [["audio", "buffered"]]);
});

test("Start speaking with the mic on sends the audio captured before the click ahead of activity_start", async () => {
    const { context, api } = sessionWithBufferedAudio();
    api.disableDetection = true; // "Start speaking" is only shown then.
    await context.turnBtnClick();
    assert.deepEqual(api.sent, [["audio", "buffered"], ["activity", true]]);
    assert.equal(context.AppState.userTurnActive, true);
});

test("Start speaking over WebRTC or during a resume flushes nothing ahead of the turn", async () => {
    // WebRTC: the mic's audio is on the peer connection, with nothing buffered here.
    let app = sessionWithBufferedAudio();
    app.api.transportMode = "webrtc";
    await app.context.turnBtnClick();
    assert.deepEqual(app.api.sent, [["activity", true]]);

    // During a resume the click is refused, and the buffered audio is sent later as usual.
    app = sessionWithBufferedAudio();
    app.api.isSetupComplete = false;
    await app.context.turnBtnClick();
    assert.deepEqual(app.api.sent, []);
    assert.equal(app.context.AppState.liveAudioInputManager.buffered, true);
});

/** A media error as Chrome throws it: a name and an empty message. */
function namedError(name, message = "") {
    return Object.assign(new Error(message), { name });
}

test("a microphone that isn't available says so, though Chrome's error has no message", async () => {
    const { context, element, mic, dialogText } = loadSession();
    element("micBtn").hidden = false;
    element("micOffBtn").hidden = true;

    context.newMicSelected();
    mic.fails[0](namedError("OverconstrainedError")); // The picked device was unplugged.
    await flush();
    assert.equal(dialogText(), "Could not start the microphone: the selected device isn't available");
    assert.equal(element("micBtn").hidden, true);

    element("micBtn").hidden = false;
    element("micOffBtn").hidden = true;
    context.newMicSelected();
    mic.fails[1](namedError("NotReadableError"));
    await flush();
    assert.equal(dialogText(), "Could not start the microphone: NotReadableError");
});

test("an insecure page says why at load, and why the camera can't start", async () => {
    // Plain http from another machine: browsers hide navigator.mediaDevices,
    // so getUserMedia fails with a TypeError about undefined.
    const loadHandlers = [];
    const window = {
        location: { protocol: "http:", host: "192.168.1.5:8080" },
        isSecureContext: false,
        addEventListener: (type, handler) => type === "load" && loadHandlers.push(handler),
    };
    const { context, element } = loadApp({
        window,
        console: { log() {}, warn() {}, error() {} },
        navigator: {},
        requestAnimationFrame: () => 0,
        LiveVideoManager: class extends FakeFrameSource {
            stopWebcam() {}
            async startWebcam() {
                throw new TypeError("Cannot read properties of undefined (reading 'getUserMedia')");
            }
        },
        LiveScreenManager: class extends FakeFrameSource {
            stopCapture() {}
        },
    });
    const dialogText = () => element("dialogMessage").textContent;
    let shown = 0;
    element("dialog").show = () => shown++;

    assert.equal(loadHandlers.length, 1);
    loadHandlers[0]();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(shown, 1);
    assert.match(dialogText(), /^This page was opened over plain http from another machine/);
    assert.match(dialogText(), /HTTPS, or at http:\/\/localhost/);

    await context.startCameraCapture();
    assert.equal(
        dialogText(),
        "Could not start the camera: browsers allow it only on pages opened over HTTPS or at http://localhost"
    );

    // A secure page (HTTPS or localhost) shows nothing at load.
    window.isSecureContext = true;
    loadHandlers.length = 0;
    const secure = loadApp({ window, console: { log() {}, warn() {}, error() {} }, navigator: {}, requestAnimationFrame: () => 0 });
    let secureShown = 0;
    secure.element("dialog").show = () => secureShown++;
    loadHandlers[0]();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(secureShown, 0);
});

test("camera and screen errors without a message name the error", async () => {
    let cameraError = null;
    let screenError = null;
    const { context, element } = loadApp({
        console: { error() {} },
        navigator: {},
        requestAnimationFrame: () => 0,
        LiveVideoManager: class extends FakeFrameSource {
            stopWebcam() {}
            async startWebcam() {
                throw cameraError;
            }
        },
        LiveScreenManager: class extends FakeFrameSource {
            stopCapture() {}
            async startCapture() {
                throw screenError;
            }
        },
    });
    const dialogText = () => element("dialogMessage").textContent;

    cameraError = namedError("OverconstrainedError");
    await context.startCameraCapture();
    assert.equal(dialogText(), "Could not start the camera: the selected device isn't available");
    cameraError = namedError("NotReadableError");
    await context.startCameraCapture();
    assert.equal(dialogText(), "Could not start the camera: NotReadableError");
    cameraError = "no camera"; // Not an Error at all.
    await context.startCameraCapture();
    assert.equal(dialogText(), "Could not start the camera: no camera");

    screenError = namedError("NotReadableError");
    await context.startScreenCapture();
    assert.equal(dialogText(), "Could not share the screen: NotReadableError");
    screenError = namedError("AbortError", "Starting videoinput failed");
    await context.startScreenCapture();
    assert.equal(dialogText(), "Could not share the screen: Starting videoinput failed");
});

test("a mic level meter that fails to start leaves the microphone on without it", async () => {
    const errors = [];
    let micStops = 0;
    const stream = { id: "mic" };
    const { context, element } = loadApp({
        navigator: {},
        requestAnimationFrame: () => 0,
        console: { error: (...args) => errors.push(args.map(String).join(" ")), log() {}, warn() {} },
        LiveAudioInputManager: class {
            stream = stream;
            async updateAudioInterval() {}
            recordChunk() {}
            disconnectMicrophone() {
                micStops++;
            }
        },
        MicLevelMeter: class {
            start(started) {
                assert.equal(started, stream);
                throw new Error("no audio device");
            }
            stop() {}
        },
    });
    context.AppState.geminiLiveApi.transportMode = "websocket";
    element("micLevel").hidden = true;

    context.micOffBtnClick();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(element("micBtn").hidden, false);
    assert.equal(element("micOffBtn").hidden, true);
    assert.equal(element("micLevel").hidden, true);
    assert.equal(micStops, 0);
    assert.equal(element("dialogMessage").textContent, undefined);
    assert.deepEqual(errors, ["Could not start the microphone level meter: Error: no audio device"]);
});

for (const transport of ["websocket", "webrtc"]) {
    test(`a ${transport} mic switch hides the level meter when MicLevelMeter.start throws`, async () => {
        const errors = [];
        let micStops = 0;
        let startCount = 0;
        let currentStream = null;
        const startMic = async () => {
            currentStream = { id: `mic-${++startCount}` };
        };
        const { context, element } = loadApp({
            navigator: {},
            requestAnimationFrame: () => 0,
            console: { error: (...args) => errors.push(args.map(String).join(" ")), log() {}, warn() {} },
            LiveAudioInputManager: class {
                get stream() {
                    return currentStream;
                }
                updateAudioInterval = startMic;
                recordChunk() {}
                disconnectMicrophone() {
                    micStops++;
                }
            },
            MicLevelMeter: class {
                start(started) {
                    if (started.id === "mic-2") {
                        throw new Error("meter failed on switch");
                    }
                }
                stop() {}
            },
        });
        const api = context.AppState.geminiLiveApi;
        api.transportMode = transport;
        if (transport === "webrtc") {
            api.webRtcManager = {
                get micStream() {
                    return currentStream;
                },
                startMicrophone: startMic,
                stopMicrophone() {
                    micStops++;
                },
            };
        }
        const settle = () => new Promise((resolve) => setImmediate(resolve));
        element("micLevel").hidden = true;

        // First mic succeeds and shows the level meter.
        context.micOffBtnClick();
        await settle();
        assert.equal(element("micBtn").hidden, false);
        assert.equal(element("micLevel").hidden, false);

        // Switching to a second mic whose meter throws hides the stale meter while keeping the mic on.
        element("audioSource").value = "mic-2";
        context.newMicSelected();
        await settle();
        assert.equal(element("micBtn").hidden, false);
        assert.equal(element("micOffBtn").hidden, true);
        assert.equal(element("micLevel").hidden, true);
        assert.equal(micStops, 0);
        assert.equal(element("dialogMessage").textContent, undefined);
        assert.deepEqual(errors, ["Could not start the microphone level meter: Error: meter failed on switch"]);

        // Switching to a third mic whose meter succeeds shows the meter again.
        element("audioSource").value = "mic-3";
        context.newMicSelected();
        await settle();
        assert.equal(element("micLevel").hidden, false);
    });
}

for (const transport of ["websocket", "webrtc"]) {
    test(`a ${transport} mic start superseded during its prompt leaves the level meter hidden`, async () => {
        // Each start waits on its own prompt; a superseded one ends without a
        // stream, as the real managers do after their generation check.
        const prompts = [];
        let liveStream = null;
        const startMic = async () => {
            liveStream = null;
            const prompt = Promise.withResolvers();
            prompts.push(prompt);
            const stream = await prompt.promise;
            if (prompt === prompts.at(-1)) liveStream = stream;
        };
        const meterStreams = [];
        const { context, element } = loadApp({
            navigator: {},
            requestAnimationFrame: () => 0,
            LiveAudioInputManager: class {
                get stream() {
                    return liveStream;
                }
                updateAudioInterval = startMic;
                recordChunk() {}
                disconnectMicrophone() {
                    liveStream = null;
                }
            },
            MicLevelMeter: class {
                start(stream) {
                    meterStreams.push(stream);
                }
                stop() {}
            },
        });
        const api = context.AppState.geminiLiveApi;
        api.transportMode = transport;
        if (transport === "webrtc") {
            api.webRtcManager = {
                get micStream() {
                    return liveStream;
                },
                startMicrophone: startMic,
                stopMicrophone() {
                    liveStream = null;
                },
            };
        }
        const settle = () => new Promise((resolve) => setImmediate(resolve));
        element("micLevel").hidden = true;

        context.micOffBtnClick(); // Mic on: the first prompt opens.
        context.micBtnClick(); // Mic off...
        context.micOffBtnClick(); // ...and on again before answering it.
        await settle();
        assert.equal(prompts.length, 2);
        prompts[0].resolve({ id: "first" }); // The superseded prompt is granted.
        await settle();
        assert.equal(element("micLevel").hidden, true);
        assert.deepEqual(meterStreams, []);

        prompts[1].resolve({ id: "second" });
        await settle();
        assert.equal(element("micLevel").hidden, false);
        assert.deepEqual(
            meterStreams.map((stream) => stream.id),
            ["second"]
        );
    });
}

test("a resume that falls back to WebSocket media restarts the mic and camera frames over the WebSocket", async () => {
    const { GeminiLiveAPI } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
        setInterval: () => 1,
        clearInterval() {},
    });
    const mic = { starts: 0, stops: 0 };
    const frames = { camera: 0, screen: 0 };
    const meterStreams = [];
    const { context, element } = loadApp({
        navigator: {},
        requestAnimationFrame: () => 0,
        GeminiLiveAPI,
        LiveAudioInputManager: class {
            stream = { id: "websocket mic" };
            async updateAudioInterval() {
                mic.starts++;
            }
            recordChunk() {}
            disconnectMicrophone() {
                mic.stops++;
            }
        },
        MicLevelMeter: class {
            start(stream) {
                meterStreams.push(stream);
            }
            stop() {}
        },
        LiveVideoManager: class extends FakeFrameSource {
            startSendingFrames() {
                frames.camera++;
            }
        },
        LiveScreenManager: class extends FakeFrameSource {
            startSendingFrames() {
                frames.screen++;
            }
        },
    });
    context.AppState.liveVideoOutputManager.initMediaSource = () => {};
    const api = context.AppState.geminiLiveApi;
    // A WebRTC session with the mic on; closing the peer connection stops its mic.
    let webRtcMicLive = true;
    api.webRtcManager = {
        close({ keepLocalMedia = false } = {}) {
            if (!keepLocalMedia) webRtcMicLive = false;
        },
        stopMicrophone() {},
    };
    api.transportMode = "webrtc";
    element("micBtn").hidden = false;
    element("micOffBtn").hidden = true;

    api.fallBackToWebSocketMedia(); // The resumed session's setupComplete had no SDP answer.
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(webRtcMicLive, false);
    assert.equal(mic.starts, 1, "the mic restarts on the WebSocket");
    assert.deepEqual(
        meterStreams.map((stream) => stream.id),
        ["websocket mic"]
    );
    assert.equal(element("micBtn").hidden, false);
    assert.deepEqual(frames, { camera: 1, screen: 1 });

    // With the mic off, the fallback leaves it off.
    element("micBtn").hidden = true;
    element("micOffBtn").hidden = false;
    api.transportMode = "webrtc";
    api.fallBackToWebSocketMedia();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(mic.starts, 1);
});

/** loadApp with a WebRTC manager stand-in that records what it was told. */
function loadWithWebRtcManager(globals = {}) {
    const webRtc = {
        videoTrack: null,
        detached: [],
        micStops: 0,
        detachVideoStream() {
            this.detached.push(this.videoTrack);
            this.videoTrack = null;
        },
        stopMicrophone() {
            this.micStops++;
        },
    };
    const app = loadApp({
        GeminiLiveAPI: class extends FakeGeminiLiveAPI {
            constructor(...args) {
                super(...args);
                this.webRtcManager = webRtc;
            }
        },
        MicLevelMeter: class {
            start() {}
            stop() {}
        },
        LiveAudioInputManager: class {
            recordChunk() {}
            disconnectMicrophone() {}
        },
        ...globals,
    });
    return { ...app, webRtc, dialogText: () => app.element("dialogMessage").textContent };
}

test("a WebRTC microphone that stops on its own is turned off; a mic already off is left alone", () => {
    const { element, webRtc, dialogText } = loadWithWebRtcManager();
    element("micBtn").hidden = true; // Off: a late "ended" changes nothing.
    webRtc.onMicrophoneEnded();
    assert.equal(webRtc.micStops, 0);
    assert.equal(dialogText(), undefined);

    element("micBtn").hidden = false;
    element("micOffBtn").hidden = true;
    webRtc.onMicrophoneEnded();
    assert.equal(webRtc.micStops, 1);
    assert.equal(element("micBtn").hidden, true);
    assert.equal(element("micOffBtn").hidden, false);
    assert.match(dialogText(), /^The microphone stopped/);
});

test("a camera that stops on its own stops the WebRTC video and says why; Stop sharing doesn't ask", () => {
    const { context, element, webRtc, dialogText } = loadWithWebRtcManager();
    const camera = { kind: "video" };
    webRtc.videoTrack = camera;
    element("cameraBtn").hidden = false;
    element("cameraOffBtn").hidden = true;
    context.AppState.liveVideoManager.onEnded(camera);
    assert.deepEqual(webRtc.detached, [camera]);
    assert.equal(element("cameraBtn").hidden, true);
    assert.equal(element("cameraOffBtn").hidden, false);
    assert.match(dialogText(), /^The camera stopped/);

    element("dialogMessage").textContent = undefined;
    const screen = { kind: "video" };
    webRtc.videoTrack = screen;
    context.AppState.liveScreenManager.onEnded({ kind: "video" }); // Not the one being sent.
    assert.deepEqual(webRtc.detached, [camera]);
    context.AppState.liveScreenManager.onEnded(screen);
    assert.deepEqual(webRtc.detached, [camera, screen]);
    assert.equal(dialogText(), undefined); // The user ended the share themselves.
});

test("a camera that fails to start stops the WebRTC video the screen share or old camera was sending", async () => {
    const tracks = { screen: { kind: "video", readyState: "live" }, camera: { kind: "video", readyState: "live" } };
    let cameraError = null;
    const { context, element, webRtc, dialogText } = loadWithWebRtcManager({
        console: { error() {} },
        navigator: {},
        requestAnimationFrame: () => 0,
        LiveVideoManager: class extends FakeFrameSource {
            stopWebcam() {
                if (this.stream) tracks.camera.readyState = "ended";
                this.stream = null;
            }
            async startWebcam() {
                if (cameraError) throw cameraError;
                tracks.camera.readyState = "live";
                this.stream = { getVideoTracks: () => [tracks.camera] };
            }
        },
        LiveScreenManager: class extends FakeFrameSource {
            stopCapture() {
                tracks.screen.readyState = "ended";
            }
        },
    });
    context.AppState.geminiLiveApi.transportMode = "webrtc";
    webRtc.attachVideoStream = async (stream) => {
        webRtc.videoTrack = stream.getVideoTracks()[0];
    };

    // Screen shared, then the camera can't be opened.
    webRtc.videoTrack = tracks.screen;
    cameraError = new Error("Device in use");
    await context.startCameraCapture();
    assert.equal(tracks.screen.readyState, "ended");
    assert.deepEqual(webRtc.detached, [tracks.screen]);
    assert.equal(webRtc.videoTrack, null);
    assert.equal(dialogText(), "Could not start the camera: Device in use");
    assert.equal(element("cameraBtn").hidden, true);

    // Camera on, then a switch to a camera that can't be opened.
    cameraError = null;
    await context.startCameraCapture();
    assert.equal(webRtc.videoTrack, tracks.camera);
    cameraError = new Error("Device in use");
    await context.startCameraCapture();
    assert.equal(tracks.camera.readyState, "ended");
    assert.deepEqual(webRtc.detached, [tracks.screen, tracks.camera]);
    assert.equal(webRtc.videoTrack, null);
});

test("a camera or screen started over WebRTC sends frames if media falls back to the WebSocket during its prompt", async () => {
    const prompts = [];
    const prompt = () => {
        const pending = Promise.withResolvers();
        prompts.push(pending);
        return pending.promise;
    };
    const { context, element, webRtc } = loadWithWebRtcManager({
        navigator: {},
        requestAnimationFrame: () => 0,
        LiveVideoManager: class extends FakeFrameSource {
            stopWebcam() {
                this.stream = null;
            }
            async startWebcam({ sendFrames }) {
                await prompt();
                this.stream = { getVideoTracks: () => [{ kind: "video" }] };
                if (sendFrames) this.startSendingFrames();
            }
        },
        LiveScreenManager: class extends FakeFrameSource {
            stopCapture() {
                this.stream = null;
            }
            async startCapture({ sendFrames }) {
                await prompt();
                this.stream = { getVideoTracks: () => [{ kind: "video" }] };
                if (sendFrames) this.startSendingFrames();
                return true;
            }
        },
    });
    const api = context.AppState.geminiLiveApi;
    const camera = context.AppState.liveVideoManager;
    const screen = context.AppState.liveScreenManager;
    context.AppState.liveVideoOutputManager = { initMediaSource() {} };
    element("micBtn").hidden = true; // Mic off: the fallback leaves it alone.
    let attachCalls = 0;
    webRtc.attachVideoStream = async (stream) => {
        attachCalls++;
        webRtc.videoTrack = stream.getVideoTracks()[0];
    };
    const fallBack = () => {
        api.transportMode = "websocket";
        webRtc.videoTrack = null;
        api.onTransportFallback();
    };

    // Still WebRTC when the camera opens: the track goes over the peer connection.
    api.transportMode = "webrtc";
    const onWebRtc = context.startCameraCapture();
    prompts[0].resolve();
    await onWebRtc;
    assert.equal(camera.sendingFrames, false);
    assert.equal(attachCalls, 1);
    assert.ok(webRtc.videoTrack);

    // Falls back while the camera prompt is open: sends frames, doesn't attach to the closed manager.
    camera.stream = null;
    const camStart = context.startCameraCapture();
    fallBack();
    prompts[1].resolve();
    await camStart;
    assert.equal(camera.sendingFrames, true);
    assert.equal(attachCalls, 1);
    assert.equal(webRtc.videoTrack, null);

    // Same for the screen picker.
    api.transportMode = "webrtc";
    const screenStart = context.startScreenCapture();
    fallBack();
    prompts[2].resolve();
    await screenStart;
    assert.equal(screen.sendingFrames, true);
    assert.equal(attachCalls, 1);
    assert.equal(webRtc.videoTrack, null);
});

test("startScreenCapture handles attachVideoStream failures by stopping the share, detaching video, and showing a dialog", async () => {
    const tracks = { camera: { kind: "video", readyState: "live" }, screen: { kind: "video", readyState: "live" } };
    let stopCaptureCalls = 0;
    const { context, element, webRtc, dialogText } = loadWithWebRtcManager({
        console: { error() {} },
        navigator: {},
        requestAnimationFrame: () => 0,
        LiveVideoManager: class extends FakeFrameSource {
            stopWebcam() {
                if (this.stream) tracks.camera.readyState = "ended";
                this.stream = null;
            }
        },
        LiveScreenManager: class extends FakeFrameSource {
            stopCapture() {
                stopCaptureCalls++;
                if (this.stream) tracks.screen.readyState = "ended";
                this.stream = null;
            }
            async startCapture() {
                tracks.screen.readyState = "live";
                this.stream = { getVideoTracks: () => [tracks.screen] };
                return true;
            }
        },
    });
    context.AppState.geminiLiveApi.transportMode = "webrtc";
    context.AppState.liveVideoManager.stream = { getVideoTracks: () => [tracks.camera] };
    element("cameraBtn").hidden = false;
    webRtc.videoTrack = tracks.camera;
    webRtc.attachVideoStream = async () => {
        throw Object.assign(new Error("sender rejected track"), { name: "InvalidModificationError" });
    };

    await context.startScreenCapture();

    assert.equal(stopCaptureCalls, 1);
    assert.equal(tracks.screen.readyState, "ended");
    assert.equal(tracks.camera.readyState, "ended");
    assert.equal(context.AppState.liveScreenManager.stream, null);
    assert.equal(context.AppState.liveScreenManager.sendingFrames, false);
    assert.equal(element("cameraBtn").hidden, true);
    assert.deepEqual(webRtc.detached, [tracks.camera]);
    assert.equal(webRtc.videoTrack, null);
    assert.equal(dialogText(), "Could not share the screen: sender rejected track");
});

test("superseded startCameraCapture and startScreenCapture attachVideoStream failures do not detach the active video source", async () => {
    const camTrack = { kind: "video", id: "cam-1", readyState: "live" };
    const scrTrack = { kind: "video", id: "scr-1", readyState: "live" };
    const camTrack2 = { kind: "video", id: "cam-2", readyState: "live" };
    let camStarts = 0;
    const { context, element, webRtc, dialogText } = loadWithWebRtcManager({
        console: { error() {} },
        navigator: {},
        requestAnimationFrame: () => 0,
        LiveVideoManager: class extends FakeFrameSource {
            stopWebcam() {
                this.stream = null;
            }
            async startWebcam() {
                const track = camStarts++ === 0 ? camTrack : camTrack2;
                this.stream = { getVideoTracks: () => [track] };
            }
        },
        LiveScreenManager: class extends FakeFrameSource {
            stopCapture() {
                this.stream = null;
            }
            async startCapture() {
                this.stream = { getVideoTracks: () => [scrTrack] };
                return true;
            }
        },
    });
    context.AppState.geminiLiveApi.transportMode = "webrtc";
    const attaches = [];
    webRtc.attachVideoStream = (stream) => {
        webRtc.videoTrack = stream.getVideoTracks()[0];
        const deferred = Promise.withResolvers();
        attaches.push(deferred);
        return deferred.promise;
    };

    // F1a: camera attach hangs, screen share takes over and attaches, then stale camera attach rejects.
    const tick = () => new Promise((r) => setImmediate(r));
    const cam1 = context.startCameraCapture();
    await tick();
    assert.equal(attaches.length, 1);

    const scr1 = context.startScreenCapture();
    await tick();
    assert.equal(attaches.length, 2);
    attaches[1].resolve();
    await scr1;
    assert.equal(webRtc.videoTrack, scrTrack);

    attaches[0].reject(new Error("InvalidStateError: camera track stopped"));
    await cam1;
    assert.equal(webRtc.videoTrack, scrTrack);
    assert.deepEqual(webRtc.detached, []);
    assert.equal(dialogText(), undefined);

    // F1b: screen share attach hangs, camera takes over and attaches, then stale screen attach rejects.
    const scr2 = context.startScreenCapture();
    await tick();
    assert.equal(attaches.length, 3);

    element("cameraBtn").hidden = false;
    const cam2 = context.startCameraCapture();
    await tick();
    assert.equal(attaches.length, 4);
    attaches[3].resolve();
    await cam2;
    assert.equal(webRtc.videoTrack, camTrack2);

    attaches[2].reject(new Error("InvalidStateError: screen track stopped"));
    await scr2;
    assert.equal(webRtc.videoTrack, camTrack2);
    assert.deepEqual(webRtc.detached, []);
    assert.equal(element("cameraBtn").hidden, false);
    assert.equal(dialogText(), undefined);

    // Turning the camera off while attachVideoStream is pending suppresses a stale attach rejection.
    const cam3 = context.startCameraCapture();
    await tick();
    assert.equal(attaches.length, 5);
    context.cameraBtnClick();
    attaches[4].reject(new Error("sender closed"));
    await cam3;
    assert.equal(dialogText(), undefined);
});

test("superseded startCameraCapture during getUserMedia does not re-attach the newer camera, and a cancelled screen picker leaves camera in flight", async () => {
    const prompts = [];
    let screenCancel = false;
    const camTracks = [
        { kind: "video", id: "cam-1" },
        { kind: "video", id: "cam-2" },
        { kind: "video", id: "cam-3" },
    ];
    let enumerateCalls = 0;
    const { context, webRtc } = loadWithWebRtcManager({
        navigator: {
            mediaDevices: {
                async enumerateDevices() {
                    enumerateCalls++;
                    return [];
                },
            },
        },
        requestAnimationFrame: () => 0,
        LiveVideoManager: class extends FakeFrameSource {
            constructor(...args) {
                super(...args);
                this.generation = 0;
            }
            stopWebcam() {
                this.generation++;
                this.stream = null;
            }
            async startWebcam() {
                const gen = ++this.generation;
                const deferred = Promise.withResolvers();
                prompts.push({ gen, deferred, track: camTracks[prompts.length] });
                await deferred.promise;
                if (gen !== this.generation) return;
                this.stream = { getVideoTracks: () => [camTracks[prompts.findIndex((p) => p.gen === gen)]] };
            }
        },
        LiveScreenManager: class extends FakeFrameSource {
            stopCapture() {
                this.stream = null;
            }
            async startCapture() {
                if (screenCancel) throw Object.assign(new Error("cancelled"), { name: "NotAllowedError" });
                return false;
            }
        },
    });
    context.AppState.geminiLiveApi.transportMode = "webrtc";
    let attachCalls = 0;
    webRtc.attachVideoStream = async (stream) => {
        attachCalls++;
        webRtc.videoTrack = stream.getVideoTracks()[0];
    };

    // Two overlapping camera starts: second finishes first, first finishes late and must be a no-op.
    const cam1 = context.startCameraCapture();
    const cam2 = context.startCameraCapture();
    assert.equal(prompts.length, 2);
    prompts[1].deferred.resolve();
    await cam2;
    assert.equal(attachCalls, 1);
    assert.equal(webRtc.videoTrack, camTracks[1]);
    const enumAfterSecond = enumerateCalls;

    prompts[0].deferred.resolve();
    await cam1;
    assert.equal(attachCalls, 1);
    assert.equal(enumerateCalls, enumAfterSecond);

    // Cancelling the screen picker while a camera prompt is open must not invalidate the camera start.
    screenCancel = true;
    const cam3 = context.startCameraCapture();
    assert.equal(prompts.length, 3);
    await context.startScreenCapture();
    prompts[2].deferred.resolve();
    await cam3;
    assert.equal(attachCalls, 2);
    assert.equal(webRtc.videoTrack, camTracks[2]);
});

test("superseded WebRTC startAudioInput replaceTrack failure does not stop the newer mic or show a dialog", async () => {
    const starts = [];
    let stopMicCalls = 0;
    let meterStarts = 0;
    const { context, element, webRtc, dialogText } = loadWithWebRtcManager({
        console: { error() {} },
        navigator: {},
        requestAnimationFrame: () => 0,
        MicLevelMeter: class {
            start() {
                meterStarts++;
            }
            stop() {}
        },
    });
    context.AppState.geminiLiveApi.transportMode = "webrtc";
    webRtc.startMicrophone = () => {
        const stream = { id: `mic-${starts.length + 1}` };
        webRtc.micStream = stream;
        const deferred = Promise.withResolvers();
        starts.push({ stream, deferred });
        return deferred.promise;
    };
    webRtc.stopMicrophone = () => {
        stopMicCalls++;
        webRtc.micStream = null;
    };

    // Mic 1 hangs in replaceTrack, mic 2 supersedes and succeeds, then mic 1 rejects.
    element("micBtn").hidden = false;
    element("micOffBtn").hidden = true;
    const mic1 = context.startAudioInput();
    const mic2 = context.startAudioInput();
    assert.equal(starts.length, 2);
    starts[1].deferred.resolve();
    await mic2;
    assert.equal(meterStarts, 1);

    starts[0].deferred.reject(new Error("InvalidStateError: track stopped"));
    await mic1;
    assert.equal(element("micBtn").hidden, false);
    assert.equal(webRtc.micStream, starts[1].stream);
    assert.equal(stopMicCalls, 0);
    assert.equal(dialogText(), undefined);

    // Turning the mic off while startMicrophone is pending also suppresses a late rejection.
    const mic3 = context.startAudioInput();
    context.micBtnClick();
    assert.equal(stopMicCalls, 1);
    starts[2].deferred.reject(new Error("track stopped"));
    await mic3;
    assert.equal(dialogText(), undefined);
});

test("superseded startAudioInput during getUserMedia does not restart MicLevelMeter or mark WebSocket stream active", async () => {
    const prompts = [];
    let meterStarts = 0;
    const { context, element } = loadApp({
        navigator: {},
        requestAnimationFrame: () => 0,
        MicLevelMeter: class {
            start() {
                meterStarts++;
            }
            stop() {}
        },
        LiveAudioInputManager: class {
            constructor() {
                this.generation = 0;
                this.stream = null;
                this.processor = null;
            }
            recordChunk() {}
            disconnectMicrophone() {
                this.generation++;
                this.stream = null;
                this.processor = null;
            }
            async updateAudioInterval() {
                this.disconnectMicrophone();
                const gen = ++this.generation;
                const deferred = Promise.withResolvers();
                prompts.push({ gen, deferred });
                await deferred.promise;
                if (gen !== this.generation) return;
                this.stream = { id: `ws-mic-${gen}` };
                this.processor = { id: gen };
            }
        },
    });
    const api = context.AppState.geminiLiveApi;
    api.transportMode = "websocket";
    api.isSetupComplete = true;
    element("micBtn").hidden = false;
    element("micOffBtn").hidden = true;

    // Overlapped mic switch: second resolves first, first resolves late and must not restart the meter.
    const mic1 = context.startAudioInput();
    const mic2 = context.startAudioInput();
    assert.equal(prompts.length, 2);
    prompts[1].deferred.resolve();
    await mic2;
    assert.equal(meterStarts, 1);
    assert.equal(context.AppState.wsAudioStreamActive, true);

    prompts[0].deferred.resolve();
    await mic1;
    assert.equal(meterStarts, 1);

    // Stopping the mic while a start is pending prevents it from marking wsAudioStreamActive when it resolves.
    const mic3 = context.startAudioInput();
    context.stopAudioInput();
    assert.equal(context.AppState.wsAudioStreamActive, false);
    prompts[2].deferred.resolve();
    await mic3;
    assert.equal(context.AppState.wsAudioStreamActive, false);
    assert.equal(meterStarts, 1);
});

/**
 * A connected session whose function-response simulator answers when the test
 * says; `timers` holds the callbacks script.js scheduled.
 */
function loadFunctionCalls({ abortRejects = true } = {}) {
    const timers = [];
    const errors = [];
    const controllers = [];
    class TrackedAbortController extends AbortController {
        constructor() {
            super();
            controllers.push(this);
        }
    }
    const app = loadApp({
        AbortController: TrackedAbortController,
        clearInterval() {},
        setTimeout: (callback, ms) => timers.push({ callback, ms }) - 1,
        clearTimeout: (id) => {
            if (timers[id]) timers[id].cleared = true;
        },
        console: {
            log() {},
            warn() {},
            error: (...args) =>
                errors.push(
                    args
                        .map((a) => {
                            try {
                                return String(a);
                            } catch {
                                return "[unprintable]";
                            }
                        })
                        .join(" ")
                ),
        },
    });
    const { AppState } = app.context;
    const api = AppState.geminiLiveApi;
    api.webSocket = {};
    api.sessionId = "s-1";
    api.frUrl = "/api/post_endpoint";
    // Match real GeminiLiveAPI: disconnect() clears webSocket but keeps sessionId.
    api.disconnect = () => {
        api.webSocket = null;
        api.isSetupComplete = false;
    };
    api.resume = async () => {
        api.webSocket = null;
        api.sessionId = "s-2";
        api.isSetupComplete = false;
    };
    AppState.micLevelMeter.stop = () => {};
    AppState.liveAudioInputManager.disconnectMicrophone = () => {};
    AppState.liveVideoManager.stopWebcam = () => {};
    AppState.liveScreenManager.stopCapture = () => {};
    AppState.liveAudioOutputManager.clear = () => {};
    AppState.liveAudioOutputManager.close = () => {};
    Object.assign(AppState.liveVideoOutputManager, {
        getRecordings: () => [],
        clearRecordedChunks() {},
        resetPlayer() {},
        initMediaSource() {},
    });
    const posts = [];
    api.sendPostRequest = (url, data, { signal }) =>
        new Promise((resolve, reject) => {
            posts.push({ name: data.functionName, signal, resolve, reject });
            if (abortRejects) {
                signal.addEventListener("abort", () => reject(new Error("aborted")));
            }
        });
    api.sendMessage = (message) => api.sent.push(message);
    const chat = [];
    app.element("text-chat").appendChild = (line) => chat.push(line.textContent);
    return { ...app, api, posts, timers, chat, errors, controllers };
}

/** Lets the awaits between one simulator answer and the next request run. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("a function call the server cancels is aborted and not answered", async () => {
    const { context, api, posts } = loadFunctionCalls();
    const done = context.handleFunctionCallRequest([
        { id: "c1", name: "slow", args: {} },
        { id: "c2", name: "next", args: {} },
    ]);
    assert.equal(posts.length, 1);
    context.handleReceiveResponse({ type: "FUNCTION_CALL_CANCELLATION", data: ["c1"] });
    assert.equal(posts[0].signal.aborted, true);
    await settle();
    posts[1].resolve({ response: "ok" });
    await done;
    assert.deepEqual(
        plainJson(api.sent.map((m) => m.toolResponse.functionResponses.map((r) => r.id))),
        [["c2"]]
    );
});

test("calls cancelled before or after their simulation get no response", async () => {
    const { context, api, posts, chat } = loadFunctionCalls();
    const done = context.handleFunctionCallRequest([
        { id: "c1", name: "first" },
        { id: "c2", name: "second" },
        { id: "c3", name: "third" },
    ]);
    posts[0].resolve({ response: "one" });
    await settle();
    // c1 has its answer; c2 is being simulated; c3 hasn't started.
    context.handleReceiveResponse({ type: "FUNCTION_CALL_CANCELLATION", data: ["c1", "c3"] });
    posts[1].resolve({ response: "two" });
    await done;
    assert.deepEqual(
        posts.map((p) => p.name),
        ["first", "second"]
    );
    assert.deepEqual(
        plainJson(api.sent.map((m) => m.toolResponse.functionResponses.map((r) => r.id))),
        [["c2"]]
    );
    assert.ok(chat.includes("Function calls cancelled: c1, c3"));

    // Once every call is cancelled, nothing is sent.
    const all = context.handleFunctionCallRequest([{ id: "c4", name: "fourth" }]);
    context.handleReceiveResponse({ type: "FUNCTION_CALL_CANCELLATION", data: ["c4"] });
    await all;
    assert.equal(api.sent.length, 1);
});

test("a simulator that doesn't answer times out, and the model still gets a response", async () => {
    const { context, api, posts, timers, chat } = loadFunctionCalls();
    const done = context.handleFunctionCallRequest([{ id: "c1", name: "hung" }]);
    assert.equal(posts.length, 1);
    assert.equal(timers.length, 1);
    assert.equal(timers[0].ms, 30000);
    timers[0].callback();
    await done;
    assert.deepEqual(plainJson(api.sent), [
        {
            toolResponse: {
                functionResponses: [
                    { id: "c1", name: "hung", response: { error: "the simulator didn't answer within 30 s" } },
                ],
            },
        },
    ]);
    assert.ok(chat.includes("Function hung failed: the simulator didn't answer within 30 s"));
});

test("an answered call clears its timeout", async () => {
    const { context, api, posts, timers } = loadFunctionCalls();
    const done = context.handleFunctionCallRequest([{ id: "c1", name: "quick" }]);
    posts[0].resolve({ response: "ok" });
    await done;
    assert.equal(timers[0].cleared, true);
    assert.deepEqual(plainJson(api.sent[0].toolResponse.functionResponses[0].response), {
        result: { response: "ok" },
    });
});

test("endSession() aborts in-flight function-simulator calls, clears timers, and posts no failure", async () => {
    const { context, api, posts, timers, chat, errors } = loadFunctionCalls();
    const done = context.handleFunctionCallRequest([
        { id: "c1", name: "slow", args: {} },
        { id: "c2", name: "next", args: {} },
    ]);
    assert.equal(posts.length, 1);

    context.endSession();
    await done;

    assert.equal(posts.length, 1, "subsequent call in batch must not start after endSession");
    assert.equal(posts[0].signal.aborted, true);
    assert.equal(posts[0].signal.reason, "disconnected");
    assert.equal(timers[0].cleared, true);
    assert.deepEqual(api.sent, []);
    assert.deepEqual(
        chat.filter((line) => /failed:|connection was replaced/i.test(line)),
        []
    );
    assert.deepEqual(errors, []);
});

test("a late 404 after endSession() posts no function-failed error, even for calls without an ID", async () => {
    const { context, api, posts, chat, errors } = loadFunctionCalls({ abortRejects: false });
    const doneWithId = context.handleFunctionCallRequest([{ id: "c1", name: "withId", args: {} }]);
    const doneNoId = context.handleFunctionCallRequest([{ name: "noId", args: {} }]);
    assert.equal(posts.length, 2);

    context.endSession();
    assert.equal(posts[0].signal.aborted, true);
    assert.equal(posts[1].signal.aborted, true);

    posts[0].reject(new Error("HTTP 404: Unknown session"));
    posts[1].reject(new Error("HTTP 404: Unknown session"));
    await Promise.all([doneWithId, doneNoId]);

    assert.deepEqual(api.sent, []);
    assert.deepEqual(
        chat.filter((line) => /failed:|connection was replaced/i.test(line)),
        []
    );
    assert.deepEqual(errors, []);
});

test("reconnecting right after endSession() does not post a connection-replaced notice for old calls", async () => {
    const { context, element, api, posts, chat, errors } = loadFunctionCalls();
    const done = context.handleFunctionCallRequest([{ id: "c1", name: "slow", args: {} }]);

    context.endSession();
    // Simulate an immediate Connect before handleFunctionCallRequest resumes.
    element("disconnected").hidden = true;
    api.webSocket = {};
    api.sessionId = "s-2";
    await done;

    assert.equal(posts[0].signal.aborted, true);
    assert.deepEqual(api.sent, []);
    assert.deepEqual(
        chat.filter((line) => /failed:|connection was replaced/i.test(line)),
        []
    );
    assert.deepEqual(errors, []);
});

test("a GoAway resume aborts in-flight simulator calls immediately and posts the connection-replaced notice", async () => {
    const { context, api, posts, timers, chat, errors } = loadFunctionCalls();
    const done = context.handleFunctionCallRequest([
        { id: "c1", name: "slow", args: {} },
        { id: "c2", name: "next", args: {} },
    ]);
    assert.equal(posts.length, 1);

    await context.handleSessionResumptionReconnect();
    await done;

    assert.equal(posts.length, 1, "subsequent call in batch must not start after resume");
    assert.equal(posts[0].signal.aborted, true);
    assert.equal(posts[0].signal.reason, "replaced");
    assert.equal(timers[0].cleared, true);
    assert.deepEqual(api.sent, []);
    assert.deepEqual(
        chat.filter((line) => /failed:/i.test(line)),
        []
    );
    assert.ok(
        chat.some((line) => /The connection was replaced while function calls were running/.test(line)),
        `expected connection-replaced notice, got: ${JSON.stringify(chat)}`
    );
    assert.deepEqual(errors, []);
});

test("endSession() after a simulator timeout still suppresses the stale chat error and replaced notice", async () => {
    const { context, element, api, posts, timers, chat } = loadFunctionCalls({ abortRejects: false });
    const done = context.handleFunctionCallRequest([{ id: "c1", name: "hung", args: {} }]);

    // Timer fires first (locking signal.reason to "timeout"), then Disconnect + Connect happen
    // before the request rejection settles.
    timers[0].callback();
    assert.equal(posts[0].signal.reason, "timeout");
    context.endSession();
    element("disconnected").hidden = true;
    api.webSocket = {};
    api.sessionId = "s-2";
    posts[0].reject(new Error("aborted"));
    await done;

    assert.deepEqual(api.sent, []);
    assert.deepEqual(
        chat.filter((line) => /failed:|connection was replaced/i.test(line)),
        []
    );
});

test("cancelling a timed-out call mid-batch omits it from toolResponse", async () => {
    const { context, api, posts, timers } = loadFunctionCalls();
    const done = context.handleFunctionCallRequest([
        { id: "c1", name: "hung", args: {} },
        { id: "c2", name: "next", args: {} },
    ]);
    assert.equal(posts.length, 1);

    // c1 times out (locking signal.reason to "timeout") and c2 begins.
    timers[0].callback();
    await settle();
    assert.equal(posts.length, 2);
    assert.equal(posts[0].signal.reason, "timeout");

    // Server cancels c1 while c2 is still running.
    context.handleReceiveResponse({ type: "FUNCTION_CALL_CANCELLATION", data: ["c1"] });
    posts[1].resolve({ response: "ok" });
    await done;

    assert.deepEqual(
        plainJson(api.sent.map((m) => m.toolResponse.functionResponses.map((r) => r.id))),
        [["c2"]]
    );
});

test("cancelling every call after an earlier call timed out sends no toolResponse and suppresses replaced notice", async () => {
    const { context, api, posts, timers, chat } = loadFunctionCalls();
    const done = context.handleFunctionCallRequest([
        { id: "c1", name: "hung", args: {} },
        { id: "c2", name: "next", args: {} },
    ]);
    timers[0].callback();
    await settle();
    assert.equal(posts.length, 2);

    context.handleReceiveResponse({ type: "FUNCTION_CALL_CANCELLATION", data: ["c1", "c2"] });
    await done;
    assert.deepEqual(api.sent, []);

    // Also when a GoAway resume replaces the socket after all calls were cancelled.
    const replaced = loadFunctionCalls({ abortRejects: false });
    const done2 = replaced.context.handleFunctionCallRequest([
        { id: "c1", name: "hung", args: {} },
        { id: "c2", name: "next", args: {} },
    ]);
    replaced.timers[0].callback();
    replaced.posts[0].reject(new Error("aborted"));
    await settle();
    assert.equal(replaced.posts.length, 2);

    replaced.context.handleReceiveResponse({ type: "FUNCTION_CALL_CANCELLATION", data: ["c1", "c2"] });
    await replaced.context.handleSessionResumptionReconnect();
    replaced.posts[1].reject(new Error("aborted"));
    await done2;

    assert.deepEqual(replaced.api.sent, []);
    assert.deepEqual(
        replaced.chat.filter((line) => /connection was replaced/i.test(line)),
        []
    );
    assert.ok(chat.includes("Function calls cancelled: c1, c2"));
});

test("cancelling a call after its timeout fired but before rejection settles suppresses failure and response", async () => {
    const { context, api, posts, timers, chat } = loadFunctionCalls({ abortRejects: false });
    const done = context.handleFunctionCallRequest([{ id: "c1", name: "hung", args: {} }]);

    timers[0].callback();
    assert.equal(posts[0].signal.reason, "timeout");
    context.handleReceiveResponse({ type: "FUNCTION_CALL_CANCELLATION", data: ["c1"] });
    posts[0].reject(new Error("aborted"));
    await done;

    assert.deepEqual(api.sent, []);
    assert.deepEqual(
        chat.filter((line) => /failed:/i.test(line)),
        []
    );
});

test("fcScheduling is snapshotted at Connect and ignores mid-session select changes", async () => {
    const posts = [];
    const app = loadApp({
        AbortController,
        clearInterval() {},
        setTimeout: () => 0,
        clearTimeout() {},
        getAvatarVideoElement: () => null,
        GeminiLiveAPI: class extends FakeGeminiLiveAPI {
            constructor(...args) {
                super(...args);
                return new Proxy(this, { get: (target, name) => (name in target ? target[name] : () => {}) });
            }
        },
    });
    const { context, element } = app;
    const { AppState } = context;
    const api = AppState.geminiLiveApi;
    AppState.liveAudioOutputManager.resume = () => {};
    AppState.liveVideoOutputManager.clearRecordedChunks = () => {};
    AppState.liveVideoOutputManager.getRecordings = () => [];
    element("text-chat").appendChild = () => {};
    element("location").value = "us-central1";
    api.sendPostRequest = (url, data, { signal }) =>
        new Promise((resolve) => {
            posts.push({ name: data.functionName, signal, resolve });
        });
    api.sendMessage = (message) => api.sent.push(message);

    // Connect with NON_BLOCKING + INTERRUPT, then change the selects mid-session.
    element("toolBehavior").value = "NON_BLOCKING";
    element("fcScheduling").value = "INTERRUPT";
    context.connectBtnClick();

    api.webSocket = {};
    api.sessionId = "s-1";
    element("fcScheduling").value = "SILENT";
    element("toolBehavior").value = "BLOCKING";

    const first = context.handleFunctionCallRequest([{ id: "c1", name: "lookup", args: {} }]);
    posts[0].resolve({ response: "ok" });
    await first;
    assert.deepEqual(plainJson(api.sent[0].toolResponse.functionResponses[0].response), {
        result: { response: "ok" },
        scheduling: "INTERRUPT",
    });
    assert.equal(api.toolBehavior, "NON_BLOCKING");
    assert.equal(api.fcScheduling, "INTERRUPT");

    // Reconnecting with SILENT + NON_BLOCKING picks up the new snapshot.
    element("toolBehavior").value = "NON_BLOCKING";
    element("fcScheduling").value = "SILENT";
    context.connectBtnClick();
    api.webSocket = {};
    api.sessionId = "s-2";
    element("fcScheduling").value = "WHEN_IDLE";

    const second = context.handleFunctionCallRequest([{ id: "c2", name: "lookup", args: {} }]);
    posts[1].resolve({ response: "ok2" });
    await second;
    assert.deepEqual(plainJson(api.sent[1].toolResponse.functionResponses[0].response), {
        result: { response: "ok2" },
        scheduling: "SILENT",
    });

    // Reconnecting with BLOCKING omits scheduling even if the select changes mid-session.
    element("toolBehavior").value = "BLOCKING";
    element("fcScheduling").value = "INTERRUPT";
    context.connectBtnClick();
    api.webSocket = {};
    api.sessionId = "s-3";
    element("toolBehavior").value = "NON_BLOCKING";

    const third = context.handleFunctionCallRequest([{ id: "c3", name: "lookup", args: {} }]);
    posts[2].resolve({ response: "ok3" });
    await third;
    assert.deepEqual(plainJson(api.sent[2].toolResponse.functionResponses[0].response), {
        result: { response: "ok3" },
    });
});

/** Objects from the VM context have another realm's prototypes. */
function plainJson(value) {
    return JSON.parse(JSON.stringify(value));
}

test("camera and screen frames are sent at the clamped video interval", async () => {
    const started = [];
    const { context, element } = loadApp({
        navigator: {},
        requestAnimationFrame: () => 0, // Device lists refresh once the camera starts.
        LiveVideoManager: class extends FakeFrameSource {
            stopWebcam() {}
            async startWebcam() {
                started.push(["camera", this.intervalMs]);
            }
        },
        LiveScreenManager: class extends FakeFrameSource {
            stopCapture() {}
            async startCapture() {
                started.push(["screen", this.intervalMs]);
                return false; // Dropped, so the test needs no camera stand-in to stop.
            }
        },
    });
    // parseInt read "-5" as -5 and "1e3" as 1: a 1024 px JPEG every few ms.
    for (const typed of ["-5", "1e3", "3", ""]) {
        element("videoInterval").value = typed;
        await context.startCameraCapture();
        await context.startScreenCapture();
    }
    assert.deepEqual(plainJson(started), [
        ["camera", 400],
        ["screen", 400],
        ["camera", 1000],
        ["screen", 1000],
        ["camera", 100],
        ["screen", 100],
        ["camera", 400],
        ["screen", 400],
    ]);
});

test("an earlier device-list refresh that finishes last doesn't replace a newer list", async () => {
    const enumerations = [];
    const { context, element, document } = loadApp({
        navigator: {
            mediaDevices: {
                enumerateDevices: () => {
                    const pending = Promise.withResolvers();
                    enumerations.push(pending.resolve);
                    return pending.promise;
                },
            },
        },
        requestAnimationFrame: () => 0,
    });
    // An md-select-option holds its label in a headline <div>.
    document.createElement = (tag) => {
        const node = fakeElement("");
        node.appendChild = (headline) => {
            node.textContent = headline.textContent;
        };
        return tag === "div" ? {} : node;
    };
    const options = (id) => {
        const select = element(id);
        select.children ??= [];
        select.replaceChildren = () => {
            select.children = [];
        };
        select.appendChild = (option) => select.children.push(option.textContent);
        return () => select.children;
    };
    const mics = options("audioSource");
    const cameras = options("cameraSource");
    const device = (kind, deviceId, label) => ({ kind, deviceId, label });
    const before = [device("audioinput", "mic", "Built-in mic")];
    const after = [...before, device("audioinput", "headset", "Headset"), device("videoinput", "cam", "Webcam")];

    // A device change starts a refresh; the headset's second change starts
    // another, and its enumeration (two calls: cameras and mics) answers first.
    const first = context.refreshDeviceLists();
    const second = context.refreshDeviceLists();
    assert.equal(enumerations.length, 4);
    enumerations[2](after);
    enumerations[3](after);
    await second;
    assert.deepEqual(plainJson(mics()), ["Built-in mic", "Headset"]);
    assert.deepEqual(plainJson(cameras()), ["Webcam"]);

    enumerations[0](before);
    enumerations[1](before);
    await first;
    assert.deepEqual(plainJson(mics()), ["Built-in mic", "Headset"]);
    assert.deepEqual(plainJson(cameras()), ["Webcam"]);
});

test("a typed interval is replaced by the one the app will use", () => {
    const { context, element, document } = loadApp();
    document.querySelector = (selector) => (selector.startsWith("#") ? element(selector.slice(1)) : null);
    context.initDOMEventListeners();
    const change = (id, typed) => {
        const field = element(id);
        field.value = typed;
        for (const listener of field.listeners.change) listener({ target: field });
        return field.value;
    };
    assert.equal(change("audioInterval", "5000"), "1000");
    assert.equal(change("audioInterval", "1e2"), "100");
    assert.equal(change("audioInterval", ""), "200");
    assert.equal(change("videoInterval", "-5"), "400");
    assert.equal(change("videoInterval", "7"), "100");
});

test("multi-part avatar recordings become links, released by the next Connect", () => {
    const urls = { created: [], revoked: [] };
    const { context, element, document } = loadApp({
        URL: {
            createObjectURL(blob) {
                urls.created.push(blob);
                return `blob:${urls.created.length}`;
            },
            revokeObjectURL: (url) => urls.revoked.push(url),
        },
        getAvatarVideoElement: () => null, // From live-media-manager.js.
        // connectBtnClick configures the session through many setters.
        GeminiLiveAPI: class extends FakeGeminiLiveAPI {
            constructor(...args) {
                super(...args);
                return new Proxy(this, { get: (target, name) => (name in target ? target[name] : () => {}) });
            }
        },
    });
    document.createElement = () => {
        const link = fakeElement("");
        link.removeAttribute = (name) => {
            delete link[name];
        };
        return link;
    };
    const lines = [];
    element("text-chat").appendChild = (line) => {
        line.children = [];
        line.append = (...nodes) => line.children.push(...nodes.filter((node) => typeof node !== "string"));
        lines.push(line);
    };
    let recordings = ["mp4 one", "mp4 two"];
    const { AppState } = context;
    AppState.liveVideoOutputManager.getRecordings = () => recordings;
    AppState.liveVideoOutputManager.clearRecordedChunks = () => {
        recordings = [];
    };
    AppState.liveAudioOutputManager.resume = () => {};
    element("location").value = "us-central1";

    context.setAppStatus("disconnected");
    assert.equal(lines.length, 1);
    const links = lines[0].children;
    assert.deepEqual(urls.created, ["mp4 one", "mp4 two"]);
    assert.deepEqual(links.map((link) => [link.href, link.textContent]), [
        ["blob:1", "part 1"],
        ["blob:2", "part 2"],
    ]);
    assert.match(links[1].download, /^received_video_\d+_part2\.mp4$/);
    assert.deepEqual(urls.revoked, []);

    // A second multi-part session gets its own line rather than collapsing
    // into the first one, which would replace its links.
    context.connectBtnClick();
    assert.deepEqual(urls.revoked, ["blob:1", "blob:2"]);
    assert.deepEqual(links.map((link) => [link.href, link.download, link.textContent]), [
        [undefined, undefined, "part 1 (expired)"],
        [undefined, undefined, "part 2 (expired)"],
    ]);
    recordings = ["mp4 three", "mp4 four"];
    context.setAppStatus("disconnected");
    assert.equal(lines.length, 2);
    assert.equal(lines[0].textContent, "Saved avatar video:");
    assert.deepEqual(lines[1].children.map((link) => link.href), ["blob:3", "blob:4"]);
    context.connectBtnClick();
    assert.deepEqual(urls.revoked, ["blob:1", "blob:2", "blob:3", "blob:4"]);
});

/** A FileReader that reads a Blob-like `{ type, size, bytes }` as a data URL. */
class FakeFileReader {
    async readAsDataURL(blob) {
        const bytes = blob instanceof Blob ? Buffer.from(await blob.arrayBuffer()) : Buffer.from(blob.bytes);
        this.result = `data:${blob.type};base64,${bytes.toString("base64")}`;
        this.onload?.();
        this.onloadend?.();
    }
}

/** An OfflineAudioContext whose decoded audio lasts `durationS`. */
function fakeOfflineAudioContext(durationS) {
    return class {
        constructor(channels, length, sampleRate) {
            this.length = length;
            this.sampleRate = sampleRate;
        }
        async decodeAudioData() {
            return { duration: durationS };
        }
        createBufferSource() {
            return { connect() {}, start() {} };
        }
        async startRendering() {
            const samples = new Float32Array(this.length);
            return { numberOfChannels: 1, length: this.length, sampleRate: this.sampleRate, getChannelData: () => samples };
        }
    };
}

test("a voice sample too long for the setup message is refused; one within the limit is selected", async () => {
    for (const [durationS, selected] of [
        [301, false],
        [12, true],
    ]) {
        const { context, element } = loadApp({ OfflineAudioContext: fakeOfflineAudioContext(durationS), FileReader: FakeFileReader });
        const input = { value: "long.wav", files: [{ name: "long.wav", arrayBuffer: async () => new ArrayBuffer(8) }] };
        await context.handleAudioFileInputChange({ target: input });
        assert.equal(input.value, "");
        const text = element("dialogMessage").textContent;
        if (selected) {
            assert.match(text, /Branded voice "long.wav" is selected/);
            assert.ok(context.AppState.customVoiceBase64.length > 0);
        } else {
            assert.equal(text, 'Could not use "long.wav" as a voice sample: it is 5.1 min long; samples are limited to 5 min.');
            assert.equal(context.AppState.customVoiceBase64, "");
        }
    }
});

test("an avatar image too large or of an unsupported type is refused and the previous avatar kept", async () => {
    const { context, element } = loadApp({ FileReader: FakeFileReader });
    const choose = async (file) => {
        await context.handleAvatarFileInputChange({ target: { value: file.name, files: [file] } });
        return element("dialogMessage").textContent;
    };
    assert.equal(
        await choose({ name: "big.png", type: "image/png", size: 20 * 1024 * 1024 + 1, bytes: "" }),
        'Could not use "big.png" as the avatar: it is 20.1 MB; images are limited to 20 MB.'
    );
    assert.equal(
        await choose({ name: "face.gif", type: "image/gif", size: 1000, bytes: "" }),
        'Could not use "face.gif" as the avatar: use a PNG, JPEG or WebP image.'
    );
    assert.deepEqual(plainJson(context.AppState.customAvatar), { image: "", mimeType: "image/png" });
    await choose({ name: "face.jpg", type: "image/jpeg", size: 3, bytes: "abc" });
    assert.deepEqual(plainJson(context.AppState.customAvatar), { image: "YWJj", mimeType: "image/jpeg" });
    assert.equal(element("avatarName").textContent, "Avatar: face.jpg");
});

test("empty avatar images are refused and parameterized or uppercase MIME types are normalized", async () => {
    let readerCalls = 0;
    class CountingFileReader extends FakeFileReader {
        readAsDataURL(blob) {
            readerCalls++;
            return super.readAsDataURL(blob);
        }
    }
    let sampleBlob = { type: "IMAGE/PNG; charset=binary", size: 3, bytes: "png" };
    const { context, element } = loadApp({
        FileReader: CountingFileReader,
        fetch: async () => ({ ok: true, blob: async () => sampleBlob }),
    });
    const dialogs = recordDialogs(context);
    element("avatarStockLink").hidden = true;
    element("avatarName").textContent = "Avatar: Piper (stock)";

    // A 0-byte file is refused before reading and leaves the stock avatar untouched.
    await context.handleAvatarFileInputChange({
        target: { value: "empty.png", files: [{ name: "empty.png", type: "image/png", size: 0, bytes: "" }] },
    });
    assert.equal(readerCalls, 0);
    assert.deepEqual(dialogs.splice(0), ['Could not use "empty.png" as the avatar: the image is empty.']);
    assert.deepEqual(plainJson(context.AppState.customAvatar), { image: "", mimeType: "image/png" });
    assert.equal(element("avatarName").textContent, "Avatar: Piper (stock)");
    assert.equal(element("avatarStockLink").hidden, true);

    // Parameterized uppercase MIME types (e.g. from fetch Content-Type) are accepted and normalized.
    await context.useSampleAvatar();
    assert.deepEqual(dialogs.splice(0), []);
    assert.deepEqual(plainJson(context.AppState.customAvatar), { image: "cG5n", mimeType: "image/png" });
    assert.equal(element("avatarName").textContent, "Avatar: sample image");
    assert.equal(element("avatarStockLink").hidden, false);

    await context.handleAvatarFileInputChange({
        target: {
            value: "pic.webp",
            files: [{ name: "pic.webp", type: "  Image/WebP ; version=1 ", size: 3, bytes: "abc" }],
        },
    });
    assert.deepEqual(dialogs.splice(0), []);
    assert.deepEqual(plainJson(context.AppState.customAvatar), { image: "YWJj", mimeType: "image/webp" });
    assert.equal(element("avatarName").textContent, "Avatar: pic.webp");

    // Empty base64 (even with non-zero reported size) is refused and keeps the previous avatar.
    await context.handleAvatarFileInputChange({
        target: { value: "blank.png", files: [{ name: "blank.png", type: "image/png", size: 4, bytes: "" }] },
    });
    assert.deepEqual(dialogs.splice(0), ['Could not use "blank.png" as the avatar: the image is empty.']);
    assert.deepEqual(plainJson(context.AppState.customAvatar), { image: "YWJj", mimeType: "image/webp" });
    assert.equal(element("avatarName").textContent, "Avatar: pic.webp");

    // A 0-byte sample response is refused and keeps the previous avatar.
    sampleBlob = { type: "image/png; charset=binary", size: 0, bytes: "" };
    await context.useSampleAvatar();
    assert.deepEqual(dialogs.splice(0), ["Could not load the sample avatar image: the image is empty."]);
    assert.deepEqual(plainJson(context.AppState.customAvatar), { image: "YWJj", mimeType: "image/webp" });
    assert.equal(element("avatarName").textContent, "Avatar: pic.webp");

    // Non-string MIME type is cleanly rejected with the unsupported-type message.
    await context.handleAvatarFileInputChange({
        target: { value: "notype.png", files: [{ name: "notype.png", type: null, size: 3, bytes: "abc" }] },
    });
    assert.deepEqual(dialogs.splice(0), [
        'Could not use "notype.png" as the avatar: use a PNG, JPEG or WebP image.',
    ]);
    assert.deepEqual(plainJson(context.AppState.customAvatar), { image: "YWJj", mimeType: "image/webp" });
});

test("a voice file over the size limit is refused before it is read", async () => {
    const { context, element } = loadApp({ OfflineAudioContext: fakeOfflineAudioContext(12), FileReader: FakeFileReader });
    let read = false;
    const file = {
        name: "huge.wav",
        size: 200 * 1024 * 1024 + 1,
        arrayBuffer: async () => {
            read = true;
            return new ArrayBuffer(8);
        },
    };
    await context.handleAudioFileInputChange({ target: { value: file.name, files: [file] } });
    assert.equal(read, false);
    assert.equal(
        element("dialogMessage").textContent,
        'Could not use "huge.wav" as a voice sample: it is 200.1 MB; files are limited to 200 MB.'
    );
    assert.equal(context.AppState.customVoiceBase64, "");
});

test("a function declarations file that can't be read is reported, and the same file can be picked again", async () => {
    // Reads through `file.text()`, like the browser's reader reads the file.
    class TextFileReader {
        readAsText(file) {
            file.text().then(
                (text) => {
                    this.result = text;
                    this.onload?.();
                },
                (error) => {
                    this.error = error;
                    this.onerror?.();
                }
            );
        }
    }
    const { context, element } = loadApp({
        FileReader: TextFileReader,
        GeminiLiveAPI: class extends FakeGeminiLiveAPI {
            static toFunctionDeclarations = (json) => (Array.isArray(json) ? json : [json]);
        },
    });
    const notReadable = Object.assign(new Error("The requested file could not be read."), { name: "NotReadableError" });
    let contents = Promise.reject(notReadable);
    contents.catch(() => {});
    const input = { value: "tools.json", files: [{ name: "tools.json", text: () => contents }] };
    await context.handleFcFileInputChange({ target: input });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(
        element("dialogMessage").textContent,
        'Could not use "tools.json": the file can\'t be read (The requested file could not be read.)'
    );
    assert.equal(input.value, "");
    assert.equal(context.AppState.functionCallDefinition, null);

    contents = Promise.resolve('[{"name": "get_weather"}]');
    input.value = "tools.json";
    await context.handleFcFileInputChange({ target: input });
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(element("dialogMessage").textContent, /^Loaded 1 function declaration\(s\) from "tools.json"/);
    assert.equal(element("fcFileName").textContent, "File: tools.json (get_weather)");
    assert.equal(input.value, "");
});

/** Records every message the app shows in its dialog. */
function recordDialogs(context) {
    const dialogs = [];
    const showModal = context.AppUI.showModal;
    context.AppUI.showModal = function (message) {
        dialogs.push(message);
        return showModal.call(this, message);
    };
    return dialogs;
}

test("the last avatar choice wins over a slower earlier one, which shows no dialog", async () => {
    let download = Promise.withResolvers();
    const { context, element } = loadApp({ FileReader: FakeFileReader, fetch: () => download.promise });
    const dialogs = recordDialogs(context);

    // "Use the sample image", then a file picked while the sample downloads.
    const sample = context.useSampleAvatar();
    const file = { name: "face.jpg", type: "image/jpeg", size: 3, bytes: "abc" };
    await context.handleAvatarFileInputChange({ target: { value: file.name, files: [file] } });
    download.resolve({ ok: true, blob: async () => ({ type: "image/png", size: 3, bytes: "png" }) });
    await sample;
    assert.deepEqual(plainJson(context.AppState.customAvatar), { image: "YWJj", mimeType: "image/jpeg" });
    assert.equal(element("avatarName").textContent, "Avatar: face.jpg");

    // A sample that fails after "Use the stock avatar" says nothing.
    download = Promise.withResolvers();
    const failing = context.useSampleAvatar();
    context.useStockAvatar();
    download.resolve({ ok: false, status: 500 });
    await failing;
    assert.deepEqual(plainJson(context.AppState.customAvatar), { image: "", mimeType: "image/png" });
    assert.equal(element("avatarName").textContent, "Avatar: Piper (stock)");
    assert.deepEqual(dialogs, []);
});

test("an avatar chosen while connected applies from the next Connect, not the current session's resumes", async () => {
    const avatars = [];
    const { context, element } = loadApp({
        FileReader: FakeFileReader,
        getAvatarVideoElement: () => null, // From live-media-manager.js.
        // connectBtnClick configures the session through many setters.
        GeminiLiveAPI: class extends FakeGeminiLiveAPI {
            constructor(...args) {
                super(...args);
                return new Proxy(this, { get: (target, name) => (name in target ? target[name] : () => {}) });
            }
            setCustomizedAvatar(image, mimeType) {
                avatars.push([image, mimeType]);
            }
        },
    });
    context.AppState.liveAudioOutputManager.resume = () => {};
    element("location").value = "us-central1";

    context.connectBtnClick();
    assert.deepEqual(plainJson(avatars), [["", "image/png"]]);
    // resume() rebuilds the setup from the API object, so a choice made now
    // must not reach it until the user connects again.
    const file = { name: "face.jpg", type: "image/jpeg", size: 3, bytes: "abc" };
    await context.handleAvatarFileInputChange({ target: { value: file.name, files: [file] } });
    assert.equal(element("avatarName").textContent, "Avatar: face.jpg");
    assert.equal(avatars.length, 1);

    context.connectBtnClick();
    assert.deepEqual(plainJson(avatars.slice(1)), [["YWJj", "image/jpeg"]]);
    context.useStockAvatar();
    assert.equal(avatars.length, 2);
    context.connectBtnClick();
    assert.deepEqual(plainJson(avatars.slice(2)), [["", "image/png"]]);
});

test("a voice file superseded by another file or a dropdown choice while it is read is dropped", async () => {
    const { context, element, document } = loadApp({ OfflineAudioContext: fakeOfflineAudioContext(12), FileReader: FakeFileReader });
    document.querySelector = (selector) => (selector.startsWith("#") ? element(selector.slice(1)) : null);
    context.initDOMEventListeners();
    const dropdown = element("voice-dropdown");
    const added = [];
    dropdown.appendChild = (option) => added.push(option.textContent);
    const dialogs = recordDialogs(context);
    const pick = (file) => context.handleAudioFileInputChange({ target: { value: file.name, files: [file] } });
    const slowFile = (name) => {
        const read = Promise.withResolvers();
        return { read, file: { name, size: 8, arrayBuffer: () => read.promise } };
    };

    const slow = slowFile("slow.wav");
    const first = pick(slow.file);
    await pick({ name: "fast.wav", size: 8, arrayBuffer: async () => new ArrayBuffer(8) });
    slow.read.resolve(new ArrayBuffer(8));
    await first;
    assert.deepEqual(added, ["fast.wav"]);
    assert.equal(dropdown.value, "custom-1");

    // A voice picked from the dropdown while a file is read stays selected.
    const later = slowFile("later.wav");
    const second = pick(later.file);
    dropdown.value = "Puck";
    for (const listener of dropdown.listeners.change) listener({ target: dropdown });
    later.read.resolve(new ArrayBuffer(8));
    await second;
    assert.deepEqual(added, ["fast.wav"]);
    assert.equal(dropdown.value, "Puck");
    assert.equal(context.AppState.customVoiceBase64, "");
    assert.equal(dialogs.length, 1);
    assert.match(dialogs[0], /^Branded voice "fast.wav" is selected/);
});

test("a function declarations file superseded by another file or Remove while it is read is dropped", async () => {
    const { context, element } = loadApp({
        GeminiLiveAPI: class extends FakeGeminiLiveAPI {
            static toFunctionDeclarations = (json) => json;
        },
    });
    const dialogs = recordDialogs(context);
    const pick = (name, text) => context.handleFcFileInputChange({ target: { value: name, files: [{ name, text }] } });

    const slow = Promise.withResolvers();
    const first = pick("slow.json", () => slow.promise);
    await pick("tools.json", async () => '[{"name": "fast_fn"}]');
    slow.resolve('[{"name": "slow_fn"}]');
    await first;
    assert.equal(element("fcFileName").textContent, "File: tools.json (fast_fn)");
    assert.deepEqual(plainJson(context.AppState.functionCallDefinition), [{ name: "fast_fn" }]);

    // Remove during a read wins, and the read's later failure says nothing.
    const later = Promise.withResolvers();
    const second = pick("later.json", () => later.promise);
    context.removeFunctionDeclarations();
    later.reject(new Error("The operation was aborted."));
    await second;
    assert.equal(context.AppState.functionCallDefinition, null);
    assert.equal(element("fcFileName").textContent, "");
    assert.equal(dialogs.length, 1);
    assert.match(dialogs[0], /^Loaded 1 function declaration\(s\) from "tools.json"/);
});

test("a function declarations file over the size limit is refused before it is read and keeps prior declarations", async () => {
    const { context, element } = loadApp({
        GeminiLiveAPI: class extends FakeGeminiLiveAPI {
            static toFunctionDeclarations = (json) => (Array.isArray(json) ? json : [json]);
        },
    });
    const dialogs = recordDialogs(context);

    // Load a file right at the 512 KB limit first.
    const atLimitInput = {
        value: "at_limit.json",
        files: [{ name: "at_limit.json", size: 512 * 1024, text: async () => '[{"name": "ok_fn"}]' }],
    };
    await context.handleFcFileInputChange({ target: atLimitInput });
    assert.deepEqual(plainJson(context.AppState.functionCallDefinition), [{ name: "ok_fn" }]);
    assert.equal(element("fcFileName").textContent, "File: at_limit.json (ok_fn)");
    assert.equal(element("fcRemove").hidden, false);

    // A file 1 byte over the limit is refused without calling file.text(), keeping the prior upload.
    let read = false;
    const hugeInput = {
        value: "huge.json",
        files: [
            {
                name: "huge.json",
                size: 512 * 1024 + 1,
                text: async () => {
                    read = true;
                    return '[{"name": "never_read"}]';
                },
            },
        ],
    };
    await context.handleFcFileInputChange({ target: hugeInput });
    assert.equal(read, false);
    assert.equal(hugeInput.value, "");
    assert.equal(
        dialogs.at(-1),
        'Could not use "huge.json": it is 513 KB; files are limited to 512 KB.'
    );
    assert.deepEqual(plainJson(context.AppState.functionCallDefinition), [{ name: "ok_fn" }]);
    assert.equal(element("fcFileName").textContent, "File: at_limit.json (ok_fn)");

    // Picking an oversized file also supersedes an earlier slow read in flight.
    const slow = Promise.withResolvers();
    const slowPick = context.handleFcFileInputChange({
        target: { value: "slow.json", files: [{ name: "slow.json", size: 64, text: () => slow.promise }] },
    });
    await context.handleFcFileInputChange({
        target: { value: "oversized.json", files: [{ name: "oversized.json", size: 600 * 1024, text: async () => "[]" }] },
    });
    slow.resolve('[{"name": "stale_fn"}]');
    await slowPick;
    assert.deepEqual(plainJson(context.AppState.functionCallDefinition), [{ name: "ok_fn" }]);
    assert.equal(element("fcFileName").textContent, "File: at_limit.json (ok_fn)");
    assert.equal(dialogs.length, 3);
    assert.equal(
        dialogs[2],
        'Could not use "oversized.json": it is 600 KB; files are limited to 512 KB.'
    );
});

test("function declarations with empty or whitespace-only names are refused and keep prior declarations", async () => {
    const { context, element } = loadApp({
        GeminiLiveAPI: class extends FakeGeminiLiveAPI {
            static toFunctionDeclarations = (json) => {
                const list = Array.isArray(json) ? json : Array.isArray(json?.tools) ? json.tools : [json];
                return list.map((entry) =>
                    entry && entry.type === "function" && entry.function ? entry.function : entry
                );
            };
        },
    });
    const pick = async (name, body) => {
        const input = { value: name, files: [{ name, size: body.length, text: async () => body }] };
        await context.handleFcFileInputChange({ target: input });
        return element("dialogMessage").textContent;
    };

    // Seed a valid declaration so we verify rejections leave it intact.
    await pick("valid.json", '[{"name": " get_weather "}]');
    assert.equal(element("fcFileName").textContent, "File: valid.json (get_weather)");

    for (const [filename, body] of [
        ["empty_name.json", '[{"name": ""}]'],
        ["spaces_name.json", '[{"name": "   "}]'],
        ["tabs_name.json", '[{"name": "\\t\\n"}]'],
        ["mixed.json", '[{"name": "good_fn"}, {"name": "   "}]'],
        ["openai_blank.json", '{"tools": [{"type": "function", "function": {"name": "  "}}]}'],
    ]) {
        const dialog = await pick(filename, body);
        assert.equal(
            dialog,
            `Could not use "${filename}": expected a list of function declarations, each with a non-empty name`
        );
        assert.deepEqual(plainJson(context.AppState.functionCallDefinition), [{ name: " get_weather " }]);
        assert.equal(element("fcFileName").textContent, "File: valid.json (get_weather)");
    }
});

test("handleFcFileInputChange loads Gemini functionDeclarations tool wrappers and rejects empty or unnamed wrappers", async () => {
    const { GeminiLiveAPI: RealGeminiLiveAPI } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
        window: {},
        document: {},
        performance: { now: () => 0 },
    });
    const { context, element } = loadApp({
        GeminiLiveAPI: class extends FakeGeminiLiveAPI {
            static toFunctionDeclarations = (json) => RealGeminiLiveAPI.toFunctionDeclarations(json);
        },
    });
    const pick = async (name, body) => {
        const input = { value: name, files: [{ name, size: body.length, text: async () => body }] };
        await context.handleFcFileInputChange({ target: input });
        return element("dialogMessage").textContent;
    };

    for (const [filename, body, expectedNames] of [
        [
            "camel.json",
            '{"functionDeclarations": [{"name": "get_weather"}, {"name": "set_alarm"}]}',
            ["get_weather", "set_alarm"],
        ],
        [
            "snake.json",
            '{"function_declarations": [{"name": "lookup_order"}]}',
            ["lookup_order"],
        ],
        [
            "tools_wrapper.json",
            '{"tools": [{"functionDeclarations": [{"name": "book_table"}]}, {"function_declarations": [{"name": "cancel_table"}]}]}',
            ["book_table", "cancel_table"],
        ],
        [
            "tool_list.json",
            '[{"function_declarations": [{"name": "check_stock"}]}]',
            ["check_stock"],
        ],
    ]) {
        const dialog = await pick(filename, body);
        assert.match(dialog, new RegExp(`^Loaded ${expectedNames.length} function declaration\\(s\\) from "${filename}"`));
        assert.equal(element("fcFileName").textContent, `File: ${filename} (${expectedNames.join(", ")})`);
        assert.equal(element("fcRemove").hidden, false);
        assert.deepEqual(
            plainJson(context.AppState.functionCallDefinition).map((d) => d.name),
            expectedNames
        );
    }

    for (const [filename, body] of [
        ["empty_camel.json", '{"functionDeclarations": []}'],
        ["empty_tools.json", '{"tools": [{"function_declarations": []}]}'],
        ["non_array.json", '{"functionDeclarations": "bad"}'],
        ["unnamed_inside.json", '{"functionDeclarations": [{"name": "ok"}, {"description": "missing name"}]}'],
    ]) {
        const dialog = await pick(filename, body);
        assert.equal(
            dialog,
            `Could not use "${filename}": expected a list of function declarations, each with a non-empty name`
        );
        assert.deepEqual(
            plainJson(context.AppState.functionCallDefinition).map((d) => d.name),
            ["check_stock"]
        );
        assert.equal(element("fcFileName").textContent, "File: tool_list.json (check_stock)");
    }
});

test("a recording stops itself at the sample limit and is kept, cut to the limit", async () => {
    const devices = fakeRecordingDevices();
    const { timers } = devices;
    const renders = [];
    const OfflineAudioContext = class extends fakeOfflineAudioContext(300.02) {
        async startRendering() {
            renders.push(this.length);
            const samples = new Float32Array(1); // Rendering all 7.2 M samples only slows the test.
            return { numberOfChannels: 1, length: 1, sampleRate: this.sampleRate, getChannelData: () => samples };
        }
    };
    const { context, element } = loadApp({ ...devices.globals, OfflineAudioContext, FileReader: FakeFileReader, Blob });
    context.openModal();
    element("newVoiceName").value = "Kai";
    const click = context.handleRecordClick();
    devices.prompts[0].grant();
    await click;
    assert.match(element("recordStatus").textContent, /it stops at 5 min/);
    assert.deepEqual(plainJson(timers.map((t) => t.ms)), [300000]);

    timers[0].callback();
    assert.equal(devices.recorders[0].state, "inactive");
    assert.equal(context.AppState.isRecording, false);
    await flush();
    assert.equal(devices.prompts[0].track.stopped, true);
    assert.deepEqual(renders, [300 * 24000]);
    assert.ok(context.AppState.customVoiceBase64.length > 0);
    assert.equal(
        element("dialogMessage").textContent,
        'Recording stopped at the 5 min limit. New branded voice "Kai" has been created and selected. ' +
            "It applies from the next connection."
    );
});

test("closing the dialog cancels the recording's limit timer", async () => {
    const devices = fakeRecordingDevices();
    const { timers } = devices;
    const { context, element } = loadApp(devices.globals);
    context.openModal();
    element("newVoiceName").value = "Kai";
    const click = context.handleRecordClick();
    devices.prompts[0].grant();
    await click;
    context.closeModal();
    await flush();
    assert.equal(timers[0].cleared, true);
    timers[0].callback(); // Even if it had fired, it must not touch the closed dialog.
    assert.notEqual(element("recordStatus").textContent, "Processing recorded sample...");
});

test("Stop works after the voice name is cleared, and the voice keeps the name it started with", async () => {
    const devices = fakeRecordingDevices();
    const OfflineAudioContext = fakeOfflineAudioContext(12);
    const { context, element } = loadApp({ ...devices.globals, OfflineAudioContext, FileReader: FakeFileReader, Blob });
    const voices = [];
    element("voice-dropdown").appendChild = (option) => voices.push(option.textContent);
    context.openModal();
    element("newVoiceName").value = "Kai";
    const click = context.handleRecordClick();
    devices.prompts[0].grant();
    await click;
    context.AppState.recordingStartTime -= 11000; // Past the 10 s minimum.

    element("newVoiceName").value = "  ";
    await context.handleRecordClick();
    assert.equal(devices.recorders[0].state, "inactive");
    assert.equal(context.AppState.isRecording, false);
    await flush();
    assert.equal(devices.prompts[0].track.stopped, true);
    assert.ok(context.AppState.customVoiceBase64.length > 0);
    assert.deepEqual(voices, ["Kai"]);
    assert.match(element("dialogMessage").textContent, /^New branded voice "Kai" has been created/);

    // Starting a take still needs a name.
    context.openModal();
    await context.handleRecordClick();
    assert.equal(devices.prompts.length, 1);
    assert.equal(element("dialogMessage").textContent, "Please enter a name for the reference voice.");
});

test("a take the microphone ended is refused under 10 s and saved with a note past it", async () => {
    for (const [durationS, saved] of [
        [4, false],
        [12, true],
    ]) {
        const devices = fakeRecordingDevices();
        const OfflineAudioContext = fakeOfflineAudioContext(durationS);
        const { context, element } = loadApp({ ...devices.globals, OfflineAudioContext, FileReader: FakeFileReader, Blob });
        const voices = [];
        element("voice-dropdown").appendChild = (option) => voices.push(option.textContent);
        context.openModal();
        element("newVoiceName").value = "Kai";
        const click = context.handleRecordClick();
        devices.prompts[0].grant();
        await click;

        // The track ended, so the recorder stopped without a Stop click.
        devices.recorders[0].stop();
        await flush();
        assert.equal(devices.prompts[0].track.stopped, true, `${durationS} s`);
        assert.equal(devices.timers[0].cleared, true, `${durationS} s`);
        assert.equal(context.AppState.isRecording, false, `${durationS} s`);
        const message = element("dialogMessage").textContent;
        assert.match(message, new RegExp(`^The microphone stopped after ${durationS}\\.0 s: it was unplugged`));
        if (saved) {
            assert.deepEqual(voices, ["Kai"]);
            assert.ok(context.AppState.customVoiceBase64.length > 0);
            assert.match(message, /turned off\. New branded voice "Kai" has been created and selected\./);
        } else {
            assert.deepEqual(voices, []);
            assert.equal(context.AppState.customVoiceBase64, "");
            assert.match(message, /at least 10 seconds is required, so this one was discarded/);
            // Ready for another take under the same name.
            assert.equal(element("recordButton").disabled, false);
            assert.equal(element("recordStatus").textContent, "");
            assert.equal(element("newVoiceName").value, "Kai");
        }
    }
});

test("a take still processing when the dialog closes doesn't touch a newer recording", async () => {
    for (const outcome of ["decoded", "failed"]) {
        const devices = fakeRecordingDevices();
        let finishDecode;
        const OfflineAudioContext = class extends fakeOfflineAudioContext(12) {
            decodeAudioData() {
                return new Promise((resolve, reject) => {
                    finishDecode = () => (outcome === "decoded" ? resolve({ duration: 12 }) : reject(new Error("bad audio")));
                });
            }
        };
        const { context, element } = loadApp({ ...devices.globals, OfflineAudioContext, FileReader: FakeFileReader, Blob });
        context.openModal();
        element("newVoiceName").value = "First";
        const first = context.handleRecordClick();
        devices.prompts[0].grant();
        await first;
        context.AppState.recordingStartTime -= 11000; // Past the 10 s minimum.
        await context.handleRecordClick(); // Stop: the take is now decoding.
        await flush();

        // Close during "Processing...", reopen, and record again.
        context.closeModal();
        context.openModal();
        element("newVoiceName").value = "Second";
        const second = context.handleRecordClick();
        devices.prompts[1].grant();
        await second;
        element("dialogMessage").textContent = "";

        finishDecode();
        await flush();
        assert.equal(devices.recorders[1].state, "recording", outcome);
        assert.equal(devices.prompts[1].track.stopped, false, outcome);
        assert.equal(context.AppState.isRecording, true, outcome);
        assert.equal(context.AppState.customVoiceBase64, "", outcome);
        assert.equal(element("dialogMessage").textContent, "", outcome);
        context.closeModal();
        await flush();
        assert.equal(devices.prompts[1].track.stopped, true, outcome);
    }
});

test("an abandoned recording's delayed stop doesn't break or mix chunks into a newer recording", async () => {
    // Closing the modal cancels rec1, but its async ondataavailable/onstop arrive
    // after rec2 has already started: rec2 must still cancel cleanly on close.
    {
        const devices = fakeRecordingDevices({ deferStop: true });
        const { context, element } = loadApp(devices.globals);
        context.openModal();
        element("newVoiceName").value = "First";
        const first = context.handleRecordClick();
        devices.prompts[0].grant();
        await first;

        context.closeModal();
        context.openModal();
        element("newVoiceName").value = "Second";
        const second = context.handleRecordClick();
        devices.prompts[1].grant();
        await second;

        devices.recorders[0].ondataavailable({ data: new Blob(["old"]) });
        await devices.recorders[0].finishStop();

        assert.equal(context.AppState.isRecording, true);
        assert.equal(context.AppState.mediaRecorder, devices.recorders[1]);
        context.closeModal();
        assert.equal(devices.recorders[1].state, "inactive");
        await devices.recorders[1].finishStop();
        assert.equal(devices.prompts[1].track.stopped, true);
    }

    // And if rec2 finishes normally after rec1's delayed stop, rec2 decodes only its own chunks.
    {
        const devices = fakeRecordingDevices({ deferStop: true });
        const decodedTexts = [];
        const OfflineAudioContext = class extends fakeOfflineAudioContext(12) {
            async decodeAudioData(buffer) {
                decodedTexts.push(Buffer.from(buffer).toString("utf8"));
                return { duration: 12 };
            }
        };
        const { context, element } = loadApp({
            ...devices.globals,
            OfflineAudioContext,
            FileReader: FakeFileReader,
            Blob,
        });
        context.openModal();
        element("newVoiceName").value = "First";
        const first = context.handleRecordClick();
        devices.prompts[0].grant();
        await first;

        context.closeModal();
        context.openModal();
        element("newVoiceName").value = "Second";
        const second = context.handleRecordClick();
        devices.prompts[1].grant();
        await second;

        devices.recorders[1].ondataavailable({ data: new Blob(["new-audio"]) });
        devices.recorders[0].ondataavailable({ data: new Blob(["old-audio"]) });
        await devices.recorders[0].finishStop();

        context.AppState.recordingStartTime -= 11000;
        await context.handleRecordClick();
        await devices.recorders[1].finishStop();
        await flush();
        assert.deepEqual(decodedTexts, ["new-audio"]);
    }
});

test("a superseded or closed recording prompt rejection shows no error dialog", async () => {
    // Closed before denial.
    {
        const devices = fakeRecordingDevices();
        const { context, element } = loadApp(devices.globals);
        const dialogs = recordDialogs(context);
        context.openModal();
        element("newVoiceName").value = "Closed";
        const click = context.handleRecordClick();
        context.closeModal();
        devices.prompts[0].deny();
        await click;
        assert.deepEqual(dialogs, []);
    }

    // Superseded by a second Record click that succeeds before the first rejects.
    {
        const devices = fakeRecordingDevices();
        const { context, element } = loadApp(devices.globals);
        const dialogs = recordDialogs(context);
        context.openModal();
        element("newVoiceName").value = "Double";
        const first = context.handleRecordClick();
        const second = context.handleRecordClick();
        devices.prompts[1].grant();
        await second;
        devices.prompts[0].deny();
        await first;
        assert.deepEqual(dialogs, []);
        assert.equal(context.AppState.isRecording, true);
        context.closeModal();
        await flush();
        assert.equal(devices.prompts[1].track.stopped, true);
    }
});

test("a failing MediaRecorder.start() clears the limit timer and cancel handle", async () => {
    const devices = fakeRecordingDevices();
    class ThrowingMediaRecorder extends devices.globals.MediaRecorder {
        start() {
            throw new Error("encoder unavailable");
        }
    }
    const { context, element } = loadApp({ ...devices.globals, MediaRecorder: ThrowingMediaRecorder });
    const dialogs = recordDialogs(context);
    context.openModal();
    element("newVoiceName").value = "Broken";
    const click = context.handleRecordClick();
    devices.prompts[0].grant();
    await click;

    assert.equal(devices.prompts[0].track.stopped, true);
    assert.equal(devices.timers[0].cleared, true);
    assert.equal(context.AppState.cancelRecording, null);
    assert.equal(context.AppState.mediaRecorder, null);
    assert.equal(context.AppState.isRecording, false);
    assert.equal(dialogs.length, 1);
    assert.match(dialogs[0], /encoder unavailable/);
});

test("zero-duration or non-finite voice audio is rejected cleanly without a 0-frame OfflineAudioContext", async () => {
    for (const duration of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
        const constructedLengths = [];
        class SpecOfflineAudioContext {
            constructor(channels, length, sampleRate) {
                constructedLengths.push(length);
                if (!Number.isFinite(length) || length < 1) {
                    throw Object.assign(
                        new Error(`Failed to construct 'OfflineAudioContext': length (${length}) < 1`),
                        { name: "NotSupportedError" }
                    );
                }
                this.length = length;
                this.sampleRate = sampleRate;
            }
            async decodeAudioData() {
                return { duration };
            }
        }

        // Upload path.
        const upload = loadApp({ OfflineAudioContext: SpecOfflineAudioContext, FileReader: FakeFileReader });
        const input = { value: "empty.wav", files: [{ name: "empty.wav", arrayBuffer: async () => new ArrayBuffer(44) }] };
        await upload.context.handleAudioFileInputChange({ target: input });
        assert.equal(
            upload.element("dialogMessage").textContent,
            'Could not use "empty.wav" as a voice sample: it contains no audio.',
            `upload duration=${duration}`
        );
        assert.equal(upload.context.AppState.customVoiceBase64, "", `upload duration=${duration}`);
        assert.deepEqual(constructedLengths, [1], `upload duration=${duration}`);

        // Recording path.
        constructedLengths.length = 0;
        const devices = fakeRecordingDevices();
        const rec = loadApp({
            ...devices.globals,
            OfflineAudioContext: SpecOfflineAudioContext,
            FileReader: FakeFileReader,
            Blob,
        });
        rec.element("dialog").show = () => {
            rec.document.activeElement = rec.element("dialog");
        };
        rec.context.openModal();
        rec.element("newVoiceName").value = "Kai";
        const click = rec.context.handleRecordClick();
        devices.prompts[0].grant();
        await click;
        devices.recorders[0].stop();
        await flush();

        assert.equal(
            rec.element("dialogMessage").textContent,
            "Could not process the recording: it contains no audio.",
            `record duration=${duration}`
        );
        assert.equal(rec.element("newVoiceName").value, "Kai", `record duration=${duration}`);
        assert.equal(rec.document.activeElement, rec.element("dialog"), `record duration=${duration}`);
        assert.equal(rec.element("recordButton").disabled, false, `record duration=${duration}`);
        assert.equal(rec.element("recordStatus").textContent, "", `record duration=${duration}`);
        assert.equal(rec.element("processingSpinner").hidden, true, `record duration=${duration}`);
        assert.equal(rec.context.AppState.isRecording, false, `record duration=${duration}`);
        assert.deepEqual(constructedLengths, [1], `record duration=${duration}`);
    }
});

test("a recording decode error preserves the voice name, keeps focus on the error dialog, and resets the record button", async () => {
    for (const stopMode of ["micEnded", "stopClick"]) {
        const devices = fakeRecordingDevices();
        class RejectOfflineAudioContext {
            async decodeAudioData() {
                throw Object.assign(new Error("Unable to decode audio data"), { name: "EncodingError" });
            }
        }
        const { context, element, document } = loadApp({
            ...devices.globals,
            OfflineAudioContext: RejectOfflineAudioContext,
            FileReader: FakeFileReader,
            Blob,
        });
        element("dialog").show = () => {
            document.activeElement = element("dialog");
        };
        context.openModal();
        element("newVoiceName").value = "My Custom Voice";
        const click = context.handleRecordClick();
        devices.prompts[0].grant();
        await click;

        if (stopMode === "stopClick") {
            context.AppState.recordingStartTime -= 11000;
            await context.handleRecordClick();
        } else {
            devices.recorders[0].stop();
        }
        await flush();

        assert.equal(
            element("dialogMessage").textContent,
            "Could not process the recording: Unable to decode audio data",
            stopMode
        );
        assert.equal(element("newVoiceName").value, "My Custom Voice", stopMode);
        assert.equal(document.activeElement, element("dialog"), stopMode);
        assert.equal(element("brandedVoiceModal").style.display, "flex", stopMode);
        assert.equal(element("recordButton").disabled, false, stopMode);
        assert.equal(element("recordStatus").textContent, "", stopMode);
        assert.equal(element("processingSpinner").hidden, true, stopMode);
        assert.equal(context.AppState.isRecording, false, stopMode);

        // Ready for another take without retyping the name.
        const retry = context.handleRecordClick();
        devices.prompts[1].grant();
        await retry;
        assert.equal(context.AppState.isRecording, true, stopMode);
        context.closeModal();
        await flush();
        assert.equal(devices.prompts[1].track.stopped, true, stopMode);
    }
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
    assert.equal(element("connectBtn").disabled, false);
    assert.equal(element("disconnectBtn").disabled, true);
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

test("onErrorMessage and onIdleTimeout end the session even if dialog.show() or showModal throws", () => {
    for (const [callback, expectedClass] of [
        ["onErrorMessage", "chat-error"],
        ["onIdleTimeout", "chat-system"],
    ]) {
        const errors = [];
        const app = loadSession({
            console: { log() {}, warn() {}, error: (...args) => errors.push(args.map(String).join(" ")) },
        });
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

        // AppUI.showModal() catches dialog.show() throws and logs them.
        assert.doesNotThrow(() => api[callback]("session ended"));
        assert.equal(disconnected, 1, `${callback} should disconnect before showModal`);
        assert.equal(element("disconnected").hidden, false, `${callback} should show disconnected`);
        assert.equal(element("connectBtn").disabled, false, `${callback} should re-enable Connect`);
        assert.ok(
            chat.some(([cls, text]) => cls.includes(expectedClass) && text === "session ended"),
            `${callback} should log message in chat before showModal`
        );
        assert.ok(errors.some((e) => e.includes("dialog broken")));

        // Even if AppUI.showModal itself is overridden to throw, cleanup and chat logging still run first.
        context.setAppStatus("connected");
        context.AppUI.showModal = () => {
            throw new Error("showModal override boom");
        };
        assert.throws(() => api[callback]("session ended again"), /showModal override boom/);
        assert.equal(disconnected, 2, `${callback} should still disconnect before showModal override`);
        assert.equal(element("disconnected").hidden, false);
        assert.ok(
            chat.some(([cls, text]) => cls.includes(expectedClass) && text === "session ended again"),
            `${callback} should still log message in chat before showModal override`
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

test("cancelFunctionCalls filters non-string IDs and ignores empty or non-array payloads", async () => {
    const { context, api, posts, chat } = loadFunctionCalls();
    const done = context.handleFunctionCallRequest([{ id: "c1", name: "slow", args: {} }]);
    assert.equal(posts.length, 1);
    const initialChatCount = chat.length;

    for (const bad of [null, undefined, "c1", {}, [], [{ toString: null }, null, 123, ""]]) {
        assert.doesNotThrow(() => context.handleReceiveResponse({ type: "FUNCTION_CALL_CANCELLATION", data: bad }));
    }
    assert.equal(posts[0].signal.aborted, false);
    assert.equal(chat.length, initialChatCount);

    assert.doesNotThrow(() =>
        context.handleReceiveResponse({
            type: "FUNCTION_CALL_CANCELLATION",
            data: [{ toString: null }, null, 123, "", "c1"],
        })
    );
    assert.equal(posts[0].signal.aborted, true);
    assert.equal(chat[chat.length - 1], "Function calls cancelled: c1");
    await done;
    assert.equal(api.sent.length, 0);
});

test("handleFunctionCallRequest ignores malformed entries and runs valid ones without rejecting", async () => {
    const { context, api, posts, chat } = loadFunctionCalls();
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
        for (const bad of [
            null,
            undefined,
            "fn",
            {},
            [],
            [
                null,
                [],
                { id: "c0" },
                { id: "c1", name: "" },
                { id: "c2", name: "   " },
                { id: "c3", name: 123 },
                { id: "c4", name: { toString: null }, args: {} },
            ],
        ]) {
            assert.doesNotThrow(() => context.handleReceiveResponse({ type: "FUNCTION_CALL", data: bad }));
        }
        await settle();
        assert.equal(posts.length, 0);
        assert.equal(chat.length, 0);

        const circular = {};
        circular.self = circular;
        const done = context.handleFunctionCallRequest([
            { id: "bad", name: { toString: null }, args: {} },
            { id: "c1", name: "ok", args: { a: 1 } },
            { id: { toString: null }, name: "badId", args: circular },
        ]);
        assert.equal(posts.length, 1);
        assert.equal(posts[0].name, "ok");
        posts[0].resolve({ response: "first" });
        await settle();
        assert.equal(posts.length, 2);
        assert.equal(posts[1].name, "badId");
        posts[1].resolve({ response: "second" });
        await done;

        assert.deepEqual(plainJson(api.sent), [
            {
                toolResponse: {
                    functionResponses: [
                        { id: "c1", name: "ok", response: { result: { response: "first" } } },
                        { name: "badId", response: { result: { response: "second" } } },
                    ],
                },
            },
        ]);
        assert.ok(chat.includes('Function call: ok({"a":1})'));
        assert.ok(chat.includes("Function call: badId({})"));
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
    assert.deepEqual(unhandled, []);
});

test("handleReceiveResponse catches unexpected rejections from handleFunctionCallRequest and cleans up", async () => {
    const { context, api, posts, errors, controllers } = loadFunctionCalls();
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
        api.sendMessage = () => {
            throw new Error("socket send failed");
        };
        context.handleReceiveResponse({
            type: "FUNCTION_CALL",
            data: [{ id: "c1", name: "ok", args: {} }],
        });
        assert.equal(posts.length, 1);
        posts[0].resolve({ response: "done" });
        await settle();
        await settle();

        assert.ok(
            errors.some((line) => line.includes("Failed to handle function call request:") && line.includes("socket send failed")),
            `expected logged error, got ${JSON.stringify(errors)}`
        );

        // If an unexpected setup error throws mid-batch, already-registered calls are still cleaned up.
        const BaseAbortController = context.AbortController;
        let created = 0;
        context.AbortController = class FailingAbortController extends BaseAbortController {
            constructor() {
                if (++created === 2) throw new Error("controller boom");
                super();
            }
        };
        context.handleReceiveResponse({
            type: "FUNCTION_CALL",
            data: [
                { id: "c2", name: "first", args: {} },
                { id: "c3", name: "second", args: {} },
            ],
        });
        await settle();
        assert.equal(posts.length, 1, "failed setup must not start simulator requests");
        assert.equal(controllers.length, 2);
        assert.ok(
            errors.some(
                (line) =>
                    line.includes("Failed to handle function call request:") && line.includes("controller boom")
            ),
            `expected logged controller boom error, got ${JSON.stringify(errors)}`
        );
        // Neither cancellation nor endSession should touch c2's controller if it was cleaned up.
        context.handleReceiveResponse({ type: "FUNCTION_CALL_CANCELLATION", data: ["c2"] });
        context.endSession();
        assert.equal(controllers[1].signal.aborted, false);
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
    assert.deepEqual(unhandled, []);
});

test("simulateFunctionResponse handles non-Error rejections without throwing", async () => {
    const { context, api, posts, chat } = loadFunctionCalls();
    const done = context.handleFunctionCallRequest([{ id: "c1", name: "failNonError", args: {} }]);
    posts[0].reject("plain failure");
    await done;
    assert.deepEqual(plainJson(api.sent), [
        {
            toolResponse: {
                functionResponses: [{ id: "c1", name: "failNonError", response: { error: "plain failure" } }],
            },
        },
    ]);
    assert.ok(chat.includes("Function failNonError failed: plain failure"));
});

test("upload and recording error dialogs handle null and empty-message rejections without throwing", async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    try {
        let readerError = null;
        let readerSyncThrow = false;
        class FailingFileReader {
            readAsDataURL() {
                if (readerSyncThrow) throw null;
                this.error = readerError;
                queueMicrotask(() => {
                    this.onerror?.();
                    this.onloadend?.();
                });
            }
        }
        let fetchImpl = async () => {
            throw null;
        };
        let decodeRejection = null;
        class RejectDecodeOfflineAudioContext {
            async decodeAudioData() {
                throw decodeRejection;
            }
        }
        let fcDeclImpl = () => {
            throw null;
        };
        const devices = fakeRecordingDevices();
        const { context, element } = loadApp({
            ...devices.globals,
            FileReader: FailingFileReader,
            OfflineAudioContext: RejectDecodeOfflineAudioContext,
            Blob,
            fetch: (...args) => fetchImpl(...args),
            GeminiLiveAPI: class extends FakeGeminiLiveAPI {
                static toFunctionDeclarations = (json) => fcDeclImpl(json);
            },
        });
        const dialogs = recordDialogs(context);

        // 1. handleAvatarFileInputChange: FileReader.onerror with null error, empty-message DOMException, and sync null throw.
        const avatarFile = { name: "face.png", type: "image/png", size: 12 };
        readerError = null;
        await context.handleAvatarFileInputChange({ target: { value: "face.png", files: [avatarFile] } });
        assert.deepEqual(dialogs.splice(0), ['Could not use "face.png" as the avatar: could not read the file.']);

        readerError = { name: "NotReadableError", message: "" };
        await context.handleAvatarFileInputChange({ target: { value: "face.png", files: [avatarFile] } });
        assert.deepEqual(dialogs.splice(0), ['Could not use "face.png" as the avatar: NotReadableError']);

        readerSyncThrow = true;
        await context.handleAvatarFileInputChange({ target: { value: "face.png", files: [avatarFile] } });
        assert.deepEqual(dialogs.splice(0), ['Could not use "face.png" as the avatar: unknown error']);
        readerSyncThrow = false;

        // 2. useSampleAvatar: null fetch rejection, empty-message blob() rejection, and null FileReader error.
        fetchImpl = async () => {
            throw null;
        };
        await context.useSampleAvatar();
        assert.deepEqual(dialogs.splice(0), ["Could not load the sample avatar image: unknown error"]);

        fetchImpl = async () => ({
            ok: true,
            blob: async () => {
                throw { name: "AbortError", message: "   " };
            },
        });
        await context.useSampleAvatar();
        assert.deepEqual(dialogs.splice(0), ["Could not load the sample avatar image: AbortError"]);

        readerError = null;
        fetchImpl = async () => ({
            ok: true,
            blob: async () => ({ type: "image/png", size: 8 }),
        });
        await context.useSampleAvatar();
        assert.deepEqual(dialogs.splice(0), ["Could not load the sample avatar image: could not read the file."]);

        // 3. handleAudioFileInputChange: Safari-style null decodeAudioData() rejection and empty-message EncodingError.
        const voiceFile = { name: "a.wav", size: 64, arrayBuffer: async () => new ArrayBuffer(64) };
        decodeRejection = null;
        await context.handleAudioFileInputChange({ target: { value: "a.wav", files: [voiceFile] } });
        assert.deepEqual(dialogs.splice(0), ['Could not use "a.wav" as a voice sample: unknown error']);

        decodeRejection = { name: "EncodingError", message: "" };
        await context.handleAudioFileInputChange({ target: { value: "a.wav", files: [voiceFile] } });
        assert.deepEqual(dialogs.splice(0), ['Could not use "a.wav" as a voice sample: EncodingError']);

        // 4. handleFcFileInputChange: null / whitespace-message file.text() rejection and null / empty-message parse error.
        const rejectText = (reason) => ({
            name: "tools.json",
            size: 16,
            text: async () => {
                throw reason;
            },
        });
        await context.handleFcFileInputChange({ target: { value: "tools.json", files: [rejectText(null)] } });
        assert.deepEqual(dialogs.splice(0), ['Could not use "tools.json": the file can\'t be read (unknown error)']);

        await context.handleFcFileInputChange({
            target: { value: "tools.json", files: [rejectText({ name: "NotReadableError", message: "   " })] },
        });
        assert.deepEqual(dialogs.splice(0), [
            'Could not use "tools.json": the file can\'t be read (NotReadableError)',
        ]);

        const okText = { name: "tools.json", size: 16, text: async () => "{}" };
        fcDeclImpl = () => {
            throw null;
        };
        await context.handleFcFileInputChange({ target: { value: "tools.json", files: [okText] } });
        assert.deepEqual(dialogs.splice(0), ['Could not use "tools.json": unknown error']);

        fcDeclImpl = () => {
            throw { name: "SyntaxError", message: "" };
        };
        await context.handleFcFileInputChange({ target: { value: "tools.json", files: [okText] } });
        assert.deepEqual(dialogs.splice(0), ['Could not use "tools.json": SyntaxError']);

        // 5. recorder.onstop: null and empty-message decodeAudioData() rejections still show dialog and reset button.
        for (const [reason, expected] of [
            [null, "Could not process the recording: unknown error"],
            [{ name: "EncodingError", message: "" }, "Could not process the recording: EncodingError"],
        ]) {
            decodeRejection = reason;
            context.openModal();
            element("newVoiceName").value = "Kai";
            const click = context.handleRecordClick();
            devices.prompts.at(-1).grant();
            await click;
            devices.recorders.at(-1).stop();
            await flush();
            assert.deepEqual(dialogs.splice(0), [expected]);
            assert.equal(element("recordButton").disabled, false);
            assert.equal(element("processingSpinner").hidden, true);
            assert.equal(element("newVoiceName").value, "Kai");
        }
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
    assert.deepEqual(unhandled, []);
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

    // simulateFunctionResponse: empty-message DOMException, blank/plain objects, null/undefined, throwing getters, and throwing toString.
    const throwingMsgWithName = { name: "GetterName" };
    Object.defineProperty(throwingMsgWithName, "message", {
        get() {
            throw new Error("message getter exploded");
        },
    });
    const throwingBothGetters = Object.create(null);
    Object.defineProperty(throwingBothGetters, "message", {
        get() {
            throw new Error("message getter exploded");
        },
    });
    Object.defineProperty(throwingBothGetters, "name", {
        get() {
            throw new Error("name getter exploded");
        },
    });
    for (const [reason, expected] of [
        [{ name: "AbortError", message: "  " }, "AbortError"],
        [{ name: "  ", message: "  " }, "unknown error"],
        [{}, "unknown error"],
        [null, "unknown error"],
        [undefined, "unknown error"],
        [Object.create(null), "unknown error"],
        [throwingMsgWithName, "GetterName"],
        [throwingBothGetters, "unknown error"],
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

test("already-ended camera or screen picks detach replaced WebRTC tracks without stopping an unrelated live camera", async () => {
    const tracks = {
        screen: { kind: "video", readyState: "live" },
        camera: { kind: "video", readyState: "live" },
        endedCam: { kind: "video", readyState: "ended" },
        endedScreen: { kind: "video", readyState: "ended" },
    };
    let screenMode = "ended";
    let attachCalls = 0;
    const { context, element, webRtc, dialogText } = loadWithWebRtcManager({
        navigator: {},
        requestAnimationFrame: () => 0,
        LiveVideoManager: class extends FakeFrameSource {
            stopWebcam() {
                if (this.stream) tracks.camera.readyState = "ended";
                this.stream = null;
            }
            async startWebcam() {
                this.onEnded(tracks.endedCam);
            }
        },
        LiveScreenManager: class extends FakeFrameSource {
            stopCapture() {
                if (this.stream) tracks.screen.readyState = "ended";
                this.stream = null;
            }
            async startCapture() {
                if (screenMode === "replace-ended") {
                    this.stopCapture();
                }
                this.onEnded(tracks.endedScreen);
                return false;
            }
        },
    });
    context.AppState.geminiLiveApi.transportMode = "webrtc";
    webRtc.attachVideoStream = async () => {
        attachCalls++;
    };

    // 1. Replacing a running WebRTC screen share with a camera whose track arrives already ended
    // detaches the stopped screen share, turns the camera button off, and does not attach null.
    context.AppState.liveScreenManager.stream = { getVideoTracks: () => [tracks.screen] };
    webRtc.videoTrack = tracks.screen;
    element("cameraBtn").hidden = false;
    element("cameraOffBtn").hidden = true;
    await context.startCameraCapture();
    assert.equal(attachCalls, 0);
    assert.equal(tracks.screen.readyState, "ended");
    assert.deepEqual(webRtc.detached, [tracks.screen]);
    assert.equal(webRtc.videoTrack, null);
    assert.equal(element("cameraBtn").hidden, true);
    assert.equal(element("cameraOffBtn").hidden, false);
    assert.match(dialogText(), /^The camera stopped/);

    // 2. Starting a screen share that resolves with an already-ended track while a live camera is running
    // leaves the live camera running and attached on WebRTC.
    context.AppState.liveVideoManager.stream = { getVideoTracks: () => [tracks.camera] };
    webRtc.videoTrack = tracks.camera;
    element("cameraBtn").hidden = false;
    element("cameraOffBtn").hidden = true;
    screenMode = "ended";
    await context.startScreenCapture();
    assert.equal(attachCalls, 0);
    assert.equal(tracks.camera.readyState, "live");
    assert.ok(context.AppState.liveVideoManager.stream);
    assert.equal(webRtc.videoTrack, tracks.camera);
    assert.equal(element("cameraBtn").hidden, false);

    // 3. Replacing a running WebRTC screen share with an already-ended screen pick detaches the old share.
    tracks.screen.readyState = "live";
    context.AppState.liveScreenManager.stream = { getVideoTracks: () => [tracks.screen] };
    webRtc.videoTrack = tracks.screen;
    screenMode = "replace-ended";
    await context.startScreenCapture();
    assert.equal(attachCalls, 0);
    assert.equal(tracks.screen.readyState, "ended");
    assert.deepEqual(webRtc.detached, [tracks.screen, tracks.screen]);
    assert.equal(webRtc.videoTrack, null);
});

test("empty voice files, aborted FileReader reads, and empty voice base64 payloads are rejected", async () => {
    let readerMode = "normal"; // "normal" | "abort-null" | "abort-err" | "empty-data" | "null-result"
    class ScriptedFileReader extends FakeFileReader {
        async readAsDataURL(blob) {
            if (readerMode === "normal") return super.readAsDataURL(blob);
            if (readerMode === "abort-null" || readerMode === "abort-err") {
                this.result = null;
                this.error =
                    readerMode === "abort-err"
                        ? Object.assign(new Error("The operation was aborted."), { name: "AbortError" })
                        : null;
                this.onabort?.();
                this.onloadend?.();
                return;
            }
            this.result = readerMode === "empty-data" ? "data:audio/wav;base64," : null;
            this.onload?.();
            this.onloadend?.();
        }
    }

    let decodeCalls = 0;
    const BaseOffline = fakeOfflineAudioContext(0.1);
    class CountingOfflineAudioContext extends BaseOffline {
        async decodeAudioData(...args) {
            decodeCalls++;
            return super.decodeAudioData(...args);
        }
    }

    const devices = fakeRecordingDevices();
    const { context, element } = loadApp({
        ...devices.globals,
        OfflineAudioContext: CountingOfflineAudioContext,
        FileReader: ScriptedFileReader,
        Blob,
        fetch: async () => ({ ok: true, blob: async () => ({ type: "image/png", size: 3, bytes: "png" }) }),
    });
    const dialogs = recordDialogs(context);
    const addedVoices = [];
    const dropdown = element("voice-dropdown");
    dropdown.appendChild = (option) => addedVoices.push(option.textContent);

    // Seed a working voice and avatar first so we can verify rejected reads keep them intact.
    await context.handleAudioFileInputChange({
        target: { value: "good.wav", files: [{ name: "good.wav", size: 8, arrayBuffer: async () => new ArrayBuffer(8) }] },
    });
    const goodVoice = context.AppState.customVoiceBase64;
    assert.ok(goodVoice.length > 0);
    assert.deepEqual(addedVoices, ["good.wav"]);
    assert.match(dialogs.splice(0)[0], /"good\.wav" is 0\.1 s long\. It is selected/);

    await context.handleAvatarFileInputChange({
        target: { value: "good.png", files: [{ name: "good.png", type: "image/png", size: 3, bytes: "abc" }] },
    });
    assert.deepEqual(plainJson(context.AppState.customAvatar), { image: "YWJj", mimeType: "image/png" });
    assert.deepEqual(dialogs.splice(0), []);

    // 1. A 0-byte voice file is refused before reading or constructing an OfflineAudioContext.
    let readEmpty = false;
    decodeCalls = 0;
    const emptyInput = {
        value: "empty.wav",
        files: [
            {
                name: "empty.wav",
                size: 0,
                arrayBuffer: async () => {
                    readEmpty = true;
                    return new ArrayBuffer(0);
                },
            },
        ],
    };
    await context.handleAudioFileInputChange({ target: emptyInput });
    assert.equal(emptyInput.value, "");
    assert.equal(readEmpty, false);
    assert.equal(decodeCalls, 0);
    assert.deepEqual(dialogs.splice(0), ['Could not use "empty.wav" as a voice sample: the file is empty.']);
    assert.equal(context.AppState.customVoiceBase64, goodVoice);
    assert.deepEqual(addedVoices, ["good.wav"]);

    // 2. An aborted FileReader read (with null reader.error or DOMException) rejects instead of resolving "".
    for (const [mode, expectedReason] of [
        ["abort-null", "the file read was aborted."],
        ["abort-err", "The operation was aborted."],
    ]) {
        readerMode = mode;
        await context.handleAudioFileInputChange({
            target: {
                value: "aborted.wav",
                files: [{ name: "aborted.wav", size: 8, arrayBuffer: async () => new ArrayBuffer(8) }],
            },
        });
        assert.deepEqual(dialogs.splice(0), [`Could not use "aborted.wav" as a voice sample: ${expectedReason}`]);
        assert.equal(context.AppState.customVoiceBase64, goodVoice);
        assert.deepEqual(addedVoices, ["good.wav"]);

        await context.handleAvatarFileInputChange({
            target: { value: "aborted.png", files: [{ name: "aborted.png", type: "image/png", size: 3, bytes: "xyz" }] },
        });
        assert.deepEqual(dialogs.splice(0), [`Could not use "aborted.png" as the avatar: ${expectedReason}`]);
        assert.deepEqual(plainJson(context.AppState.customAvatar), { image: "YWJj", mimeType: "image/png" });

        await context.useSampleAvatar();
        assert.deepEqual(dialogs.splice(0), [`Could not load the sample avatar image: ${expectedReason}`]);
        assert.deepEqual(plainJson(context.AppState.customAvatar), { image: "YWJj", mimeType: "image/png" });
    }

    // 3. Empty base64 or null FileReader.result from onload is rejected in toVoiceSample() on upload and recording paths.
    for (const mode of ["empty-data", "null-result"]) {
        readerMode = mode;
        await context.handleAudioFileInputChange({
            target: {
                value: "blank.wav",
                files: [{ name: "blank.wav", size: 8, arrayBuffer: async () => new ArrayBuffer(8) }],
            },
        });
        assert.deepEqual(dialogs.splice(0), ['Could not use "blank.wav" as a voice sample: it contains no audio.']);
        assert.equal(context.AppState.customVoiceBase64, goodVoice);
        assert.deepEqual(addedVoices, ["good.wav"]);

        context.openModal();
        element("newVoiceName").value = "Silent Take";
        const click = context.handleRecordClick();
        devices.prompts.at(-1).grant();
        await click;
        context.AppState.recordingStartTime -= 11000;
        await context.handleRecordClick();
        await flush();
        assert.deepEqual(dialogs.splice(0), ["Could not process the recording: it contains no audio."]);
        assert.equal(element("newVoiceName").value, "Silent Take");
        assert.equal(element("recordButton").disabled, false);
        assert.equal(context.AppState.customVoiceBase64, goodVoice);
        assert.deepEqual(addedVoices, ["good.wav"]);
    }

    // 4. An aborted FileReader during recording processing resets the record button and does not add an empty voice.
    readerMode = "abort-null";
    context.openModal();
    element("newVoiceName").value = "Aborted Take";
    const click = context.handleRecordClick();
    devices.prompts.at(-1).grant();
    await click;
    context.AppState.recordingStartTime -= 11000;
    await context.handleRecordClick();
    await flush();
    assert.deepEqual(dialogs.splice(0), ["Could not process the recording: the file read was aborted."]);
    assert.equal(element("newVoiceName").value, "Aborted Take");
    assert.equal(element("recordButton").disabled, false);
    assert.equal(context.AppState.customVoiceBase64, goodVoice);
    assert.deepEqual(addedVoices, ["good.wav"]);
});

test("already-ended screen picks do not invalidate an in-flight camera start, but do cancel an active screen share", async () => {
    const tracks = {
        oldCam: { kind: "video", readyState: "live" },
        newCam: { kind: "video", readyState: "live" },
        cam2: { kind: "video", readyState: "live" },
        screen1: { kind: "video", readyState: "live" },
        endedScreen: { kind: "video", readyState: "ended" },
    };
    let camDeferred = null;
    let attachDeferred = null;
    let screenMode = "ended";
    let frameStarts = 0;
    let screenFrameStarts = 0;
    const attachedStreams = [];
    const { context, element, webRtc, dialogText } = loadWithWebRtcManager({
        navigator: {},
        requestAnimationFrame: () => 0,
        LiveVideoManager: class extends FakeFrameSource {
            stopWebcam() {
                if (this.stream) this.stream.getVideoTracks().forEach((t) => (t.readyState = "ended"));
                this.stream = null;
            }
            async startWebcam() {
                camDeferred = Promise.withResolvers();
                const track = await camDeferred.promise;
                this.stream = { getVideoTracks: () => [track] };
            }
            startSendingFrames() {
                if (this.stream) frameStarts++;
            }
        },
        LiveScreenManager: class extends FakeFrameSource {
            stopCapture() {
                if (this.stream) this.stream.getVideoTracks().forEach((t) => (t.readyState = "ended"));
                this.stream = null;
            }
            async startCapture() {
                if (screenMode === "live") {
                    tracks.screen1.readyState = "live";
                    this.stream = { getVideoTracks: () => [tracks.screen1] };
                    return true;
                }
                if (screenMode === "replace-ended") {
                    this.stopCapture();
                }
                this.onEnded(tracks.endedScreen);
                return false;
            }
            startSendingFrames() {
                if (this.stream) screenFrameStarts++;
            }
        },
    });
    context.AppState.geminiLiveApi.transportMode = "webrtc";
    webRtc.attachVideoStream = async (stream) => {
        attachedStreams.push(stream);
        webRtc.videoTrack = stream.getVideoTracks()[0];
        if (attachDeferred) {
            await attachDeferred.promise;
        }
    };

    // 1. Camera start awaiting getUserMedia() (even while replacing an older camera whose track
    // was stopped) is NOT invalidated by a concurrent already-ended screen pick.
    context.AppState.liveVideoManager.stream = { getVideoTracks: () => [tracks.oldCam] };
    webRtc.videoTrack = tracks.oldCam;
    element("cameraBtn").hidden = false;
    element("cameraOffBtn").hidden = true;
    const camStart1 = context.startCameraCapture();
    const attemptAfterCam1 = context.AppState.videoAttempt;
    screenMode = "ended";
    await context.startScreenCapture();
    camDeferred.resolve(tracks.newCam);
    await camStart1;
    assert.equal(attachedStreams.length, 1);
    assert.equal(webRtc.videoTrack, tracks.newCam);
    assert.equal(context.AppState.videoAttempt, attemptAfterCam1);
    assert.equal(element("cameraBtn").hidden, false);
    assert.equal(context.AppState.videoOwner, "camera");

    // 2. Camera start awaiting attachVideoStream() with a WebSocket fallback after attach is
    // NOT invalidated by a concurrent already-ended screen pick.
    attachDeferred = Promise.withResolvers();
    const camStart2 = context.startCameraCapture();
    const attemptAfterCam2 = context.AppState.videoAttempt;
    camDeferred.resolve(tracks.cam2);
    await flush();
    assert.equal(webRtc.videoTrack, tracks.cam2);
    await context.startScreenCapture();
    context.AppState.geminiLiveApi.transportMode = "websocket";
    attachDeferred.resolve();
    attachDeferred = null;
    await camStart2;
    assert.equal(frameStarts, 1);
    assert.equal(context.AppState.videoAttempt, attemptAfterCam2);
    assert.equal(webRtc.videoTrack, tracks.cam2);

    // 3. Replacing an in-flight screen share's attachVideoStream() with an already-ended screen
    // pick DOES bump videoAttempt, clear videoOwner, detach the old share, and suppress the old
    // attach's rejection dialog and frame sending.
    context.AppState.geminiLiveApi.transportMode = "webrtc";
    attachDeferred = Promise.withResolvers();
    screenMode = "live";
    const screenStart1 = context.startScreenCapture();
    await flush();
    const attemptAfterScreen1 = context.AppState.videoAttempt;
    assert.equal(webRtc.videoTrack, tracks.screen1);
    screenMode = "replace-ended";
    await context.startScreenCapture();
    assert.equal(tracks.screen1.readyState, "ended");
    assert.equal(webRtc.videoTrack, null);
    assert.equal(context.AppState.videoAttempt, attemptAfterScreen1 + 1);
    assert.equal(context.AppState.videoOwner, null);
    attachDeferred.reject(new Error("sender closed"));
    attachDeferred = null;
    await screenStart1;
    assert.equal(dialogText(), undefined);
    assert.equal(screenFrameStarts, 0);
});

test("deviceErrorReason, startScreenCapture, and handleRecordClick handle throwing error.name getters", async () => {
    const throwingNameWithMessage = {
        get name() {
            throw new Error("name getter threw");
        },
        message: "device busy",
    };
    const throwingAll = {
        get name() {
            throw new Error("name getter threw");
        },
        get message() {
            throw new Error("message getter threw");
        },
        toString() {
            throw new Error("toString threw");
        },
    };

    const devices = fakeRecordingDevices();
    let screenError = throwingNameWithMessage;
    const { context, element } = loadApp({
        ...devices.globals,
        LiveScreenManager: class extends FakeFrameSource {
            async startCapture() {
                throw screenError;
            }
        },
    });
    const dialogs = recordDialogs(context);

    // errorName() and deviceErrorReason() directly.
    assert.equal(context.errorName(null), "");
    assert.equal(context.errorName("NotAllowedError"), "");
    assert.equal(context.errorName({ name: 123 }), "");
    assert.equal(context.errorName({ name: "NotAllowedError" }), "NotAllowedError");
    assert.equal(context.errorName(throwingNameWithMessage), "");
    assert.equal(context.deviceErrorReason(throwingNameWithMessage), "device busy");
    assert.equal(context.deviceErrorReason(throwingAll), "unknown error");
    assert.equal(
        context.deviceErrorReason({ name: "OverconstrainedError", message: "" }),
        "the selected device isn't available"
    );

    // startScreenCapture(): throwing .name getter formats cleanly instead of escaping; NotAllowedError still silent.
    await context.startScreenCapture();
    assert.deepEqual(dialogs.splice(0), ["Could not share the screen: device busy"]);

    screenError = throwingAll;
    await context.startScreenCapture();
    assert.deepEqual(dialogs.splice(0), ["Could not share the screen: unknown error"]);

    screenError = Object.assign(new Error("cancelled"), { name: "NotAllowedError" });
    await context.startScreenCapture();
    assert.deepEqual(dialogs.splice(0), []);

    // handleRecordClick(): throwing .name getter formats cleanly; NotAllowedError keeps permission guidance.
    context.openModal();
    element("newVoiceName").value = "My Voice";
    let click = context.handleRecordClick();
    devices.prompts.at(-1).deny(throwingNameWithMessage);
    await click;
    assert.deepEqual(dialogs.splice(0), ["Could not start recording: device busy"]);
    assert.equal(context.AppState.isRecording, false);

    click = context.handleRecordClick();
    devices.prompts.at(-1).deny(throwingAll);
    await click;
    assert.deepEqual(dialogs.splice(0), ["Could not start recording: unknown error"]);

    click = context.handleRecordClick();
    devices.prompts.at(-1).deny(Object.assign(new Error("denied"), { name: "NotAllowedError" }));
    await click;
    assert.deepEqual(dialogs.splice(0), [
        "Could not access the microphone. Please check your browser permissions.",
    ]);
});

test("script.js guards missing #video, startWebcam() false return, and throwing track.stop() in handleRecordClick()", async () => {
    // 1. Missing #video element does not throw during initApplicationManagers().
    const partialDoc = {
        getElementById: () => null,
        addEventListener() {},
        querySelector: () => null,
        querySelectorAll: () => [],
        createElement: () => fakeElement(""),
        createTextNode: () => ({}),
        cookie: "",
        activeElement: null,
    };
    const partial = loadApp({ document: partialDoc });
    assert.equal(partial.context.AppState.liveVideoManager.previewVideoElement, null);

    // 2. startCameraCapture() resets camera UI, videoOwner, and WebRTC video track when startWebcam() returns false.
    let webcamDeferred;
    const { context: camCtx, element: camEl, webRtc } = loadWithWebRtcManager({
        navigator: {},
        requestAnimationFrame: () => 0,
        LiveVideoManager: class extends FakeFrameSource {
            stopWebcam() {
                this.stream = null;
            }
            async startWebcam() {
                webcamDeferred = Promise.withResolvers();
                return webcamDeferred.promise;
            }
        },
        LiveScreenManager: class extends FakeFrameSource {
            stopCapture() {
                this.stream = null;
            }
        },
    });
    camCtx.AppState.geminiLiveApi.transportMode = "webrtc";
    const oldTrack = { kind: "video", readyState: "ended" };
    webRtc.videoTrack = oldTrack;
    let attachCalls = 0;
    webRtc.attachVideoStream = async () => {
        attachCalls++;
    };
    camEl("cameraBtn").hidden = false;
    camEl("cameraOffBtn").hidden = true;
    const camPromise = camCtx.startCameraCapture();
    assert.equal(camCtx.AppState.videoOwner, "camera");
    webcamDeferred.resolve(false);
    await camPromise;
    assert.equal(attachCalls, 0);
    assert.equal(camCtx.AppState.videoOwner, null);
    assert.equal(camEl("cameraBtn").hidden, true);
    assert.equal(camEl("cameraOffBtn").hidden, false);
    assert.deepEqual(webRtc.detached, [oldTrack]);
    assert.equal(webRtc.videoTrack, null);

    // 3. Throwing track.stop() in handleRecordClick() (onstop, superseded grant, and recorder.start() throw)
    // still stops sibling tracks and clears limitTimer, cancelRecording, and mediaRecorder.
    const errors = [];
    const activeTimers = new Map();
    let nextTimer = 1;
    let startShouldThrow = false;
    const recorders = [];
    const prompts = [];
    const makeThrowingStream = () => {
        const siblingStopped = [];
        return {
            siblingStopped,
            getTracks: () => [
                {
                    stop() {
                        throw new Error("track stop boom");
                    },
                },
                {
                    stop() {
                        siblingStopped.push("stopped");
                    },
                },
            ],
        };
    };
    class ControlledRecorder {
        constructor(stream) {
            this.stream = stream;
            this.mimeType = "audio/webm";
            this.ondataavailable = null;
            this.onstop = null;
            recorders.push(this);
        }
        start() {
            if (startShouldThrow) throw new Error("recorder start boom");
        }
        stop() {
            if (this.onstop) this.onstop();
        }
    }
    const { stopStreamTracks: testStopStreamTracks } = loadScript(
        "live-media-manager.js",
        ["stopStreamTracks"],
        {
            console: { log() {}, warn() {}, error: (...args) => errors.push(args.map(String).join(" ")) },
        }
    );
    const { context: recCtx, element: recEl } = loadApp({
        console: { log() {}, warn() {}, error: (...args) => errors.push(args.map(String).join(" ")) },
        stopStreamTracks: testStopStreamTracks,
        performance: { now: () => 0 },
        setTimeout: (fn, ms) => {
            const id = nextTimer++;
            activeTimers.set(id, { fn, ms });
            return id;
        },
        clearTimeout: (id) => activeTimers.delete(id),
        MediaRecorder: ControlledRecorder,
        navigator: {
            mediaDevices: {
                getUserMedia() {
                    const deferred = Promise.withResolvers();
                    prompts.push(deferred);
                    return deferred.promise;
                },
            },
        },
    });
    const recDialogs = recordDialogs(recCtx);

    // 3a. recorder.onstop with throwing track.stop() still clears limitTimer, cancelRecording, and mediaRecorder.
    recCtx.openModal();
    recEl("newVoiceName").value = "ThrowingOnStop";
    const take1 = recCtx.handleRecordClick();
    const stream1 = makeThrowingStream();
    prompts.shift().resolve(stream1);
    await take1;
    assert.equal(activeTimers.size, 1);
    assert.ok(recCtx.AppState.cancelRecording);
    assert.ok(recCtx.AppState.mediaRecorder);
    recCtx.closeModal();
    assert.deepEqual(stream1.siblingStopped, ["stopped"]);
    assert.equal(activeTimers.size, 0);
    assert.equal(recCtx.AppState.cancelRecording, null);
    assert.equal(recCtx.AppState.mediaRecorder, null);

    // 3b. Superseded getUserMedia grant with throwing track.stop() stops sibling tracks cleanly.
    recCtx.openModal();
    recEl("newVoiceName").value = "SupersededThrowing";
    const take2 = recCtx.handleRecordClick();
    recCtx.closeModal();
    const stream2 = makeThrowingStream();
    prompts.shift().resolve(stream2);
    await assert.doesNotReject(take2);
    assert.deepEqual(stream2.siblingStopped, ["stopped"]);

    // 3c. recorder.start() throw with throwing track.stop() still stops sibling tracks and shows dialog.
    startShouldThrow = true;
    recCtx.openModal();
    recEl("newVoiceName").value = "StartThrow";
    const take3 = recCtx.handleRecordClick();
    const stream3 = makeThrowingStream();
    prompts.shift().resolve(stream3);
    await assert.doesNotReject(take3);
    assert.deepEqual(stream3.siblingStopped, ["stopped"]);
    assert.equal(activeTimers.size, 0);
    assert.equal(recCtx.AppState.cancelRecording, null);
    assert.equal(recCtx.AppState.mediaRecorder, null);
    assert.deepEqual(recDialogs, ["Could not start recording: recorder start boom"]);
    assert.ok(errors.length >= 3);
});

test("onNewAudioRecordingChunk marks wsAudioStreamActive only when sendAudioMessage succeeds", () => {
    const { context } = loadApp();
    const api = context.AppState.geminiLiveApi;
    api.transportMode = "websocket";

    // Failed send (e.g. closed socket, blank payload, or send throw) must not mark the stream active.
    api.isSetupComplete = true;
    api.sendAudioMessage = () => false;
    context.AppState.wsAudioStreamActive = false;
    context.AppState.liveAudioInputManager.onNewAudioRecordingChunk("AAAA");
    assert.equal(context.AppState.wsAudioStreamActive, false);

    // Before setup completes, even a stub returning true does not mark the stream active.
    api.isSetupComplete = false;
    api.sendAudioMessage = () => true;
    context.AppState.liveAudioInputManager.onNewAudioRecordingChunk("AAAA");
    assert.equal(context.AppState.wsAudioStreamActive, false);

    // Over WebRTC, a successful send does not mark the WebSocket audio stream active.
    api.isSetupComplete = true;
    api.transportMode = "webrtc";
    context.AppState.liveAudioInputManager.onNewAudioRecordingChunk("AAAA");
    assert.equal(context.AppState.wsAudioStreamActive, false);

    // On WebSocket once setup is complete, a successful send marks the stream active.
    api.transportMode = "websocket";
    context.AppState.liveAudioInputManager.onNewAudioRecordingChunk("AAAA");
    assert.equal(context.AppState.wsAudioStreamActive, true);

    // A later failed chunk leaves an already-active stream marked active.
    api.sendAudioMessage = () => false;
    context.AppState.liveAudioInputManager.onNewAudioRecordingChunk("BBBB");
    assert.equal(context.AppState.wsAudioStreamActive, true);
});

test("downloadBlob and disconnected recording cleanup recover from click, DOM, and URL errors", () => {
    const errors = [];
    const urls = { created: [], revoked: [] };
    let revokeShouldThrow = false;
    let createShouldThrowOn = null;
    const bodyChildren = [];
    let removeShouldThrow = false;
    const { context, element, document } = loadApp({
        clearInterval() {},
        console: {
            log() {},
            warn() {},
            error: (...args) => errors.push(args),
        },
        URL: {
            createObjectURL(blob) {
                if (createShouldThrowOn === blob) throw new Error("createObjectURL boom");
                urls.created.push(blob);
                return `blob:${urls.created.length}`;
            },
            revokeObjectURL(url) {
                urls.revoked.push(url);
                if (revokeShouldThrow) throw new Error("revokeObjectURL boom");
            },
        },
    });
    // Explicitly omit window.URL to verify downloadBlob uses bare URL.revokeObjectURL.
    assert.equal(context.window.URL, undefined);

    document.body = {
        appendChild(node) {
            bodyChildren.push(node);
            node.parentNode = document.body;
            return node;
        },
        removeChild(node) {
            if (removeShouldThrow) throw new Error("removeChild boom");
            const idx = bodyChildren.indexOf(node);
            if (idx === -1) throw new Error("NotFoundError");
            bodyChildren.splice(idx, 1);
            node.parentNode = null;
            return node;
        },
    };

    let clickHandler = () => {};
    let createdAnchors = [];
    document.createElement = (tag) => {
        const el = fakeElement("");
        el.tagName = tag.toUpperCase();
        el.removeAttribute = (name) => {
            delete el[name];
        };
        if (tag === "a") {
            el.click = () => clickHandler(el);
            createdAnchors.push(el);
        }
        return el;
    };

    // 1. Happy path works without window.URL and detaches + revokes cleanly.
    context.downloadBlob("blob-ok", "clip.mp4");
    assert.equal(bodyChildren.length, 0);
    assert.deepEqual(urls.revoked, ["blob:1"]);
    assert.equal(createdAnchors.at(-1).download, "clip.mp4");

    // 2. Throwing a.click() still removes the anchor and revokes the URL.
    clickHandler = () => {
        throw new Error("click boom");
    };
    assert.throws(() => context.downloadBlob("blob-click", "fail.mp4"), /click boom/);
    assert.equal(bodyChildren.length, 0);
    assert.deepEqual(urls.revoked, ["blob:1", "blob:2"]);

    // 3. Throwing removeChild() still revokes the URL, and already-detached anchors don't fail.
    clickHandler = () => {};
    removeShouldThrow = true;
    context.downloadBlob("blob-rm", "rm.mp4");
    assert.deepEqual(urls.revoked, ["blob:1", "blob:2", "blob:3"]);
    removeShouldThrow = false;
    bodyChildren.length = 0;

    clickHandler = (a) => {
        // Simulate a click listener detaching the anchor before finally runs.
        bodyChildren.splice(bodyChildren.indexOf(a), 1);
        a.parentNode = null;
    };
    context.downloadBlob("blob-detached", "detached.mp4");
    assert.equal(bodyChildren.length, 0);
    assert.deepEqual(urls.revoked, ["blob:1", "blob:2", "blob:3", "blob:4"]);

    // 4. Throwing URL.revokeObjectURL() still leaves the anchor detached without throwing.
    clickHandler = () => {};
    revokeShouldThrow = true;
    context.downloadBlob("blob-revoke", "revoke.mp4");
    assert.equal(bodyChildren.length, 0);
    assert.deepEqual(urls.revoked, ["blob:1", "blob:2", "blob:3", "blob:4", "blob:5"]);
    revokeShouldThrow = false;

    // 5. Missing document.body still clicks and revokes cleanly.
    const savedBody = document.body;
    document.body = null;
    let clickedWithoutBody = false;
    clickHandler = () => {
        clickedWithoutBody = true;
    };
    context.downloadBlob("blob-nobody", "nobody.mp4");
    assert.equal(clickedWithoutBody, true);
    assert.deepEqual(urls.revoked, ["blob:1", "blob:2", "blob:3", "blob:4", "blob:5", "blob:6"]);
    document.body = savedBody;

    // 6. In endSession(), a throwing single-part download still clears recorded chunks and resets the player.
    let cleared = 0;
    let resetCalls = 0;
    let recordings = ["single-mp4"];
    const { AppState } = context;
    AppState.geminiLiveApi.disconnect = () => {};
    AppState.liveAudioInputManager.disconnectMicrophone = () => {};
    AppState.micLevelMeter.stop = () => {};
    AppState.liveVideoManager.stopWebcam = () => {};
    AppState.liveScreenManager.stopCapture = () => {};
    AppState.liveAudioOutputManager.close = () => {};
    AppState.liveVideoOutputManager.getRecordings = () => recordings;
    AppState.liveVideoOutputManager.clearRecordedChunks = () => {
        cleared++;
        recordings = [];
    };
    AppState.liveVideoOutputManager.resetPlayer = () => {
        resetCalls++;
    };
    clickHandler = () => {
        throw new Error("single click boom");
    };
    assert.doesNotThrow(() => context.endSession());
    assert.equal(bodyChildren.length, 0);
    assert.equal(cleared, 1);
    assert.equal(resetCalls, 1);
    assert.equal(urls.revoked.at(-1), "blob:7");

    // 7. In multi-part save, a throwing line.append() on part 2 revokes part 2's orphan URL,
    // keeps part 1 tracked for releaseSavedVideoLinks(), clears chunks, and resets the player.
    let appendCount = 0;
    element("text-chat").appendChild = (line) => {
        line.children = [];
        line.append = (...nodes) => {
            appendCount++;
            if (appendCount === 2) throw new Error("append boom");
            line.children.push(...nodes.filter((n) => typeof n !== "string"));
        };
    };
    recordings = ["part-1", "part-2"];
    assert.doesNotThrow(() => context.endSession());
    assert.equal(cleared, 2);
    assert.equal(resetCalls, 2);
    // blob:8 is part-1 (kept in savedVideoLinks), blob:9 is part-2 (revoked immediately on append error).
    assert.equal(urls.revoked.at(-1), "blob:9");
    assert.equal(urls.revoked.includes("blob:8"), false);
    context.releaseSavedVideoLinks();
    assert.equal(urls.revoked.at(-1), "blob:8");

    // 8. Throwing getRecordings(), non-array return, and throwing clearRecordedChunks() never abort endSession().
    AppState.liveVideoOutputManager.getRecordings = () => {
        throw new Error("getRecordings boom");
    };
    assert.doesNotThrow(() => context.endSession());
    assert.equal(cleared, 3);
    assert.equal(resetCalls, 3);

    AppState.liveVideoOutputManager.getRecordings = () => null;
    AppState.liveVideoOutputManager.clearRecordedChunks = () => {
        throw new Error("clearRecordedChunks boom");
    };
    assert.doesNotThrow(() => context.endSession());
    assert.equal(resetCalls, 4);

    // 9. Throwing URL.createObjectURL() during multi-part save still clears chunks and resets player.
    AppState.liveVideoOutputManager.clearRecordedChunks = () => {
        cleared++;
        recordings = [];
    };
    AppState.liveVideoOutputManager.getRecordings = () => recordings;
    recordings = ["ok-part", "bad-part"];
    createShouldThrowOn = "bad-part";
    appendCount = 10;
    assert.doesNotThrow(() => context.endSession());
    assert.equal(cleared, 4);
    assert.equal(resetCalls, 5);
    assert.ok(errors.length >= 5);
});

test("connectBtnClick handles avatarVideo.play() and releaseSavedVideoLinks() failures without aborting connect", async () => {
    const urls = { created: [], revoked: [] };
    let revokeThrowOn = null;
    let avatarVideo = null;
    let connectCalls = 0;
    const urlApi = {
        createObjectURL(blob) {
            urls.created.push(blob);
            return `blob:${urls.created.length}`;
        },
        revokeObjectURL(url) {
            urls.revoked.push(url);
            if (revokeThrowOn && revokeThrowOn(url)) {
                throw new Error(`revoke boom: ${url}`);
            }
        },
    };
    const { context, element, document } = loadApp({
        clearInterval() {},
        getAvatarVideoElement: () => avatarVideo,
        URL: urlApi,
        GeminiLiveAPI: class extends FakeGeminiLiveAPI {
            constructor(...args) {
                super(...args);
                return new Proxy(this, {
                    get: (target, name) => {
                        if (name === "connect") {
                            return () => {
                                connectCalls++;
                            };
                        }
                        return name in target ? target[name] : () => {};
                    },
                });
            }
        },
    });
    const createdLinks = [];
    document.createElement = (tag) => {
        const el = fakeElement("");
        el.tagName = tag.toUpperCase();
        el.removeAttribute = (name) => {
            delete el[name];
        };
        if (tag === "a") createdLinks.push(el);
        return el;
    };
    const lines = [];
    element("text-chat").appendChild = (line) => {
        line.children = [];
        line.append = (...nodes) => line.children.push(...nodes.filter((n) => typeof n !== "string"));
        lines.push(line);
    };

    const { AppState } = context;
    let recordings = [];
    AppState.liveVideoOutputManager.getRecordings = () => recordings;
    AppState.liveVideoOutputManager.clearRecordedChunks = () => {
        recordings = [];
    };
    AppState.liveAudioOutputManager.resume = () => {};
    AppState.liveVideoOutputManager.initMediaSource = () => {};
    element("location").value = "us-central1";

    // 1. avatarVideo.play() edge cases: non-Promise return, missing/non-function play,
    // synchronous throw, rejected Promise, throwing .then getter, and throwing .then().
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
        const playCases = [
            { muted: true, play: () => undefined },
            { muted: true, play: () => 42 },
            { muted: true, play: () => ({}) },
            { muted: true },
            { muted: true, play: null },
            {
                muted: true,
                play() {
                    throw new Error("sync play boom");
                },
            },
            { muted: true, play: () => Promise.reject(new Error("autoplay blocked")) },
            {
                muted: true,
                play: () => ({
                    get then() {
                        throw new Error("then getter boom");
                    },
                }),
            },
            {
                muted: true,
                play: () => ({
                    then() {
                        throw new Error("then call boom");
                    },
                }),
            },
            {
                muted: true,
                play: () => ({
                    then(_onFulfilled, onRejected) {
                        onRejected(new Error("thenable reject"));
                    },
                }),
            },
        ];
        for (const video of playCases) {
            avatarVideo = video;
            const before = connectCalls;
            assert.doesNotThrow(() => context.connectBtnClick());
            assert.equal(video.muted, false);
            assert.equal(connectCalls, before + 1);
        }
        await new Promise((resolve) => setImmediate(resolve));
        assert.deepEqual(unhandled, []);
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }

    // 2. URL.revokeObjectURL() throwing on link 1 still expires link 1, revokes + expires link 2,
    // clears savedVideoLinks, and reaches api.connect().
    avatarVideo = { muted: true, play: () => undefined };
    recordings = ["mp4-1", "mp4-2"];
    context.setAppStatus("disconnected");
    const firstBatch = lines.at(-1).children;
    assert.equal(firstBatch.length, 2);
    revokeThrowOn = (url) => url === "blob:1";
    const beforeThrowRevoke = connectCalls;
    assert.doesNotThrow(() => context.connectBtnClick());
    assert.equal(connectCalls, beforeThrowRevoke + 1);
    assert.deepEqual(urls.revoked, ["blob:1", "blob:2"]);
    assert.deepEqual(
        firstBatch.map((link) => [link.href, link.download, link.textContent]),
        [
            [undefined, undefined, "part 1 (expired)"],
            [undefined, undefined, "part 2 (expired)"],
        ]
    );
    // Calling releaseSavedVideoLinks() again is a no-op because savedVideoLinks was cleared.
    context.releaseSavedVideoLinks();
    assert.deepEqual(urls.revoked, ["blob:1", "blob:2"]);
    assert.equal(firstBatch[0].textContent, "part 1 (expired)");

    // 3. Throwing link.href getter and link.removeAttribute() on link 1 still clean up link 2.
    revokeThrowOn = null;
    recordings = ["mp4-3", "mp4-4"];
    context.setAppStatus("disconnected");
    const secondBatch = lines.at(-1).children;
    Object.defineProperty(secondBatch[0], "href", {
        get() {
            throw new Error("href getter boom");
        },
        configurable: true,
    });
    secondBatch[0].removeAttribute = () => {
        throw new Error("removeAttribute boom");
    };
    const beforeDomThrow = connectCalls;
    assert.doesNotThrow(() => context.connectBtnClick());
    assert.equal(connectCalls, beforeDomThrow + 1);
    assert.equal(urls.revoked.at(-1), "blob:4");
    assert.deepEqual([secondBatch[1].href, secondBatch[1].download, secondBatch[1].textContent], [
        undefined,
        undefined,
        "part 2 (expired)",
    ]);

    // 4. Missing URL.revokeObjectURL still expires links and clears savedVideoLinks cleanly.
    recordings = ["mp4-5", "mp4-6"];
    context.setAppStatus("disconnected");
    const thirdBatch = lines.at(-1).children;
    const revokedBefore = urls.revoked.length;
    context.URL = undefined;
    try {
        assert.doesNotThrow(() => context.releaseSavedVideoLinks());
        assert.equal(urls.revoked.length, revokedBefore);
        assert.deepEqual(
            thirdBatch.map((link) => [link.href, link.download, link.textContent]),
            [
                [undefined, undefined, "part 1 (expired)"],
                [undefined, undefined, "part 2 (expired)"],
            ]
        );
    } finally {
        context.URL = urlApi;
    }
});

test("setModalOpen, openModal, and closeModal recover from non-focusable or throwing openers and cancel throws", async () => {
    const errors = [];
    const activeTimers = new Map();
    let nextTimer = 1;
    const prompts = [];
    let stopShouldThrow = false;
    let streamGetterThrows = false;
    class ControlledRecorder {
        constructor(stream) {
            this._stream = stream;
            this.mimeType = "audio/webm";
            this.ondataavailable = null;
            this.onstop = null;
        }
        get stream() {
            if (streamGetterThrows) throw new Error("stream getter boom");
            return this._stream;
        }
        start() {}
        stop() {
            if (stopShouldThrow) throw Object.assign(new Error("inactive"), { name: "InvalidStateError" });
            if (this.onstop) this.onstop();
        }
    }
    const { stopStreamTracks: testStopStreamTracks } = loadScript(
        "live-media-manager.js",
        ["stopStreamTracks"],
        {
            console: { log() {}, warn() {}, error: (...args) => errors.push(args.map(String).join(" ")) },
        }
    );
    const { context, element, document } = loadApp({
        console: { log() {}, warn() {}, error: (...args) => errors.push(args.map(String).join(" ")) },
        stopStreamTracks: testStopStreamTracks,
        performance: { now: () => 0 },
        setTimeout: (fn, ms) => {
            const id = nextTimer++;
            activeTimers.set(id, { fn, ms });
            return id;
        },
        clearTimeout: (id) => activeTimers.delete(id),
        MediaRecorder: ControlledRecorder,
        navigator: {
            mediaDevices: {
                getUserMedia() {
                    const deferred = Promise.withResolvers();
                    prompts.push(deferred);
                    return deferred.promise;
                },
            },
        },
    });
    const makeStream = () => {
        const track = { stopped: false, stop() { this.stopped = true; } };
        return { track, getTracks: () => [track] };
    };

    // 1. Non-focusable document.activeElement (e.g. SVG/stub without .focus) still cancels recording on closeModal().
    document.activeElement = { tagName: "svg" };
    context.openModal();
    element("newVoiceName").value = "SvgOpener";
    const take1 = context.handleRecordClick();
    const stream1 = makeStream();
    prompts.shift().resolve(stream1);
    await take1;
    assert.equal(context.AppState.isRecording, true);
    assert.equal(activeTimers.size, 1);
    const attemptBefore1 = context.AppState.recordingAttempt;
    assert.doesNotThrow(() => context.closeModal());
    assert.equal(context.AppState.modalOpener, null);
    assert.equal(context.AppState.recordingAttempt, attemptBefore1 + 1);
    assert.equal(context.AppState.isRecording, false);
    assert.equal(stream1.track.stopped, true);
    assert.equal(activeTimers.size, 0);
    assert.equal(context.AppState.cancelRecording, null);
    assert.equal(context.AppState.cleanupRecording, null);
    assert.equal(context.AppState.mediaRecorder, null);

    // 2. Throwing modalOpener.focus() clears modalOpener and still cancels recording cleanly.
    document.activeElement = {
        focus() {
            throw new Error("focus boom");
        },
    };
    context.openModal();
    element("newVoiceName").value = "ThrowOpener";
    const take2 = context.handleRecordClick();
    const stream2 = makeStream();
    prompts.shift().resolve(stream2);
    await take2;
    assert.doesNotThrow(() => context.closeModal());
    assert.equal(context.AppState.modalOpener, null);
    assert.equal(context.AppState.isRecording, false);
    assert.equal(stream2.track.stopped, true);
    assert.equal(activeTimers.size, 0);

    // 3. Throwing MediaRecorder.stop() and throwing activeRecorder.stream getter during closeModal() still clean up.
    stopShouldThrow = true;
    streamGetterThrows = true;
    document.activeElement = null;
    context.openModal();
    element("newVoiceName").value = "CancelStopThrow";
    const take3 = context.handleRecordClick();
    const stream3 = makeStream();
    prompts.shift().resolve(stream3);
    await take3;
    assert.equal(activeTimers.size, 1);
    assert.doesNotThrow(() => context.closeModal());
    assert.equal(context.AppState.isRecording, false);
    assert.equal(stream3.track.stopped, true);
    assert.equal(activeTimers.size, 0);
    assert.equal(context.AppState.cancelRecording, null);
    assert.equal(context.AppState.cleanupRecording, null);
    assert.equal(context.AppState.mediaRecorder, null);

    // 4. Direct throwing AppState.cancelRecording still cleans up active recording and clears AppState.
    stopShouldThrow = false;
    streamGetterThrows = false;
    context.openModal();
    element("newVoiceName").value = "CustomCancelThrow";
    const take4 = context.handleRecordClick();
    const stream4 = makeStream();
    prompts.shift().resolve(stream4);
    await take4;
    context.AppState.cancelRecording = () => {
        throw new Error("custom cancel boom");
    };
    assert.doesNotThrow(() => context.closeModal());
    assert.equal(context.AppState.isRecording, false);
    assert.equal(stream4.track.stopped, true);
    assert.equal(activeTimers.size, 0);
    assert.equal(context.AppState.cancelRecording, null);
    assert.equal(context.AppState.cleanupRecording, null);
    assert.equal(context.AppState.mediaRecorder, null);

    // 5. Throwing nameInput.focus() in openModal() and empty-name handleRecordClick() does not abort UI reset.
    const dialogs = recordDialogs(context);
    element("newVoiceName").focus = () => {
        throw new Error("input focus boom");
    };
    context.AppState.isRecording = true;
    assert.doesNotThrow(() => context.openModal());
    assert.equal(context.AppState.isRecording, false);
    assert.equal(element("recordButton").disabled, false);
    await assert.doesNotReject(() => context.handleRecordClick());
    assert.deepEqual(dialogs, ["Please enter a name for the reference voice."]);
    assert.ok(errors.length >= 4);
});

test("stopRecording recovers from MediaRecorder.stop() throws across Stop button, limitTimer, and direct calls", async () => {
    const errors = [];
    const activeTimers = new Map();
    let nextTimer = 1;
    let nowMs = 0;
    const prompts = [];
    const recorders = [];
    class FailingStopRecorder {
        constructor(stream) {
            this.stream = stream;
            this.mimeType = "audio/webm";
            this.ondataavailable = null;
            this.onstop = null;
            recorders.push(this);
        }
        start() {}
        stop() {
            throw Object.assign(new Error("recorder inactive"), { name: "InvalidStateError" });
        }
    }
    const { stopStreamTracks: testStopStreamTracks } = loadScript(
        "live-media-manager.js",
        ["stopStreamTracks"],
        {
            console: { log() {}, warn() {}, error: (...args) => errors.push(args.map(String).join(" ")) },
        }
    );
    const { context, element } = loadApp({
        console: { log() {}, warn() {}, error: (...args) => errors.push(args.map(String).join(" ")) },
        stopStreamTracks: testStopStreamTracks,
        performance: { now: () => nowMs },
        setTimeout: (fn, ms) => {
            const id = nextTimer++;
            activeTimers.set(id, { fn, ms });
            return id;
        },
        clearTimeout: (id) => activeTimers.delete(id),
        MediaRecorder: FailingStopRecorder,
        navigator: {
            mediaDevices: {
                getUserMedia() {
                    const deferred = Promise.withResolvers();
                    prompts.push(deferred);
                    return deferred.promise;
                },
            },
        },
    });
    const dialogs = recordDialogs(context);
    const makeStream = () => {
        const track = { stopped: false, stop() { this.stopped = true; } };
        return { track, getTracks: () => [track] };
    };

    // 1. Clicking Stop Recording when MediaRecorder.stop() throws cleans up timer, stream, state, and resets UI.
    context.openModal();
    element("newVoiceName").value = "StopBtnThrow";
    const start1 = context.handleRecordClick();
    const stream1 = makeStream();
    prompts.shift().resolve(stream1);
    await start1;
    assert.equal(activeTimers.size, 1);
    nowMs = 12_000;
    await assert.doesNotReject(() => context.handleRecordClick());
    assert.equal(context.AppState.isRecording, false);
    assert.equal(context.AppState.mediaRecorder, null);
    assert.equal(context.AppState.cancelRecording, null);
    assert.equal(context.AppState.cleanupRecording, null);
    assert.equal(activeTimers.size, 0);
    assert.equal(stream1.track.stopped, true);
    assert.equal(element("recordButton").disabled, false);
    assert.equal(element("processingSpinner").hidden, true);
    assert.equal(element("recordStatus").textContent, "");
    assert.deepEqual(dialogs, ["Could not stop recording: recorder inactive"]);
    // A late onstop on the failed recorder is ignored as abandoned.
    await assert.doesNotReject(() => recorders[0].onstop());
    assert.equal(dialogs.length, 1);

    // 2. Sample limitTimer firing when MediaRecorder.stop() throws cleans up and resets UI without uncaught error.
    nowMs = 20_000;
    element("newVoiceName").value = "LimitTimerThrow";
    const start2 = context.handleRecordClick();
    const stream2 = makeStream();
    prompts.shift().resolve(stream2);
    await start2;
    assert.equal(activeTimers.size, 1);
    const timerEntry = [...activeTimers.values()][0];
    assert.doesNotThrow(() => timerEntry.fn());
    assert.equal(context.AppState.isRecording, false);
    assert.equal(context.AppState.mediaRecorder, null);
    assert.equal(context.AppState.cancelRecording, null);
    assert.equal(context.AppState.cleanupRecording, null);
    assert.equal(activeTimers.size, 0);
    assert.equal(stream2.track.stopped, true);
    assert.equal(element("recordButton").disabled, false);
    assert.equal(element("processingSpinner").hidden, true);
    assert.equal(dialogs.length, 2);

    // 3. Direct stopRecording() with a manually set mediaRecorder (no cleanupRecording hook) still cleans up.
    const stream3 = makeStream();
    context.AppState.isRecording = true;
    context.AppState.mediaRecorder = new FailingStopRecorder(stream3);
    context.AppState.cancelRecording = () => {};
    assert.doesNotThrow(() => context.stopRecording());
    assert.equal(context.AppState.isRecording, false);
    assert.equal(context.AppState.mediaRecorder, null);
    assert.equal(context.AppState.cancelRecording, null);
    assert.equal(stream3.track.stopped, true);
    assert.equal(element("recordButton").disabled, false);
    assert.equal(element("processingSpinner").hidden, true);
    assert.equal(dialogs.length, 3);
    assert.ok(errors.length >= 3);
});

test("stopAudioInput(), endAudioStream(), and micBtnClick() isolate throwing steps so mic teardown always completes", () => {
    const errors = [];
    const { context, element } = loadApp({
        console: { log() {}, warn() {}, error: (...args) => errors.push(args.map(String).join(" ")) },
    });
    const { AppState } = context;

    // 1. Throwing recordChunk() still sends audio_stream_end and stops meter + both mics.
    let streamEndCalls = 0;
    let meterStopCalls = 0;
    let webrtcStopCalls = 0;
    let wsDisconnectCalls = 0;
    AppState.geminiLiveApi.isSetupComplete = true;
    AppState.geminiLiveApi.disableDetection = false;
    AppState.geminiLiveApi.transportMode = "websocket";
    AppState.geminiLiveApi.sendAudioStreamEnd = () => {
        streamEndCalls++;
    };
    AppState.geminiLiveApi.webRtcManager = {
        stopMicrophone() {
            webrtcStopCalls++;
        },
    };
    AppState.liveAudioInputManager.processor = {};
    AppState.liveAudioInputManager.recordChunk = () => {
        throw new Error("recordChunk boom");
    };
    AppState.liveAudioInputManager.disconnectMicrophone = () => {
        wsDisconnectCalls++;
    };
    AppState.micLevelMeter.stop = () => {
        meterStopCalls++;
    };
    AppState.wsAudioStreamActive = true;
    AppState.turnStarting = true;
    element("micBtn").hidden = false;
    element("micLevel").hidden = false;
    element("hearing").hidden = false;

    const prevMicAttempt = AppState.micAttempt;
    assert.doesNotThrow(() => context.stopAudioInput());
    assert.equal(AppState.micAttempt, prevMicAttempt + 1);
    assert.equal(AppState.turnStarting, false);
    assert.equal(AppState.wsAudioStreamActive, false);
    assert.equal(streamEndCalls, 1);
    assert.equal(meterStopCalls, 1);
    assert.equal(webrtcStopCalls, 1);
    assert.equal(wsDisconnectCalls, 1);
    assert.equal(element("micLevel").hidden, true);
    assert.equal(element("hearing").hidden, true);

    // 2. Throwing sendAudioStreamEnd(), micLevelMeter.stop(), and webRtcManager.stopMicrophone()
    // still hide UI badges and disconnect the WebSocket microphone.
    AppState.wsAudioStreamActive = true;
    element("micBtn").hidden = false;
    element("micLevel").hidden = false;
    element("hearing").hidden = false;
    AppState.geminiLiveApi.sendAudioStreamEnd = () => {
        throw new Error("sendAudioStreamEnd boom");
    };
    AppState.micLevelMeter.stop = () => {
        throw new Error("meter stop boom");
    };
    AppState.geminiLiveApi.webRtcManager = {
        stopMicrophone() {
            throw new Error("webrtc stop boom");
        },
    };
    assert.doesNotThrow(() => context.stopAudioInput());
    assert.equal(AppState.wsAudioStreamActive, false);
    assert.equal(wsDisconnectCalls, 2);
    assert.equal(element("micLevel").hidden, true);
    assert.equal(element("hearing").hidden, true);

    // 3. Throwing webRtcManager getter and null micLevelMeter still disconnect the WebSocket mic.
    const savedApi = AppState.geminiLiveApi;
    const savedMeter = AppState.micLevelMeter;
    AppState.micLevelMeter = null;
    AppState.geminiLiveApi = {
        isSetupComplete: false,
        get webRtcManager() {
            throw new Error("webRtcManager getter boom");
        },
    };
    assert.doesNotThrow(() => context.stopAudioInput());
    assert.equal(wsDisconnectCalls, 3);
    AppState.geminiLiveApi = savedApi;
    AppState.micLevelMeter = savedMeter;

    // 4. In micBtnClick(), throwing endUserTurn() steps still clear userTurnActive, stop audio, and flip mic UI.
    AppState.userTurnActive = true;
    AppState.geminiLiveApi.sendVoiceActivityMessage = () => {
        throw new Error("activity_end boom");
    };
    element("micBtn").hidden = false;
    element("micOffBtn").hidden = true;
    assert.doesNotThrow(() => context.micBtnClick());
    assert.equal(AppState.userTurnActive, false);
    assert.equal(wsDisconnectCalls, 4);
    assert.equal(element("micBtn").hidden, true);
    assert.equal(element("micOffBtn").hidden, false);
    assert.ok(errors.length >= 5);
});

test("endSession() isolates failing teardown steps so all media, timers, and UI controls reset", () => {
    const errors = [];
    const intervals = new Map();
    let nextInterval = 1;
    const { context, element, document } = loadApp({
        console: { log() {}, warn() {}, error: (...args) => errors.push(args.map(String).join(" ")) },
        performance: { now: () => 5000 },
        setInterval: (fn, ms) => {
            const id = nextInterval++;
            intervals.set(id, { fn, ms });
            return id;
        },
        clearInterval: (id) => intervals.delete(id),
    });
    const { AppState, ChatState } = context;

    // Give each media button a querySelector returning a disableable icon button.
    const iconBtns = {};
    for (const id of ["micOffBtn", "cameraOffBtn", "screenBtn"]) {
        iconBtns[id] = { disabled: false };
        element(id).querySelector = () => iconBtns[id];
    }

    const calls = [];
    AppState.geminiLiveApi.disconnect = () => {
        calls.push("disconnect");
        throw new Error("disconnect boom");
    };
    AppState.geminiLiveApi.latestResumptionHandle = "resume-handle-123";
    AppState.geminiLiveApi.webRtcManager = {
        stopMicrophone() {
            calls.push("webrtcMic");
            throw new Error("webrtcMic boom");
        },
    };
    AppState.micLevelMeter.stop = () => {
        calls.push("meter");
        throw new Error("meter boom");
    };
    AppState.liveAudioInputManager.disconnectMicrophone = () => {
        calls.push("wsMic");
    };
    AppState.liveVideoManager.stopWebcam = () => {
        calls.push("webcam");
        throw new Error("webcam boom");
    };
    AppState.liveScreenManager.stopCapture = () => {
        calls.push("screen");
    };
    AppState.liveAudioOutputManager.close = () => {
        calls.push("audioOut");
        throw new Error("audioOut boom");
    };
    AppState.liveVideoOutputManager.getRecordings = () => [];
    AppState.liveVideoOutputManager.clearRecordedChunks = () => {};
    AppState.liveVideoOutputManager.resetPlayer = () => {
        calls.push("videoOutReset");
    };

    // Start an active connection timer, active UI state, and active transcript lines.
    context.startConnectionTimer();
    assert.equal(intervals.size, 1);
    AppState.videoOwner = "camera";
    AppState.userTurnActive = true;
    ChatState.transcriptLines.input = fakeElement("");
    ChatState.transcriptLines.output = fakeElement("");
    element("micBtn").hidden = false;
    element("micOffBtn").hidden = true;
    element("cameraBtn").hidden = false;
    element("cameraOffBtn").hidden = true;
    element("turnBtnWrap").hidden = false;
    element("connectBtn").disabled = true;
    element("disconnectBtn").disabled = false;
    element("disconnected").hidden = true;
    element("connected").hidden = false;
    element("handle").value = "old-pasted-handle";
    const chatLines = [];
    document.createElement = (tag) => {
        const el = fakeElement("");
        el.tagName = tag.toUpperCase();
        return el;
    };
    element("text-chat").appendChild = (line) => chatLines.push(line);

    const prevVideoAttempt = AppState.videoAttempt;
    assert.doesNotThrow(() => context.endSession());

    assert.deepEqual(calls, ["disconnect", "meter", "webrtcMic", "wsMic", "webcam", "screen", "audioOut", "videoOutReset"]);
    assert.equal(AppState.videoAttempt, prevVideoAttempt + 1);
    assert.equal(AppState.videoOwner, null);
    assert.equal(AppState.userTurnActive, false);
    assert.equal(intervals.size, 0);
    assert.equal(element("connection-age").textContent, "--");
    assert.equal(element("turnBtnWrap").hidden, true);
    assert.equal(element("micBtn").hidden, true);
    assert.equal(element("micOffBtn").hidden, false);
    assert.equal(element("cameraBtn").hidden, true);
    assert.equal(element("cameraOffBtn").hidden, false);
    assert.equal(iconBtns.micOffBtn.disabled, true);
    assert.equal(iconBtns.cameraOffBtn.disabled, true);
    assert.equal(iconBtns.screenBtn.disabled, true);
    assert.equal(ChatState.transcriptLines.input, null);
    assert.equal(ChatState.transcriptLines.output, null);
    assert.equal(element("connectBtn").disabled, false);
    assert.equal(element("disconnectBtn").disabled, true);
    assert.equal(element("disconnected").hidden, false);
    assert.equal(element("handle").value, "");
    assert.equal(AppState.geminiLiveApi.latestResumptionHandle, "");
    assert.ok(chatLines.some((line) => line.textContent.includes("resume-handle-123")));

    // 2. Throwing resumption-handle posting and partial/null managers still reach resetPlayer().
    let resetCalls = 0;
    AppState.geminiLiveApi.latestResumptionHandle = "handle-with-chat-error";
    element("text-chat").appendChild = () => {
        throw new Error("chat append boom");
    };
    delete element("screenBtn").querySelector;
    AppState.liveVideoManager = null;
    AppState.liveScreenManager = null;
    AppState.liveAudioOutputManager = null;
    AppState.liveVideoOutputManager.resetPlayer = () => {
        resetCalls++;
    };
    assert.doesNotThrow(() => context.endSession());
    assert.equal(resetCalls, 1);
    assert.equal(AppState.geminiLiveApi.latestResumptionHandle, "");
    assert.equal(element("connectBtn").disabled, false);
    assert.ok(errors.length >= 5);
});

test("restoreSettings() isolates rejecting updateComplete and customElements.whenDefined failures", async () => {
    const warnings = [];
    const storage = fakeStorage(
        new Map([
            [
                SETTINGS_KEY,
                JSON.stringify({
                    transportMode: "webrtc",
                    location: "europe-west4",
                    envApiHost: "prod",
                    liveApiModel: "gemini-live-2.5-flash-native-audio",
                    systemInstructions: "Be concise.",
                    preferredTransport: "webrtc",
                    enableAvatarMode: false,
                }),
            ],
        ])
    );
    const app = loadApp({
        localStorage: storage,
        customElements: {
            whenDefined: (name) =>
                name === "md-checkbox" ? Promise.reject(new Error("checkbox registry boom")) : Promise.resolve(),
        },
        console: {
            log() {},
            warn: (...args) => warnings.push(args.map(String).join(" ")),
            error() {},
        },
    });
    const { context, element } = app;
    element("transportMode").options = [{ value: "webrtc" }, { value: "websocket" }];
    element("transportMode").value = "webrtc";
    element("envApiHost").options = [{ value: "prod-us-rep" }, { value: "prod" }];
    element("envApiHost").value = "prod-us-rep";
    element("liveApiModel").options = [{ value: "gemini-live-2.5-flash-native-audio" }];
    element("liveApiModel").value = "gemini-live-2.5-flash-native-audio";
    element("location").value = "us-central1";
    Object.defineProperty(element("location"), "updateComplete", {
        get() {
            return Promise.reject(new Error("location upgrade failed"));
        },
    });
    element("systemInstructions").value = "default";
    element("enableAvatarMode").checked = true;

    await context.restoreSettings();

    // Failing location.updateComplete must not block later fields, listeners, preferredTransport, or env sync.
    assert.equal(element("location").value, "us-central1");
    assert.equal(element("location").listeners.change.length, 1);
    assert.equal(element("envApiHost").value, "prod");
    assert.equal(element("systemInstructions").value, "Be concise.");
    assert.equal(element("systemInstructions").listeners.input.length, 1);
    assert.equal(element("enableAvatarMode").checked, false);
    assert.equal(context.AppState.preferredTransport, "webrtc");
    assert.equal(element("transportMode").value, "websocket");
    assert.ok(warnings.some((w) => w.includes("md-checkbox")));
    assert.ok(warnings.some((w) => w.includes('setting "location"')));

    // Also works when customElements is absent.
    const noCeStorage = fakeStorage(
        new Map([[SETTINGS_KEY, JSON.stringify({ systemInstructions: "Hello without CE" })]])
    );
    const noCe = loadApp({ localStorage: noCeStorage, customElements: undefined });
    await noCe.context.restoreSettings();
    assert.equal(noCe.element("systemInstructions").value, "Hello without CE");
});

test("window load handler survives partial mediaDevices and rejecting customElements without skipping avatar layout", async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
        const loadHandlers = [];
        const warnings = [];
        const window = {
            location: { protocol: "http:", host: "192.168.1.5:8080" },
            isSecureContext: false,
            addEventListener: (type, handler) => type === "load" && loadHandlers.push(handler),
        };
        const { element } = loadApp({
            window,
            navigator: { mediaDevices: {} }, // Partial object without addEventListener or enumerateDevices
            customElements: { whenDefined: () => Promise.reject(new Error("whenDefined boom")) },
            requestAnimationFrame: () => 0,
            console: {
                log() {},
                warn: (...args) => warnings.push(args.map(String).join(" ")),
                error() {},
            },
        });
        element("enableAvatarMode").checked = true;
        assert.equal(loadHandlers.length, 1);
        assert.doesNotThrow(() => loadHandlers[0]());
        await new Promise((resolve) => setImmediate(resolve));
        await new Promise((resolve) => setImmediate(resolve));

        assert.equal(element("video-preview-container").classList.contains("avatar-mode"), true);
        assert.deepEqual(unhandled, []);
        assert.ok(warnings.some((w) => w.includes("md-dialog")));

        // Throwing mediaDevices.addEventListener also does not skip toggleAvatarMode().
        loadHandlers.length = 0;
        const throwLoad = loadApp({
            window: { ...window, isSecureContext: true },
            navigator: {
                mediaDevices: {
                    addEventListener() {
                        throw new Error("devicechange boom");
                    },
                },
            },
            requestAnimationFrame: () => 0,
            console: {
                log() {},
                warn: (...args) => warnings.push(args.map(String).join(" ")),
                error() {},
            },
        });
        throwLoad.element("enableAvatarMode").checked = true;
        assert.doesNotThrow(() => loadHandlers[0]());
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(throwLoad.element("video-preview-container").classList.contains("avatar-mode"), true);
        assert.deepEqual(unhandled, []);
        assert.ok(warnings.some((w) => w.includes("media device changes")));
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
});

test("abortPendingFunctionCalls() and cancelFunctionCalls() isolate throwing controller.abort() and clear tracking", async () => {
    const { context, posts, timers, chat, errors, controllers } = loadFunctionCalls();
    const done1 = context.handleFunctionCallRequest([
        { id: "c1", name: "first", args: {} },
        { id: "c2", name: "second", args: {} },
    ]);
    assert.equal(posts.length, 1);
    assert.equal(controllers.length, 2);

    // First controller throws on abort(); second must still abort, maps must clear.
    controllers[0].abort = () => {
        throw new Error("abort-1 boom");
    };
    assert.doesNotThrow(() => context.abortPendingFunctionCalls("disconnected"));
    assert.equal(controllers[1].signal.aborted, true);
    assert.equal(controllers[1].signal.reason, "disconnected");
    assert.equal(context.activeFunctionCalls.size, 0);
    assert.equal(context.pendingFunctionCalls.size, 0);
    // Timeout callback must also isolate throwing controller.abort("timeout").
    assert.doesNotThrow(() => timers[0].callback());
    posts[0].reject(new Error("done"));
    await done1;

    // In cancelFunctionCalls(), a throwing abort() on c3 must still cancel and abort c4 and post the system message.
    const startIdx = controllers.length;
    const done2 = context.handleFunctionCallRequest([
        { id: "c3", name: "third", args: {} },
        { id: "c4", name: "fourth", args: {} },
    ]);
    assert.equal(controllers.length, startIdx + 2);
    controllers[startIdx].abort = () => {
        throw new Error("abort-3 boom");
    };
    assert.doesNotThrow(() => context.cancelFunctionCalls(["c3", "c4"]));
    assert.equal(controllers[startIdx + 1].signal.aborted, true);
    assert.equal(controllers[startIdx + 1].signal.reason, "cancelled");
    assert.equal(chat[chat.length - 1], "Function calls cancelled: c3, c4");
    posts[posts.length - 1].reject(new Error("cancelled"));
    await done2;
    assert.ok(errors.some((e) => e.includes("abort-1 boom")));
    assert.ok(errors.some((e) => e.includes("abort-3 boom")));
});

test("AppUI.showModal() catches dialog.show() and dialogMessage setter throws without aborting callers", () => {
    const errors = [];
    const { context, element } = loadApp({
        console: { log() {}, warn() {}, error: (...args) => errors.push(args.map(String).join(" ")) },
    });

    // 1. dialog.show() throws (e.g. InvalidStateError) — text is still updated and no throw escapes.
    element("dialog").show = () => {
        throw new Error("InvalidStateError: dialog already open");
    };
    assert.doesNotThrow(() => context.AppUI.showModal("First alert"));
    assert.equal(element("dialogMessage").textContent, "First alert");
    assert.ok(errors.some((e) => e.includes("InvalidStateError: dialog already open")));

    // 2. dialog.show getter throws — no throw escapes.
    Object.defineProperty(element("dialog"), "show", {
        configurable: true,
        get() {
            throw new Error("show getter boom");
        },
    });
    assert.doesNotThrow(() => context.AppUI.showModal("Second alert"));
    assert.equal(element("dialogMessage").textContent, "Second alert");
    assert.ok(errors.some((e) => e.includes("show getter boom")));

    // 3. dialogMessage.textContent setter throws — dialog.show() still runs and no throw escapes.
    let showCalls = 0;
    Object.defineProperty(element("dialog"), "show", {
        configurable: true,
        value: () => {
            showCalls++;
        },
    });
    Object.defineProperty(element("dialogMessage"), "textContent", {
        configurable: true,
        set() {
            throw new Error("textContent setter boom");
        },
    });
    assert.doesNotThrow(() => context.AppUI.showModal("Third alert"));
    assert.equal(showCalls, 1);
    assert.ok(errors.some((e) => e.includes("textContent setter boom")));
});

test("startAudioInput(), startCameraCapture(), and startScreenCapture() run cleanup before showModal() and survive dialog.show() throws", async () => {
    const errors = [];
    const { context, element, api } = loadSession({
        console: { log() {}, warn() {}, error: (...args) => errors.push(args.map(String).join(" ")) },
    });
    const { AppState } = context;

    // Force dialog.show() to throw on every call.
    element("dialog").show = () => {
        throw new Error("dialog.show InvalidStateError");
    };

    // 1. startAudioInput() failure cleans up turn, mic, and UI BEFORE calling showModal().
    const audioOrder = [];
    let micDisconnected = 0;
    let vaEndCalls = 0;
    api.transportMode = "websocket";
    api.isSetupComplete = true;
    api.sendVoiceActivityMessage = (start) => {
        if (!start) {
            vaEndCalls++;
            audioOrder.push("endUserTurn");
        }
        return true;
    };
    AppState.userTurnActive = true;
    AppState.liveAudioInputManager.updateAudioInterval = async () => {
        throw new Error("mic denied");
    };
    AppState.liveAudioInputManager.disconnectMicrophone = () => {
        micDisconnected++;
        audioOrder.push("disconnectMicrophone");
    };
    element("micBtn").hidden = false;
    element("micOffBtn").hidden = true;
    const origShowModal = context.AppUI.showModal;
    context.AppUI.showModal = function (msg) {
        audioOrder.push(`showModal:${element("micBtn").hidden ? "off" : "on"}`);
        return origShowModal.call(this, msg);
    };

    const started = await context.startAudioInput();
    assert.equal(started, false);
    assert.equal(vaEndCalls, 1);
    assert.equal(AppState.userTurnActive, false);
    assert.equal(micDisconnected, 1);
    assert.equal(element("micBtn").hidden, true);
    assert.equal(element("micOffBtn").hidden, false);
    assert.deepEqual(audioOrder, ["endUserTurn", "disconnectMicrophone", "showModal:off"]);
    assert.equal(element("dialogMessage").textContent, "Could not start the microphone: mic denied");

    // 2. startCameraCapture() failure stops camera, resets button, and detaches WebRTC BEFORE showModal().
    const camOrder = [];
    let camStopped = 0;
    let camDetached = 0;
    api.transportMode = "webrtc";
    api.isSetupComplete = true;
    api.webRtcManager = {
        pc: {},
        attachVideoStream: async () => {
            throw new Error("camera attach failed");
        },
        detachVideoStream: () => {
            camDetached++;
            camOrder.push("detachVideoStream");
        },
        stopMicrophone() {},
    };
    AppState.liveScreenManager.stopCapture = () => {};
    AppState.liveVideoManager.startWebcam = async () => {
        AppState.liveVideoManager.stream = { id: "cam-stream" };
        return true;
    };
    AppState.liveVideoManager.stopWebcam = () => {
        camStopped++;
        camOrder.push("stopWebcam");
        if (camStopped === 2) throw new Error("stopWebcam boom");
    };
    element("cameraBtn").hidden = false;
    element("cameraOffBtn").hidden = true;
    context.AppUI.showModal = function (msg) {
        camOrder.push(`showModal:${element("cameraBtn").hidden ? "off" : "on"}`);
        return origShowModal.call(this, msg);
    };

    await context.startCameraCapture();
    assert.equal(camStopped, 2); // Once at start, once in catch.
    assert.equal(camDetached, 1);
    assert.equal(AppState.videoOwner, null);
    assert.equal(element("cameraBtn").hidden, true);
    assert.equal(element("cameraOffBtn").hidden, false);
    assert.deepEqual(camOrder, ["stopWebcam", "stopWebcam", "detachVideoStream", "showModal:off"]);
    assert.equal(element("dialogMessage").textContent, "Could not start the camera: camera attach failed");

    // 3. startScreenCapture() attach failure stops screen and detaches WebRTC BEFORE showModal(),
    //    even if screen.stopCapture() throws.
    const screenOrder = [];
    let screenStopped = 0;
    let screenDetached = 0;
    api.webRtcManager.attachVideoStream = async () => {
        throw new Error("screen attach failed");
    };
    api.webRtcManager.detachVideoStream = () => {
        screenDetached++;
        screenOrder.push("detachVideoStream");
    };
    AppState.liveVideoManager.stopWebcam = () => {};
    AppState.liveScreenManager.startCapture = async () => {
        AppState.liveScreenManager.stream = { id: "screen-stream" };
        return true;
    };
    AppState.liveScreenManager.stopCapture = () => {
        screenStopped++;
        screenOrder.push("stopCapture");
        throw new Error("stopCapture boom");
    };
    context.AppUI.showModal = function (msg) {
        screenOrder.push("showModal");
        return origShowModal.call(this, msg);
    };

    await context.startScreenCapture();
    assert.equal(screenStopped, 1);
    assert.equal(screenDetached, 1);
    assert.equal(AppState.videoOwner, null);
    assert.deepEqual(screenOrder, ["stopCapture", "detachVideoStream", "showModal"]);
    assert.equal(element("dialogMessage").textContent, "Could not share the screen: screen attach failed");
    assert.ok(errors.some((e) => e.includes("dialog.show InvalidStateError")));
    assert.ok(errors.some((e) => e.includes("stopWebcam boom")));
    assert.ok(errors.some((e) => e.includes("stopCapture boom")));
});

test("handleRecordClick filters invalid/empty chunks and catches mimeType/Blob throws in onstop", async () => {
    const errors = [];
    const seenBuffers = [];
    const OfflineAudioContext = class extends fakeOfflineAudioContext(12) {
        decodeAudioData(buffer) {
            seenBuffers.push(Buffer.from(buffer).toString("utf8"));
            return super.decodeAudioData(buffer);
        }
    };

    // 1. Throwing mimeType getter falls back to "" and ondataavailable ignores null/undefined/empty/primitive chunks.
    let rec1 = null;
    class HostileMimeRecorder {
        constructor(stream) {
            this.stream = stream;
            this.state = "inactive";
            rec1 = this;
        }
        get mimeType() {
            throw new Error("mimeType boom");
        }
        start() {
            this.state = "recording";
        }
        stop() {
            this.state = "inactive";
        }
    }
    const devices1 = fakeRecordingDevices();
    const { context: ctx1, element: el1 } = loadApp({
        ...devices1.globals,
        MediaRecorder: HostileMimeRecorder,
        OfflineAudioContext,
        FileReader: FakeFileReader,
        Blob,
        console: { error: (...a) => errors.push(a.map(String).join(" ")), log() {}, warn() {} },
    });
    const voices1 = [];
    el1("voice-dropdown").appendChild = (option) => voices1.push(option.textContent);
    ctx1.openModal();
    el1("newVoiceName").value = "FilteredVoice";
    const start1 = ctx1.handleRecordClick();
    devices1.prompts[0].grant();
    await start1;

    rec1.ondataavailable(null);
    rec1.ondataavailable({ data: undefined });
    rec1.ondataavailable({ data: null });
    rec1.ondataavailable({ data: "not-a-blob" });
    rec1.ondataavailable({ data: new Blob([]) });
    rec1.ondataavailable({ data: new Blob(["valid-"]) });
    rec1.ondataavailable({ data: new Blob(["audio"]) });
    ctx1.AppState.recordingStartTime -= 11000;
    await ctx1.handleRecordClick();
    await assert.doesNotReject(() => rec1.onstop());

    assert.deepEqual(seenBuffers, ["valid-audio"]);
    assert.deepEqual(voices1, ["FilteredVoice"]);
    assert.equal(ctx1.AppState.isRecording, false);
    assert.match(el1("dialogMessage").textContent, /^New branded voice "FilteredVoice" has been created/);
    assert.ok(errors.some((e) => e.includes("mimeType boom")));

    // 2. Throwing Blob constructor in onstop resets UI and shows an error instead of rejecting uncaught.
    let rec2 = null;
    class PlainRecorder {
        constructor(stream) {
            this.stream = stream;
            this.mimeType = "audio/webm";
            this.state = "inactive";
            rec2 = this;
        }
        start() {
            this.state = "recording";
        }
        stop() {
            this.state = "inactive";
        }
    }
    function ThrowingBlob() {
        throw new Error("Blob boom");
    }
    const devices2 = fakeRecordingDevices();
    const { context: ctx2, element: el2 } = loadApp({
        ...devices2.globals,
        MediaRecorder: PlainRecorder,
        OfflineAudioContext,
        FileReader: FakeFileReader,
        Blob: ThrowingBlob,
        console: { error: (...a) => errors.push(a.map(String).join(" ")), log() {}, warn() {} },
    });
    ctx2.openModal();
    el2("newVoiceName").value = "BrokenBlobVoice";
    const start2 = ctx2.handleRecordClick();
    devices2.prompts[0].grant();
    await start2;
    rec2.ondataavailable({ data: { size: 4 } });
    ctx2.AppState.recordingStartTime -= 11000;
    await ctx2.handleRecordClick();
    assert.equal(el2("recordButton").disabled, true);
    assert.equal(el2("processingSpinner").hidden, false);

    await assert.doesNotReject(() => rec2.onstop());
    assert.equal(el2("recordButton").disabled, false);
    assert.equal(el2("processingSpinner").hidden, true);
    assert.equal(el2("recordStatus").textContent, "");
    assert.equal(el2("dialogMessage").textContent, "Could not process the recording: Blob boom");
    assert.ok(errors.some((e) => e.includes("Blob boom")));
});

test("handleRecordClick recovers when UI updates throw after recorder.start()", async () => {
    const errors = [];
    const stoppedRecorders = [];
    class TrackedRecorder {
        constructor(stream) {
            this.stream = stream;
            this.mimeType = "audio/webm";
            this.state = "inactive";
            this.stopCalls = 0;
        }
        start() {
            this.state = "recording";
        }
        stop() {
            this.stopCalls++;
            this.state = "inactive";
            stoppedRecorders.push(this);
        }
    }

    const devices = fakeRecordingDevices();
    const { context, element } = loadApp({
        ...devices.globals,
        MediaRecorder: TrackedRecorder,
        Blob,
        console: { error: (...a) => errors.push(a.map(String).join(" ")), log() {}, warn() {} },
    });
    context.openModal();
    element("newVoiceName").value = "UiThrowVoice";

    // 1. Throw in setButtonWithIcon() after recorder.start().
    const origSetButtonWithIcon = context.AppUI.setButtonWithIcon;
    let throwButtonUpdate = true;
    context.AppUI.setButtonWithIcon = function (...args) {
        if (throwButtonUpdate) throw new Error("setButtonWithIcon boom");
        return origSetButtonWithIcon.apply(this, args);
    };

    const start1 = context.handleRecordClick();
    devices.prompts[0].grant();
    await assert.doesNotReject(() => start1);

    assert.equal(context.AppState.isRecording, false);
    assert.equal(context.AppState.mediaRecorder, null);
    assert.equal(context.AppState.cancelRecording, null);
    assert.equal(context.AppState.cleanupRecording, null);
    assert.equal(devices.prompts[0].track.stopped, true);
    assert.equal(devices.timers[0].cleared, true);
    assert.equal(stoppedRecorders.length, 1);
    assert.equal(stoppedRecorders[0].stopCalls, 1);
    assert.equal(element("recordButton").disabled, false);
    assert.equal(element("processingSpinner").hidden, true);
    assert.equal(element("recordStatus").textContent, "");
    assert.equal(element("dialogMessage").textContent, "Could not start recording: setButtonWithIcon boom");

    // Late async onstop from the aborted recorder must be ignored and not overwrite the dialog.
    element("dialogMessage").textContent = "keep";
    await assert.doesNotReject(() => stoppedRecorders[0].onstop());
    assert.equal(element("dialogMessage").textContent, "keep");

    // Next click enters Start branch (not Stop branch) once UI helper recovers.
    throwButtonUpdate = false;
    const start2 = context.handleRecordClick();
    devices.prompts[1].grant();
    await assert.doesNotReject(() => start2);
    assert.equal(context.AppState.isRecording, true);
    assert.equal(devices.prompts.length, 2);

    // 2. Throw in showRecordingProcessing() (setButtonWithIcon fails during Stop) still clears isRecording.
    throwButtonUpdate = true;
    context.AppState.recordingStartTime -= 11000;
    await assert.doesNotReject(() => context.handleRecordClick());
    assert.equal(context.AppState.isRecording, false);
    assert.equal(element("recordButton").disabled, true);
    assert.equal(element("processingSpinner").hidden, false);
    assert.ok(errors.some((e) => e.includes("setButtonWithIcon boom")));
});

test("connectBtnClick handles non-string control values and recovers from setup or connect failures", async () => {
    const errors = [];
    const connectCalls = [];
    const seen = { locations: [], transports: [], modalities: [], transcripts: [] };
    let connectAction = () => undefined;

    const { context, element } = loadApp({
        clearInterval() {},
        getAvatarVideoElement: () => null,
        console: { error: (...a) => errors.push(a.map(String).join(" ")), log() {}, warn() {} },
        GeminiLiveAPI: class extends FakeGeminiLiveAPI {
            constructor(...args) {
                super(...args);
                return new Proxy(this, {
                    get: (target, name) => {
                        if (name === "connect") {
                            return () => {
                                connectCalls.push(seen.locations.length);
                                return connectAction();
                            };
                        }
                        if (name === "setLocation") {
                            return (loc) => seen.locations.push(loc);
                        }
                        if (name === "setTransportMode") {
                            return (mode) => seen.transports.push(mode);
                        }
                        if (name === "setTranscript") {
                            return (inT, outT) => seen.transcripts.push([inT, outT]);
                        }
                        return name in target ? target[name] : () => {};
                    },
                });
            }
        },
    }, {
        radios: [
            { checked: true, value: undefined },
            { checked: false, value: "AUDIO" },
        ],
    });
    const chat = [];
    element("text-chat").appendChild = (line) => chat.push(line.textContent);
    const dialogs = recordDialogs(context);

    const { AppState } = context;
    AppState.liveAudioOutputManager.resume = () => {};
    AppState.liveAudioOutputManager.close = () => {};
    AppState.liveVideoOutputManager.initMediaSource = () => {};
    AppState.liveVideoOutputManager.resetPlayer = () => {};
    AppState.liveVideoOutputManager.getRecordings = () => [];
    AppState.liveVideoOutputManager.clearRecordedChunks = () => {};

    // 1. Un-upgraded custom elements (undefined/non-string .value, non-boolean .checked) still connect cleanly.
    element("location").value = undefined;
    element("transportMode").value = undefined;
    element("inputTranscript").checked = undefined;
    element("outputTranscript").checked = "yes";
    assert.doesNotThrow(() => context.connectBtnClick());
    assert.equal(connectCalls.length, 1);
    assert.equal(element("connecting").hidden, false);
    assert.equal(element("connectBtn").disabled, true);
    assert.deepEqual(plainJson(seen.locations), [""]);
    assert.deepEqual(plainJson(seen.transports), ["webrtc"]);
    assert.deepEqual(plainJson(seen.transcripts), [[false, false]]);
    assert.deepEqual(plainJson(AppState.geminiLiveApi.responseModalities), ["VIDEO"]);

    // 2. Throwing liveAudioOutputManager.resume() is isolated so Connect still proceeds without sound.
    element("location").value = "  US-CENTRAL1  ";
    AppState.liveAudioOutputManager.resume = () => {
        throw new Error("audio resume boom");
    };
    assert.doesNotThrow(() => context.connectBtnClick());
    assert.equal(connectCalls.length, 2, "api.connect() still runs when audioOutput.resume() throws");
    assert.equal(element("connecting").hidden, false);
    assert.equal(element("connectBtn").disabled, true);
    assert.equal(dialogs.length, 0);

    // 3. Throwing liveVideoOutputManager.initMediaSource() on WebSocket ends the session and reports the error.
    AppState.liveAudioOutputManager.resume = () => {};
    element("transportMode").value = "websocket";
    AppState.liveVideoOutputManager.initMediaSource = () => {
        throw new Error("mse init boom");
    };
    assert.doesNotThrow(() => context.connectBtnClick());
    assert.equal(connectCalls.length, 2, "api.connect() must not run after initMediaSource() throws");
    assert.equal(element("connecting").hidden, true);
    assert.equal(element("disconnected").hidden, false);
    assert.equal(element("connectBtn").disabled, false);
    assert.equal(dialogs.at(-1), "Could not start the session: mse init boom");
    assert.equal(chat.at(-1), "Could not start the session: mse init boom");

    // 4. Synchronous throw from api.connect() ends the session and reports the error.
    AppState.liveVideoOutputManager.initMediaSource = () => {};
    connectAction = () => {
        throw new Error("sync connect boom");
    };
    assert.doesNotThrow(() => context.connectBtnClick());
    assert.equal(connectCalls.length, 3);
    assert.equal(element("location").value, "us-central1");
    assert.equal(element("connecting").hidden, true);
    assert.equal(element("disconnected").hidden, false);
    assert.equal(element("connectBtn").disabled, false);
    assert.equal(dialogs.at(-1), "Could not start the session: sync connect boom");

    // 5. Async rejection from api.connect() reports when active, and is ignored if superseded or disconnected.
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
        const first = Promise.withResolvers();
        connectAction = () => first.promise;
        context.connectBtnClick();
        assert.equal(element("connecting").hidden, false);
        first.reject(new Error("async connect boom"));
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(element("disconnected").hidden, false);
        assert.equal(element("connectBtn").disabled, false);
        assert.equal(dialogs.at(-1), "Could not start the session: async connect boom");

        // Stale rejection after a newer connectBtnClick() must not tear down the newer attempt.
        const stale = Promise.withResolvers();
        const newer = Promise.withResolvers();
        connectAction = () => stale.promise;
        context.connectBtnClick();
        connectAction = () => newer.promise;
        context.connectBtnClick();
        const dialogCountBeforeStale = dialogs.length;
        stale.reject(new Error("stale connect boom"));
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(element("connecting").hidden, false);
        assert.equal(element("connectBtn").disabled, true);
        assert.equal(dialogs.length, dialogCountBeforeStale);

        // Stale rejection after endSession() must not re-report.
        context.endSession();
        newer.reject(new Error("after disconnect boom"));
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(dialogs.length, dialogCountBeforeStale);
        assert.deepEqual(unhandled, []);
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }

    // 6. Missing AppState.geminiLiveApi recovers cleanly instead of sticking in connecting.
    const savedApi = AppState.geminiLiveApi;
    AppState.geminiLiveApi = null;
    try {
        assert.doesNotThrow(() => context.connectBtnClick());
        assert.equal(element("connecting").hidden, true);
        assert.equal(element("disconnected").hidden, false);
        assert.equal(element("connectBtn").disabled, false);
        assert.equal(dialogs.at(-1), "Could not start the session: Live API client is unavailable");
    } finally {
        AppState.geminiLiveApi = savedApi;
    }
    assert.ok(errors.some((e) => e.includes("audio resume boom")));
});

test("newUserMessage ignores non-string values and guards missing geminiLiveApi", () => {
    const sent = [];
    const { context, element } = loadApp();
    const dialogs = recordDialogs(context);
    context.AppState.geminiLiveApi.sendTextMessage = (text) => {
        sent.push(text);
        return true;
    };

    for (const value of [undefined, null, 42, {}]) {
        element("text-message").value = value;
        assert.doesNotThrow(() => context.newUserMessage());
    }
    assert.deepEqual(sent, []);
    assert.deepEqual(dialogs, []);

    element("text-message").value = "hello";
    context.AppState.geminiLiveApi = null;
    assert.doesNotThrow(() => context.newUserMessage());
    assert.equal(element("text-message").value, "hello");
    assert.equal(dialogs.length, 1);
    assert.match(dialogs[0], /Connect before sending a message/);
});

test("handleReceiveResponse and appendTranscript guard null/non-string payloads and empty TEXT frames", () => {
    const clock = { now: 0 };
    const session = loadSession({
        performance: { now: () => clock.now },
        setInterval: () => 1,
        clearInterval: () => {},
    });
    session.api.isSetupComplete = true;
    const { context, element } = session;
    const at = (ms, type, data = "", extra = {}) => {
        clock.now = ms;
        context.handleReceiveResponse({ type, data, ...extra });
    };
    const latency = () => element("response-latency").textContent;
    const chat = [];
    element("text-chat").appendChild = (line) => {
        line.isConnected = true;
        chat.push(line);
    };

    // Non-object responses are ignored safely.
    for (const bad of [null, undefined, "TEXT", 42]) {
        assert.doesNotThrow(() => context.handleReceiveResponse(bad));
    }

    // Empty or non-string TEXT frames must not mark the model speaking or consume response latency.
    element("speaking").hidden = true;
    at(0, "VOICE_ACTIVITY", "ACTIVITY_START");
    at(1000, "VOICE_ACTIVITY", "ACTIVITY_END");
    for (const badData of ["", null, undefined, 123, Object.create(null)]) {
        assert.doesNotThrow(() => at(1100, "TEXT", badData));
    }
    assert.equal(element("speaking").hidden, true);
    assert.equal(latency(), undefined);

    // Real TEXT still computes latency, marks model speaking, and appends without extra spacing.
    at(1400, "TEXT", "Hi.");
    at(1450, "TEXT", "There");
    assert.equal(element("speaking").hidden, false);
    assert.equal(latency(), "400 ms after end of speech");
    assert.equal(chat.at(-1).textContent, "Gemini: Hi.There");

    // Non-string transcription payloads don't throw or mark turn/speaking, while finished still closes lines.
    at(1500, "END_OF_TURN");
    element("speaking").hidden = true;
    assert.doesNotThrow(() => at(1600, "INPUT_TRANSCRIPTION", Object.create(null), { finished: true }));
    assert.doesNotThrow(() => at(1700, "OUTPUT_TRANSCRIPTION", Object.create(null), { finished: true }));
    assert.equal(element("speaking").hidden, true);

    // Non-string/empty RESUMPTION payloads don't flip the checkbox or overwrite the handle.
    element("resumption").checked = false;
    element("handle").value = "existing-handle";
    for (const badHandle of ["", null, undefined, 99, Object.create(null)]) {
        context.handleReceiveResponse({ type: "RESUMPTION", data: badHandle });
    }
    assert.equal(element("resumption").checked, false);
    assert.equal(element("handle").value, "existing-handle");
    context.handleReceiveResponse({ type: "RESUMPTION", data: "new-handle" });
    assert.equal(element("resumption").checked, true);
    assert.equal(element("handle").value, "new-handle");

    // Direct appendTranscript guards: invalid stream, non-string/null-prototype text, null options.
    const chatCount = chat.length;
    assert.doesNotThrow(() => context.appendTranscript("other", "ignored"));
    assert.doesNotThrow(() => context.appendTranscript("output", Object.create(null)));
    assert.doesNotThrow(() => context.appendTranscript("output", 123));
    assert.doesNotThrow(() => context.appendTranscript("output", ""));
    assert.equal(chat.length, chatCount);

    assert.doesNotThrow(() => context.appendTranscript("output", "Done.", null));
    assert.doesNotThrow(() => context.appendTranscript("output", "Next", null));
    assert.equal(chat.at(-1).textContent, "Gemini: Done. Next");

    // SETUP COMPLETE, GO_AWAY, and VOICE_ACTIVITY survive missing AppState.geminiLiveApi.
    const savedApi = context.AppState.geminiLiveApi;
    context.AppState.geminiLiveApi = null;
    try {
        assert.doesNotThrow(() =>
            context.handleReceiveResponse({ type: "SETUP COMPLETE", sessionId: Object.create(null) })
        );
        assert.equal(element("server-session-id").textContent, "--");
        assert.doesNotThrow(() => context.handleReceiveResponse({ type: "GO_AWAY", data: "10s" }));
        element("micBtn").hidden = false;
        assert.doesNotThrow(() => context.handleReceiveResponse({ type: "VOICE_ACTIVITY", data: "ACTIVITY_START" }));
    } finally {
        context.AppState.geminiLiveApi = savedApi;
    }
});

test("file input handlers ignore missing or malformed events and tolerate read-only target.value", async () => {
    const { context, element } = loadApp({
        FileReader: FakeFileReader,
        GeminiLiveAPI: class extends FakeGeminiLiveAPI {
            static toFunctionDeclarations = (json) => (Array.isArray(json) ? json : [json]);
        },
    });
    const dialogs = recordDialogs(context);
    const throwingTarget = {
        get target() {
            throw new Error("target boom");
        },
    };
    const throwingFiles = {
        target: {
            get files() {
                throw new Error("files boom");
            },
        },
    };
    const badEvents = [
        null,
        undefined,
        "change",
        {},
        { target: null },
        { target: {} },
        { target: { files: null } },
        { target: { files: [] } },
        { target: { files: [null] } },
        throwingTarget,
        throwingFiles,
    ];

    for (const event of badEvents) {
        await context.handleAvatarFileInputChange(event);
        await context.handleAudioFileInputChange(event);
        await context.handleFcFileInputChange(event);
    }
    assert.equal(context.AppState.avatarAttempt, 0);
    assert.equal(context.AppState.voiceAttempt, 0);
    assert.equal(context.AppState.fcAttempt, 0);
    assert.deepEqual(dialogs, []);

    // A target whose value setter throws still processes the selected file.
    const readonlyInput = {
        files: [
            {
                name: "tools.json",
                size: 32,
                text: async () => JSON.stringify([{ name: "get_weather" }]),
            },
        ],
        set value(_) {
            throw new TypeError("read-only");
        },
    };
    await context.handleFcFileInputChange({ target: readonlyInput });
    assert.equal(context.AppState.fcAttempt, 1);
    assert.equal(element("fcFileName").textContent, "File: tools.json (get_weather)");
});

test("setMaterialSelect works without requestAnimationFrame and filters invalid options", () => {
    // Without requestAnimationFrame in globals, setMaterialSelect must still populate options cleanly.
    const { context } = loadApp();
    const makeSelect = (initialValue = "") => {
        const children = [];
        const valueWrites = [];
        let val = initialValue;
        return {
            children,
            valueWrites,
            get value() {
                return val;
            },
            set value(next) {
                val = next;
                valueWrites.push(next);
            },
            replaceChildren() {
                children.length = 0;
            },
            appendChild(child) {
                children.push(child);
            },
        };
    };

    const select = makeSelect("cam-2");
    assert.doesNotThrow(() =>
        context.setMaterialSelect(
            [null, { id: "cam-1", name: "Front" }, undefined, { id: "cam-2", name: "Rear" }],
            select
        )
    );
    assert.equal(select.children.length, 2);
    assert.equal(select.value, "cam-2");

    // Non-array allOptions clears the select without throwing.
    assert.doesNotThrow(() => context.setMaterialSelect(null, select));
    assert.equal(select.children.length, 0);
    assert.equal(select.value, "");

    // When requestAnimationFrame exists, it re-applies selectedId if unchanged.
    const rafCallbacks = [];
    const withRaf = loadApp({ requestAnimationFrame: (cb) => rafCallbacks.push(cb) });
    const select2 = makeSelect("missing");
    withRaf.context.setMaterialSelect([{ id: "mic-1", name: "Built-in" }], select2);
    assert.equal(select2.value, "mic-1");
    assert.equal(rafCallbacks.length, 1);
    rafCallbacks[0]();
    assert.deepEqual(select2.valueWrites, ["mic-1", "mic-1"]);
});

test("cameraBtnClick() isolates throwing teardown steps and missing managers/methods", () => {
    const errors = [];
    const { context, element } = loadApp({
        console: { log() {}, warn() {}, error: (...args) => errors.push(args.map(String).join(" ")) },
    });
    const { AppState } = context;

    // 1. Throwing webRtcManager.detachVideoStream() still stops the webcam and flips camera UI off.
    let stopWebcamCalls = 0;
    AppState.geminiLiveApi.transportMode = "webrtc";
    AppState.geminiLiveApi.webRtcManager = {
        detachVideoStream() {
            throw new Error("detachVideoStream boom");
        },
    };
    AppState.liveVideoManager.stopWebcam = () => {
        stopWebcamCalls++;
    };
    AppState.videoOwner = "camera";
    element("cameraBtn").hidden = false;
    element("cameraOffBtn").hidden = true;

    const prevAttempt = AppState.videoAttempt;
    assert.doesNotThrow(() => context.cameraBtnClick());
    assert.equal(AppState.videoAttempt, prevAttempt + 1);
    assert.equal(AppState.videoOwner, null);
    assert.equal(stopWebcamCalls, 1);
    assert.equal(element("cameraBtn").hidden, true);
    assert.equal(element("cameraOffBtn").hidden, false);

    // 2. Throwing stopWebcam() still flips camera UI off, and missing detachVideoStream/liveVideoManager never throw.
    AppState.geminiLiveApi.webRtcManager = {};
    AppState.liveVideoManager.stopWebcam = () => {
        throw new Error("stopWebcam boom");
    };
    AppState.videoOwner = "camera";
    element("cameraBtn").hidden = false;
    element("cameraOffBtn").hidden = true;
    assert.doesNotThrow(() => context.cameraBtnClick());
    assert.equal(AppState.videoOwner, null);
    assert.equal(element("cameraBtn").hidden, true);
    assert.equal(element("cameraOffBtn").hidden, false);

    // 3. Throwing webRtcManager getter and null liveVideoManager still flip camera UI off.
    const savedApi = AppState.geminiLiveApi;
    const savedVideo = AppState.liveVideoManager;
    AppState.geminiLiveApi = {
        transportMode: "webrtc",
        get webRtcManager() {
            throw new Error("webRtcManager getter boom");
        },
    };
    AppState.liveVideoManager = null;
    element("cameraBtn").hidden = false;
    element("cameraOffBtn").hidden = true;
    assert.doesNotThrow(() => context.cameraBtnClick());
    assert.equal(element("cameraBtn").hidden, true);
    assert.equal(element("cameraOffBtn").hidden, false);
    AppState.geminiLiveApi = savedApi;
    AppState.liveVideoManager = savedVideo;
    assert.ok(errors.length >= 3);
});

test("stopSendingVideoTrack(), liveVideoManager.onEnded, and liveScreenManager.onEnded isolate teardown throws", () => {
    const errors = [];
    const { context, element } = loadApp({
        console: { log() {}, warn() {}, error: (...args) => errors.push(args.map(String).join(" ")) },
    });
    const { AppState } = context;

    // 1. Throwing detachVideoStream() during liveVideoManager.onEnded still hides camera UI and shows the modal.
    const camTrack = { kind: "video", readyState: "ended" };
    AppState.geminiLiveApi.webRtcManager = {
        videoTrack: camTrack,
        detachVideoStream() {
            throw new Error("onEnded detach boom");
        },
    };
    AppState.videoOwner = "camera";
    element("cameraBtn").hidden = false;
    element("cameraOffBtn").hidden = true;
    const prevAttempt = AppState.videoAttempt;

    assert.doesNotThrow(() => AppState.liveVideoManager.onEnded(camTrack));
    assert.equal(AppState.videoAttempt, prevAttempt + 1);
    assert.equal(AppState.videoOwner, null);
    assert.equal(element("cameraBtn").hidden, true);
    assert.equal(element("cameraOffBtn").hidden, false);
    assert.match(element("dialogMessage").textContent, /camera stopped/i);

    // 2. Throwing detachVideoStream() during liveScreenManager.onEnded still clears screen ownership without throwing.
    const screenTrack = { kind: "video", readyState: "ended" };
    AppState.geminiLiveApi.webRtcManager = {
        videoTrack: screenTrack,
        detachVideoStream() {
            throw new Error("screen detach boom");
        },
    };
    AppState.videoOwner = "screen";
    const beforeScreenAttempt = AppState.videoAttempt;
    assert.doesNotThrow(() => AppState.liveScreenManager.onEnded(screenTrack));
    assert.equal(AppState.videoAttempt, beforeScreenAttempt + 1);
    assert.equal(AppState.videoOwner, null);

    // 3. Missing geminiLiveApi, missing detachVideoStream, or throwing videoTrack getter do not throw.
    const savedApi = AppState.geminiLiveApi;
    AppState.geminiLiveApi = null;
    assert.doesNotThrow(() => context.stopSendingVideoTrack(camTrack, "camera"));
    AppState.geminiLiveApi = {
        webRtcManager: {
            get videoTrack() {
                throw new Error("videoTrack getter boom");
            },
        },
    };
    assert.doesNotThrow(() => context.stopSendingVideoTrack(camTrack, "camera"));
    AppState.geminiLiveApi = {
        webRtcManager: { videoTrack: camTrack },
    };
    assert.doesNotThrow(() => context.stopSendingVideoTrack(camTrack, "camera"));
    AppState.geminiLiveApi = savedApi;

    // 4. Throwing showCameraState() (e.g. broken cameraBtn.hidden setter) in onEnded still shows the modal.
    element("dialogMessage").textContent = "";
    const cameraBtn = element("cameraBtn");
    Object.defineProperty(cameraBtn, "hidden", {
        configurable: true,
        get() {
            return false;
        },
        set() {
            throw new Error("cameraBtn hidden boom");
        },
    });
    assert.doesNotThrow(() => AppState.liveVideoManager.onEnded(camTrack));
    assert.match(element("dialogMessage").textContent, /camera stopped/i);
    assert.ok(errors.length >= 4);
});

test("turnBtnClick() guards missing API, recordChunk() throws, and sendVoiceActivityMessage() throws", async () => {
    const errors = [];
    const { context, element } = loadApp({
        navigator: {},
        console: { log() {}, warn() {}, error: (...args) => errors.push(args.map(String).join(" ")) },
    });
    const { AppState } = context;

    // 1. Missing geminiLiveApi shows the not-ready dialog instead of rejecting with TypeError.
    const savedApi = AppState.geminiLiveApi;
    AppState.geminiLiveApi = null;
    element("disconnected").hidden = false;
    await context.turnBtnClick();
    assert.match(element("dialogMessage").textContent, /Connect before speaking/i);
    assert.equal(AppState.turnStarting, false);
    assert.equal(AppState.userTurnActive, false);

    // 2. Throwing recordChunk() over WebSocket is isolated and still sends activity_start.
    AppState.geminiLiveApi = savedApi;
    AppState.geminiLiveApi.transportMode = "websocket";
    AppState.geminiLiveApi.isSetupComplete = true;
    element("disconnected").hidden = true;
    element("micBtn").hidden = false;
    element("micOffBtn").hidden = true;
    let activitySent = [];
    AppState.geminiLiveApi.sendVoiceActivityMessage = (start) => {
        activitySent.push(start);
        return true;
    };
    const savedAudioIn = AppState.liveAudioInputManager;
    AppState.liveAudioInputManager = {
        recordChunk() {
            throw new Error("recordChunk boom");
        },
    };
    await context.turnBtnClick();
    assert.deepEqual(activitySent, [true]);
    assert.equal(AppState.userTurnActive, true);
    assert.equal(AppState.turnStarting, false);

    // Reset turn state for next case.
    AppState.userTurnActive = false;
    element("dialogMessage").textContent = "";

    // 3. Re-entrant cancelTurnStart() during recordChunk() aborts before sendVoiceActivityMessage(true).
    activitySent = [];
    AppState.liveAudioInputManager = {
        recordChunk() {
            context.cancelTurnStart();
        },
    };
    await context.turnBtnClick();
    assert.deepEqual(activitySent, []);
    assert.equal(AppState.userTurnActive, false);
    assert.equal(AppState.turnStarting, false);

    // 4. Throwing sendVoiceActivityMessage(true) shows an error modal and clears turnStarting.
    AppState.liveAudioInputManager = null;
    AppState.geminiLiveApi.sendVoiceActivityMessage = () => {
        throw new Error("socket send failed");
    };
    await context.turnBtnClick();
    assert.match(element("dialogMessage").textContent, /Could not start speaking: socket send failed/);
    assert.equal(AppState.userTurnActive, false);
    assert.equal(AppState.turnStarting, false);

    // 5. Missing geminiLiveApi after startAudioInput() resolves shows not-ready modal cleanly.
    element("dialogMessage").textContent = "";
    element("micBtn").hidden = true;
    element("micOffBtn").hidden = false;
    AppState.liveAudioInputManager = {
        processor: null,
        recordChunk() {},
        async updateAudioInterval() {
            AppState.geminiLiveApi = null;
        },
        stream: null,
    };
    AppState.geminiLiveApi = {
        transportMode: "websocket",
        isSetupComplete: true,
        sendVoiceActivityMessage: () => true,
    };
    await context.turnBtnClick();
    assert.match(element("dialogMessage").textContent, /still connecting/i);
    assert.equal(AppState.userTurnActive, false);
    assert.equal(AppState.turnStarting, false);

    AppState.geminiLiveApi = savedApi;
    AppState.liveAudioInputManager = savedAudioIn;
    assert.ok(errors.length >= 2);
});

test("startCameraCapture() and startScreenCapture() isolate pre-start stop throws and missing managers", async () => {
    const errors = [];
    const { context, element } = loadApp({
        navigator: {},
        console: { log() {}, warn() {}, error: (...args) => errors.push(args.map(String).join(" ")) },
    });
    const { AppState } = context;

    // 1. startCameraCapture(): throwing liveScreenManager.stopCapture() and camera.stopWebcam()
    //    are isolated so startWebcam() still runs and attaches on WebRTC.
    const camStream = { id: "cam-stream" };
    let startWebcamCalls = 0;
    const attached = [];
    let detachCalls = 0;
    AppState.geminiLiveApi.transportMode = "webrtc";
    AppState.geminiLiveApi.webRtcManager = {
        async attachVideoStream(stream) {
            attached.push(stream);
        },
        detachVideoStream() {
            detachCalls++;
        },
    };
    const savedScreen = AppState.liveScreenManager;
    const savedVideo = AppState.liveVideoManager;
    AppState.liveScreenManager = {
        stopCapture() {
            throw new Error("stopCapture boom");
        },
    };
    AppState.liveVideoManager = {
        stream: camStream,
        stopWebcam() {
            throw new Error("stopWebcam boom");
        },
        async startWebcam() {
            startWebcamCalls++;
            return true;
        },
        startSendingFrames() {},
    };
    element("cameraBtn").hidden = false;
    element("cameraOffBtn").hidden = true;
    await context.startCameraCapture();
    assert.equal(startWebcamCalls, 1);
    assert.deepEqual(attached, [camStream]);
    assert.equal(AppState.videoOwner, "camera");

    // 2. startCameraCapture(): missing liveVideoManager resets UI/ownership/WebRTC and shows modal.
    element("dialogMessage").textContent = "";
    AppState.liveVideoManager = null;
    element("cameraBtn").hidden = false;
    element("cameraOffBtn").hidden = true;
    await context.startCameraCapture();
    assert.equal(AppState.videoOwner, null);
    assert.equal(element("cameraBtn").hidden, true);
    assert.equal(element("cameraOffBtn").hidden, false);
    assert.equal(detachCalls, 1);
    assert.match(element("dialogMessage").textContent, /Could not start the camera:/);

    // 3. startCameraCapture(): startWebcam() returning false isolates throwing detachVideoStream()
    //    and does not pop an error dialog.
    element("dialogMessage").textContent = "";
    AppState.geminiLiveApi.webRtcManager.detachVideoStream = () => {
        throw new Error("detach boom");
    };
    AppState.liveVideoManager = {
        stopWebcam() {},
        async startWebcam() {
            return false;
        },
    };
    element("cameraBtn").hidden = false;
    element("cameraOffBtn").hidden = true;
    await context.startCameraCapture();
    assert.equal(AppState.videoOwner, null);
    assert.equal(element("cameraBtn").hidden, true);
    assert.equal(element("cameraOffBtn").hidden, false);
    assert.equal(element("dialogMessage").textContent, "");

    // 4. startScreenCapture(): throwing liveVideoManager.stopWebcam() after startCapture() succeeds
    //    still turns off camera UI and attaches the picked screen stream to WebRTC.
    const screenStream = { id: "screen-stream" };
    attached.length = 0;
    AppState.liveVideoManager = {
        stopWebcam() {
            throw new Error("camera stop boom during screen start");
        },
    };
    AppState.liveScreenManager = {
        stream: screenStream,
        async startCapture() {
            return true;
        },
        stopCapture() {},
        startSendingFrames() {},
    };
    element("cameraBtn").hidden = false;
    element("cameraOffBtn").hidden = true;
    await context.startScreenCapture();
    assert.equal(AppState.videoOwner, "screen");
    assert.equal(element("cameraBtn").hidden, true);
    assert.equal(element("cameraOffBtn").hidden, false);
    assert.deepEqual(attached, [screenStream]);

    // 5. startScreenCapture(): missing liveScreenManager shows modal instead of rejecting unhandled.
    element("dialogMessage").textContent = "";
    AppState.liveScreenManager = null;
    await context.startScreenCapture();
    assert.match(element("dialogMessage").textContent, /Could not share the screen:/);

    // 6. startScreenCapture(): throwing startSendingFrames() over WebSocket stops screen capture and shows modal.
    element("dialogMessage").textContent = "";
    let screenStopCalls = 0;
    AppState.geminiLiveApi.transportMode = "websocket";
    AppState.liveVideoManager = { stopWebcam() {} };
    AppState.liveScreenManager = {
        stream: screenStream,
        async startCapture() {
            return true;
        },
        stopCapture() {
            screenStopCalls++;
        },
        startSendingFrames() {
            throw new Error("frame loop boom");
        },
    };
    await context.startScreenCapture();
    assert.equal(screenStopCalls, 1);
    assert.equal(AppState.videoOwner, null);
    assert.match(element("dialogMessage").textContent, /Could not share the screen: frame loop boom/);

    AppState.liveScreenManager = savedScreen;
    AppState.liveVideoManager = savedVideo;
    assert.ok(errors.length >= 5);
});

test("getAvailableDevices() guards throwing mediaDevices, non-function enumerateDevices, and malformed entries", async () => {
    const errors = [];
    const silentConsole = { log() {}, warn() {}, error: (...args) => errors.push(args.map(String).join(" ")) };

    // 1. Throwing navigator.mediaDevices getter logs and returns [] instead of rejecting.
    const throwingNav = {};
    Object.defineProperty(throwingNav, "mediaDevices", {
        get() {
            throw new Error("mediaDevices getter boom");
        },
    });
    const app1 = loadApp({ navigator: throwingNav, console: silentConsole });
    assert.deepEqual(plainJson(await app1.context.getAvailableDevices("videoinput", "Camera")), []);
    assert.equal(errors.length, 1);

    // 2. Truthy non-function enumerateDevices returns [] without throwing.
    const app2 = loadApp({
        navigator: { mediaDevices: { enumerateDevices: true } },
        console: silentConsole,
    });
    assert.deepEqual(plainJson(await app2.context.getAvailableDevices("audioinput", "Microphone")), []);

    // 3. Non-array enumerateDevices() return resolves to [].
    const app3 = loadApp({
        navigator: {
            mediaDevices: {
                async enumerateDevices() {
                    return null;
                },
            },
        },
        console: silentConsole,
    });
    assert.deepEqual(plainJson(await app3.context.getAvailableDevices("videoinput", "Camera")), []);

    // 4. Malformed entries (null, primitives, throwing getters, non-string fields) don't drop valid devices.
    const throwingKind = {};
    Object.defineProperty(throwingKind, "kind", {
        get() {
            throw new Error("kind boom");
        },
    });
    const throwingLabel = { kind: "videoinput", deviceId: "bad-label" };
    Object.defineProperty(throwingLabel, "label", {
        get() {
            throw new Error("label boom");
        },
    });
    const app4 = loadApp({
        navigator: {
            mediaDevices: {
                async enumerateDevices() {
                    return [
                        null,
                        undefined,
                        "videoinput",
                        42,
                        throwingKind,
                        { kind: "audioinput", deviceId: "mic-1", label: "USB Mic" },
                        { kind: "videoinput", deviceId: "cam-1", label: "" },
                        throwingLabel,
                        { kind: "videoinput", deviceId: 123, label: 456 },
                        { kind: "videoinput", deviceId: "cam-2", label: "HD Webcam" },
                    ];
                },
            },
        },
        console: silentConsole,
    });
    assert.deepEqual(plainJson(await app4.context.getAvailableDevices("videoinput", "Camera")), [
        { id: "cam-1", name: "Camera 1" },
        { id: "", name: "Camera 2" },
        { id: "cam-2", name: "HD Webcam" },
    ]);
});

test("newCameraSelected() and newMicSelected() guard missing media managers", async () => {
    const errors = [];
    const { context, element } = loadApp({
        navigator: {},
        console: { log() {}, warn() {}, error: (...args) => errors.push(args.map(String).join(" ")) },
    });
    const { AppState } = context;
    const savedVideo = AppState.liveVideoManager;
    const savedAudio = AppState.liveAudioInputManager;

    // 1. Missing managers while camera and mic are off do not throw.
    AppState.liveVideoManager = null;
    AppState.liveAudioInputManager = null;
    element("cameraSource").value = "cam-2";
    element("audioSource").value = "mic-2";
    element("cameraBtn").hidden = true;
    element("cameraOffBtn").hidden = false;
    element("micBtn").hidden = true;
    element("micOffBtn").hidden = false;
    assert.doesNotThrow(() => context.newCameraSelected());
    assert.doesNotThrow(() => context.newMicSelected());

    // 2. Missing liveVideoManager while camera is on delegates to startCameraCapture() cleanly.
    element("cameraBtn").hidden = false;
    element("cameraOffBtn").hidden = true;
    element("dialogMessage").textContent = "";
    assert.doesNotThrow(() => context.newCameraSelected());
    await new Promise((r) => setImmediate(r));
    assert.equal(element("cameraBtn").hidden, true);
    assert.match(element("dialogMessage").textContent, /Could not start the camera:/);

    // 3. Missing liveAudioInputManager while WebRTC mic is on still cancels pending turn start and switches mic.
    const startedDeviceIds = [];
    AppState.geminiLiveApi.transportMode = "webrtc";
    AppState.geminiLiveApi.webRtcManager = {
        closed: false,
        micStream: null,
        async startMicrophone(deviceId) {
            startedDeviceIds.push(deviceId);
        },
        stopMicrophone() {},
    };
    element("micBtn").hidden = false;
    element("micOffBtn").hidden = true;
    AppState.turnStarting = true;
    const prevTurnAttempt = AppState.turnAttempt;
    assert.doesNotThrow(() => context.newMicSelected());
    assert.equal(AppState.turnStarting, false);
    assert.equal(AppState.turnAttempt, prevTurnAttempt + 1);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(startedDeviceIds, ["mic-2"]);

    AppState.liveVideoManager = savedVideo;
    AppState.liveAudioInputManager = savedAudio;
});

test("handleFunctionCallRequest() and simulateFunctionResponse() guard missing/cleared geminiLiveApi and missing methods", async () => {
    // 1. Missing AppState.geminiLiveApi at entry resolves without throwing or posting chat lines.
    const missing = loadFunctionCalls();
    missing.context.AppState.geminiLiveApi = null;
    await assert.doesNotReject(() => missing.context.handleFunctionCallRequest([{ id: "c1", name: "lookup", args: {} }]));
    assert.deepEqual(missing.chat, []);
    assert.equal(missing.context.pendingFunctionCalls.size, 0);
    assert.equal(missing.context.activeFunctionCalls.size, 0);
    assert.equal(
        await missing.context.simulateFunctionResponse(
            { name: "lookup", args: {} },
            "s-1",
            {},
            { controller: new AbortController(), cancelled: false }
        ),
        null
    );
    assert.equal(missing.timers.length, 0);

    // 2. Clearing AppState.geminiLiveApi mid-simulation (both on rejection and on resolve) never throws
    //    and drops subsequent calls and toolResponse without posting a stale failure line.
    const clearedReject = loadFunctionCalls({ abortRejects: false });
    const done1 = clearedReject.context.handleFunctionCallRequest([
        { id: "c1", name: "first", args: {} },
        { id: "c2", name: "second", args: {} },
    ]);
    assert.equal(clearedReject.posts.length, 1);
    clearedReject.context.AppState.geminiLiveApi = null;
    clearedReject.posts[0].reject(new Error("network down"));
    await assert.doesNotReject(() => done1);
    assert.equal(clearedReject.posts.length, 1, "must not start second call after api was cleared");
    assert.deepEqual(clearedReject.api.sent, []);
    assert.deepEqual(
        clearedReject.chat.filter((line) => /failed:/i.test(line)),
        []
    );
    assert.equal(clearedReject.context.pendingFunctionCalls.size, 0);
    assert.equal(clearedReject.context.activeFunctionCalls.size, 0);

    const clearedResolve = loadFunctionCalls({ abortRejects: false });
    const done2 = clearedResolve.context.handleFunctionCallRequest([{ id: "c1", name: "first", args: {} }]);
    clearedResolve.context.AppState.geminiLiveApi = null;
    clearedResolve.posts[0].resolve({ ok: true });
    await assert.doesNotReject(() => done2);
    assert.deepEqual(clearedResolve.api.sent, []);

    // 3. Missing sendPostRequest produces an error response cleanly; missing sendMessage does not throw.
    const missingMethods = loadFunctionCalls();
    missingMethods.api.sendPostRequest = null;
    missingMethods.api.sendMessage = null;
    await assert.doesNotReject(() =>
        missingMethods.context.handleFunctionCallRequest([{ id: "c1", name: "lookup", args: {} }])
    );
    assert.ok(
        missingMethods.chat.some((line) => /Function lookup failed: Function simulator client is unavailable/.test(line)),
        `expected simulator-unavailable error, got: ${JSON.stringify(missingMethods.chat)}`
    );
    assert.equal(missingMethods.context.pendingFunctionCalls.size, 0);
    assert.equal(missingMethods.context.activeFunctionCalls.size, 0);
});

test("cancelFunctionCalls() cancels every entry sharing a duplicate call ID in one or overlapping batches", async () => {
    // 1. Same-batch duplicate ID: first finishes simulating, then cancellation arrives while second runs.
    const app = loadFunctionCalls();
    const done = app.context.handleFunctionCallRequest([
        { id: "dup", name: "first", args: { n: 1 } },
        { id: "dup", name: "second", args: { n: 2 } },
        { id: "keep", name: "third", args: { n: 3 } },
    ]);
    assert.equal(app.posts.length, 1);
    app.posts[0].resolve({ value: 1 });
    await settle();
    assert.equal(app.posts.length, 2);

    app.context.cancelFunctionCalls(["dup"]);
    await settle();
    assert.equal(app.posts[1].signal.aborted, true);
    assert.equal(app.posts[1].signal.reason, "cancelled");
    assert.equal(app.posts.length, 3);
    app.posts[2].resolve({ value: 3 });
    await done;

    // Neither "first" nor "second" (both id="dup") may be sent; only "keep" is answered.
    assert.deepEqual(
        plainJson(app.api.sent.map((m) => m.toolResponse.functionResponses.map((r) => [r.id, r.name]))),
        [[["keep", "third"]]]
    );
    assert.equal(app.context.pendingFunctionCalls.size, 0);
    assert.equal(app.context.activeFunctionCalls.size, 0);

    // 2. Overlapping batches reusing the same ID: finishing batch 1 must not drop batch 2's cancel tracking.
    const overlap = loadFunctionCalls();
    const batch1 = overlap.context.handleFunctionCallRequest([{ id: "shared", name: "b1", args: {} }]);
    const batch2 = overlap.context.handleFunctionCallRequest([{ id: "shared", name: "b2", args: {} }]);
    assert.equal(overlap.posts.length, 2);

    overlap.posts[0].resolve({ ok: 1 });
    await batch1;
    assert.equal(overlap.api.sent.length, 1);

    // Batch 2 is still in flight under "shared" and must still be cancellable.
    overlap.context.cancelFunctionCalls(["shared"]);
    await batch2;
    assert.equal(overlap.posts[1].signal.aborted, true);
    assert.equal(overlap.api.sent.length, 1, "cancelled batch 2 must not send a toolResponse");
    assert.equal(overlap.context.pendingFunctionCalls.size, 0);
    assert.equal(overlap.context.activeFunctionCalls.size, 0);
});

test("handleSessionResumptionReconnect() guards non-function/throwing/rejecting onErrorMessage and missing resume()", async () => {
    // 1. Non-function api.onErrorMessage falls back to endSession(), chat error, and modal.
    const app1 = loadFunctionCalls();
    app1.context.AppState.liveVideoOutputManager.initMediaSource = () => {
        throw new Error("mse setup boom");
    };
    app1.api.onErrorMessage = null;
    app1.element("disconnected").hidden = true;
    app1.element("dialogMessage").textContent = "";
    await assert.doesNotReject(() => app1.context.handleSessionResumptionReconnect());
    assert.equal(app1.element("disconnected").hidden, false);
    assert.ok(app1.chat.some((line) => /Could not resume the session: mse setup boom/.test(line)));
    assert.match(app1.element("dialogMessage").textContent, /Could not resume the session: mse setup boom/);

    // 2. Synchronously throwing api.onErrorMessage is isolated and still ends the session and shows the error.
    const app2 = loadFunctionCalls();
    app2.context.AppState.liveVideoOutputManager.initMediaSource = () => {
        throw new Error("mse boom 2");
    };
    app2.api.onErrorMessage = () => {
        throw new Error("callback boom");
    };
    app2.element("disconnected").hidden = true;
    app2.element("dialogMessage").textContent = "";
    await assert.doesNotReject(() => app2.context.handleSessionResumptionReconnect());
    assert.equal(app2.element("disconnected").hidden, false);
    assert.ok(app2.errors.some((line) => /Session resumption error callback failed/.test(line)));
    assert.match(app2.element("dialogMessage").textContent, /Could not resume the session: mse boom 2/);

    // 3. Asynchronously rejecting api.onErrorMessage is caught without an unhandled rejection.
    const app3 = loadFunctionCalls();
    app3.context.AppState.liveVideoOutputManager.initMediaSource = () => {
        throw new Error("mse boom 3");
    };
    const seenMessages = [];
    app3.api.onErrorMessage = async (msg) => {
        seenMessages.push(msg);
        throw new Error("async callback boom");
    };
    await assert.doesNotReject(() => app3.context.handleSessionResumptionReconnect());
    await settle();
    assert.deepEqual(seenMessages, ["Could not resume the session: mse boom 3"]);
    assert.ok(app3.errors.some((line) => /Session resumption error callback rejected/.test(line)));

    // 4. Missing api.resume reports an error and disconnects instead of staying stuck in connecting.
    const app4 = loadFunctionCalls();
    app4.api.resume = null;
    app4.api.onErrorMessage = null;
    app4.element("disconnected").hidden = true;
    app4.element("dialogMessage").textContent = "";
    await assert.doesNotReject(() => app4.context.handleSessionResumptionReconnect());
    assert.equal(app4.element("disconnected").hidden, false);
    assert.match(app4.element("dialogMessage").textContent, /Could not resume the session: Live API client cannot resume/);
});

test("getResponseModalityRadios() and setAvatarImage() guard missing querySelectorAll, malformed nodes, and non-object blobs", async () => {
    const { context, document, element } = loadApp({
        fetch: async () => ({
            ok: true,
            status: 200,
            async blob() {
                return null;
            },
        }),
    });

    // 1. Missing document.querySelectorAll returns [] and leaves getSelectedResponseModality() working.
    const savedQsa = document.querySelectorAll;
    document.querySelectorAll = undefined;
    assert.deepEqual(plainJson(context.getResponseModalityRadios()), []);
    assert.equal(context.getSelectedResponseModality(), "VIDEO");

    // 2. Throwing or null/non-iterable querySelectorAll returns [], and null entries are filtered out.
    document.querySelectorAll = () => {
        throw new Error("qsa boom");
    };
    assert.deepEqual(plainJson(context.getResponseModalityRadios()), []);
    document.querySelectorAll = () => null;
    assert.deepEqual(plainJson(context.getResponseModalityRadios()), []);
    document.querySelectorAll = () => [null, undefined, "bad", { checked: true, value: "AUDIO" }];
    assert.deepEqual(plainJson(context.getResponseModalityRadios()), [{ checked: true, value: "AUDIO" }]);
    assert.equal(context.getSelectedResponseModality(), "AUDIO");
    document.querySelectorAll = savedQsa;

    // 3. setAvatarImage(null) and primitive blobs throw the image-type Error instead of TypeError.
    await assert.rejects(() => context.setAvatarImage(null, "bad.png", 0), /use a PNG, JPEG or WebP image\./);
    await assert.rejects(() => context.setAvatarImage("png", "bad.png", 0), /use a PNG, JPEG or WebP image\./);

    // 4. useSampleAvatar() reports the descriptive error when response.blob() resolves to null.
    element("dialogMessage").textContent = "";
    await context.useSampleAvatar();
    assert.match(
        element("dialogMessage").textContent,
        /Could not load the sample avatar image: use a PNG, JPEG or WebP image\./
    );
});

test("startAudioInput() isolates throwing recordChunk(), missing geminiLiveApi, and missing audio managers", async () => {
    // 1. Throwing recordChunk() does not abort switching to the new microphone.
    const errors = [];
    const startedStreams = [];
    const intervals = [];
    const { context, element } = loadApp({
        console: { error: (...args) => errors.push(args.join(" ")), warn() {}, log() {} },
    });
    const api = context.AppState.geminiLiveApi;
    api.transportMode = "websocket";
    api.isSetupComplete = true;
    const fakeStream = { id: "new-mic-stream" };
    context.AppState.liveAudioInputManager.processor = { id: "old-proc" };
    context.AppState.liveAudioInputManager.stream = fakeStream;
    context.AppState.liveAudioInputManager.recordChunk = () => {
        throw new Error("flush boom");
    };
    context.AppState.liveAudioInputManager.updateAudioInterval = async (value) => {
        intervals.push(value);
        context.AppState.liveAudioInputManager.processor = { id: "new-proc" };
    };
    context.AppState.micLevelMeter.start = (stream) => startedStreams.push(stream);
    element("micBtn").hidden = false;
    element("audioSource").value = "mic-2";
    element("audioInterval").value = "250";
    element("dialogMessage").textContent = "";

    const switched = await context.startAudioInput();
    assert.equal(switched, true);
    assert.equal(context.AppState.liveAudioInputManager.deviceId, "mic-2");
    assert.deepEqual(intervals, ["250"]);
    assert.equal(context.AppState.wsAudioStreamActive, true);
    assert.deepEqual(startedStreams, [fakeStream]);
    assert.equal(element("dialogMessage").textContent, "");
    assert.ok(errors.some((line) => /Cleanup step failed \(startAudioInput recordChunk\)/.test(line)));

    // 2. Re-entrant mic stop during recordChunk() aborts before updateAudioInterval().
    let updateCalled = false;
    context.AppState.liveAudioInputManager.recordChunk = () => {
        context.AppState.micAttempt++;
    };
    context.AppState.liveAudioInputManager.updateAudioInterval = async () => {
        updateCalled = true;
    };
    assert.equal(await context.startAudioInput(), false);
    assert.equal(updateCalled, false);

    // 3. Missing AppState.geminiLiveApi before and after updateAudioInterval() does not throw.
    context.AppState.geminiLiveApi = null;
    context.AppState.wsAudioStreamActive = false;
    context.AppState.liveAudioInputManager.processor = { id: "proc" };
    context.AppState.liveAudioInputManager.recordChunk = () => {};
    context.AppState.liveAudioInputManager.updateAudioInterval = async () => {};
    assert.equal(await context.startAudioInput(), true);
    assert.equal(context.AppState.wsAudioStreamActive, false);

    // 4. Clearing AppState.liveAudioInputManager mid-await does not throw reading processor or stream.
    const capturedManager = context.AppState.liveAudioInputManager;
    capturedManager.updateAudioInterval = async () => {
        context.AppState.liveAudioInputManager = null;
    };
    assert.equal(await context.startAudioInput(), true);

    // 5. Missing liveAudioInputManager fails cleanly with a modal and mic-off state.
    element("dialogMessage").textContent = "";
    element("micBtn").hidden = false;
    assert.equal(await context.startAudioInput(), false);
    assert.equal(element("micBtn").hidden, true);
    assert.match(element("dialogMessage").textContent, /Microphone input is not available/);

    // 6. WebRTC manager without startMicrophone fails cleanly with a modal.
    context.AppState.geminiLiveApi = { transportMode: "webrtc", webRtcManager: {} };
    element("dialogMessage").textContent = "";
    element("micBtn").hidden = false;
    assert.equal(await context.startAudioInput(), false);
    assert.equal(element("micBtn").hidden, true);
    assert.match(element("dialogMessage").textContent, /Microphone input is not available/);
});

test("handleEnvironmentChange() and handleModelChange() still sync transport and save settings on partial DOM", () => {
    // 1. Missing #liveApiModel: handleEnvironmentChange() still syncs transportMode and saves settings.
    const items1 = new Map();
    const app1 = loadApp({ localStorage: fakeStorage(items1) });
    app1.element("envApiHost").value = "prod";
    app1.element("transportMode").value = "webrtc";
    const origGetControl1 = app1.context.AppUI.getControl.bind(app1.context.AppUI);
    app1.context.AppUI.getControl = (id) => (id === "liveApiModel" ? null : origGetControl1(id));

    app1.context.handleEnvironmentChange();
    assert.equal(app1.element("transportMode").value, "websocket");
    assert.equal(app1.context.AppState.preferredTransport, "webrtc");
    const savedProd = JSON.parse(items1.get("liveapi-demo-settings"));
    assert.equal(savedProd.envApiHost, "prod");
    assert.equal(savedProd.transportMode, "websocket");
    assert.equal(savedProd.preferredTransport, "webrtc");

    // Switching back restores preferredTransport and saves again even without #liveApiModel.
    app1.element("envApiHost").value = "autopush";
    app1.context.handleEnvironmentChange();
    assert.equal(app1.element("transportMode").value, "webrtc");
    const savedAutopush = JSON.parse(items1.get("liveapi-demo-settings"));
    assert.equal(savedAutopush.envApiHost, "autopush");
    assert.equal(savedAutopush.transportMode, "webrtc");

    // 2. Missing #envApiHost: handleModelChange() updates #location and still calls saveSettings().
    const items2 = new Map();
    const app2 = loadApp({ localStorage: fakeStorage(items2) });
    app2.element("liveApiModel").value = "gemini-3.5-live-early-exp";
    app2.element("location").value = "europe-west1";
    const origGetControl2 = app2.context.AppUI.getControl.bind(app2.context.AppUI);
    app2.context.AppUI.getControl = (id) => (id === "envApiHost" ? null : origGetControl2(id));

    app2.context.handleModelChange();
    assert.equal(app2.element("location").value, "us-central1");
    const savedModel = JSON.parse(items2.get("liveapi-demo-settings"));
    assert.equal(savedModel.location, "us-central1");
    assert.equal(savedModel.liveApiModel, "gemini-3.5-live-early-exp");
});

test("newSystemMessage() guards malformed repeat counts and partial-DOM chat elements", () => {
    const { context, document, element } = loadApp();
    const textChat = element("text-chat");
    const children = [];
    textChat.appendChild = (node) => {
        children.push(node);
        textChat.lastElementChild = node;
    };
    const origCreate = document.createElement;
    document.createElement = (tag) => {
        const el = origCreate(tag);
        Object.defineProperty(el, "className", {
            get() {
                return [...el.classList.names].join(" ");
            },
            set(value) {
                el.classList.names = new Set(String(value).split(/\s+/).filter(Boolean));
            },
        });
        return el;
    };

    // 1. Normal repeat collapses and increments count.
    const first = context.newSystemMessage("Interrupted.");
    assert.equal(first.textContent, "Interrupted.");
    assert.equal(context.newSystemMessage("Interrupted."), first);
    assert.equal(first.dataset.count, "2");
    assert.equal(first.textContent, "Interrupted. (×2)");
    assert.equal(context.newSystemMessage("Interrupted."), first);
    assert.equal(first.dataset.count, "3");
    assert.equal(first.textContent, "Interrupted. (×3)");

    // 2. Malformed dataset.count values fall back to 1 -> 2 instead of producing NaN/Infinity/invalid counts.
    for (const badCount of ["NaN", "abc", "", "0", "-3", "1.5", "Infinity", "1e300"]) {
        first.dataset.count = badCount;
        assert.equal(context.newSystemMessage("Interrupted."), first);
        assert.equal(first.dataset.count, "2", `malformed count ${JSON.stringify(badCount)} should reset to 2`);
        assert.equal(first.textContent, "Interrupted. (×2)");
    }

    // 3. Partial-DOM lastElementChild lacking classList, classList.contains, or dataset appends cleanly.
    textChat.lastElementChild = {};
    const afterEmpty = context.newSystemMessage("Reconnected.");
    assert.equal(afterEmpty.textContent, "Reconnected.");
    textChat.lastElementChild = { classList: {} };
    const afterNoContains = context.newSystemMessage("Reconnected.");
    assert.equal(afterNoContains.textContent, "Reconnected.");
    textChat.lastElementChild = { classList: { contains: () => true } };
    const afterNoDataset = context.newSystemMessage("Reconnected.");
    assert.equal(afterNoDataset.textContent, "Reconnected.");

    // 4. Partial-DOM created element without dataset does not throw.
    document.createElement = () => ({ className: "", textContent: "" });
    assert.doesNotThrow(() => context.newSystemMessage("No dataset."));
});

test("handleRecordClick() handles non-string newVoiceName.value cleanly", async () => {
    let getUserMediaCalls = 0;
    const { context, element } = loadApp({
        navigator: {
            mediaDevices: {
                getUserMedia: async () => {
                    getUserMediaCalls++;
                    return { getTracks: () => [] };
                },
            },
        },
    });
    const nameInput = element("newVoiceName");
    let focusCalls = 0;
    nameInput.focus = () => {
        focusCalls++;
    };

    for (const badValue of [undefined, null, 123, {}]) {
        nameInput.value = badValue;
        element("dialogMessage").textContent = "";
        await assert.doesNotReject(() => context.handleRecordClick());
        assert.match(element("dialogMessage").textContent, /Please enter a name/);
    }
    assert.equal(focusCalls, 4);
    assert.equal(getUserMediaCalls, 0);
});

test("handleReceiveResponse() ignores empty, whitespace, and non-string AUDIO frames and guards playAudioChunk", () => {
    const { context, element, at, latency } = loadLatencySession();
    const played = [];
    context.AppState.liveAudioOutputManager.playAudioChunk = (chunk) => played.push(chunk);
    element("connected").hidden = false;
    element("speaking").hidden = true;
    element("response-latency").textContent = "--";

    at(0, "VOICE_ACTIVITY", "ACTIVITY_START");
    at(1000, "VOICE_ACTIVITY", "ACTIVITY_END");

    for (const badData of ["", "   \n\t ", null, undefined, 42, {}]) {
        at(1200, "AUDIO", badData);
        assert.equal(element("speaking").hidden, true, `bad AUDIO ${JSON.stringify(badData)} must not mark speaking`);
        assert.equal(latency(), "--", `bad AUDIO ${JSON.stringify(badData)} must not consume latency`);
        assert.equal(played.length, 0);
    }

    // A valid trimmed AUDIO chunk still marks response, sets speaking, and plays trimmed data.
    at(1500, "AUDIO", "  AAAA  ");
    assert.equal(element("speaking").hidden, false);
    assert.equal(latency(), "500 ms after end of speech");
    assert.deepEqual(played, ["AAAA"]);

    // Missing playAudioChunk method on liveAudioOutputManager does not throw.
    context.AppState.liveAudioOutputManager = {};
    assert.doesNotThrow(() => at(1600, "AUDIO", "BBBB"));
});

test("restoreSettings(), offersValue(), and transportMode change listener survive malformed options and non-string values", async () => {
    // 1. Direct offersValue() guards.
    const direct = loadApp();
    assert.equal(direct.context.offersValue(null, "a"), false);
    assert.equal(direct.context.offersValue({}, "a"), true); // Text field with no options.
    assert.equal(direct.context.offersValue({ options: {} }, "a"), false); // Non-iterable options.
    assert.equal(direct.context.offersValue({ options: [null, undefined, "bad", { value: "ok" }] }, "ok"), true);
    assert.equal(
        direct.context.offersValue(
            {
                get options() {
                    throw new Error("options getter boom");
                },
            },
            "ok"
        ),
        false
    );
    assert.equal(
        direct.context.offersValue(
            {
                options: [
                    {
                        get value() {
                            throw new Error("option value boom");
                        },
                    },
                    { value: "good" },
                ],
            },
            "good"
        ),
        true
    );

    // 2. Non-iterable transportMode.options does not reject restoreSettings() before syncTransportForEnvironment / saveSettings.
    const items1 = new Map([
        [
            "liveapi-demo-settings",
            JSON.stringify({ envApiHost: "prod", transportMode: "webrtc", preferredTransport: "webrtc" }),
        ],
    ]);
    const app1 = loadApp({ localStorage: fakeStorage(items1) });
    app1.element("transportMode").value = "webrtc";
    app1.element("transportMode").options = {}; // Non-iterable stub.
    app1.element("envApiHost").options = [{ value: "prod" }, { value: "autopush" }];

    await assert.doesNotReject(() => app1.context.restoreSettings());
    assert.equal(app1.element("transportMode").value, "websocket");
    assert.equal(app1.context.AppState.preferredTransport, "webrtc");
    const saved1 = JSON.parse(items1.get("liveapi-demo-settings"));
    assert.equal(saved1.transportMode, "websocket");

    // 3. Non-string transportMode.value in restoreSettings() and in the change listener stays a string.
    const items2 = new Map([
        ["liveapi-demo-settings", JSON.stringify({ envApiHost: "autopush", preferredTransport: "missing" })],
    ]);
    const app2 = loadApp({ localStorage: fakeStorage(items2) });
    app2.element("transportMode").options = [{ value: "webrtc" }, { value: "websocket" }];
    app2.element("transportMode").value = undefined;

    await assert.doesNotReject(() => app2.context.restoreSettings());
    assert.equal(app2.context.AppState.preferredTransport, "");

    app2.context.initDOMEventListeners();
    app2.element("transportMode").value = 123;
    for (const fn of app2.element("transportMode").listeners.change) fn();
    assert.equal(app2.context.AppState.preferredTransport, "");

    app2.element("transportMode").value = "websocket";
    for (const fn of app2.element("transportMode").listeners.change) fn();
    assert.equal(app2.context.AppState.preferredTransport, "websocket");
});

test("endSession() clears latestResumptionHandle without #handle and setAppStatus('disconnected') skips unattached video URLs without #text-chat", () => {
    // 1. Missing #handle still posts the resumption handle and clears api.latestResumptionHandle.
    const chatLines = [];
    const urls = { created: [], revoked: [] };
    const { context, document, element } = loadApp({
        URL: {
            createObjectURL: (blob) => {
                urls.created.push(blob);
                return `blob:${urls.created.length}`;
            },
            revokeObjectURL: (url) => urls.revoked.push(url),
        },
    });
    element("text-chat").appendChild = (node) => chatLines.push(node);
    const { AppState, ChatState } = context;
    AppState.geminiLiveApi.disconnect = () => {};
    AppState.geminiLiveApi.latestResumptionHandle = "h-missing-input";
    AppState.liveAudioInputManager.disconnectMicrophone = () => {};
    AppState.micLevelMeter.stop = () => {};
    AppState.liveVideoManager.stopWebcam = () => {};
    AppState.liveScreenManager.stopCapture = () => {};
    AppState.liveAudioOutputManager.close = () => {};
    AppState.liveVideoOutputManager.getRecordings = () => [];
    AppState.liveVideoOutputManager.clearRecordedChunks = () => {};
    AppState.liveVideoOutputManager.resetPlayer = () => {};

    const origGetControl = context.AppUI.getControl.bind(context.AppUI);
    context.AppUI.getControl = (id) => (id === "handle" ? null : origGetControl(id));

    assert.doesNotThrow(() => context.endSession());
    assert.equal(AppState.geminiLiveApi.latestResumptionHandle, "");
    assert.ok(chatLines.some((line) => String(line.textContent).includes("h-missing-input")));

    // 2. Missing #text-chat skips creating unattached blob URLs and pushing detached savedVideoLinks,
    // while still clearing recorded chunks.
    let cleared = 0;
    let recordings = ["part-a", "part-b"];
    AppState.liveVideoOutputManager.getRecordings = () => recordings;
    AppState.liveVideoOutputManager.clearRecordedChunks = () => {
        cleared++;
        recordings = [];
    };
    const origGetById = document.getElementById;
    document.getElementById = (id) => (id === "text-chat" ? null : origGetById(id));

    assert.doesNotThrow(() => context.setAppStatus("disconnected"));
    assert.deepEqual(urls.created, []);
    assert.equal(ChatState.savedVideoLinks.length, 0);
    assert.equal(cleared, 1);
});

test("toVoiceSample() tolerates null options, falls back to webkitOfflineAudioContext, and rejects null decoded/rendered buffers", async () => {
    const validRendered = {
        numberOfChannels: 1,
        length: 2,
        sampleRate: 24000,
        getChannelData: () => Float32Array.from([0.25, -0.25]),
    };
    let nextDecoded = { duration: 12 };
    let nextRendered = validRendered;
    const createdContexts = [];

    class FakeWebkitOfflineAudioContext {
        constructor(channels, length, sampleRate) {
            createdContexts.push({ channels, length, sampleRate });
            this.destination = {};
        }
        decodeAudioData() {
            return Promise.resolve(nextDecoded);
        }
        createBufferSource() {
            return { buffer: null, connect() {}, start() {} };
        }
        startRendering() {
            return Promise.resolve(nextRendered);
        }
    }
    class FakeFileReader {
        readAsDataURL() {
            this.result = "data:audio/wav;base64,UklGRg==";
            queueMicrotask(() => this.onload && this.onload());
        }
    }

    // 1. Falls back to window.webkitOfflineAudioContext and accepts null options.
    const app1 = loadApp({
        window: {
            location: { protocol: "http:", host: "localhost:1234" },
            addEventListener() {},
            webkitOfflineAudioContext: FakeWebkitOfflineAudioContext,
        },
        FileReader: FakeFileReader,
    });
    const sample = await app1.context.toVoiceSample(new ArrayBuffer(8), null);
    assert.equal(sample.base64, "UklGRg==");
    assert.equal(sample.durationS, 12);
    assert.equal(createdContexts.length, 2);

    // 2. Rejects cleanly when decodeAudioData() or startRendering() resolves to null.
    nextDecoded = null;
    await assert.rejects(() => app1.context.toVoiceSample(new ArrayBuffer(8)), /contains no audio/i);

    nextDecoded = { duration: 5 };
    nextRendered = null;
    await assert.rejects(() => app1.context.toVoiceSample(new ArrayBuffer(8)), /contains no audio/i);

    // 3. Rejects with a clear error when OfflineAudioContext is unavailable everywhere.
    const appNoCtx = loadApp({
        window: { location: { protocol: "http:", host: "localhost:1234" }, addEventListener() {} },
        FileReader: FakeFileReader,
    });
    await assert.rejects(
        () => appNoCtx.context.toVoiceSample(new ArrayBuffer(8)),
        /OfflineAudioContext is not supported/i
    );
});

test("bufferToWave() validates malformed audio buffers and clamps non-finite samples", async () => {
    const { context } = loadApp();

    assert.throws(() => context.bufferToWave(null), /invalid audio buffer/i);
    assert.throws(() => context.bufferToWave({}), /invalid audio buffer/i);
    assert.throws(
        () =>
            context.bufferToWave({
                numberOfChannels: 0,
                length: 4,
                sampleRate: 24000,
                getChannelData: () => new Float32Array(4),
            }),
        /contains no audio/i
    );
    assert.throws(
        () =>
            context.bufferToWave({
                numberOfChannels: 1,
                length: 0,
                sampleRate: 24000,
                getChannelData: () => new Float32Array(0),
            }),
        /contains no audio/i
    );
    assert.throws(
        () =>
            context.bufferToWave({
                numberOfChannels: 1,
                length: 4,
                sampleRate: 0,
                getChannelData: () => new Float32Array(4),
            }),
        /contains no audio/i
    );
    assert.throws(
        () =>
            context.bufferToWave({
                numberOfChannels: 1,
                length: 4,
                sampleRate: 24000,
                getChannelData: () => new Float32Array(2),
            }),
        /contains no audio/i
    );

    // Non-finite samples (NaN, Infinity) become 0 instead of corrupting WAV output.
    const blob = context.bufferToWave({
        numberOfChannels: 1,
        length: 3,
        sampleRate: 24000,
        getChannelData: () => Float32Array.from([NaN, Infinity, 0.5]),
    });
    const view = new DataView(await blob.arrayBuffer());
    assert.equal(view.byteLength, 44 + 6);
    assert.deepEqual(
        [0, 1, 2].map((i) => view.getInt16(44 + 2 * i, true)),
        [0, 0, 16383]
    );
});

test("addBrandedVoice() does not leave orphan BrandedVoices entries when option creation or appendChild fails", () => {
    const { context, document, element } = loadApp();
    const dropdown = element("voice-dropdown");

    // 1. Missing document.createElement returns false without mutating BrandedVoices or voiceAttempt.
    const origCreateElement = document.createElement;
    document.createElement = undefined;
    const attemptBefore = context.AppState.voiceAttempt;
    assert.equal(context.addBrandedVoice("NoDoc", "QUJD"), false);
    assert.equal(context.BrandedVoices.size, 0);
    assert.equal(context.AppState.voiceAttempt, attemptBefore);
    document.createElement = origCreateElement;

    // 2. Throwing dropdown.appendChild() returns false and leaves BrandedVoices and voiceAttempt unchanged.
    const origAppendChild = dropdown.appendChild;
    dropdown.appendChild = () => {
        throw new Error("append failed");
    };
    assert.equal(context.addBrandedVoice("Broken", "QUJD"), false);
    assert.equal(context.BrandedVoices.size, 0);
    assert.equal(context.AppState.voiceAttempt, attemptBefore);

    // 3. Successful append returns true, registers the voice, and selects it.
    const appended = [];
    dropdown.appendChild = (node) => {
        appended.push(node);
        return origAppendChild.call(dropdown, node);
    };
    assert.equal(context.addBrandedVoice("Working", "QUJD"), true);
    assert.equal(appended.length, 1);
    assert.equal(appended[0].value, "custom-1");
    assert.equal(appended[0].textContent, "Working");
    assert.equal(context.BrandedVoices.size, 1);
    assert.equal(context.BrandedVoices.get("custom-1"), "QUJD");
    assert.equal(context.AppState.customVoiceBase64, "QUJD");
    assert.equal(context.AppState.voiceAttempt, attemptBefore + 1);
});

test("connectBtnClick() onConnectionStarted, initApplicationManagers(), and setAppStatus('disconnected') guard missing managers and methods", () => {
    const docListeners = {};
    const errors = [];
    const { context, document, element } = loadApp({
        getAvatarVideoElement: () => null,
        console: {
            log() {},
            warn() {},
            error(...args) {
                errors.push(args.join(" "));
            },
        },
        GeminiLiveAPI: class extends FakeGeminiLiveAPI {
            constructor(...args) {
                super(...args);
                this.disableDetection = false;
                this.connected = false;
                this.setTransportMode = () => {};
                this.setModel = () => {};
                this.setTranscript = () => {};
                this.setResumption = () => {};
                this.setBitrates = () => {};
                this.setVoice = () => {};
                this.setVad = (_di, dd) => {
                    this.disableDetection = Boolean(dd);
                };
                this.setCustomVoice = () => {};
                this.setCustomizedAvatar = () => {};
                this.setFunctionCall = () => {};
                this.setProactiveVideo = () => {};
                this.setS2ST = () => {};
                this.setLocation = () => {};
                this.setApiHost = () => {};
                this.connect = () => {
                    this.connected = true;
                };
            }
        },
    });
    document.addEventListener = (type, listener) => {
        (docListeners[type] ||= []).push(listener);
    };

    // 1. Re-wire with captured document listeners and missing/partial managers.
    const api = context.AppState.geminiLiveApi;
    context.initApplicationManagers();
    assert.equal(docListeners.pointerdown?.length, 1);
    assert.equal(docListeners.keydown?.length, 1);
    assert.equal(docListeners.wheel?.length, 1);

    // Clearing AppState.geminiLiveApi before activity, audio/video frame callbacks, or onConnectionStarted does not throw.
    element("disableDetection").checked = true;
    element("transportMode").value = "websocket";
    element("envApiHost").value = "prod-us-rep";
    context.connectBtnClick();
    assert.equal(api.connected, true);
    assert.equal(api.disableDetection, true);

    context.AppState.geminiLiveApi = null;
    assert.doesNotThrow(() => api.onConnectionStarted());
    assert.equal(element("connected").hidden, false);
    assert.equal(element("turnBtnWrap").hidden, false);

    for (const type of ["pointerdown", "keydown", "wheel"]) {
        assert.doesNotThrow(() => docListeners[type][0]());
    }
    assert.doesNotThrow(() => context.AppState.liveAudioInputManager.onNewAudioRecordingChunk("AA=="));
    assert.doesNotThrow(() => context.AppState.liveVideoManager.onNewFrame("img"));
    assert.doesNotThrow(() => context.AppState.liveScreenManager.onNewFrame("img"));

    // 2. onTransportFallback tolerates missing managers and missing methods.
    element("micBtn").hidden = true;
    context.AppState.geminiLiveApi = api;
    context.AppState.liveVideoOutputManager = {};
    context.AppState.liveVideoManager = {};
    context.AppState.liveScreenManager = null;
    assert.doesNotThrow(() => api.onTransportFallback());
    assert.equal(element("active-transport").textContent, "WebSocket");
    assert.equal(element("webrtc-state").textContent, "n/a");

    // 3. initApplicationManagers() tolerates null managers, previewVideoElement without addEventListener, and missing document.addEventListener.
    document.addEventListener = undefined;
    context.AppState.geminiLiveApi = null;
    context.AppState.liveVideoOutputManager = null;
    context.AppState.liveAudioOutputManager = null;
    context.AppState.liveAudioInputManager = null;
    context.AppState.liveVideoManager = { previewVideoElement: {} };
    context.AppState.liveScreenManager = null;
    context.AppState.micLevelMeter = {};
    element("micLevelBar").style = null;
    assert.doesNotThrow(() => context.initApplicationManagers());
    assert.doesNotThrow(() => context.AppState.micLevelMeter.onLevel(NaN));

    // 4. setAppStatus("disconnected") skips missing getRecordings/clearRecordedChunks without logging errors,
    // and still clears recorded chunks on the captured manager if AppState.liveVideoOutputManager is nulled mid-save.
    context.AppState.liveVideoOutputManager = {};
    assert.doesNotThrow(() => context.setAppStatus("disconnected"));
    assert.deepEqual(errors, []);

    let cleared = 0;
    context.AppState.liveVideoOutputManager = {
        getRecordings() {
            context.AppState.liveVideoOutputManager = null;
            return [];
        },
        clearRecordedChunks() {
            cleared++;
        },
    };
    assert.doesNotThrow(() => context.setAppStatus("disconnected"));
    assert.equal(cleared, 1);
    assert.deepEqual(errors, []);
});

test("showIntervalUsed() and #audioInterval/#videoInterval/#enableS2ST listeners guard null fields, limits, and missing targets", () => {
    const bySelector = new Map();
    const { context, document, element } = loadApp();
    const audioField = element("audioInterval");
    const videoField = element("videoInterval");
    const s2stToggle = element("enableS2ST");
    const s2stLang = element("s2stTargetLanguage");
    bySelector.set("#audioInterval", audioField);
    bySelector.set("#videoInterval", videoField);
    bySelector.set("#enableS2ST", s2stToggle);
    document.querySelector = (selector) => bySelector.get(selector) ?? null;

    // 1. Direct calls with null/non-object field or limits, or a throwing field getter/setter, do not throw.
    assert.doesNotThrow(() => context.showIntervalUsed(null, { min: 20, max: 1000, fallback: 200 }));
    assert.doesNotThrow(() => context.showIntervalUsed(undefined, { min: 20, max: 1000, fallback: 200 }));
    assert.doesNotThrow(() => context.showIntervalUsed({ value: "250" }, null));
    const throwingField = {
        get value() {
            throw new Error("value getter failed");
        },
    };
    assert.doesNotThrow(() => context.showIntervalUsed(throwingField, { min: 20, max: 1000, fallback: 200 }));

    // Normal field clamping still works.
    const goodField = { value: "5" };
    context.showIntervalUsed(goodField, { min: 20, max: 1000, fallback: 200 });
    assert.equal(goodField.value, "20");

    // 2. Wired change listeners tolerate missing event / event.target and still handle normal events.
    context.initDOMEventListeners();
    const audioHandler = audioField.listeners.change[0];
    const videoHandler = videoField.listeners.change[0];
    const s2stHandler = s2stToggle.listeners.change[0];

    for (const badEvent of [null, undefined, {}, { target: null }]) {
        assert.doesNotThrow(() => audioHandler(badEvent));
        assert.doesNotThrow(() => videoHandler(badEvent));
        assert.doesNotThrow(() => s2stHandler(badEvent));
        assert.equal(s2stLang.disabled, true);
    }

    audioField.value = "99999";
    audioHandler({ target: audioField });
    assert.equal(audioField.value, "1000");

    videoField.value = "10";
    videoHandler({ target: videoField });
    assert.equal(videoField.value, "100");

    s2stHandler({ target: { checked: true } });
    assert.equal(s2stLang.disabled, false);
    s2stHandler({ target: { checked: false } });
    assert.equal(s2stLang.disabled, true);
});

test("file-input handlers guard throwing, blank, and non-string file.name getters in success and catch paths", async () => {
    const { context, element } = loadApp({
        GeminiLiveAPI: class extends FakeGeminiLiveAPI {
            static toFunctionDeclarations = (json) => (Array.isArray(json) ? json : [json]);
        },
        FileReader: class {
            readAsDataURL() {
                this.error = new Error("disk unreadable");
                this.onerror?.();
            }
        },
        OfflineAudioContext: fakeOfflineAudioContext(12),
    });
    const dialogs = recordDialogs(context);

    // 1. handleAvatarFileInputChange with throwing .name getter and failing read.
    const badAvatar = {
        type: "image/png",
        size: 16,
        get name() {
            throw new Error("avatar name getter failed");
        },
    };
    await assert.doesNotReject(() =>
        context.handleAvatarFileInputChange({ target: { value: "x", files: [badAvatar] } })
    );
    assert.deepEqual(dialogs.splice(0), ['Could not use "file" as the avatar: disk unreadable']);

    // 2. handleAudioFileInputChange with throwing .name getter and failing arrayBuffer().
    const badAudio = {
        size: 16,
        get name() {
            throw new Error("audio name getter failed");
        },
        arrayBuffer: async () => {
            throw new Error("audio read failed");
        },
    };
    await assert.doesNotReject(() =>
        context.handleAudioFileInputChange({ target: { value: "x", files: [badAudio] } })
    );
    assert.deepEqual(dialogs.splice(0), ['Could not use "file" as a voice sample: audio read failed']);

    // 3. handleFcFileInputChange with throwing .name getter and failing text().
    const badFc = {
        size: 16,
        get name() {
            throw new Error("fc name getter failed");
        },
        text: async () => {
            throw new Error("fc read failed");
        },
    };
    await assert.doesNotReject(() =>
        context.handleFcFileInputChange({ target: { value: "x", files: [badFc] } })
    );
    assert.deepEqual(dialogs.splice(0), ['Could not use "file": the file can\'t be read (fc read failed)']);

    // 4. Blank / non-string file.name falls back cleanly in success path too.
    const blankNameFc = {
        name: "   ",
        size: 32,
        text: async () => JSON.stringify([{ name: "ping" }]),
    };
    await context.handleFcFileInputChange({ target: { value: "x", files: [blankNameFc] } });
    assert.equal(element("fcFileName").textContent, "File: file (ping)");
    assert.deepEqual(dialogs.splice(0), [
        'Loaded 1 function declaration(s) from "file". They apply from the next connection.',
    ]);
});

test("handleReceiveResponse INTERRUPT isolates missing or throwing liveAudioOutputManager.clear() and still resets speaking/latency state", () => {
    const errors = [];
    const { context, element } = loadApp({
        console: {
            log() {},
            warn() {},
            error: (...args) => errors.push(args.map(String).join(" ")),
        },
    });
    const chatMessages = [];
    const textChat = element("text-chat");
    textChat.appendChild = (node) => chatMessages.push(node);

    context.setAppStatus("connected");
    context.handleReceiveResponse({ type: "OUTPUT_TRANSCRIPTION", data: "Hello" });
    assert.equal(element("speaking").hidden, false);
    assert.equal(context.LatencyState.responding, true);
    assert.ok(context.ChatState.transcriptLines.output);

    // 1. Missing clear() method still resets speaking, latency, transcript line, and posts system message.
    context.AppState.liveAudioOutputManager = {};
    assert.doesNotThrow(() => context.handleReceiveResponse({ type: "INTERRUPT" }));
    assert.equal(element("speaking").hidden, true);
    assert.equal(context.LatencyState.responding, false);
    assert.equal(context.ChatState.transcriptLines.output, null);
    assert.equal(chatMessages.at(-1)?.textContent, "Interrupted.");

    // 2. Throwing clear() method is logged and isolated without skipping state reset.
    context.handleReceiveResponse({ type: "OUTPUT_TRANSCRIPTION", data: "Again" });
    assert.equal(element("speaking").hidden, false);
    assert.equal(context.LatencyState.responding, true);
    context.AppState.liveAudioOutputManager = {
        clear() {
            throw new Error("clear boom");
        },
    };
    assert.doesNotThrow(() => context.handleReceiveResponse({ type: "INTERRUPT" }));
    assert.equal(element("speaking").hidden, true);
    assert.equal(context.LatencyState.responding, false);
    assert.equal(context.ChatState.transcriptLines.output, null);
    assert.equal(chatMessages.at(-1)?.textContent, "Interrupted.");
    assert.ok(errors.some((msg) => msg.includes("liveAudioOutputManager.clear")));
});

test("startAudioInput(), startCameraCapture(), and devicechange catch refreshDeviceLists() rejections without unhandled rejections", async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
        const warnings = [];
        const loadHandlers = [];
        const deviceChangeHandlers = [];
        const window = {
            location: { protocol: "http:", host: "localhost:1234" },
            isSecureContext: true,
            addEventListener(type, fn) {
                if (type === "load") loadHandlers.push(fn);
            },
        };
        const app = loadApp({
            window,
            navigator: {
                mediaDevices: {
                    enumerateDevices: async () => [
                        { kind: "audioinput", deviceId: "mic1", label: "Mic 1" },
                        { kind: "videoinput", deviceId: "cam1", label: "Cam 1" },
                    ],
                    addEventListener(type, fn) {
                        if (type === "devicechange") deviceChangeHandlers.push(fn);
                    },
                },
            },
            requestAnimationFrame: () => 0,
            console: {
                log() {},
                warn: (...args) => warnings.push(args.map(String).join(" ")),
                error() {},
            },
        });

        // Force refreshDeviceLists() to reject so every fire-and-forget caller must route through refreshDeviceListsSafely().
        app.context.getAvailableDevices = async () => {
            throw new Error("enumerate boom");
        };

        // 1. startAudioInput() catches refreshDeviceLists() rejection.
        app.element("micBtn").hidden = false;
        app.element("micOffBtn").hidden = true;
        app.context.AppState.geminiLiveApi = { isSetupComplete: true, transportMode: "websocket" };
        app.context.AppState.liveAudioInputManager = {
            stream: { mock: true },
            recordChunk() {},
            async updateAudioInterval() {},
        };
        app.context.AppState.micLevelMeter = { start() {}, stop() {} };
        const micStarted = await app.context.startAudioInput();
        assert.equal(micStarted, true);
        await new Promise((resolve) => setImmediate(resolve));
        await new Promise((resolve) => setImmediate(resolve));

        // 2. startCameraCapture() catches refreshDeviceLists() rejection.
        app.context.AppState.liveVideoManager = {
            stream: { mock: true },
            stopWebcam() {},
            async startWebcam() {
                return true;
            },
            startSendingFrames() {},
        };
        app.context.AppState.liveScreenManager = { stopCapture() {} };
        await app.context.startCameraCapture();
        await new Promise((resolve) => setImmediate(resolve));
        await new Promise((resolve) => setImmediate(resolve));

        // 3. devicechange listener registered on window load catches refreshDeviceLists() rejection.
        loadHandlers[0]();
        await new Promise((resolve) => setImmediate(resolve));
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(deviceChangeHandlers.length, 1);
        const warningsBeforeEvent = warnings.length;
        deviceChangeHandlers[0]();
        await new Promise((resolve) => setImmediate(resolve));
        await new Promise((resolve) => setImmediate(resolve));

        assert.deepEqual(unhandled, []);
        assert.ok(warnings.filter((w) => w.includes("Could not refresh device lists")).length >= 4);
        assert.ok(warnings.length > warningsBeforeEvent);
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
});

test("initDOMEventListeners() survives missing/throwing document.querySelector and guards partial-DOM listeners and events", () => {
    // 1. Missing document.querySelector still wires ID-based controls and metrics disclosure.
    const app1 = loadApp();
    delete app1.document.querySelector;
    const icon1 = app1.element("metrics-icon");
    app1.element("metrics-panel");
    const container1 = fakeElement("metrics-container");
    container1.contains = () => false;
    icon1.parentElement = container1;

    assert.doesNotThrow(() => app1.context.initDOMEventListeners());
    for (const [id, type] of [
        ["audioFileInput", "change"],
        ["fcFileInput", "change"],
        ["avatarFileInput", "change"],
        ["createVoiceBtn", "click"],
        ["closeModalBtn", "click"],
        ["brandedVoiceModal", "pointerdown"],
        ["brandedVoiceModal", "pointerup"],
        ["brandedVoiceModal", "click"],
        ["brandedVoiceModal", "keydown"],
        ["recordButton", "click"],
        ["voice-dropdown", "change"],
        ["envApiHost", "change"],
        ["liveApiModel", "change"],
        ["transportMode", "change"],
        ["text-message", "keydown"],
        ["metrics-icon", "click"],
    ]) {
        assert.ok(
            (app1.element(id).listeners[type] || []).length >= 1,
            `expected ${id} to register ${type} listener`
        );
    }
    assert.ok((container1.listeners.keydown || []).length >= 1);
    assert.ok((container1.listeners.focusout || []).length >= 1);

    // 2. brandedVoiceModal and text-message listeners tolerate null events and missing preventDefault().
    const modal = app1.element("brandedVoiceModal");
    app1.context.openModal();
    assert.equal(modal.style.display, "flex");
    assert.doesNotThrow(() => {
        for (const fn of modal.listeners.pointerdown) fn(null);
        for (const fn of modal.listeners.pointerup) fn(undefined);
        for (const fn of modal.listeners.click) fn(null);
        for (const fn of modal.listeners.keydown) fn(null);
        for (const fn of modal.listeners.keydown) fn({ key: "Escape" });
    });
    assert.equal(modal.style.display, "none");

    const textMessage = app1.element("text-message");
    textMessage.value = "hello";
    app1.context.AppState.geminiLiveApi.isSetupComplete = true;
    assert.doesNotThrow(() => {
        for (const fn of textMessage.listeners.keydown) fn(null);
        for (const fn of textMessage.listeners.keydown) fn({ key: "Enter", shiftKey: false, isComposing: false });
    });
    assert.deepEqual(app1.context.AppState.geminiLiveApi.sent, [["text", "hello"]]);

    // 3. Throwing document.querySelector and partial-DOM elements without addEventListener/click do not throw.
    const warnings = [];
    const app2 = loadApp({
        console: {
            log() {},
            warn: (...args) => warnings.push(args.map(String).join(" ")),
            error() {},
        },
    });
    const audioUploadBtn = fakeElement("audioUploadBtn");
    app2.document.querySelector = (selector) => {
        if (selector === "#audioUploadBtn") return audioUploadBtn;
        if (selector === "#cameraSource") throw new Error("selector boom");
        return {}; // Partial DOM object lacking addEventListener.
    };
    delete app2.element("audioFileInput").click;
    delete app2.element("recordButton").addEventListener;

    assert.doesNotThrow(() => app2.context.initDOMEventListeners());
    assert.ok(warnings.some((w) => w.includes("Could not query #cameraSource")));
    assert.doesNotThrow(() => {
        for (const fn of audioUploadBtn.listeners.click) fn();
    });
    assert.ok((app2.element("text-message").listeners.keydown || []).length >= 1);
});

test("setMetricsOpen() and initMetricsDisclosure() tolerate missing classList, setAttribute, contains, focus, and event fields", () => {
    const { context, element } = loadApp();
    const icon = element("metrics-icon");
    const panel = element("metrics-panel");
    const container = fakeElement("metrics-container");
    icon.parentElement = container;

    // 1. setMetricsOpen() tolerates missing classList / add / remove and missing setAttribute.
    delete panel.classList;
    delete icon.setAttribute;
    assert.doesNotThrow(() => context.setMetricsOpen(true));
    assert.doesNotThrow(() => context.setMetricsOpen(false));
    panel.classList = {};
    assert.doesNotThrow(() => context.setMetricsOpen(true));
    assert.doesNotThrow(() => context.setMetricsOpen(false));

    // 2. initMetricsDisclosure() guards partial-DOM methods and null/minimal events.
    const attrCalls = [];
    icon.setAttribute = (name, value) => attrCalls.push([name, value]);
    delete icon.focus;
    delete container.contains;
    let isOpen = false;
    panel.classList = {
        add(name) {
            if (name === "open") isOpen = true;
        },
        remove(name) {
            if (name === "open") isOpen = false;
        },
        contains(name) {
            return name === "open" && isOpen;
        },
    };
    assert.doesNotThrow(() => context.initMetricsDisclosure());

    assert.doesNotThrow(() => {
        for (const fn of icon.listeners.keydown) fn(null);
        for (const fn of icon.listeners.keydown) fn({ key: "Enter" });
    });
    assert.equal(isOpen, true);
    assert.deepEqual(attrCalls.at(-1), ["aria-expanded", "true"]);

    // Escape closes without throwing when icon.focus and event.preventDefault are absent.
    assert.doesNotThrow(() => {
        for (const fn of container.listeners.keydown) fn(null);
        for (const fn of container.listeners.keydown) fn({ key: "Escape" });
    });
    assert.equal(isOpen, false);
    assert.deepEqual(attrCalls.at(-1), ["aria-expanded", "false"]);

    // focusout closes cleanly when container.contains is absent or throws, or event is null.
    context.setMetricsOpen(true);
    assert.equal(isOpen, true);
    assert.doesNotThrow(() => {
        for (const fn of container.listeners.focusout) fn(null);
    });
    assert.equal(isOpen, false);

    context.setMetricsOpen(true);
    container.contains = () => {
        throw new TypeError("not a Node");
    };
    assert.doesNotThrow(() => {
        for (const fn of container.listeners.focusout) fn({ relatedTarget: {} });
    });
    assert.equal(isOpen, false);

    // Panel without classList.contains still allows click/Escape/keydown without throwing.
    delete panel.classList;
    assert.doesNotThrow(() => {
        for (const fn of icon.listeners.click) fn();
        for (const fn of container.listeners.keydown) fn({ key: "Escape" });
    });
});

test("announceConnectionStatus() ignores inherited Object.prototype keys and non-string values", () => {
    const { context, element } = loadApp();
    const announcer = element("connection-announcer");
    const announced = [];
    Object.defineProperty(announcer, "textContent", {
        set: (text) => {
            announced.push(text);
        },
    });

    for (const bogus of ["toString", "constructor", "valueOf", "__proto__", "hasOwnProperty", "", null, undefined, 42, {}]) {
        assert.doesNotThrow(() => context.announceConnectionStatus(bogus));
    }
    assert.deepEqual(announced, []);

    context.announceConnectionStatus("connecting");
    context.announceConnectionStatus("toString");
    context.announceConnectionStatus("speaking");
    context.announceConnectionStatus("connected");
    context.announceConnectionStatus("disconnected");
    assert.deepEqual(announced, ["Connecting", "Connected", "Disconnected"]);
});

test("AppUI.setSelectDisabled(), AppUI.setButtonWithIcon(), toggleAvatarMode(), and setMaterialSelect() tolerate partial-DOM method gaps", () => {
    const { context, element, document } = loadApp();

    // 1. AppUI.setSelectDisabled() without setAttribute still updates .disabled.
    const selectCtrl = element("fcScheduling");
    delete selectCtrl.setAttribute;
    assert.doesNotThrow(() => context.AppUI.setSelectDisabled("fcScheduling", true));
    assert.equal(selectCtrl.disabled, true);
    assert.doesNotThrow(() => context.AppUI.setSelectDisabled("fcScheduling", false));
    assert.equal(selectCtrl.disabled, false);

    // 2. AppUI.setButtonWithIcon() tolerates missing replaceChildren, appendChild, createElement, createTextNode, and span.setAttribute.
    const button = element("recordButton");
    const appended = [];
    button.appendChild = (node) => appended.push(node);
    const origCreateElement = document.createElement;
    const origCreateTextNode = document.createTextNode;
    document.createTextNode = (text) => ({ textContent: text });

    delete button.replaceChildren;
    document.createElement = () => {
        const el = fakeElement("span");
        delete el.setAttribute;
        return el;
    };
    assert.doesNotThrow(() => context.AppUI.setButtonWithIcon("recordButton", "mic", "Record"));
    assert.equal(appended.length, 2);
    assert.equal(appended[0].textContent, "mic");
    assert.equal(appended[1].textContent, " Record");

    appended.length = 0;
    delete document.createElement;
    assert.doesNotThrow(() => context.AppUI.setButtonWithIcon("recordButton", "stop", "Stop"));
    assert.equal(appended.length, 1);
    assert.equal(appended[0].textContent, " Stop");

    delete document.createTextNode;
    assert.doesNotThrow(() => context.AppUI.setButtonWithIcon("recordButton", "mic", "Fallback"));
    assert.equal(button.textContent, "Fallback");

    delete button.appendChild;
    document.createTextNode = origCreateTextNode;
    assert.doesNotThrow(() => context.AppUI.setButtonWithIcon("recordButton", "mic", "NoAppend"));
    assert.equal(button.textContent, "NoAppend");

    // 3. toggleAvatarMode() tolerates missing classList or missing add/remove methods.
    const videoContainer = element("video-preview-container");
    delete videoContainer.classList;
    element("enableAvatarMode").checked = true;
    assert.doesNotThrow(() => context.toggleAvatarMode());
    element("enableAvatarMode").checked = false;
    assert.doesNotThrow(() => context.toggleAvatarMode());

    videoContainer.classList = {};
    element("enableAvatarMode").checked = true;
    assert.doesNotThrow(() => context.toggleAvatarMode());
    element("enableAvatarMode").checked = false;
    assert.doesNotThrow(() => context.toggleAvatarMode());

    // 4. setMaterialSelect() tolerates missing replaceChildren, appendChild, createElement, and option.appendChild.
    document.createElement = origCreateElement;
    const partialSelect = { value: "cam-2" };
    assert.doesNotThrow(() =>
        context.setMaterialSelect(
            [
                { id: "cam-1", name: "Front" },
                { id: "cam-2", name: "Rear" },
            ],
            partialSelect
        )
    );
    assert.equal(partialSelect.value, "cam-2");

    const appendedOpts = [];
    const noReplaceSelect = {
        value: "",
        appendChild: (opt) => appendedOpts.push(opt),
    };
    document.createElement = (tag) => {
        const el = fakeElement(tag);
        if (tag === "md-select-option") delete el.appendChild;
        return el;
    };
    assert.doesNotThrow(() => context.setMaterialSelect([{ id: "mic-1", name: "USB Mic" }], noReplaceSelect));
    assert.equal(noReplaceSelect.value, "mic-1");
    assert.equal(appendedOpts.length, 1);
    assert.equal(appendedOpts[0].value, "mic-1");

    delete document.createElement;
    assert.doesNotThrow(() => context.setMaterialSelect([{ id: "mic-2", name: "Built-in" }], noReplaceSelect));
    assert.equal(noReplaceSelect.value, "mic-2");
});

test("markModelResponse() guards prototype-key latency sources and clamps negative or non-finite durations", () => {
    let now = 1000;
    const { context, element } = loadApp({
        performance: { now: () => now },
    });
    const { LatencyState } = context;

    // 1. Backward clock + inherited Object.prototype key ("toString").
    LatencyState.turnEndedAt = 1500;
    LatencyState.source = "toString";
    LatencyState.responding = false;
    now = 1000;
    context.markModelResponse();
    assert.equal(element("response-latency").textContent, "0 ms");
    assert.equal(LatencyState.turnEndedAt, null);

    // 2. Unknown source with valid duration and `what` suffix.
    LatencyState.turnEndedAt = 1000;
    LatencyState.source = "constructor";
    LatencyState.responding = false;
    now = 1234;
    context.markModelResponse("generation start");
    assert.equal(element("response-latency").textContent, "234 ms (to generation start)");

    // 3. Negative duration with known source clamps to 0 ms.
    LatencyState.turnEndedAt = 2000;
    LatencyState.source = "text";
    LatencyState.responding = false;
    now = 1500;
    context.markModelResponse();
    assert.equal(element("response-latency").textContent, "0 ms after text");

    // 4. Non-finite clocks (NaN, Infinity, -Infinity) and non-number turnEndedAt clamp to 0 ms.
    for (const [start, end] of [
        [1000, Number.NaN],
        [1000, Number.POSITIVE_INFINITY],
        [1000, Number.NEGATIVE_INFINITY],
        [Number.NaN, 1500],
        ["bad", 1500],
    ]) {
        LatencyState.turnEndedAt = start;
        LatencyState.source = "end of speech";
        LatencyState.responding = false;
        now = end;
        context.markModelResponse();
        assert.equal(element("response-latency").textContent, "0 ms after end of speech");
    }
});

test("startConnectionTimer() clamps backward and non-finite clocks to 0:00", () => {
    let now = 5000;
    const intervals = [];
    const { context, element } = loadApp({
        performance: { now: () => now },
        setInterval: (fn) => {
            intervals.push(fn);
            return intervals.length;
        },
        clearInterval() {},
    });

    context.startConnectionTimer();
    assert.equal(element("connection-age").textContent, "0:00");
    assert.equal(intervals.length, 1);

    // Backward clock must not format "-1:-1" or "-2:-1".
    now = 4500;
    intervals[0]();
    assert.equal(element("connection-age").textContent, "0:00");

    now = -61000;
    intervals[0]();
    assert.equal(element("connection-age").textContent, "0:00");

    // Non-finite clocks must not format "NaN:NaN" or "Infinity:NaN".
    for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        now = badNow;
        intervals[0]();
        assert.equal(element("connection-age").textContent, "0:00");
    }

    // Forward clock still formats normally.
    now = 70000;
    intervals[0]();
    assert.equal(element("connection-age").textContent, "1:05");
});

test("markUserTurnEnd() guards null or throwing options and unknown or prototype source keys", () => {
    let now = 1000;
    const { context } = loadApp({
        performance: { now: () => now },
    });
    const { LatencyState } = context;

    // 1. Null options does not throw and records a valid turn end.
    assert.doesNotThrow(() => context.markUserTurnEnd("text", null));
    assert.equal(LatencyState.turnEndedAt, 1000);
    assert.equal(LatencyState.source, "text");

    // 2. Unknown and Object.prototype keys are ignored (even with force: true while responding).
    now = 1200;
    LatencyState.responding = true;
    LatencyState.speechOverModel = false;
    for (const bad of ["toString", "constructor", "__proto__", "unknown", "", null, 42]) {
        assert.doesNotThrow(() => context.markUserTurnEnd(bad));
        assert.doesNotThrow(() => context.markUserTurnEnd(bad, { force: true }));
    }
    assert.equal(LatencyState.turnEndedAt, 1000);
    assert.equal(LatencyState.source, "text");
    assert.equal(LatencyState.speechOverModel, false);

    // 3. Primitive options and throwing .force getters default to force=false without throwing.
    LatencyState.responding = false;
    now = 1300;
    assert.doesNotThrow(() => context.markUserTurnEnd("speech", "not-an-object"));
    assert.doesNotThrow(() =>
        context.markUserTurnEnd("speech", {
            get force() {
                throw new Error("force boom");
            },
        })
    );
    // "speech" (rank 0) must not overwrite "text" (rank 2) when force is false.
    assert.equal(LatencyState.turnEndedAt, 1000);
    assert.equal(LatencyState.source, "text");

    // 4. A valid source still overwrites a corrupted/unknown existing LatencyState.source.
    LatencyState.source = "toString";
    now = 1500;
    context.markUserTurnEnd("speech");
    assert.equal(LatencyState.turnEndedAt, 1500);
    assert.equal(LatencyState.source, "speech");

    // 5. Normal rank progression and force override while responding still work.
    now = 1600;
    context.markUserTurnEnd("end of speech");
    assert.equal(LatencyState.turnEndedAt, 1600);
    assert.equal(LatencyState.source, "end of speech");

    now = 1700;
    LatencyState.responding = true;
    context.markUserTurnEnd("text", { force: true });
    assert.equal(LatencyState.speechOverModel, true);
    assert.equal(LatencyState.turnEndedAt, 1700);
    assert.equal(LatencyState.source, "text");
});

test("closeTranscriptLine() only clears input/output and ignores unknown or prototype keys", () => {
    const { context } = loadApp();
    const { ChatState } = context;
    const inputLine = fakeElement("");
    const outputLine = fakeElement("");
    ChatState.transcriptLines.input = inputLine;
    ChatState.transcriptLines.output = outputLine;

    for (const bad of ["toString", "constructor", "__proto__", "other", "", null, undefined]) {
        assert.doesNotThrow(() => context.closeTranscriptLine(bad));
    }
    assert.deepEqual(Object.keys(ChatState.transcriptLines), ["input", "output"]);
    assert.equal(Object.hasOwn(ChatState.transcriptLines, "toString"), false);
    assert.equal(ChatState.transcriptLines.input, inputLine);
    assert.equal(ChatState.transcriptLines.output, outputLine);

    context.closeTranscriptLine("input");
    assert.equal(ChatState.transcriptLines.input, null);
    assert.equal(ChatState.transcriptLines.output, outputLine);

    context.closeTranscriptLine("output");
    assert.equal(ChatState.transcriptLines.output, null);
});

test("addMessageToChat() and downloadBlob() tolerate missing DOM and URL methods", () => {
    const urls = { created: [], revoked: [] };
    let createCalls = 0;
    const { context, element, document } = loadApp({
        URL: {
            createObjectURL(blob) {
                urls.created.push(blob);
                return `blob:${urls.created.length}`;
            },
            revokeObjectURL(url) {
                urls.revoked.push(url);
            },
        },
    });
    const textChat = element("text-chat");
    const origCreateElement = document.createElement;
    document.createElement = (tag) => {
        createCalls++;
        return origCreateElement(tag);
    };

    // 1. addMessageToChat() returns null when textChat.appendChild is missing.
    const origAppendChild = textChat.appendChild;
    delete textChat.appendChild;
    assert.equal(context.addMessageToChat("hello", "system"), null);
    assert.equal(createCalls, 0);
    textChat.appendChild = origAppendChild;

    // 2. addMessageToChat() returns null when document.createElement is missing or returns null.
    delete document.createElement;
    assert.equal(context.addMessageToChat("hello", "system"), null);
    document.createElement = () => null;
    assert.equal(context.addMessageToChat("hello", "system"), null);

    // 3. downloadBlob() returns quietly when document.createElement is missing or returns a partial anchor.
    delete document.createElement;
    assert.doesNotThrow(() => context.downloadBlob("blob-no-create", "a.mp4"));
    assert.equal(urls.created.length, 0);

    document.createElement = () => null;
    assert.doesNotThrow(() => context.downloadBlob("blob-null-a", "a.mp4"));
    assert.equal(urls.created.length, 0);

    document.createElement = () => fakeElement(""); // no .click method
    assert.doesNotThrow(() => context.downloadBlob("blob-no-click", "a.mp4"));
    assert.equal(urls.created.length, 0);

    // 4. downloadBlob() returns quietly when URL.createObjectURL or URL is missing.
    let clicked = 0;
    document.createElement = () => {
        const a = fakeElement("");
        a.click = () => {
            clicked++;
        };
        return a;
    };
    const savedUrl = context.URL;
    context.URL = {};
    assert.doesNotThrow(() => context.downloadBlob("blob-no-createurl", "a.mp4"));
    assert.equal(clicked, 0);

    context.URL = undefined;
    assert.doesNotThrow(() => context.downloadBlob("blob-no-url", "a.mp4"));
    assert.equal(clicked, 0);

    // 5. downloadBlob() still clicks and detaches when URL.revokeObjectURL is missing.
    context.URL = {
        createObjectURL(blob) {
            urls.created.push(blob);
            return `blob:${urls.created.length}`;
        },
    };
    const bodyChildren = [];
    document.body = {
        appendChild(node) {
            bodyChildren.push(node);
            node.parentNode = document.body;
            return node;
        },
        removeChild(node) {
            const idx = bodyChildren.indexOf(node);
            if (idx !== -1) bodyChildren.splice(idx, 1);
            node.parentNode = null;
            return node;
        },
    };
    assert.doesNotThrow(() => context.downloadBlob("blob-no-revoke", "clip.mp4"));
    assert.equal(clicked, 1);
    assert.equal(bodyChildren.length, 0);
    assert.deepEqual(urls.created, ["blob-no-revoke"]);

    context.URL = savedUrl;
});

test("saveSettings() isolates throwing control getters and ignores non-string or non-boolean values", () => {
    const warnings = [];
    const items = new Map();
    const radioNodes = [
        { value: "VIDEO", checked: true },
        { value: "AUDIO", checked: false },
    ];
    const { context, element } = loadApp(
        {
            localStorage: fakeStorage(items),
            console: { log() {}, warn: (...args) => warnings.push(args.map(String).join(" ")), error() {} },
        },
        {
            radios: radioNodes,
        }
    );

    const envSelect = element("envApiHost");
    Object.defineProperty(envSelect, "value", {
        configurable: true,
        get() {
            throw new Error("env value boom");
        },
    });
    element("liveApiModel").value = "gemini-3.8-live";
    element("location").value = 12345; // non-string must not be persisted

    const avatarCheckbox = element("enableAvatarMode");
    Object.defineProperty(avatarCheckbox, "checked", {
        configurable: true,
        get() {
            throw new Error("checkbox boom");
        },
    });
    element("inputTranscript").checked = true;
    element("outputTranscript").checked = "yes"; // non-boolean must not be persisted

    context.AppState.preferredTransport = { bad: true };
    assert.doesNotThrow(() => context.saveSettings());

    const saved1 = JSON.parse(items.get("liveapi-demo-settings"));
    assert.equal(Object.hasOwn(saved1, "envApiHost"), false);
    assert.equal(saved1.liveApiModel, "gemini-3.8-live");
    assert.equal(Object.hasOwn(saved1, "location"), false);
    assert.equal(Object.hasOwn(saved1, "enableAvatarMode"), false);
    assert.equal(saved1.inputTranscript, true);
    assert.equal(Object.hasOwn(saved1, "outputTranscript"), false);
    assert.equal(saved1.responseModality, "VIDEO");
    assert.equal(Object.hasOwn(saved1, "preferredTransport"), false);
    assert.ok(warnings.some((msg) => msg.includes("envApiHost")));
    assert.ok(warnings.some((msg) => msg.includes("enableAvatarMode")));

    // Throwing radio getter inside getSelectedResponseModality() is skipped and
    // falls back to "VIDEO", while a valid string preferredTransport is persisted.
    Object.defineProperty(radioNodes[0], "checked", {
        configurable: true,
        get() {
            throw new Error("radio boom");
        },
    });
    context.AppState.preferredTransport = "websocket";
    assert.doesNotThrow(() => context.saveSettings());
    const saved2 = JSON.parse(items.get("liveapi-demo-settings"));
    assert.equal(saved2.responseModality, "VIDEO");
    assert.equal(saved2.preferredTransport, "websocket");
    assert.equal(saved2.liveApiModel, "gemini-3.8-live");
});

test("showUsage() clamps negative token counts and isolates throwing usage getters", () => {
    const { context, element } = loadSession();
    const usageText = () => element("usage-tokens").textContent;

    assert.doesNotThrow(() =>
        context.handleReceiveResponse({
            type: "USAGE",
            data: { promptTokenCount: -5, totalTokenCount: -10 },
        })
    );
    assert.equal(usageText(), "0 in / 0 total");

    assert.doesNotThrow(() =>
        context.handleReceiveResponse({
            type: "USAGE",
            data: { promptTokenCount: -0, totalTokenCount: -1 },
        })
    );
    assert.equal(usageText(), "0 in / 0 total");

    // Throwing camelCase getter falls back to snake_case without throwing.
    const fallbackUsage = {
        get promptTokenCount() {
            throw new Error("prompt boom");
        },
        prompt_token_count: 14,
        get totalTokenCount() {
            throw new Error("total boom");
        },
        total_token_count: 30,
    };
    assert.doesNotThrow(() => context.handleReceiveResponse({ type: "USAGE", data: fallbackUsage }));
    assert.equal(usageText(), "14 in / 30 total");

    // Throwing getters on both camelCase and snake_case fall back to 0 cleanly.
    const allThrowing = {
        get promptTokenCount() {
            throw new Error("prompt boom");
        },
        get prompt_token_count() {
            throw new Error("prompt snake boom");
        },
        get totalTokenCount() {
            throw new Error("total boom");
        },
        get total_token_count() {
            throw new Error("total snake boom");
        },
    };
    assert.doesNotThrow(() => context.handleReceiveResponse({ type: "USAGE", data: allThrowing }));
    assert.equal(usageText(), "0 in / 0 total");
});

test("handleReceiveResponse() case VIDEO guards missing playVideoChunk() and non-string mimeType", () => {
    const { context } = loadSession();
    context.AppState.geminiLiveApi.transportMode = "websocket";

    // Missing or non-function playVideoChunk does not throw.
    context.AppState.liveVideoOutputManager = {};
    assert.doesNotThrow(() =>
        context.handleReceiveResponse({ type: "VIDEO", data: "AAAA", mimeType: "image/jpeg" })
    );
    context.AppState.liveVideoOutputManager = { playVideoChunk: "not-a-function" };
    assert.doesNotThrow(() =>
        context.handleReceiveResponse({ type: "VIDEO", data: "AAAA", mimeType: "image/jpeg" })
    );
    context.AppState.liveVideoOutputManager = null;
    assert.doesNotThrow(() =>
        context.handleReceiveResponse({ type: "VIDEO", data: "AAAA", mimeType: "image/jpeg" })
    );

    // Non-string truthy mimeType is normalized to "" while string mimeType is preserved.
    const received = [];
    context.AppState.liveVideoOutputManager = {
        playVideoChunk(data, mimeType) {
            received.push([data, mimeType]);
        },
    };
    context.handleReceiveResponse({ type: "VIDEO", data: "BBBB", mimeType: 123 });
    context.handleReceiveResponse({ type: "VIDEO", data: "CCCC", mimeType: "image/jpeg" });
    assert.deepEqual(received, [
        ["BBBB", ""],
        ["CCCC", "image/jpeg"],
    ]);

    // WebRTC transport still skips playVideoChunk.
    context.AppState.geminiLiveApi.transportMode = "webrtc";
    context.handleReceiveResponse({ type: "VIDEO", data: "DDDD", mimeType: "image/jpeg" });
    assert.equal(received.length, 2);
});

test("onErrorMessage and onIdleTimeout still show the modal when chat writes throw", () => {
    const errors = [];
    const { context, element } = loadSession({
        console: {
            log() {},
            warn() {},
            error(...args) {
                errors.push(args.map(String).join(" "));
            },
        },
    });
    const dialogs = recordDialogs(context);
    const textChat = element("text-chat");
    textChat.appendChild = () => {
        throw new Error("chat append boom");
    };

    assert.doesNotThrow(() => context.AppState.geminiLiveApi.onErrorMessage("Connection failed"));
    assert.deepEqual(dialogs.splice(0), ["Connection failed"]);
    assert.equal(element("disconnected").hidden, false);
    assert.ok(errors.some((line) => line.includes("Failed to append chat message") && line.includes("chat append boom")));

    // Re-enter connected state and verify onIdleTimeout also reaches showModal().
    errors.length = 0;
    context.setAppStatus("connected");
    assert.doesNotThrow(() => context.AppState.geminiLiveApi.onIdleTimeout("Idle timeout"));
    assert.deepEqual(dialogs.splice(0), ["Idle timeout"]);
    assert.equal(element("disconnected").hidden, false);
    assert.ok(errors.some((line) => line.includes("Failed to append chat message") && line.includes("chat append boom")));
});

test("restoreSettings() isolates throwing checkbox and radio getters/setters/listeners", async () => {
    const warnings = [];
    const items = new Map([
        [
            SETTINGS_KEY,
            JSON.stringify({
                enableAvatarMode: true,
                inputTranscript: true,
                responseModality: "TEXT",
                liveApiModel: "gemini-3.8-live",
                envApiHost: "prod",
                transportMode: "webrtc",
                preferredTransport: "webrtc",
            }),
        ],
    ]);
    const radioThrow = fakeElement("radio-throw");
    Object.defineProperty(radioThrow, "value", {
        configurable: true,
        get() {
            throw new Error("radio value boom");
        },
    });
    const radioGood = fakeElement("radio-text");
    radioGood.value = "TEXT";
    radioGood.checked = false;
    const radioBadSet = fakeElement("radio-audio");
    radioBadSet.value = "AUDIO";
    Object.defineProperty(radioBadSet, "checked", {
        configurable: true,
        get() {
            return false;
        },
        set() {
            throw new Error("radio checked boom");
        },
    });
    radioBadSet.addEventListener = () => {
        throw new Error("radio listener boom");
    };

    const { context, element } = loadApp(
        {
            localStorage: fakeStorage(items),
            console: {
                log() {},
                warn(...args) {
                    warnings.push(args.map(String).join(" "));
                },
                error() {},
            },
        },
        { radios: [radioThrow, radioGood, radioBadSet] }
    );

    const badCheckbox = element("enableAvatarMode");
    Object.defineProperty(badCheckbox, "checked", {
        configurable: true,
        get() {
            return false;
        },
        set() {
            throw new Error("checkbox set boom");
        },
    });
    badCheckbox.addEventListener = () => {
        throw new Error("checkbox listener boom");
    };

    element("liveApiModel").options = [{ value: "gemini-3.8-live" }];
    element("envApiHost").options = [{ value: "prod" }, { value: "prod-us-rep" }];
    element("transportMode").options = [{ value: "webrtc" }, { value: "websocket" }];
    element("transportMode").value = "webrtc";

    await assert.doesNotReject(() => context.restoreSettings());

    // Subsequent checkboxes, valid radios, fields, transport sync, and saveSettings() still ran.
    assert.equal(element("inputTranscript").checked, true);
    assert.equal(element("inputTranscript").listeners.change.length, 1);
    assert.equal(radioGood.checked, true);
    assert.equal(radioGood.listeners.change.length, 1);
    assert.equal(element("liveApiModel").value, "gemini-3.8-live");
    assert.equal(element("envApiHost").value, "prod");
    assert.equal(element("transportMode").value, "websocket");
    assert.equal(context.AppState.preferredTransport, "webrtc");
    assert.ok(warnings.some((line) => line.includes("enableAvatarMode")));
    assert.ok(warnings.some((line) => line.includes("responseModality")));
});

test("upload handlers reject negative, NaN, and Infinity file sizes without reading or formatting Infinity", async () => {
    const { context } = loadApp({
        OfflineAudioContext: fakeOfflineAudioContext(12),
        FileReader: FakeFileReader,
        GeminiLiveAPI: class extends FakeGeminiLiveAPI {
            static toFunctionDeclarations = (json) => (Array.isArray(json) ? json : [json]);
        },
    });
    const dialogs = recordDialogs(context);

    // Formatters also guard non-finite or negative numbers directly.
    assert.equal(context.formatMegabytes(Infinity), "0 MB");
    assert.equal(context.formatMegabytes(NaN), "0 MB");
    assert.equal(context.formatMegabytes(-5), "0 MB");
    assert.equal(context.formatKilobytes(Infinity), "0 KB");
    assert.equal(context.formatKilobytes(NaN), "0 KB");
    assert.equal(context.formatKilobytes(-5), "0 KB");

    for (const badSize of [Infinity, -Infinity, NaN, -1, "100"]) {
        // 1. Avatar upload
        await context.handleAvatarFileInputChange({
            target: { value: "a.png", files: [{ name: "a.png", type: "image/png", size: badSize, bytes: "abc" }] },
        });
        assert.equal(dialogs.at(-1), 'Could not use "a.png" as the avatar: the image size is invalid.');
        assert.doesNotMatch(dialogs.at(-1), /Infinity|NaN/);

        // 2. Voice upload (must not call arrayBuffer())
        let audioRead = false;
        await context.handleAudioFileInputChange({
            target: {
                value: "v.wav",
                files: [
                    {
                        name: "v.wav",
                        size: badSize,
                        arrayBuffer: async () => {
                            audioRead = true;
                            return new ArrayBuffer(8);
                        },
                    },
                ],
            },
        });
        assert.equal(audioRead, false);
        assert.equal(dialogs.at(-1), 'Could not use "v.wav" as a voice sample: the file size is invalid.');
        assert.doesNotMatch(dialogs.at(-1), /Infinity|NaN/);

        // 3. Function declarations upload (must not call text())
        let fcRead = false;
        await context.handleFcFileInputChange({
            target: {
                value: "fc.json",
                files: [
                    {
                        name: "fc.json",
                        size: badSize,
                        text: async () => {
                            fcRead = true;
                            return '[{"name":"f"}]';
                        },
                    },
                ],
            },
        });
        assert.equal(fcRead, false);
        assert.equal(dialogs.at(-1), 'Could not use "fc.json": the file size is invalid.');
        assert.doesNotMatch(dialogs.at(-1), /Infinity|NaN/);
    }
    assert.deepEqual(plainJson(context.AppState.customAvatar), { image: "", mimeType: "image/png" });
    assert.equal(context.AppState.customVoiceBase64, "");
    assert.equal(context.AppState.functionCallDefinition, null);
});

test("AppUI.getElement/getControl/getValue/getChecked tolerate missing/throwing document.getElementById and throwing getters", () => {
    // 1. Partial document missing getElementById.
    const appNoLookup = loadApp({ document: {} });
    assert.equal(appNoLookup.context.AppUI.getElement("any"), null);
    assert.equal(appNoLookup.context.AppUI.getControl("any"), null);
    assert.equal(appNoLookup.context.AppUI.getValue("any", "fallback"), "fallback");
    assert.equal(appNoLookup.context.AppUI.getChecked("any", true), true);

    // 2. Throwing document.getElementById.
    const appThrowingLookup = loadApp({
        document: {
            getElementById() {
                throw new Error("lookup boom");
            },
        },
    });
    assert.equal(appThrowingLookup.context.AppUI.getElement("any"), null);
    assert.equal(appThrowingLookup.context.AppUI.getControl("any"), null);
    assert.equal(appThrowingLookup.context.AppUI.getValue("any", "fb"), "fb");
    assert.equal(appThrowingLookup.context.AppUI.getChecked("any", true), true);

    // 3. Throwing .value and .checked getters fall back cleanly.
    const { context, element } = loadApp();
    Object.defineProperty(element("handle"), "value", {
        configurable: true,
        get() {
            throw new Error("value boom");
        },
    });
    Object.defineProperty(element("resumption"), "checked", {
        configurable: true,
        get() {
            throw new Error("checked boom");
        },
    });
    assert.equal(context.AppUI.getValue("handle", "default-handle"), "default-handle");
    assert.equal(context.AppUI.getChecked("resumption", true), true);
    assert.equal(context.AppUI.getChecked("resumption"), false);
});

test("handleReceiveResponse() trims RESUMPTION handles and SETUP COMPLETE sessionId, and falls back past unset model/endpoint", () => {
    const { context, element, api } = loadSession({
        setInterval: () => 1,
        clearInterval() {},
    });
    const chat = [];
    element("text-chat").appendChild = (node) => chat.push(node);

    // 1. Whitespace-only RESUMPTION handle is ignored; padded handle is trimmed.
    element("resumption").checked = false;
    element("handle").value = "existing-handle";
    context.handleReceiveResponse({ type: "RESUMPTION", data: "  \t \n " });
    assert.equal(element("resumption").checked, false);
    assert.equal(element("handle").value, "existing-handle");

    context.handleReceiveResponse({ type: "RESUMPTION", data: "  next-handle\t" });
    assert.equal(element("resumption").checked, true);
    assert.equal(element("handle").value, "next-handle");

    // 2. SETUP COMPLETE trims sessionId and avoids "undefined" when model/endpoint are unset.
    api.resolvedModel = "   ";
    api.model = undefined;
    api.endPoint = undefined;
    context.handleReceiveResponse({ type: "SETUP COMPLETE", sessionId: "   \t  " });
    assert.equal(element("server-session-id").textContent, "--");
    assert.equal(
        chat.at(-1).textContent,
        "Setup complete: unknown model on unknown endpoint over WebSocket."
    );

    // 3. Valid trimmed model, endpoint, and sessionId render cleanly.
    api.resolvedModel = "  gemini-3.8-live  ";
    api.endPoint = "  prod-us-rep ";
    context.handleReceiveResponse({ type: "SETUP COMPLETE", sessionId: "  sess-42  " });
    assert.equal(element("server-session-id").textContent, "sess-42");
    assert.equal(
        chat.at(-1).textContent,
        "Setup complete: gemini-3.8-live on prod-us-rep over WebSocket, session sess-42."
    );
});

test("blobToBase64() rejects instead of hanging when reader.result or reader.error getters throw", async () => {
    const makeThrowingReader = (mode) =>
        class ThrowingFileReader {
            get result() {
                if (mode === "onload") throw new Error("result getter boom");
                return "";
            }
            get error() {
                if (mode === "onerror" || mode === "onabort") throw new Error(`${mode} getter boom`);
                return null;
            }
            readAsDataURL() {
                queueMicrotask(() => {
                    if (mode === "onload") this.onload();
                    else if (mode === "onerror") this.onerror();
                    else if (mode === "onabort") this.onabort();
                });
            }
        };

    for (const [mode, expected] of [
        ["onload", /result getter boom/],
        ["onerror", /onerror getter boom/],
        ["onabort", /onabort getter boom/],
    ]) {
        const { context } = loadApp({ FileReader: makeThrowingReader(mode) });
        await assert.rejects(() => context.blobToBase64({}), expected);
    }
});

test("getSelectedResponseModality() skips throwing radio getters and trims or ignores whitespace values", () => {
    const throwingChecked = {
        get checked() {
            throw new Error("checked boom");
        },
        value: "VIDEO",
    };
    const throwingValue = {
        checked: true,
        get value() {
            throw new Error("value boom");
        },
    };
    const whitespaceRadio = { checked: true, value: "  \t\n  " };
    const paddedAudio = { checked: true, value: "  AUDIO \t" };
    let radios = [throwingChecked, paddedAudio];
    let connectCalls = 0;

    const { context, element } = loadApp(
        {
            getAvatarVideoElement: () => null,
            GeminiLiveAPI: class {
                constructor() {
                    return new Proxy(this, {
                        get(target, name) {
                            if (name === "connect") {
                                return () => {
                                    connectCalls++;
                                };
                            }
                            return name in target ? target[name] : () => {};
                        },
                    });
                }
            },
        },
        {
            radios: {
                [Symbol.iterator]() {
                    return radios[Symbol.iterator]();
                },
            },
        }
    );

    // 1. Skips throwing .checked and trims the next checked radio's value.
    assert.equal(context.getSelectedResponseModality(), "AUDIO");

    // 2. Skips throwing .value and whitespace-only values, then takes the next valid radio.
    radios = [throwingValue, whitespaceRadio, { checked: true, value: " TEXT " }];
    assert.equal(context.getSelectedResponseModality(), "TEXT");

    // 3. Falls back to "VIDEO" when only whitespace or throwing radios exist.
    radios = [throwingChecked, throwingValue, whitespaceRadio];
    assert.equal(context.getSelectedResponseModality(), "VIDEO");

    // 4. connectBtnClick() succeeds instead of aborting when a radio getter throws.
    radios = [throwingChecked, paddedAudio];
    element("transportMode").value = "webrtc";
    context.AppState.liveAudioOutputManager.resume = () => {};
    assert.doesNotThrow(() => context.connectBtnClick());
    assert.equal(connectCalls, 1);
    assert.deepEqual(plainJson(context.AppState.geminiLiveApi.responseModalities), ["AUDIO"]);
});

test("selectBrandedVoice() tolerates throwing voice-dropdown getters and non-string entries", () => {
    const { context, element } = loadApp();
    context.initDOMEventListeners();
    const dropdown = element("voice-dropdown");

    // 1. Valid voice selection works, and non-string BrandedVoices values fall back to "".
    context.BrandedVoices.set("custom-1", "QUJD");
    context.BrandedVoices.set("custom-bad", 12345);
    dropdown.value = "custom-1";
    context.selectBrandedVoice();
    assert.equal(context.AppState.customVoiceBase64, "QUJD");

    dropdown.value = "custom-bad";
    context.selectBrandedVoice();
    assert.equal(context.AppState.customVoiceBase64, "");

    // 2. Throwing dropdown.value getter does not escape selectBrandedVoice(), change listener, or addBrandedVoice().
    dropdown.value = "custom-1";
    context.selectBrandedVoice();
    assert.equal(context.AppState.customVoiceBase64, "QUJD");

    let storedValue = "";
    Object.defineProperty(dropdown, "value", {
        configurable: true,
        get() {
            throw new Error("dropdown value boom");
        },
        set(v) {
            storedValue = v;
        },
    });
    assert.doesNotThrow(() => context.selectBrandedVoice());
    assert.equal(context.AppState.customVoiceBase64, "");

    assert.doesNotThrow(() => dropdown.listeners.change[0]());
    assert.equal(context.AppState.customVoiceBase64, "");

    assert.doesNotThrow(() => context.addBrandedVoice("Hostile", "RVFG"));
    assert.equal(storedValue, "custom-3");
    // addBrandedVoice() applied the new id directly without re-reading the throwing getter.
    assert.equal(context.AppState.customVoiceBase64, "RVFG");
});

test("handleSessionResumptionReconnect() tolerates partial liveVideoOutputManager without initMediaSource", async () => {
    const { context, api } = loadSession();
    const resumedHandles = [];
    const errorMessages = [];
    api.transportMode = "websocket";
    api.latestResumptionHandle = "resume-handle-1";
    api.resume = async (handle) => {
        resumedHandles.push(handle);
    };
    api.onErrorMessage = (msg) => {
        errorMessages.push(msg);
    };

    // 1. Partial liveVideoOutputManager missing initMediaSource still resumes cleanly.
    context.AppState.liveVideoOutputManager = {};
    await assert.doesNotReject(() => context.handleSessionResumptionReconnect());
    assert.deepEqual(resumedHandles, ["resume-handle-1"]);
    assert.deepEqual(errorMessages, []);

    // 2. Normal initMediaSource() is still invoked on WebSocket resume.
    let initCalls = 0;
    context.AppState.liveVideoOutputManager = {
        initMediaSource() {
            initCalls++;
        },
    };
    await context.handleSessionResumptionReconnect();
    assert.equal(initCalls, 1);
    assert.deepEqual(resumedHandles, ["resume-handle-1", "resume-handle-1"]);
    assert.deepEqual(errorMessages, []);

    // 3. Throwing initMediaSource() still reports the resumption setup error.
    context.AppState.liveVideoOutputManager = {
        initMediaSource() {
            throw new Error("mse boom");
        },
    };
    await context.handleSessionResumptionReconnect();
    assert.equal(resumedHandles.length, 2);
    assert.equal(errorMessages.length, 1);
    assert.match(errorMessages[0], /mse boom/);
});

test("syncTransportForEnvironment(), handleEnvironmentChange(), and handleModelChange() isolate throwing control accessors", () => {
    const errors = [];
    const items = new Map();
    const { context, element } = loadApp({
        localStorage: fakeStorage(items),
        console: { error: (...args) => errors.push(args.join(" ")), warn() {}, log() {} },
    });

    // 1. syncTransportForEnvironment() catches throwing #transportMode getter and setter.
    const transport = element("transportMode");
    let throwTransportGet = true;
    let throwTransportSet = false;
    let transportVal = "webrtc";
    Object.defineProperty(transport, "value", {
        configurable: true,
        get() {
            if (throwTransportGet) throw new Error("transport get boom");
            return transportVal;
        },
        set(v) {
            if (throwTransportSet) throw new Error("transport set boom");
            transportVal = v;
        },
    });
    assert.doesNotThrow(() => context.syncTransportForEnvironment("prod"));
    assert.equal(context.AppState.preferredTransport, null);

    throwTransportGet = false;
    throwTransportSet = true;
    assert.doesNotThrow(() => context.syncTransportForEnvironment("prod"));
    assert.equal(context.AppState.preferredTransport, "webrtc");
    assert.doesNotThrow(() => context.syncTransportForEnvironment("prod-us-rep"));

    // Restore normal #transportMode for downstream checks.
    throwTransportSet = false;
    transportVal = "webrtc";
    context.AppState.preferredTransport = null;

    // 2. handleEnvironmentChange() still syncs transport and saves settings when #liveApiModel throws.
    element("envApiHost").value = "prod";
    const model = element("liveApiModel");
    let throwModelGet = true;
    let throwModelSet = false;
    let modelVal = "live_avatar_v2_rev25_rc2";
    Object.defineProperty(model, "value", {
        configurable: true,
        get() {
            if (throwModelGet) throw new Error("model get boom");
            return modelVal;
        },
        set(v) {
            if (throwModelSet) throw new Error("model set boom");
            modelVal = v;
        },
    });
    items.delete(SETTINGS_KEY);
    assert.doesNotThrow(() => context.handleEnvironmentChange());
    assert.equal(transportVal, "websocket");
    assert.equal(context.AppState.preferredTransport, "webrtc");
    assert.equal(JSON.parse(items.get(SETTINGS_KEY)).envApiHost, "prod");

    throwModelGet = false;
    throwModelSet = true;
    element("envApiHost").value = "prod-us-rep";
    items.delete(SETTINGS_KEY);
    assert.doesNotThrow(() => context.handleEnvironmentChange());
    assert.equal(transportVal, "webrtc");
    assert.equal(JSON.parse(items.get(SETTINGS_KEY)).envApiHost, "prod-us-rep");

    // 3. handleModelChange() still updates #envApiHost, syncs transport, and saves when #location throws.
    throwModelSet = false;
    modelVal = "gemini-3.5-live-early-exp";
    const loc = element("location");
    Object.defineProperty(loc, "value", {
        configurable: true,
        get() {
            throw new Error("location get boom");
        },
        set() {
            throw new Error("location set boom");
        },
    });
    element("envApiHost").value = "prod-us-rep";
    context.AppState.preferredTransport = null;
    transportVal = "webrtc";
    items.delete(SETTINGS_KEY);
    assert.doesNotThrow(() => context.handleModelChange());
    assert.equal(element("envApiHost").value, "prod");
    assert.equal(transportVal, "websocket");
    assert.equal(JSON.parse(items.get(SETTINGS_KEY)).envApiHost, "prod");

    // 4. handleModelChange() still calls syncTransportForEnvironment() and saves when #envApiHost throws.
    const env = element("envApiHost");
    let throwEnvGet = true;
    let throwEnvSet = false;
    let envVal = "prod-us-rep";
    Object.defineProperty(env, "value", {
        configurable: true,
        get() {
            if (throwEnvGet) throw new Error("env get boom");
            return envVal;
        },
        set(v) {
            if (throwEnvSet) throw new Error("env set boom");
            envVal = v;
        },
    });
    context.AppState.preferredTransport = "webrtc";
    transportVal = "websocket";
    items.delete(SETTINGS_KEY);
    assert.doesNotThrow(() => context.handleModelChange());
    assert.equal(transportVal, "webrtc");
    assert.equal(JSON.parse(items.get(SETTINGS_KEY)).liveApiModel, "gemini-3.5-live-early-exp");

    throwEnvGet = false;
    throwEnvSet = true;
    envVal = "prod-us-rep";
    items.delete(SETTINGS_KEY);
    assert.doesNotThrow(() => context.handleModelChange());
    assert.equal(JSON.parse(items.get(SETTINGS_KEY)).envApiHost, "prod-us-rep");
    assert.ok(errors.length >= 6);
});

test('setAppStatus("disconnected") skips multi-part save label without createElement/createObjectURL and guards missing revokeObjectURL', () => {
    // 1. Missing URL.createObjectURL does not append an orphan "Saved avatar video:" line.
    {
        const lines = [];
        let cleared = 0;
        const { context, element } = loadApp({ URL: {} });
        element("text-chat").appendChild = (node) => lines.push(node);
        context.AppState.liveVideoOutputManager = {
            getRecordings: () => ["part1", "part2"],
            clearRecordedChunks: () => {
                cleared++;
            },
        };
        assert.doesNotThrow(() => context.setAppStatus("disconnected"));
        assert.equal(lines.length, 0);
        assert.equal(cleared, 1);
    }

    // 2. Missing document.createElement does not append an orphan "Saved avatar video:" line.
    {
        const lines = [];
        let cleared = 0;
        const { context, element, document } = loadApp({
            URL: { createObjectURL: () => "blob:unused", revokeObjectURL() {} },
        });
        document.createElement = undefined;
        element("text-chat").appendChild = (node) => lines.push(node);
        context.AppState.liveVideoOutputManager = {
            getRecordings: () => ["part1", "part2"],
            clearRecordedChunks: () => {
                cleared++;
            },
        };
        assert.doesNotThrow(() => context.setAppStatus("disconnected"));
        assert.equal(lines.length, 0);
        assert.equal(cleared, 1);
    }

    // 3. Null createElement("a") skips creating an unused blob URL for that part.
    {
        const created = [];
        const lines = [];
        let call = 0;
        const { context, element, document } = loadApp({
            URL: {
                createObjectURL(blob) {
                    created.push(blob);
                    return `blob:${created.length}`;
                },
                revokeObjectURL() {},
            },
        });
        const origCreate = document.createElement;
        document.createElement = (tag) => {
            if (tag === "a" && ++call === 1) return null;
            return origCreate(tag);
        };
        element("text-chat").appendChild = (node) => {
            node.children = [];
            node.append = (...items) => node.children.push(...items.filter((x) => typeof x !== "string"));
            lines.push(node);
        };
        context.AppState.liveVideoOutputManager = {
            getRecordings: () => ["part1", "part2"],
            clearRecordedChunks() {},
        };
        assert.doesNotThrow(() => context.setAppStatus("disconnected"));
        assert.deepEqual(created, ["part2"]);
        assert.equal(lines.length, 1);
        assert.equal(lines[0].children.length, 1);
        assert.equal(lines[0].children[0].href, "blob:1");
    }

    // 4. Missing URL.revokeObjectURL during a throwing line.append() preserves the original error and clears chunks.
    {
        const errors = [];
        let cleared = 0;
        const { context, element } = loadApp({
            console: { error: (...args) => errors.push(args.join(" ")), warn() {}, log() {} },
            URL: { createObjectURL: () => "blob:1" },
        });
        element("text-chat").appendChild = (node) => {
            node.append = () => {
                throw new Error("append boom");
            };
        };
        context.AppState.liveVideoOutputManager = {
            getRecordings: () => ["part1", "part2"],
            clearRecordedChunks: () => {
                cleared++;
            },
        };
        assert.doesNotThrow(() => context.setAppStatus("disconnected"));
        assert.equal(cleared, 1);
        assert.equal(errors.length, 2);
        for (const err of errors) {
            assert.match(err, /append boom/);
            assert.doesNotMatch(err, /revokeObjectURL/);
        }
    }
});

test("handleRecordClick() refuses non-finite recording durations instead of bypassing the 10-second minimum", async () => {
    let now = 50_000;
    const { context, element } = loadApp({
        performance: { now: () => now },
    });

    let stopCalls = 0;
    const fakeRecorder = {
        state: "recording",
        stop() {
            stopCalls++;
        },
    };
    context.AppState.isRecording = true;
    context.AppState.mediaRecorder = fakeRecorder;

    // 1. Non-finite performance.now() refuses to stop and shows the 10-second modal.
    now = Number.NaN;
    context.AppState.recordingStartTime = 1000;
    await context.handleRecordClick();
    assert.equal(stopCalls, 0);
    assert.equal(context.AppState.isRecording, true);
    assert.match(element("dialogMessage").textContent, /at least 10 seconds/);

    // 2. Non-finite or non-numeric recordingStartTime values also refuse to stop.
    now = 50_000;
    for (const badStart of [Number.NaN, undefined, null, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        element("dialogMessage").textContent = "";
        context.AppState.recordingStartTime = badStart;
        await context.handleRecordClick();
        assert.equal(stopCalls, 0);
        assert.equal(context.AppState.isRecording, true);
        assert.match(element("dialogMessage").textContent, /at least 10 seconds/);
    }

    // 3. Valid finite duration >= 10 s still stops the recording normally.
    element("dialogMessage").textContent = "";
    context.AppState.recordingStartTime = 39_500;
    await context.handleRecordClick();
    assert.equal(stopCalls, 1);
    assert.equal(context.AppState.isRecording, false);
    assert.equal(element("dialogMessage").textContent, "");
});

test("isModalOpen(), setModalOpen(), openModal(), and closeModal() isolate throwing modal/background/input accessors", () => {
    const errors = [];
    const { context, element, document } = loadApp({
        console: { error: (...args) => errors.push(args.join(" ")), warn() {}, log() {} },
    });

    // 1. Throwing modal.style getter does not abort isModalOpen() or closeModal() recording teardown.
    const modal = element("brandedVoiceModal");
    let cancelCalls = 0;
    context.AppState.isRecording = true;
    context.AppState.cancelRecording = () => {
        cancelCalls++;
    };
    const origStyleDesc = Object.getOwnPropertyDescriptor(modal, "style");
    Object.defineProperty(modal, "style", {
        configurable: true,
        get() {
            throw new Error("style boom");
        },
    });
    assert.equal(context.isModalOpen(), false);
    assert.doesNotThrow(() => context.closeModal());
    assert.equal(context.AppState.isRecording, false);
    assert.equal(cancelCalls, 1);

    // Restore normal modal.style for subsequent checks.
    if (origStyleDesc) {
        Object.defineProperty(modal, "style", origStyleDesc);
    } else {
        delete modal.style;
        modal.style = { display: "none" };
    }

    // 2. Throwing document.activeElement, appHeader.inert, and newVoiceName.value still complete openModal().
    let focusCalls = 0;
    const nameInput = element("newVoiceName");
    nameInput.focus = () => {
        focusCalls++;
    };
    Object.defineProperty(document, "activeElement", {
        configurable: true,
        get() {
            throw new Error("activeElement boom");
        },
    });
    Object.defineProperty(element("appHeader"), "inert", {
        configurable: true,
        set() {
            throw new Error("header inert boom");
        },
    });
    Object.defineProperty(nameInput, "value", {
        configurable: true,
        get() {
            return "old";
        },
        set() {
            throw new Error("nameInput value boom");
        },
    });
    context.AppState.isRecording = true;
    element("recordButton").disabled = true;
    assert.doesNotThrow(() => context.openModal());
    assert.equal(modal.style.display, "flex");
    assert.equal(element("appContainer").inert, true);
    assert.equal(focusCalls, 1);
    assert.equal(element("recordButton").disabled, false);
    assert.equal(context.AppState.isRecording, false);

    // 3. Throwing style.display setter and appHeader.inert setter still restore appContainer.inert, focus opener, and cancel recording in closeModal().
    let openerFocusCalls = 0;
    context.AppState.modalOpener = {
        focus() {
            openerFocusCalls++;
        },
    };
    context.AppState.isRecording = true;
    context.AppState.cancelRecording = () => {
        cancelCalls++;
    };
    Object.defineProperty(modal.style, "display", {
        configurable: true,
        get() {
            return "flex";
        },
        set() {
            throw new Error("display set boom");
        },
    });
    assert.doesNotThrow(() => context.closeModal());
    assert.equal(element("appContainer").inert, false);
    assert.equal(openerFocusCalls, 1);
    assert.equal(context.AppState.isRecording, false);
    assert.equal(cancelCalls, 2);
    assert.ok(errors.length >= 5);
});

test("setMaterialSelect() isolates throwing value getter/setter and rAF sync throws", () => {
    const errors = [];
    const rafCallbacks = [];
    const { context, element } = loadApp({
        console: { error: (...args) => errors.push(args.join(" ")), warn() {}, log() {} },
        requestAnimationFrame: (cb) => rafCallbacks.push(cb),
    });

    const select = element("cameraSource");
    let throwGet = true;
    let throwSet = false;
    let val = "";
    Object.defineProperty(select, "value", {
        configurable: true,
        get() {
            if (throwGet) throw new Error("select get boom");
            return val;
        },
        set(v) {
            if (throwSet) throw new Error("select set boom");
            val = v;
        },
    });

    // 1. Throwing initial getter falls back to first option and still populates/selects it.
    assert.doesNotThrow(() =>
        context.setMaterialSelect(
            [
                { id: "cam-1", name: "Cam 1" },
                { id: "cam-2", name: "Cam 2" },
            ],
            select
        )
    );
    assert.equal(val, "cam-1");
    assert.equal(rafCallbacks.length, 1);

    // 2. Throwing inside rAF sync callback is caught cleanly.
    throwGet = false;
    throwSet = true;
    assert.doesNotThrow(() => rafCallbacks.shift()());

    // 3. Throwing synchronous setter does not escape setMaterialSelect() or schedule a doomed rAF.
    assert.doesNotThrow(() =>
        context.setMaterialSelect([{ id: "cam-2", name: "Cam 2" }], select)
    );
    assert.equal(rafCallbacks.length, 0);
    assert.ok(errors.length >= 3);
});

test("connectBtnClick() proceeds when avatarVideo.muted, transportSelect.value, or locationInput.value setters throw", () => {
    const errors = [];
    let connectCalls = 0;
    let capturedTransport = null;
    let capturedLocation = null;
    const avatarVideo = {
        playCalls: 0,
        play() {
            this.playCalls++;
            return Promise.resolve();
        },
    };
    Object.defineProperty(avatarVideo, "muted", {
        configurable: true,
        set() {
            throw new Error("muted boom");
        },
    });

    const { context, element } = loadApp({
        console: { error: (...args) => errors.push(args.join(" ")), warn() {}, log() {} },
        getAvatarVideoElement: () => avatarVideo,
        GeminiLiveAPI: class {
            setTransportMode(mode) {
                capturedTransport = mode;
                this.transportMode = mode;
            }
            setLocation(loc) {
                capturedLocation = loc;
            }
            connect() {
                connectCalls++;
            }
            constructor() {
                return new Proxy(this, {
                    get(target, name) {
                        return name in target ? target[name] : () => {};
                    },
                });
            }
        },
    });

    element("envApiHost").value = "prod";
    element("liveApiModel").value = "gemini-3.1-flash-live-preview-04-2026";
    const transportSelect = element("transportMode");
    Object.defineProperty(transportSelect, "value", {
        configurable: true,
        get() {
            return "webrtc";
        },
        set() {
            throw new Error("transport set boom");
        },
    });
    const locationInput = element("location");
    Object.defineProperty(locationInput, "value", {
        configurable: true,
        get() {
            return "  US-Central1  ";
        },
        set() {
            throw new Error("location set boom");
        },
    });
    context.AppState.liveAudioOutputManager.resume = () => {};

    assert.doesNotThrow(() => context.connectBtnClick());
    assert.equal(connectCalls, 1);
    assert.equal(capturedTransport, "websocket");
    assert.equal(capturedLocation, "us-central1");
    assert.ok(errors.length >= 2);
});

test("micLevelMeter.onLevel clamps out-of-range levels to [0, 1] and isolates throwing style accessors", () => {
    const errors = [];
    const { context, element } = loadApp({
        console: { error: (...args) => errors.push(args.join(" ")), warn() {}, log() {} },
    });
    const { AppState } = context;
    const bar = element("micLevelBar");

    // 1. Clamps negative and >1 values to [0, 1] and preserves in-range values.
    AppState.micLevelMeter.onLevel(-5);
    assert.equal(bar.style.transform, "scaleY(0.000)");
    AppState.micLevelMeter.onLevel(50);
    assert.equal(bar.style.transform, "scaleY(1.000)");
    AppState.micLevelMeter.onLevel(0.25);
    assert.equal(bar.style.transform, "scaleY(0.250)");
    AppState.micLevelMeter.onLevel(0);
    assert.equal(bar.style.transform, "scaleY(0.000)");
    AppState.micLevelMeter.onLevel(1);
    assert.equal(bar.style.transform, "scaleY(1.000)");

    // 2. Non-finite or non-number values are ignored without changing transform.
    for (const bad of [NaN, Infinity, -Infinity, "0.5", null, undefined]) {
        AppState.micLevelMeter.onLevel(bad);
        assert.equal(bar.style.transform, "scaleY(1.000)");
    }

    // 3. Throwing style.transform setter does not escape onLevel.
    Object.defineProperty(bar.style, "transform", {
        configurable: true,
        set() {
            throw new Error("transform setter boom");
        },
    });
    assert.doesNotThrow(() => AppState.micLevelMeter.onLevel(0.5));

    // 4. Throwing micLevelBar.style getter does not escape onLevel.
    Object.defineProperty(bar, "style", {
        configurable: true,
        get() {
            throw new Error("style getter boom");
        },
    });
    assert.doesNotThrow(() => AppState.micLevelMeter.onLevel(0.5));
    assert.ok(errors.length >= 2);
});

test("newUserMessage() guards throwing value getter/setter and sendTextMessage() throws", () => {
    const errors = [];
    const { context, element } = loadApp({
        console: { error: (...args) => errors.push(args.join(" ")), warn() {}, log() {} },
    });
    const { AppState } = context;
    const textMessage = element("text-message");
    const textChat = element("text-chat");
    const appended = [];
    textChat.appendChild = (node) => {
        appended.push(node);
        return node;
    };
    const sent = [];

    // 1. Throwing textMessage.value getter returns cleanly without sending or showing a modal.
    element("dialogMessage").textContent = "";
    let val = "hello";
    let throwGet = true;
    let throwSet = false;
    Object.defineProperty(textMessage, "value", {
        configurable: true,
        get() {
            if (throwGet) throw new Error("value getter boom");
            return val;
        },
        set(next) {
            if (throwSet) throw new Error("value setter boom");
            val = next;
        },
    });
    AppState.geminiLiveApi.sendTextMessage = (msg) => {
        sent.push(msg);
        return true;
    };
    assert.doesNotThrow(() => context.newUserMessage());
    assert.deepEqual(sent, []);
    assert.equal(element("dialogMessage").textContent, "");

    // 2. Throwing sendTextMessage() shows an error modal, does not append chat, and keeps input text.
    throwGet = false;
    AppState.geminiLiveApi.sendTextMessage = () => {
        throw new Error("socket send boom");
    };
    assert.doesNotThrow(() => context.newUserMessage());
    assert.match(element("dialogMessage").textContent, /Could not send message: socket send boom/);
    assert.equal(appended.length, 0);
    assert.equal(val, "hello");

    // 3. Throwing textMessage.value setter after send still records chat line without escaping.
    element("dialogMessage").textContent = "";
    throwSet = true;
    AppState.geminiLiveApi.sendTextMessage = (msg) => {
        sent.push(msg);
        return true;
    };
    assert.doesNotThrow(() => context.newUserMessage());
    assert.deepEqual(sent, ["hello"]);
    assert.equal(appended.length, 1);
    assert.equal(appended[0].textContent, "You: hello");
    assert.equal(element("dialogMessage").textContent, "");
    assert.ok(errors.length >= 3);
});

test("handleFunctionCallRequest() skips entries with throwing getters and snapshots fields once", async () => {
    const { context, api, posts, chat, errors } = loadFunctionCalls();
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
        let oneShotNameReads = 0;
        let oneShotIdReads = 0;
        let oneShotArgsReads = 0;
        const oneShotCall = {
            get name() {
                oneShotNameReads++;
                if (oneShotNameReads > 1) throw new Error("second name read boom");
                return "onceOnly";
            },
            get id() {
                oneShotIdReads++;
                if (oneShotIdReads > 1) throw new Error("second id read boom");
                return "fc-once";
            },
            get args() {
                oneShotArgsReads++;
                if (oneShotArgsReads > 1) throw new Error("second args read boom");
                return { k: 2 };
            },
        };
        const batch = [
            null,
            {
                get name() {
                    throw new Error("name getter boom");
                },
                id: "bad-name",
            },
            {
                name: "badIdGetter",
                get id() {
                    throw new Error("id getter boom");
                },
                args: {},
            },
            {
                name: "badArgsGetter",
                id: "bad-args",
                get args() {
                    throw new Error("args getter boom");
                },
            },
            { id: "c-ok", name: "lookup", args: { q: 1 } },
            oneShotCall,
        ];
        Object.defineProperty(batch, 0, {
            enumerable: true,
            configurable: true,
            get() {
                throw new Error("index getter boom");
            },
        });

        const done = context.handleFunctionCallRequest(batch);
        assert.equal(posts.length, 1);
        assert.equal(posts[0].name, "lookup");
        posts[0].resolve({ answer: "ok" });
        await settle();
        assert.equal(posts.length, 2);
        assert.equal(posts[1].name, "onceOnly");
        posts[1].resolve({ answer: "once" });
        await done;

        assert.equal(oneShotNameReads, 1);
        assert.equal(oneShotIdReads, 1);
        assert.equal(oneShotArgsReads, 1);
        assert.deepEqual(plainJson(api.sent), [
            {
                toolResponse: {
                    functionResponses: [
                        { id: "c-ok", name: "lookup", response: { result: { answer: "ok" } } },
                        { id: "fc-once", name: "onceOnly", response: { result: { answer: "once" } } },
                    ],
                },
            },
        ]);
        assert.ok(chat.includes('Function call: lookup({"q":1})'));
        assert.ok(chat.includes('Function call: onceOnly({"k":2})'));
        assert.ok(errors.length >= 4);
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
    assert.deepEqual(unhandled, []);
});

test("AppUI.isHidden(), setHidden(), setDisabled(), setSelectDisabled(), and setText() guard throwing DOM accessors", () => {
    const errors = [];
    const { context, element } = loadApp({
        console: { error: (...args) => errors.push(args.join(" ")), warn() {}, log() {} },
    });
    const { AppUI } = context;

    // 1. Throwing .hidden getter/setter on isHidden() and setHidden().
    const hiddenEl = element("disconnected");
    Object.defineProperty(hiddenEl, "hidden", {
        configurable: true,
        get() {
            throw new Error("hidden getter boom");
        },
        set() {
            throw new Error("hidden setter boom");
        },
    });
    assert.equal(AppUI.isHidden("disconnected"), true);
    assert.doesNotThrow(() => AppUI.setHidden("disconnected", false));

    // 2. Throwing .disabled setter on setDisabled().
    const btnEl = element("connectBtn");
    Object.defineProperty(btnEl, "disabled", {
        configurable: true,
        set() {
            throw new Error("disabled setter boom");
        },
    });
    assert.doesNotThrow(() => AppUI.setDisabled("connectBtn", true));

    // 3. setSelectDisabled() isolates .disabled setter and setAttribute() independently.
    const selectA = element("fcScheduling");
    const attrsA = {};
    Object.defineProperty(selectA, "disabled", {
        configurable: true,
        set() {
            throw new Error("select disabled boom");
        },
    });
    selectA.setAttribute = (name, val) => {
        attrsA[name] = val;
    };
    assert.doesNotThrow(() => AppUI.setSelectDisabled("fcScheduling", true));
    assert.equal(attrsA["aria-disabled"], "true");

    const selectB = element("s2stTargetLanguage");
    selectB.disabled = false;
    selectB.setAttribute = () => {
        throw new Error("setAttribute boom");
    };
    assert.doesNotThrow(() => AppUI.setSelectDisabled("s2stTargetLanguage", true));
    assert.equal(selectB.disabled, true);

    // 4. Throwing .textContent setter on setText().
    const textEl = element("connection-age");
    Object.defineProperty(textEl, "textContent", {
        configurable: true,
        set() {
            throw new Error("textContent setter boom");
        },
    });
    assert.doesNotThrow(() => AppUI.setText("connection-age", "10 s"));
    assert.ok(errors.length >= 5);
});

test("appendTranscript() and newSystemMessage() guard throwing options and prior chat line accessors", () => {
    const errors = [];
    const { context, document, element } = loadApp({
        console: { error: (...args) => errors.push(args.join(" ")), warn() {}, log() {} },
    });
    const textChat = element("text-chat");
    const appended = [];
    textChat.appendChild = (node) => {
        node.isConnected = true;
        appended.push(node);
        textChat.lastElementChild = node;
        return node;
    };

    // 1. appendTranscript() falls back to default fixSpacing=true when options.fixSpacing throws,
    // and replaces a transcript line whose isConnected getter throws.
    const throwingOptions = {
        get fixSpacing() {
            throw new Error("fixSpacing getter boom");
        },
    };
    assert.doesNotThrow(() => context.appendTranscript("output", "Done.", throwingOptions));
    assert.doesNotThrow(() => context.appendTranscript("output", "Next", throwingOptions));
    assert.equal(appended.length, 1);
    assert.equal(appended[0].textContent, "Gemini: Done. Next");

    context.ChatState.transcriptLines.output = {
        get isConnected() {
            throw new Error("isConnected getter boom");
        },
    };
    assert.doesNotThrow(() => context.appendTranscript("output", "Fresh"));
    assert.equal(appended.length, 2);
    assert.equal(appended[1].textContent, "Gemini: Fresh");

    // 2. newSystemMessage() falls back to addMessageToChat() when prior chat line throws
    // on classList.contains(), dataset, or textContent.
    textChat.lastElementChild = {
        classList: {
            contains() {
                throw new Error("contains boom");
            },
        },
    };
    const afterContainsThrow = context.newSystemMessage("Reconnected.");
    assert.equal(afterContainsThrow.textContent, "Reconnected.");
    assert.equal(appended.length, 3);

    textChat.lastElementChild = {
        classList: { contains: () => true },
        get dataset() {
            throw new Error("dataset getter boom");
        },
    };
    const afterDatasetThrow = context.newSystemMessage("Reconnected.");
    assert.equal(afterDatasetThrow.textContent, "Reconnected.");
    assert.equal(appended.length, 4);

    textChat.lastElementChild = {
        classList: { contains: () => true },
        dataset: { message: "Reconnected.", count: "1" },
        set textContent(_) {
            throw new Error("prior textContent boom");
        },
    };
    const afterTextThrow = context.newSystemMessage("Reconnected.");
    assert.equal(afterTextThrow.textContent, "Reconnected.");
    assert.equal(appended.length, 5);

    // 3. Throwing dataset getter on the newly created system line still returns the line.
    const origCreate = document.createElement;
    document.createElement = (tag) => {
        const el = origCreate(tag);
        Object.defineProperty(el, "dataset", {
            configurable: true,
            get() {
                throw new Error("new line dataset boom");
            },
        });
        return el;
    };
    const newLine = context.newSystemMessage("Metadata throw.");
    assert.equal(newLine.textContent, "Metadata throw.");
    assert.equal(appended.length, 6);
    assert.ok(errors.length >= 6);
});

test("handleReceiveResponse() RESUMPTION isolates throwing #resumption and #handle setters", () => {
    const errors = [];
    const { context, element } = loadSession({
        console: { error: (...args) => errors.push(args.join(" ")), warn() {}, log() {} },
    });

    // 1. Throwing #resumption.checked setter still records the trimmed handle in #handle.
    const resumptionEl = element("resumption");
    Object.defineProperty(resumptionEl, "checked", {
        configurable: true,
        get() {
            return false;
        },
        set() {
            throw new Error("resumption checked setter boom");
        },
    });
    element("handle").value = "";
    assert.doesNotThrow(() => context.handleReceiveResponse({ type: "RESUMPTION", data: "  handle-123  " }));
    assert.equal(element("handle").value, "handle-123");

    // 2. Throwing #handle.value setter still checks #resumption and does not escape.
    Object.defineProperty(resumptionEl, "checked", {
        configurable: true,
        writable: true,
        value: false,
    });
    const handleEl = element("handle");
    Object.defineProperty(handleEl, "value", {
        configurable: true,
        get() {
            return "handle-123";
        },
        set() {
            throw new Error("handle value setter boom");
        },
    });
    assert.doesNotThrow(() => context.handleReceiveResponse({ type: "RESUMPTION", data: "handle-456" }));
    assert.equal(resumptionEl.checked, true);
    assert.ok(errors.length >= 2);
});

test("setMediaButtonsEnabled() isolates throwing button querySelector and disabled setters", () => {
    const errors = [];
    const { context, element } = loadApp({
        console: { error: (...args) => errors.push(args.join(" ")), warn() {}, log() {} },
        getAvatarVideoElement: () => ({ play: () => Promise.resolve() }),
        GeminiLiveAPI: class {
            constructor() {
                this.disableDetection = true;
                return new Proxy(this, {
                    get(target, name) {
                        return name in target ? target[name] : () => {};
                    },
                });
            }
        },
    });
    const cameraIconBtn = { disabled: true };
    const screenIconBtn = { disabled: true };
    const micOffBtn = element("micOffBtn");
    micOffBtn.querySelector = () => {
        throw new Error("mic querySelector boom");
    };
    const cameraOffBtn = element("cameraOffBtn");
    cameraOffBtn.querySelector = () => cameraIconBtn;
    const screenBtn = element("screenBtn");
    screenBtn.querySelector = () => screenIconBtn;

    // 1. Direct call continues toggling later buttons when #micOffBtn.querySelector throws.
    assert.doesNotThrow(() => context.setMediaButtonsEnabled(true));
    assert.equal(cameraIconBtn.disabled, false);
    assert.equal(screenIconBtn.disabled, false);

    // 2. Throwing .disabled setter on #cameraOffBtn still toggles #screenBtn and lets
    // connectBtnClick()'s onConnectionStarted finish updating turnBtnWrap and status.
    micOffBtn.querySelector = () => ({
        set disabled(_) {
            throw new Error("mic disabled setter boom");
        },
    });
    cameraOffBtn.querySelector = () => ({
        set disabled(_) {
            throw new Error("camera disabled setter boom");
        },
    });
    screenIconBtn.disabled = true;
    context.AppState.liveAudioOutputManager.resume = () => {};
    context.connectBtnClick();
    assert.doesNotThrow(() => context.AppState.geminiLiveApi.onConnectionStarted());
    assert.equal(screenIconBtn.disabled, false);
    assert.equal(element("turnBtnWrap").hidden, false);
    assert.equal(element("connected").hidden, false);
    assert.ok(errors.length >= 3);
});

test("endSession() clears #handle and latestResumptionHandle even when posting to chat throws", () => {
    const errors = [];
    const { context, element } = loadSession({
        console: { error: (...args) => errors.push(args.join(" ")), warn() {}, log() {} },
    });
    const textChat = element("text-chat");
    textChat.appendChild = () => {
        throw new Error("chat append boom");
    };
    const handleInput = element("handle");
    handleInput.value = "stale-handle";
    context.AppState.geminiLiveApi.latestResumptionHandle = "fresh-handle-999";

    assert.doesNotThrow(() => context.endSession());
    assert.equal(handleInput.value, "");
    assert.equal(context.AppState.geminiLiveApi.latestResumptionHandle, "");
    assert.ok(errors.some((e) => e.includes("Failed to append chat message") && e.includes("chat append boom")));
});

test("onTransportFallback(), onReconnectNeeded(), and GO_AWAY resume continue when chat writes throw", async () => {
    const errors = [];
    const { context, element } = loadSession({
        console: { error: (...args) => errors.push(args.join(" ")), warn() {}, log() {} },
    });
    const textChat = element("text-chat");
    textChat.appendChild = () => {
        throw new Error("chat append boom");
    };

    const api = context.AppState.geminiLiveApi;
    let initMediaSourceCalls = 0;
    let videoFramesStarted = 0;
    let screenFramesStarted = 0;
    context.AppState.liveVideoOutputManager.initMediaSource = () => {
        initMediaSourceCalls++;
    };
    context.AppState.liveVideoManager.startSendingFrames = () => {
        videoFramesStarted++;
    };
    context.AppState.liveScreenManager.startSendingFrames = () => {
        screenFramesStarted++;
    };

    // 1. onTransportFallback() still starts WebSocket frame capture when chat throws.
    assert.doesNotThrow(() => api.onTransportFallback());
    assert.equal(initMediaSourceCalls, 1);
    assert.equal(videoFramesStarted, 1);
    assert.equal(screenFramesStarted, 1);
    assert.ok(errors.some((e) => e.includes("Failed to append chat message") && e.includes("chat append boom")));

    // 2. onReconnectNeeded() still calls api.resume() when chat throws.
    errors.length = 0;
    let resumeCalls = 0;
    api.resume = () => {
        resumeCalls++;
        return Promise.resolve();
    };
    assert.doesNotThrow(() => api.onReconnectNeeded());
    await Promise.resolve();
    assert.equal(resumeCalls, 1);
    assert.ok(errors.some((e) => e.includes("Failed to append chat message") && e.includes("chat append boom")));

    // 3. GO_AWAY ("resume") still calls api.resume() when chat throws.
    errors.length = 0;
    api.goAwayAction = () => "resume";
    assert.doesNotThrow(() => context.handleReceiveResponse({ type: "GO_AWAY", data: "5s" }));
    await Promise.resolve();
    assert.equal(resumeCalls, 2);
    assert.ok(errors.some((e) => e.includes("Failed to append chat message") && e.includes("chat append boom")));
});

test("addBrandedVoice() tolerates a throwing voice-dropdown value setter and still runs selectBrandedVoice()", () => {
    const { context, element } = loadApp();
    const dropdown = element("voice-dropdown");
    let currentValue = "custom-1";
    Object.defineProperty(dropdown, "value", {
        configurable: true,
        get() {
            return currentValue;
        },
        set() {
            throw new Error("dropdown value setter boom");
        },
    });
    context.AppState.customVoiceBase64 = "OLD";

    assert.doesNotThrow(() => context.addBrandedVoice("HostileSetter", "QUJD"));
    assert.equal(context.BrandedVoices.get("custom-1"), "QUJD");
    assert.equal(context.AppState.customVoiceBase64, "QUJD");

    // If the dropdown stays on another voice when setting .value fails, selectBrandedVoice()
    // still reconciles AppState.customVoiceBase64 to the dropdown's actual value.
    currentValue = "";
    assert.doesNotThrow(() => context.addBrandedVoice("HostileSetter2", "RVFG"));
    assert.equal(context.BrandedVoices.get("custom-2"), "RVFG");
    assert.equal(context.AppState.customVoiceBase64, "");
});

test("handleRecordClick() recorder.ondataavailable ignores throwing event.data and chunk.size getters", async () => {
    const seenBuffers = [];
    const OfflineAudioContext = class extends fakeOfflineAudioContext(12) {
        decodeAudioData(buffer) {
            seenBuffers.push(Buffer.from(buffer).toString("utf8"));
            return super.decodeAudioData(buffer);
        }
    };
    const devices = fakeRecordingDevices({ deferStop: true });
    const { context, element } = loadApp({
        ...devices.globals,
        OfflineAudioContext,
        FileReader: FakeFileReader,
        Blob,
    });
    const addedVoices = [];
    element("voice-dropdown").appendChild = (option) => addedVoices.push(option.textContent);
    context.openModal();
    element("newVoiceName").value = "GuardChunkVoice";

    const start = context.handleRecordClick();
    devices.prompts[0].grant();
    await start;

    const recorder = devices.recorders[0];
    assert.doesNotThrow(() =>
        recorder.ondataavailable({
            get data() {
                throw new Error("event data getter boom");
            },
        })
    );
    assert.doesNotThrow(() =>
        recorder.ondataavailable({
            data: {
                get size() {
                    throw new Error("chunk size getter boom");
                },
            },
        })
    );
    assert.doesNotThrow(() => recorder.ondataavailable({ data: { size: Number.NaN } }));
    assert.doesNotThrow(() => recorder.ondataavailable({ data: { size: Number.POSITIVE_INFINITY } }));
    assert.doesNotThrow(() => recorder.ondataavailable({ data: new Blob(["ok-chunk"]) }));

    context.AppState.recordingStartTime -= 11000;
    await context.handleRecordClick();
    await assert.doesNotReject(() => recorder.onstop());
    assert.deepEqual(seenBuffers, ["ok-chunk"]);
    assert.deepEqual(addedVoices, ["GuardChunkVoice"]);
});

test("toggleAvatarMode() tolerates throwing classList getters and add/remove methods", async () => {
    const windowListeners = {};
    const { context, document, element } = loadApp({
        window: {
            location: { protocol: "http:", host: "localhost:8080" },
            isSecureContext: true,
            addEventListener(type, fn) {
                (windowListeners[type] ||= []).push(fn);
            },
        },
        navigator: {},
        requestAnimationFrame: (fn) => fn(),
        localStorage: fakeStorage(
            new Map([["liveapi-demo-settings", JSON.stringify({ enableAvatarMode: false, liveApiModel: "model-b" })]])
        ),
    });
    const container = element("video-preview-container");
    const checkbox = element("enableAvatarMode");
    const modelSelect = element("liveApiModel");
    modelSelect.options = [{ value: "model-a" }, { value: "model-b" }];
    document.querySelector = (selector) => (selector === "#enableAvatarMode" ? checkbox : null);

    // 1. Throwing classList.add/remove does not escape direct toggleAvatarMode() or checkbox change.
    container.classList = {
        add() {
            throw new Error("classList add boom");
        },
        remove() {
            throw new Error("classList remove boom");
        },
    };
    context.initDOMEventListeners();
    checkbox.checked = true;
    assert.doesNotThrow(() => context.toggleAvatarMode());
    checkbox.checked = false;
    assert.doesNotThrow(() => checkbox.listeners.change[0]());

    // 2. Throwing videoContainer.classList getter does not abort restoreSettings() or window load.
    Object.defineProperty(container, "classList", {
        configurable: true,
        get() {
            throw new Error("classList getter boom");
        },
    });
    await assert.doesNotReject(() => context.restoreSettings());
    assert.equal(modelSelect.value, "model-b");
    assert.doesNotThrow(() => windowListeners.load[0]());
});

test("#transportMode change listener tolerates a throwing .value getter via AppUI.getValue()", () => {
    const { context, element } = loadApp();
    const transportSelect = element("transportMode");
    context.initDOMEventListeners();

    context.AppState.preferredTransport = "webrtc";
    Object.defineProperty(transportSelect, "value", {
        configurable: true,
        get() {
            throw new Error("transport value getter boom");
        },
    });
    assert.doesNotThrow(() => transportSelect.listeners.change[0]());
    assert.equal(context.AppState.preferredTransport, "");

    Object.defineProperty(transportSelect, "value", {
        configurable: true,
        value: "websocket",
    });
    assert.doesNotThrow(() => transportSelect.listeners.change[0]());
    assert.equal(context.AppState.preferredTransport, "websocket");
});

test("setMetricsOpen() and initMetricsDisclosure() tolerate throwing DOM and event accessors", () => {
    const { context, element } = loadApp();
    const icon = element("metrics-icon");
    const panel = element("metrics-panel");
    const container = {
        listeners: {},
        addEventListener(type, fn) {
            (this.listeners[type] ||= []).push(fn);
        },
        contains() {
            throw new Error("contains boom");
        },
    };
    const attrs = new Map();
    icon.setAttribute = (name, val) => attrs.set(name, val);
    icon.parentElement = container;

    // 1. Throwing panel.classList getter/methods still updates icon aria-expanded in setMetricsOpen().
    panel.classList = {
        add() {
            throw new Error("classList add boom");
        },
        remove() {
            throw new Error("classList remove boom");
        },
        contains() {
            throw new Error("classList contains boom");
        },
    };
    assert.doesNotThrow(() => context.setMetricsOpen(true));
    assert.equal(attrs.get("aria-expanded"), "true");
    assert.doesNotThrow(() => context.setMetricsOpen(false));
    assert.equal(attrs.get("aria-expanded"), "false");

    Object.defineProperty(panel, "classList", {
        configurable: true,
        get() {
            throw new Error("classList getter boom");
        },
    });
    assert.doesNotThrow(() => context.setMetricsOpen(true));
    assert.equal(attrs.get("aria-expanded"), "true");

    // 2. Throwing icon.setAttribute is isolated too.
    icon.setAttribute = () => {
        throw new Error("setAttribute boom");
    };
    assert.doesNotThrow(() => context.setMetricsOpen(false));

    // 3. initMetricsDisclosure() guards panel.classList, icon.focus(), and hostile events.
    let isOpen = true;
    const removed = [];
    Object.defineProperty(panel, "classList", {
        configurable: true,
        value: {
            add(cls) {
                if (cls === "open") isOpen = true;
            },
            remove(cls) {
                if (cls === "open") {
                    isOpen = false;
                    removed.push(cls);
                }
            },
            contains(cls) {
                return cls === "open" && isOpen;
            },
        },
    });
    icon.focus = () => {
        throw new Error("focus boom");
    };
    context.initMetricsDisclosure();

    // Escape closes the panel even if icon.focus() throws.
    assert.doesNotThrow(() => container.listeners.keydown[0]({ key: "Escape", preventDefault() {} }));
    assert.equal(isOpen, false);
    assert.deepEqual(removed, ["open"]);

    // Hostile event getters on icon keydown, container keydown, and focusout do not throw.
    const hostileEvent = {
        get key() {
            throw new Error("key getter boom");
        },
        get relatedTarget() {
            throw new Error("relatedTarget getter boom");
        },
    };
    assert.doesNotThrow(() => icon.listeners.keydown[0](hostileEvent));
    assert.doesNotThrow(() => container.listeners.keydown[0](hostileEvent));
    assert.doesNotThrow(() => container.listeners.focusout[0](hostileEvent));

    // Throwing panel.classList during click toggle does not escape.
    Object.defineProperty(panel, "classList", {
        configurable: true,
        get() {
            throw new Error("panel classList boom");
        },
    });
    assert.doesNotThrow(() => icon.listeners.click[0]());

    // 4. Throwing icon.parentElement getter does not abort initMetricsDisclosure().
    const { context: ctx2, element: el2 } = loadApp();
    Object.defineProperty(el2("metrics-icon"), "parentElement", {
        configurable: true,
        get() {
            throw new Error("parentElement boom");
        },
    });
    assert.doesNotThrow(() => ctx2.initMetricsDisclosure());
});

test("isMicOn() and isCameraOn() return false when button .hidden getters throw", () => {
    const { context, element } = loadSession();
    const micBtn = element("micBtn");
    const cameraBtn = element("cameraBtn");

    Object.defineProperty(micBtn, "hidden", {
        configurable: true,
        get() {
            throw new Error("micBtn hidden boom");
        },
    });
    Object.defineProperty(cameraBtn, "hidden", {
        configurable: true,
        get() {
            throw new Error("cameraBtn hidden boom");
        },
    });

    assert.equal(context.isMicOn(), false);
    assert.equal(context.isCameraOn(), false);

    // Fallback teardown/restart paths calling isMicOn()/isCameraOn() do not abort.
    assert.doesNotThrow(() => context.AppState.geminiLiveApi.onTransportFallback());
});

test("addElementListener() isolates throwing addEventListener getters/calls so initDOMEventListeners() wires later controls", () => {
    const warnings = [];
    const { context, element, document } = loadApp({
        console: {
            log() {},
            warn: (...args) => warnings.push(args.map(String).join(" ")),
            error() {},
        },
    });

    const brokenCamera = fakeElement("cameraSource");
    brokenCamera.addEventListener = () => {
        throw new Error("camera addEventListener boom");
    };
    const throwingGetterMic = fakeElement("audioSource");
    Object.defineProperty(throwingGetterMic, "addEventListener", {
        configurable: true,
        get() {
            throw new Error("audio addEventListener getter boom");
        },
    });
    const connectBtn = fakeElement("connectBtn");
    document.querySelector = (selector) => {
        if (selector === "#cameraSource") return brokenCamera;
        if (selector === "#audioSource") return throwingGetterMic;
        if (selector === "#connectBtn") return connectBtn;
        return null;
    };

    const audioInput = element("audioFileInput");
    audioInput.addEventListener = () => {
        throw new Error("audioFileInput addEventListener boom");
    };

    const icon = element("metrics-icon");
    element("metrics-panel");
    const container = fakeElement("metrics-container");
    container.contains = () => false;
    icon.parentElement = container;

    assert.doesNotThrow(() => context.initDOMEventListeners());
    assert.equal((connectBtn.listeners.click || []).length, 1);
    assert.equal((element("fcFileInput").listeners.change || []).length, 1);
    assert.equal((element("brandedVoiceModal").listeners.click || []).length, 1);
    assert.equal((element("transportMode").listeners.change || []).length, 1);
    assert.equal((element("text-message").listeners.keydown || []).length, 1);
    assert.equal((icon.listeners.click || []).length, 1);
    assert.ok(warnings.filter((w) => w.includes("Could not register")).length >= 3);
});

test("setMaterialSelect() and refreshDeviceLists() isolate throwing replaceChildren/appendChild/createElement/rAF so #audioSource still populates", async () => {
    const errors = [];
    const { context, element, document } = loadApp({
        navigator: {
            mediaDevices: {
                enumerateDevices: async () => [
                    { kind: "videoinput", deviceId: "cam-1", label: "Front Cam" },
                    { kind: "audioinput", deviceId: "mic-1", label: "USB Mic" },
                ],
            },
        },
        console: {
            log() {},
            warn() {},
            error: (...args) => errors.push(args.map(String).join(" ")),
        },
    });

    const camSelect = element("cameraSource");
    camSelect.replaceChildren = () => {
        throw new Error("camera replaceChildren boom");
    };
    camSelect.appendChild = () => {
        throw new Error("camera appendChild boom");
    };

    const micSelect = element("audioSource");
    const micOptions = [];
    micSelect.appendChild = (opt) => micOptions.push(opt.value);

    await assert.doesNotReject(() => context.refreshDeviceLists());
    assert.deepEqual(micOptions, ["mic-1"]);
    assert.equal(micSelect.value, "mic-1");
    assert.ok(errors.some((e) => e.includes("Failed to clear select options")));
    assert.ok(errors.some((e) => e.includes("Failed to populate select options")));

    // Direct setMaterialSelect() also survives throwing option getters, createElement, and requestAnimationFrame.
    const throwingOption = {};
    Object.defineProperty(throwingOption, "id", {
        get() {
            throw new Error("option id boom");
        },
    });
    const origCreateElement = document.createElement;
    document.createElement = () => {
        throw new Error("createElement boom");
    };
    assert.doesNotThrow(() =>
        context.setMaterialSelect([throwingOption, { id: "mic-2", name: "Studio Mic" }], micSelect)
    );
    assert.equal(micSelect.value, "mic-2");
    document.createElement = origCreateElement;

    const rafApp = loadApp({
        requestAnimationFrame: () => {
            throw new Error("rAF boom");
        },
        console: {
            log() {},
            warn() {},
            error: (...args) => errors.push(args.map(String).join(" ")),
        },
    });
    const rafSelect = rafApp.element("audioSource");
    assert.doesNotThrow(() =>
        rafApp.context.setMaterialSelect([{ id: "mic-3", name: "Headset" }], rafSelect)
    );
    assert.equal(rafSelect.value, "mic-3");
    assert.ok(errors.some((e) => e.includes("Failed to schedule select value sync")));
});

test("addMessageToChat() and appendTranscript() isolate throwing scrollHeight/scrollTop/clientHeight accessors", () => {
    const errors = [];
    const { context, element } = loadApp({
        console: {
            log() {},
            warn() {},
            error: (...args) => errors.push(args.map(String).join(" ")),
        },
    });
    const textChat = element("text-chat");
    const lines = [];
    textChat.appendChild = (node) => {
        node.isConnected = true;
        lines.push(node);
    };

    // 1. Throwing scrollHeight getter does not prevent appending chat or transcript lines.
    let throwScrollRead = true;
    let throwScrollWrite = false;
    Object.defineProperty(textChat, "scrollHeight", {
        configurable: true,
        get() {
            if (throwScrollRead) throw new Error("scrollHeight boom");
            return 100;
        },
    });
    Object.defineProperty(textChat, "clientHeight", {
        configurable: true,
        get() {
            if (throwScrollRead) throw new Error("clientHeight boom");
            return 100;
        },
    });
    Object.defineProperty(textChat, "scrollTop", {
        configurable: true,
        get() {
            if (throwScrollRead) throw new Error("scrollTop get boom");
            return 0;
        },
        set() {
            if (throwScrollWrite) throw new Error("scrollTop set boom");
        },
    });

    const line1 = context.addMessageToChat("hello", "system");
    assert.ok(line1);
    assert.equal(lines.length, 1);
    assert.equal(lines[0].textContent, "hello");

    assert.doesNotThrow(() => context.appendTranscript("output", "Hi there."));
    assert.equal(lines.length, 2);
    assert.equal(lines[1].textContent, "Gemini: Hi there.");

    // 2. Throwing scrollTop setter after append still returns the line and updates transcript text.
    throwScrollRead = false;
    throwScrollWrite = true;
    const line2 = context.addMessageToChat("second", "user");
    assert.ok(line2);
    assert.equal(lines.length, 3);
    assert.equal(lines[2].textContent, "second");

    assert.doesNotThrow(() => context.appendTranscript("output", "More."));
    assert.equal(lines[1].textContent, "Gemini: Hi there. More.");
    assert.ok(errors.some((e) => e.includes("Failed to read chat scroll position")));
    assert.ok(errors.some((e) => e.includes("Failed to scroll chat to bottom")));

    // 3. addMessageToChat() catches appendChild() errors, logs them, and returns null.
    errors.length = 0;
    textChat.appendChild = () => {
        throw new Error("appendChild boom");
    };
    assert.equal(context.addMessageToChat("fail", "error"), null);
    assert.ok(errors.some((e) => e.includes("Failed to append chat message") && e.includes("appendChild boom")));
});

test("handleReceiveResponse() SETUP COMPLETE updates #server-session-id and starts connection timer when chat writes throw", () => {
    const errors = [];
    const clock = { now: 1000 };
    const intervals = new Map();
    let nextId = 1;
    const { context, element } = loadApp({
        performance: { now: () => clock.now },
        setInterval: (fn) => {
            const id = nextId++;
            intervals.set(id, fn);
            return id;
        },
        clearInterval: (id) => intervals.delete(id),
        console: {
            log() {},
            warn() {},
            error: (...args) => errors.push(args.map(String).join(" ")),
        },
    });
    element("text-chat").appendChild = () => {
        throw new Error("chat append boom");
    };

    assert.doesNotThrow(() =>
        context.handleReceiveResponse({ type: "SETUP COMPLETE", sessionId: "  sess-99  " })
    );
    assert.equal(element("server-session-id").textContent, "sess-99");
    assert.equal(element("connection-age").textContent, "0:00");
    assert.equal(intervals.size, 1);

    clock.now = 65000;
    for (const run of intervals.values()) run();
    assert.equal(element("connection-age").textContent, "1:04");
    assert.ok(errors.some((e) => e.includes("Failed to append chat message") && e.includes("chat append boom")));
});

test("handleFunctionCallRequest() executes calls and resolves cleanly on replaced connections when chat writes throw", async () => {
    const { context, api, posts, errors, element } = loadFunctionCalls();
    element("text-chat").appendChild = () => {
        throw new Error("chat append boom");
    };

    // 1. Throwing chat write does not abort function-call registration, simulation, or toolResponse.
    const done = context.handleFunctionCallRequest([
        { id: "c1", name: "lookup", args: { q: 1 } },
        { id: "c2", name: "save", args: { x: 2 } },
    ]);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].name, "lookup");
    posts[0].resolve({ value: "ok-1" });
    await settle();
    assert.equal(posts.length, 2);
    assert.equal(posts[1].name, "save");
    posts[1].resolve({ value: "ok-2" });
    await assert.doesNotReject(() => done);

    assert.deepEqual(JSON.parse(JSON.stringify(api.sent)), [
        {
            toolResponse: {
                functionResponses: [
                    { id: "c1", name: "lookup", response: { result: { value: "ok-1" } } },
                    { id: "c2", name: "save", response: { result: { value: "ok-2" } } },
                ],
            },
        },
    ]);
    assert.ok(errors.some((e) => e.includes("Failed to append chat message") && e.includes("chat append boom")));

    // 2. Throwing chat write on a replaced connection still resolves cleanly without rejecting.
    errors.length = 0;
    element("disconnected").hidden = true;
    const replaced = context.handleFunctionCallRequest([{ id: "c3", name: "slow", args: {} }]);
    assert.equal(posts.length, 3);
    api.webSocket = {};
    posts[2].resolve({ value: "late" });
    await assert.doesNotReject(() => replaced);
    assert.equal(api.sent.length, 1, "replaced connection must not send stale toolResponse");
    assert.ok(errors.some((e) => e.includes("Failed to append chat message") && e.includes("chat append boom")));
});

test("simulateFunctionResponse() returns { error } and delivers toolResponse when error chat write throws", async () => {
    const { context, api, posts, timers, errors, element } = loadFunctionCalls();
    element("text-chat").appendChild = () => {
        throw new Error("chat append boom");
    };

    // 1. Direct call returns { error } instead of rejecting when newErrorMessage() throws.
    const directCall = { controller: new context.AbortController(), cancelled: false };
    const directPromise = context.simulateFunctionResponse(
        { id: "c1", name: "lookup", args: {} },
        api.sessionId,
        api.webSocket,
        directCall
    );
    assert.equal(posts.length, 1);
    posts[0].reject(new Error("backend 500"));
    const directResult = await directPromise;
    assert.deepEqual(JSON.parse(JSON.stringify(directResult)), { error: "backend 500" });
    assert.equal(timers[0].cleared, true);
    assert.ok(errors.some((e) => e.includes("Failed to append chat message") && e.includes("chat append boom")));

    // 2. Through handleFunctionCallRequest(), the BLOCKING tool still receives its error toolResponse.
    const batch = context.handleFunctionCallRequest([{ id: "c2", name: "failCall", args: {} }]);
    assert.equal(posts.length, 2);
    posts[1].reject(new Error("simulator unavailable"));
    await assert.doesNotReject(() => batch);
    assert.deepEqual(JSON.parse(JSON.stringify(api.sent)), [
        {
            toolResponse: {
                functionResponses: [
                    { id: "c2", name: "failCall", response: { error: "simulator unavailable" } },
                ],
            },
        },
    ]);
});

test("initDOMEventListeners() guards throwing clickToOpen(), #audioInterval/#videoInterval, and #enableS2ST callbacks", () => {
    const warnings = [];
    const bySelector = new Map();
    const { context, document, element } = loadApp({
        console: {
            log() {},
            warn: (...args) => warnings.push(args.map(String).join(" ")),
            error() {},
        },
    });
    const audioUploadBtn = fakeElement("audioUploadBtn");
    const fcUploadBtn = fakeElement("fcUploadBtn");
    const audioField = element("audioInterval");
    const videoField = element("videoInterval");
    const s2stToggle = element("enableS2ST");
    const s2stLang = element("s2stTargetLanguage");
    bySelector.set("#audioUploadBtn", audioUploadBtn);
    bySelector.set("#fcUploadBtn", fcUploadBtn);
    bySelector.set("#audioInterval", audioField);
    bySelector.set("#videoInterval", videoField);
    bySelector.set("#enableS2ST", s2stToggle);
    document.querySelector = (selector) => bySelector.get(selector) ?? null;

    context.initDOMEventListeners();

    // 1. clickToOpen() catches throwing input.click() and throwing click getters.
    element("audioFileInput").click = () => {
        throw new Error("picker boom");
    };
    Object.defineProperty(element("fcFileInput"), "click", {
        configurable: true,
        get() {
            throw new Error("click getter boom");
        },
    });
    assert.doesNotThrow(() => audioUploadBtn.listeners.click[0]());
    assert.doesNotThrow(() => fcUploadBtn.listeners.click[0]());
    assert.ok(warnings.some((w) => w.includes("Could not open file picker for #audioFileInput")));
    assert.ok(warnings.some((w) => w.includes("Could not open file picker for #fcFileInput")));

    let opened = 0;
    element("audioFileInput").click = () => {
        opened++;
    };
    audioUploadBtn.listeners.click[0]();
    assert.equal(opened, 1);

    // 2. #audioInterval and #videoInterval listeners catch throwing event.target getters.
    const throwingTargetEvent = {
        get target() {
            throw new Error("target boom");
        },
    };
    assert.doesNotThrow(() => audioField.listeners.change[0](throwingTargetEvent));
    assert.doesNotThrow(() => videoField.listeners.change[0](throwingTargetEvent));
    audioField.value = "99999";
    audioField.listeners.change[0]({ target: audioField });
    assert.equal(audioField.value, "1000");

    // 3. #enableS2ST catches throwing event.target and event.target.checked without flipping state.
    s2stToggle.listeners.change[0]({ target: { checked: true } });
    assert.equal(s2stLang.disabled, false);
    assert.doesNotThrow(() => s2stToggle.listeners.change[0](throwingTargetEvent));
    assert.doesNotThrow(() =>
        s2stToggle.listeners.change[0]({
            target: {
                get checked() {
                    throw new Error("checked boom");
                },
            },
        })
    );
    assert.equal(s2stLang.disabled, false);
    s2stToggle.listeners.change[0]({ target: { checked: false } });
    assert.equal(s2stLang.disabled, true);
});

test("initDOMEventListeners() guards throwing #brandedVoiceModal and #text-message event accessors and preventDefault()", () => {
    const { context, element } = loadApp();
    context.initDOMEventListeners();

    const modal = element("brandedVoiceModal");
    const throwingTargetEvent = {
        get target() {
            throw new Error("target boom");
        },
    };

    // 1. Throwing pointerdown/pointerup/click targets reset backdrop state without closing the modal.
    context.openModal();
    assert.equal(modal.style.display, "flex");
    modal.listeners.pointerdown[0]({ target: modal });
    modal.listeners.pointerup[0]({ target: modal });
    assert.doesNotThrow(() => modal.listeners.click[0](throwingTargetEvent));
    assert.equal(modal.style.display, "flex");
    // Stale press/release flags must be cleared after the throwing click.
    modal.listeners.click[0]({ target: modal });
    assert.equal(modal.style.display, "flex");

    modal.listeners.pointerdown[0]({ target: modal });
    assert.doesNotThrow(() => modal.listeners.pointerdown[0](throwingTargetEvent));
    modal.listeners.pointerup[0]({ target: modal });
    modal.listeners.click[0]({ target: modal });
    assert.equal(modal.style.display, "flex");

    modal.listeners.pointerdown[0]({ target: modal });
    modal.listeners.pointerup[0]({ target: modal });
    assert.doesNotThrow(() => modal.listeners.pointerup[0](throwingTargetEvent));
    modal.listeners.click[0]({ target: modal });
    assert.equal(modal.style.display, "flex");

    // 2. Modal keydown catches throwing key getters and still closes on Escape when preventDefault throws.
    assert.doesNotThrow(() =>
        modal.listeners.keydown[0]({
            get key() {
                throw new Error("key boom");
            },
        })
    );
    assert.equal(modal.style.display, "flex");
    assert.doesNotThrow(() =>
        modal.listeners.keydown[0]({
            key: "Escape",
            preventDefault() {
                throw new Error("preventDefault boom");
            },
        })
    );
    assert.equal(modal.style.display, "none");

    // 3. #text-message keydown catches throwing key/modifier getters and still sends when preventDefault throws.
    const textMessage = element("text-message");
    context.AppState.geminiLiveApi.isSetupComplete = true;
    textMessage.value = "hello";
    for (const badEvent of [
        {
            get key() {
                throw new Error("key boom");
            },
        },
        {
            key: "Enter",
            get shiftKey() {
                throw new Error("shiftKey boom");
            },
        },
        {
            key: "Enter",
            shiftKey: false,
            get isComposing() {
                throw new Error("isComposing boom");
            },
        },
    ]) {
        assert.doesNotThrow(() => textMessage.listeners.keydown[0](badEvent));
    }
    assert.equal(context.AppState.geminiLiveApi.sent.length, 0);

    assert.doesNotThrow(() =>
        textMessage.listeners.keydown[0]({
            key: "Enter",
            shiftKey: false,
            isComposing: false,
            preventDefault() {
                throw new Error("preventDefault boom");
            },
        })
    );
    assert.deepEqual(context.AppState.geminiLiveApi.sent, [["text", "hello"]]);
});

test("downloadBlob() guards throwing document.createElement(), document.body, parentNode, and URL.revokeObjectURL getters without leaking URLs", () => {
    const warnings = [];
    const urls = { created: [], revoked: [] };
    const { context, document } = loadApp({
        console: {
            log() {},
            warn: (...args) => warnings.push(args.map(String).join(" ")),
            error() {},
        },
        URL: {
            createObjectURL(blob) {
                urls.created.push(blob);
                return `blob:${urls.created.length}`;
            },
            revokeObjectURL(url) {
                urls.revoked.push(url);
            },
        },
    });

    // 1. Throwing document.createElement() and throwing a.click getter return before creating a blob URL.
    document.createElement = () => {
        throw new Error("createElement boom");
    };
    assert.doesNotThrow(() => context.downloadBlob("blob-create-err", "a.mp4"));
    assert.equal(urls.created.length, 0);

    document.createElement = () => ({
        get click() {
            throw new Error("click getter boom");
        },
    });
    assert.doesNotThrow(() => context.downloadBlob("blob-click-getter-err", "a.mp4"));
    assert.equal(urls.created.length, 0);
    assert.ok(warnings.filter((w) => w.includes("Could not create download link")).length >= 2);

    // 2. Throwing document.body getter still clicks the detached anchor and revokes the blob URL.
    let detachedClicks = 0;
    document.createElement = () => {
        const a = fakeElement("");
        a.click = () => {
            detachedClicks++;
        };
        return a;
    };
    Object.defineProperty(document, "body", {
        configurable: true,
        get() {
            throw new Error("body getter boom");
        },
    });
    assert.doesNotThrow(() => context.downloadBlob("blob-body-err", "b.mp4"));
    assert.equal(detachedClicks, 1);
    assert.deepEqual(urls.revoked, ["blob:1"]);

    // 3. Throwing a.parentNode getter in finally still revokes the blob URL.
    const bodyChildren = [];
    Object.defineProperty(document, "body", {
        configurable: true,
        writable: true,
        value: {
            appendChild(node) {
                bodyChildren.push(node);
                return node;
            },
            removeChild(node) {
                const idx = bodyChildren.indexOf(node);
                if (idx !== -1) bodyChildren.splice(idx, 1);
                return node;
            },
        },
    });
    document.createElement = () => {
        const a = fakeElement("");
        a.click = () => {};
        Object.defineProperty(a, "parentNode", {
            configurable: true,
            get() {
                throw new Error("parentNode getter boom");
            },
        });
        return a;
    };
    assert.doesNotThrow(() => context.downloadBlob("blob-parent-err", "c.mp4"));
    assert.deepEqual(urls.revoked, ["blob:1", "blob:2"]);

    // 4. Throwing URL.revokeObjectURL getter still detaches the anchor without throwing.
    document.createElement = () => {
        const a = fakeElement("");
        a.click = () => {};
        a.parentNode = document.body;
        return a;
    };
    bodyChildren.length = 0;
    context.URL = {
        createObjectURL(blob) {
            urls.created.push(blob);
            return `blob:${urls.created.length}`;
        },
        get revokeObjectURL() {
            throw new Error("revoke getter boom");
        },
    };
    assert.doesNotThrow(() => context.downloadBlob("blob-revoke-getter-err", "d.mp4"));
    assert.equal(bodyChildren.length, 0);
});

test("connectBtnClick() and syncTransportForEnvironment() normalize transportMode and prod environment whitespace/case", () => {
    const mseInits = [];
    const setTransports = [];
    const { context, element } = loadApp({
        getAvatarVideoElement: () => null,
        GeminiLiveAPI: class extends FakeGeminiLiveAPI {
            constructor(...args) {
                super(...args);
                return new Proxy(this, {
                    get: (target, name) => {
                        if (name === "setTransportMode") {
                            return (mode) => {
                                target.transportMode =
                                    typeof mode === "string" && mode.trim().toLowerCase() === "websocket"
                                        ? "websocket"
                                        : "webrtc";
                                setTransports.push(target.transportMode);
                            };
                        }
                        if (name === "connect") return () => {};
                        return name in target ? target[name] : () => {};
                    },
                });
            }
        },
    });
    context.AppState.liveAudioOutputManager.resume = () => {};
    context.AppState.liveVideoOutputManager.initMediaSource = () => mseInits.push(1);

    // 1. Padded/uppercase " WEBSOCKET " initializes MSE and displays "WebSocket" / "n/a".
    element("envApiHost").value = "prod-us-rep";
    element("transportMode").value = " WEBSOCKET ";
    context.connectBtnClick();
    assert.equal(context.AppState.geminiLiveApi.transportMode, "websocket");
    assert.equal(element("active-transport").textContent, "WebSocket");
    assert.equal(element("webrtc-state").textContent, "n/a");
    assert.equal(mseInits.length, 1);

    // 2. Empty "" normalizes to WebRTC and displays "WebRTC" / "negotiating" without calling initMediaSource().
    element("transportMode").value = "";
    context.connectBtnClick();
    assert.equal(context.AppState.geminiLiveApi.transportMode, "webrtc");
    assert.equal(element("active-transport").textContent, "WebRTC");
    assert.equal(element("webrtc-state").textContent, "negotiating");
    assert.equal(mseInits.length, 1);

    // 3. Padded/uppercase "WEBRTC" in " PROD " is coerced to WebSocket and initializes MSE.
    element("envApiHost").value = " PROD ";
    element("transportMode").value = " WEBRTC ";
    context.connectBtnClick();
    assert.equal(context.AppState.geminiLiveApi.transportMode, "websocket");
    assert.equal(element("transportMode").value, "websocket");
    assert.equal(element("active-transport").textContent, "WebSocket");
    assert.equal(element("webrtc-state").textContent, "n/a");
    assert.equal(mseInits.length, 2);

    // 4. handleEnvironmentChange() coerces padded/uppercase transport to websocket on " PROD ".
    element("transportMode").value = " WEBRTC ";
    context.AppState.preferredTransport = null;
    context.handleEnvironmentChange();
    assert.equal(element("transportMode").value, "websocket");
    assert.deepEqual(setTransports, ["websocket", "webrtc", "websocket"]);
});

test("openModal() cancels active or pending voice recordings before resetting modal state", async () => {
    const devices = fakeRecordingDevices();
    const { context, element } = loadApp(devices.globals);

    // 1. Pending getUserMedia prompt is invalidated when openModal() is called again.
    context.openModal();
    element("newVoiceName").value = "Take 1";
    const pending = context.handleRecordClick();
    assert.equal(devices.prompts.length, 1);

    context.openModal();
    devices.prompts[0].grant();
    await pending;
    assert.equal(context.AppState.isRecording, false);
    assert.equal(context.AppState.mediaRecorder, null);
    assert.equal(devices.prompts[0].track.stopped, true);

    // 2. Active MediaRecorder is cancelled and its stream tracks stopped when openModal() is called directly.
    element("newVoiceName").value = "Take 2";
    const started = context.handleRecordClick();
    devices.prompts[1].grant();
    await started;
    assert.equal(context.AppState.isRecording, true);
    assert.equal(devices.recorders.length, 1);
    const attemptBefore = context.AppState.recordingAttempt;

    context.openModal();
    await flush();
    assert.ok(context.AppState.recordingAttempt > attemptBefore);
    assert.equal(context.AppState.isRecording, false);
    assert.equal(context.AppState.mediaRecorder, null);
    assert.equal(context.AppState.cancelRecording, null);
    assert.equal(devices.prompts[1].track.stopped, true);
});

test("setModalOpen(true) does not leave background permanently inert when modal.style.display fails to open", () => {
    const errors = [];
    const { context, element, document } = loadApp({
        console: { error: (...args) => errors.push(args.join(" ")), warn() {}, log() {} },
    });
    const modal = element("brandedVoiceModal");
    const opener = element("createVoiceBtn");
    element("appHeader").inert = false;
    element("appContainer").inert = false;
    document.activeElement = opener;

    // 1. Throwing modal.style.display setter on open leaves background non-inert and modalOpener unset.
    Object.defineProperty(modal.style, "display", {
        configurable: true,
        get() {
            return "none";
        },
        set() {
            throw new Error("read-only display");
        },
    });
    assert.doesNotThrow(() => context.openModal());
    assert.equal(element("appHeader").inert, false);
    assert.equal(element("appContainer").inert, false);
    assert.equal(context.AppState.modalOpener, null);
    assert.doesNotThrow(() => context.closeModal());
    assert.equal(element("appHeader").inert, false);
    assert.equal(element("appContainer").inert, false);
    assert.ok(errors.some((e) => e.includes("read-only display")));

    // 2. Silently ignored display setter (stays "none") also leaves background non-inert.
    Object.defineProperty(modal.style, "display", {
        configurable: true,
        get() {
            return "none";
        },
        set() {},
    });
    assert.doesNotThrow(() => context.openModal());
    assert.equal(element("appHeader").inert, false);
    assert.equal(element("appContainer").inert, false);
    assert.equal(context.AppState.modalOpener, null);
});

test("initApplicationManagers() isolates throwing document and preview-video listener registrations", () => {
    const warnings = [];
    const { context, document } = loadApp({
        console: { error() {}, warn: (...args) => warnings.push(args.map(String).join(" ")), log() {} },
    });

    // 1. Throwing document.addEventListener on one event does not skip later document events or manager callbacks.
    const docTypes = [];
    document.addEventListener = (type, handler, options) => {
        if (type === "pointerdown") throw new Error("pointerdown boom");
        docTypes.push({ type, capture: Boolean(options && options.capture), passive: Boolean(options && options.passive) });
    };
    const webRtcManager = { onAutoplayBlocked: null, onMicrophoneEnded: null };
    context.AppState.geminiLiveApi.webRtcManager = webRtcManager;
    context.AppState.liveVideoOutputManager.onPlaybackError = null;
    context.AppState.liveAudioInputManager.onNewAudioRecordingChunk = null;
    context.AppState.liveVideoManager.onNewFrame = null;
    context.AppState.liveScreenManager.onNewFrame = null;

    assert.doesNotThrow(() => context.initApplicationManagers());
    assert.deepEqual(docTypes, [
        { type: "keydown", capture: true, passive: true },
        { type: "wheel", capture: true, passive: true },
    ]);
    assert.equal(typeof context.AppState.liveVideoOutputManager.onPlaybackError, "function");
    assert.equal(typeof context.AppState.liveAudioInputManager.onNewAudioRecordingChunk, "function");
    assert.equal(typeof context.AppState.liveVideoManager.onNewFrame, "function");
    assert.equal(typeof context.AppState.liveScreenManager.onNewFrame, "function");
    assert.equal(typeof webRtcManager.onMicrophoneEnded, "function");
    assert.ok(warnings.some((w) => w.includes("pointerdown boom")));

    // 2. Throwing previewVideoElement getter does not prevent wiring liveVideoManager, liveScreenManager, or webRtcManager.
    warnings.length = 0;
    Object.defineProperty(context.AppState.liveVideoManager, "previewVideoElement", {
        configurable: true,
        get() {
            throw new Error("previewVideoElement boom");
        },
    });
    context.AppState.liveVideoManager.onNewFrame = null;
    context.AppState.liveScreenManager.onNewFrame = null;
    webRtcManager.onMicrophoneEnded = null;

    assert.doesNotThrow(() => context.initApplicationManagers());
    assert.equal(typeof context.AppState.liveVideoManager.onNewFrame, "function");
    assert.equal(typeof context.AppState.liveScreenManager.onNewFrame, "function");
    assert.equal(typeof webRtcManager.onMicrophoneEnded, "function");
    assert.ok(warnings.some((w) => w.includes("previewVideoElement boom")));

    // 3. Throwing previewVideoElement.addEventListener on loadedmetadata still wires emptied and later manager callbacks.
    warnings.length = 0;
    const videoTypes = [];
    Object.defineProperty(context.AppState.liveVideoManager, "previewVideoElement", {
        configurable: true,
        value: {
            addEventListener(type) {
                if (type === "loadedmetadata") throw new Error("video listener boom");
                videoTypes.push(type);
            },
        },
    });
    context.AppState.liveVideoManager.onNewFrame = null;
    context.AppState.liveScreenManager.onNewFrame = null;
    webRtcManager.onMicrophoneEnded = null;

    assert.doesNotThrow(() => context.initApplicationManagers());
    assert.deepEqual(videoTypes, ["emptied"]);
    assert.equal(typeof context.AppState.liveVideoManager.onNewFrame, "function");
    assert.equal(typeof context.AppState.liveScreenManager.onNewFrame, "function");
    assert.equal(typeof webRtcManager.onMicrophoneEnded, "function");
    assert.ok(warnings.some((w) => w.includes("video listener boom")));
});

test("AppUI.setButtonWithIcon() isolates DOM throws and keeps handleRecordClick() recording after recorder.start()", async () => {
    const errors = [];
    const devices = fakeRecordingDevices();
    const { context, element, document } = loadApp({
        ...devices.globals,
        console: { error: (...args) => errors.push(args.map(String).join(" ")), warn() {}, log() {} },
    });
    const button = element("recordButton");

    // 1. Throwing replaceChildren(), appendChild(), createElement(), setAttribute(), and textContent setter do not escape.
    const origReplaceChildren = button.replaceChildren;
    button.replaceChildren = () => {
        throw new Error("replaceChildren boom");
    };
    assert.doesNotThrow(() => context.AppUI.setButtonWithIcon("recordButton", "mic", "Record"));
    assert.ok(errors.some((e) => e.includes("replaceChildren boom")));

    // 2. Throwing createElement() / span.setAttribute() still appends the button text label.
    errors.length = 0;
    button.replaceChildren = origReplaceChildren;
    const appended = [];
    button.appendChild = (node) => appended.push(node);
    const origCreateElement = document.createElement;
    document.createTextNode = (text) => ({ textContent: text });
    document.createElement = () => {
        throw new Error("createElement boom");
    };
    assert.doesNotThrow(() => context.AppUI.setButtonWithIcon("recordButton", "mic", "Keep label"));
    assert.equal(appended.length, 1);
    assert.equal(appended[0].textContent, " Keep label");
    assert.ok(errors.some((e) => e.includes("createElement boom")));

    errors.length = 0;
    appended.length = 0;
    document.createElement = () => ({
        setAttribute() {
            throw new Error("setAttribute boom");
        },
    });
    assert.doesNotThrow(() => context.AppUI.setButtonWithIcon("recordButton", "stop", "Still labeled"));
    assert.equal(appended.length, 1);
    assert.equal(appended[0].textContent, " Still labeled");
    assert.ok(errors.some((e) => e.includes("setAttribute boom")));

    // 3. Throwing appendChild() and throwing textContent fallback setter are caught cleanly.
    errors.length = 0;
    document.createElement = origCreateElement;
    button.appendChild = () => {
        throw new Error("appendChild boom");
    };
    assert.doesNotThrow(() => context.AppUI.setButtonWithIcon("recordButton", "mic", "Fail append"));
    assert.ok(errors.some((e) => e.includes("appendChild boom")));

    errors.length = 0;
    delete button.appendChild;
    Object.defineProperty(button, "textContent", {
        configurable: true,
        get() {
            return "";
        },
        set() {
            throw new Error("textContent boom");
        },
    });
    assert.doesNotThrow(() => context.AppUI.setButtonWithIcon("recordButton", "mic", "Fail text"));
    assert.ok(errors.some((e) => e.includes("textContent boom")));

    // 4. In handleRecordClick(), a throwing #recordButton.replaceChildren after recorder.start() does not abort recording.
    errors.length = 0;
    button.replaceChildren = () => {
        throw new Error("record button replaceChildren boom");
    };
    element("dialogMessage").textContent = "";
    context.openModal();
    element("newVoiceName").value = "SurvivesButtonThrow";
    const start = context.handleRecordClick();
    devices.prompts[0].grant();
    await assert.doesNotReject(() => start);
    assert.equal(context.AppState.isRecording, true);
    assert.equal(devices.recorders.length, 1);
    assert.equal(devices.prompts[0].track.stopped, false);
    assert.equal(element("dialogMessage").textContent, "");
    assert.ok(errors.some((e) => e.includes("record button replaceChildren boom")));
    context.closeModal();
});

test("newUserMessage() still marks turn end and clears input when chat writes throw", () => {
    const errors = [];
    const clock = { now: 1000 };
    const sent = [];
    const { context, element } = loadApp({
        performance: { now: () => clock.now },
        console: { error: (...args) => errors.push(args.map(String).join(" ")), warn() {}, log() {} },
    });
    context.AppState.geminiLiveApi.sendTextMessage = (val) => {
        sent.push(val);
        return true;
    };
    context.ChatState.transcriptLines.input = { isConnected: true, textContent: "You: old" };
    context.ChatState.transcriptLines.output = { isConnected: true, textContent: "Gemini: old" };
    element("text-chat").appendChild = () => {
        throw new Error("chat append boom");
    };
    element("text-message").value = "Hello world";

    assert.doesNotThrow(() => context.newUserMessage());
    assert.deepEqual(sent, ["Hello world"]);
    assert.equal(element("text-message").value, "");
    assert.equal(context.ChatState.transcriptLines.input, null);
    assert.equal(context.ChatState.transcriptLines.output, null);
    assert.ok(errors.some((e) => e.includes("Failed to append chat message") && e.includes("chat append boom")));

    // Confirm markUserTurnEnd("text", { force: true }) actually ran by measuring latency on model response.
    clock.now = 1250;
    context.markModelResponse();
    assert.equal(element("response-latency").textContent, "250 ms after text");
});

test("handleReceiveResponse() INPUT_TRANSCRIPTION and OUTPUT_TRANSCRIPTION still close finished lines when chat writes throw", () => {
    const errors = [];
    const { context, element } = loadApp({
        console: { error: (...args) => errors.push(args.map(String).join(" ")), warn() {}, log() {} },
    });
    context.setAppStatus("connected");
    element("text-chat").appendChild = () => {
        throw new Error("transcript append boom");
    };

    // 1. New-line appendChild throw still runs closeTranscriptLine on finished=true.
    context.ChatState.transcriptLines.input = { isConnected: false, textContent: "You: stale" };
    assert.doesNotThrow(() =>
        context.handleReceiveResponse({ type: "INPUT_TRANSCRIPTION", data: "hi", finished: true })
    );
    assert.equal(context.ChatState.transcriptLines.input, null);
    assert.ok(errors.some((e) => e.includes("Failed to append chat message") && e.includes("transcript append boom")));

    errors.length = 0;
    context.ChatState.transcriptLines.output = { isConnected: false, textContent: "Gemini: stale" };
    assert.doesNotThrow(() =>
        context.handleReceiveResponse({ type: "OUTPUT_TRANSCRIPTION", data: "hello", finished: true })
    );
    assert.equal(context.ChatState.transcriptLines.output, null);
    assert.equal(element("speaking").hidden, false);
    assert.ok(errors.some((e) => e.includes("Failed to append chat message") && e.includes("transcript append boom")));

    // 2. Existing connected line throwing on textContent setter still closes when finished=true.
    errors.length = 0;
    const throwingLine = (initial) => ({
        isConnected: true,
        get textContent() {
            return initial;
        },
        set textContent(_) {
            throw new Error("textContent setter boom");
        },
    });
    context.ChatState.transcriptLines.input = throwingLine("You: a");
    assert.doesNotThrow(() =>
        context.handleReceiveResponse({ type: "INPUT_TRANSCRIPTION", data: "b", finished: true })
    );
    assert.equal(context.ChatState.transcriptLines.input, null);
    assert.ok(errors.some((e) => e.includes("Failed to update transcript line") && e.includes("textContent setter boom")));

    errors.length = 0;
    context.ChatState.transcriptLines.output = throwingLine("Gemini: a");
    assert.doesNotThrow(() =>
        context.handleReceiveResponse({ type: "OUTPUT_TRANSCRIPTION", data: "b", finished: true })
    );
    assert.equal(context.ChatState.transcriptLines.output, null);
    assert.ok(errors.some((e) => e.includes("Failed to update transcript line") && e.includes("textContent setter boom")));
});

test("handleReceiveResponse() TEXT, GO_AWAY, INTERRUPT and cancelFunctionCalls() isolate throwing chat writes", () => {
    const errors = [];
    let audioCleared = 0;
    const { context, element } = loadApp({
        console: { error: (...args) => errors.push(args.map(String).join(" ")), warn() {}, log() {} },
    });
    context.setAppStatus("connected");
    context.AppState.liveAudioOutputManager.clear = () => {
        audioCleared += 1;
    };
    element("text-chat").appendChild = () => {
        throw new Error("chat write boom");
    };

    // 1. TEXT updates speaking state and closes input transcript even when appendTranscript throws.
    context.ChatState.transcriptLines.input = { isConnected: true, textContent: "You: q" };
    assert.doesNotThrow(() => context.handleReceiveResponse({ type: "TEXT", data: "answer" }));
    assert.equal(context.ChatState.transcriptLines.input, null);
    assert.equal(element("speaking").hidden, false);
    assert.ok(errors.some((e) => e.includes("Failed to append chat message") && e.includes("chat write boom")));

    // 2. GO_AWAY limited and default branches do not throw when chat writes fail.
    errors.length = 0;
    context.AppState.geminiLiveApi.goAwayAction = () => "limited";
    assert.doesNotThrow(() => context.handleReceiveResponse({ type: "GO_AWAY", data: "5s" }));
    assert.ok(errors.some((e) => e.includes("Failed to append chat message") && e.includes("chat write boom")));

    errors.length = 0;
    context.AppState.geminiLiveApi.goAwayAction = () => "warn";
    assert.doesNotThrow(() => context.handleReceiveResponse({ type: "GO_AWAY", data: "5s" }));
    assert.ok(errors.some((e) => e.includes("Failed to append chat message") && e.includes("chat write boom")));

    // 3. INTERRUPT clears audio, closes output transcript, clears speaking indicator, and catches chat throw.
    errors.length = 0;
    context.ChatState.transcriptLines.output = { isConnected: true, textContent: "Gemini: partial" };
    assert.doesNotThrow(() => context.handleReceiveResponse({ type: "INTERRUPT" }));
    assert.equal(audioCleared, 1);
    assert.equal(context.ChatState.transcriptLines.output, null);
    assert.equal(element("speaking").hidden, true);
    assert.equal(element("connected").hidden, false);
    assert.ok(errors.some((e) => e.includes("Failed to append chat message") && e.includes("chat write boom")));

    // 4. cancelFunctionCalls() aborts pending calls and catches chat throw.
    const fc = loadFunctionCalls();
    fc.element("text-chat").appendChild = () => {
        throw new Error("cancel chat boom");
    };
    fc.context.handleFunctionCallRequest([{ id: "c1", name: "lookup", args: {} }]);
    assert.equal(fc.controllers.length, 1);
    assert.doesNotThrow(() => fc.context.cancelFunctionCalls(["c1"]));
    assert.equal(fc.controllers[0].signal.aborted, true);
    assert.equal(fc.controllers[0].signal.reason, "cancelled");
    assert.ok(fc.errors.some((e) => e.includes("Failed to append chat message") && e.includes("cancel chat boom")));
});

test("addBrandedVoice() catches DOM creation/setter/append throws and hostile names without mutating state", () => {
    const errors = [];
    const { context, document, element } = loadApp({
        console: { error: (...args) => errors.push(args.map(String).join(" ")), warn() {}, log() {} },
    });
    const dropdown = element("voice-dropdown");
    const origCreateElement = document.createElement;
    const origAppendChild = dropdown.appendChild;
    const attemptBefore = context.AppState.voiceAttempt;

    // 1. Throwing document.createElement() returns false.
    document.createElement = () => {
        throw new Error("createElement boom");
    };
    assert.equal(context.addBrandedVoice("BadCreate", "QUJD"), false);
    assert.equal(context.BrandedVoices.size, 0);
    assert.equal(context.AppState.voiceAttempt, attemptBefore);
    assert.ok(errors.some((e) => e.includes("createElement boom")));

    // 2. Throwing option.value setter returns false.
    errors.length = 0;
    document.createElement = () => ({
        set value(_) {
            throw new Error("option value boom");
        },
        textContent: "",
    });
    assert.equal(context.addBrandedVoice("BadVal", "QUJD"), false);
    assert.equal(context.BrandedVoices.size, 0);
    assert.equal(context.AppState.voiceAttempt, attemptBefore);
    assert.ok(errors.some((e) => e.includes("option value boom")));

    // 3. Throwing option.textContent setter returns false.
    errors.length = 0;
    document.createElement = () => ({
        value: "",
        set textContent(_) {
            throw new Error("option text boom");
        },
    });
    assert.equal(context.addBrandedVoice("BadText", "QUJD"), false);
    assert.equal(context.BrandedVoices.size, 0);
    assert.equal(context.AppState.voiceAttempt, attemptBefore);
    assert.ok(errors.some((e) => e.includes("option text boom")));

    // 4. Throwing dropdown.appendChild getter returns false.
    errors.length = 0;
    document.createElement = origCreateElement;
    Object.defineProperty(dropdown, "appendChild", {
        configurable: true,
        get() {
            throw new Error("appendChild getter boom");
        },
    });
    assert.equal(context.addBrandedVoice("BadAppendGetter", "QUJD"), false);
    assert.equal(context.BrandedVoices.size, 0);
    assert.equal(context.AppState.voiceAttempt, attemptBefore);
    assert.ok(errors.some((e) => e.includes("appendChild getter boom")));

    // 5. Hostile name with throwing toString() falls back to empty label and still registers cleanly.
    const appended = [];
    Object.defineProperty(dropdown, "appendChild", {
        configurable: true,
        writable: true,
        value: (node) => {
            appended.push(node);
            return origAppendChild.call(dropdown, node);
        },
    });
    const hostileName = {
        toString() {
            throw new Error("name toString boom");
        },
    };
    assert.equal(context.addBrandedVoice(hostileName, "QUJD"), true);
    assert.equal(appended.length, 1);
    assert.equal(appended[0].textContent, "");
    assert.equal(context.BrandedVoices.get("custom-1"), "QUJD");
    assert.equal(context.AppState.customVoiceBase64, "QUJD");
    assert.equal(context.AppState.voiceAttempt, attemptBefore + 1);
});

test("handleAudioFileInputChange() and handleRecordClick() report an error when addBrandedVoice() cannot register", async () => {
    // 1. Upload path when #voice-dropdown is missing.
    const { context, document, element } = loadApp({
        OfflineAudioContext: fakeOfflineAudioContext(12),
        FileReader: FakeFileReader,
        Blob,
    });
    const origGetById = document.getElementById;
    document.getElementById = (id) => (id === "voice-dropdown" ? null : origGetById(id));
    element("fileName").textContent = "Original";
    const voiceFile = {
        name: "voice.wav",
        size: 1024,
        arrayBuffer: async () => new ArrayBuffer(16),
    };
    await context.handleAudioFileInputChange({ target: { value: "voice.wav", files: [voiceFile] } });
    assert.equal(context.BrandedVoices.size, 0);
    assert.equal(context.AppState.customVoiceBase64, "");
    assert.equal(element("fileName").textContent, "Original");
    assert.match(element("dialogMessage").textContent, /Could not use "voice\.wav" as a voice sample: the voice menu is unavailable/);

    // 2. Recording path when #voice-dropdown.appendChild throws.
    const devices = fakeRecordingDevices({ deferStop: true });
    const rec = loadApp({
        ...devices.globals,
        OfflineAudioContext: fakeOfflineAudioContext(12),
        FileReader: FakeFileReader,
        Blob,
    });
    rec.element("voice-dropdown").appendChild = () => {
        throw new Error("appendChild boom");
    };
    rec.context.openModal();
    rec.element("newVoiceName").value = "RecordedVoice";
    const start = rec.context.handleRecordClick();
    devices.prompts[0].grant();
    await start;
    const recorder = devices.recorders[0];
    recorder.ondataavailable({ data: new Blob(["ok-chunk"]) });
    rec.context.AppState.recordingStartTime -= 11000;
    await rec.context.handleRecordClick();
    await assert.doesNotReject(() => recorder.onstop());
    assert.equal(rec.context.BrandedVoices.size, 0);
    assert.equal(rec.context.AppState.customVoiceBase64, "");
    assert.equal(rec.element("brandedVoiceModal").style.display, "flex");
    assert.equal(rec.element("recordButton").disabled, false);
    assert.match(rec.element("dialogMessage").textContent, /Could not process the recording: the voice menu is unavailable/);
});

test("getOfflineAudioContextConstructor() guards throwing window getters and formatMinutes() clamps non-finite/negative inputs", () => {
    // 1. Throwing window.OfflineAudioContext falls back to window.webkitOfflineAudioContext.
    const FakeWebkitOffline = function FakeWebkitOffline() {};
    const winFallback = { location: { protocol: "http:", host: "localhost:1234" }, addEventListener() {} };
    Object.defineProperty(winFallback, "OfflineAudioContext", {
        configurable: true,
        get() {
            throw new Error("OfflineAudioContext getter boom");
        },
    });
    winFallback.webkitOfflineAudioContext = FakeWebkitOffline;
    const app1 = loadApp({ OfflineAudioContext: undefined, window: winFallback });
    assert.equal(app1.context.getOfflineAudioContextConstructor(), FakeWebkitOffline);

    // 2. Both window getters throwing returns null without escaping.
    const winBothThrow = { location: { protocol: "http:", host: "localhost:1234" }, addEventListener() {} };
    Object.defineProperty(winBothThrow, "OfflineAudioContext", {
        configurable: true,
        get() {
            throw new Error("OfflineAudioContext getter boom");
        },
    });
    Object.defineProperty(winBothThrow, "webkitOfflineAudioContext", {
        configurable: true,
        get() {
            throw new Error("webkitOfflineAudioContext getter boom");
        },
    });
    const app2 = loadApp({ OfflineAudioContext: undefined, window: winBothThrow });
    assert.equal(app2.context.getOfflineAudioContextConstructor(), null);

    // 3. formatMinutes() clamps non-numeric, non-finite, zero, and negative inputs to "0 min".
    assert.equal(app1.context.formatMinutes(Number.NaN), "0 min");
    assert.equal(app1.context.formatMinutes(Number.POSITIVE_INFINITY), "0 min");
    assert.equal(app1.context.formatMinutes(Number.NEGATIVE_INFINITY), "0 min");
    assert.equal(app1.context.formatMinutes(-60), "0 min");
    assert.equal(app1.context.formatMinutes(-0), "0 min");
    assert.equal(app1.context.formatMinutes(0), "0 min");
    assert.equal(app1.context.formatMinutes("60"), "0 min");
    assert.equal(app1.context.formatMinutes(null), "0 min");
    assert.equal(app1.context.formatMinutes(undefined), "0 min");
    assert.equal(app1.context.formatMinutes(1), "0.1 min");
    assert.equal(app1.context.formatMinutes(60), "1 min");
    assert.equal(app1.context.formatMinutes(60.1), "1.1 min");
    assert.equal(app1.context.formatMinutes(120), "2 min");
});

test("GO_AWAY guards non-function/throwing goAwayAction, connectBtnClick() null-guards customAvatar, and window.isSecureContext throws are caught", () => {
    // 1. Non-function and throwing api.goAwayAction fall back to the default GoAway chat notice.
    const errors = [];
    const chat = [];
    const app1 = loadSession({
        console: { log() {}, warn() {}, error: (...args) => errors.push(args.map(String).join(" ")) },
    });
    app1.element("text-chat").appendChild = (line) => {
        chat.push(line.textContent);
        return line;
    };
    app1.api.goAwayAction = "not-a-function";
    assert.doesNotThrow(() => app1.context.handleReceiveResponse({ type: "GO_AWAY", data: "30s" }));
    assert.match(chat.at(-1), /Enable session resumption/);

    app1.api.goAwayAction = () => {
        throw new Error("goAwayAction boom");
    };
    assert.doesNotThrow(() => app1.context.handleReceiveResponse({ type: "GO_AWAY", data: "15s" }));
    assert.ok(errors.some((line) => /Failed to determine GoAway action/.test(line)));

    // 2. Null or primitive AppState.customAvatar falls back to stock avatar instead of aborting connectBtnClick().
    const avatars = [];
    let connects = 0;
    const app2 = loadApp({
        getAvatarVideoElement: () => null,
        GeminiLiveAPI: class extends FakeGeminiLiveAPI {
            constructor(...args) {
                super(...args);
                return new Proxy(this, { get: (target, name) => (name in target ? target[name] : () => {}) });
            }
            setCustomizedAvatar(image, mimeType) {
                avatars.push([image, mimeType]);
            }
            connect() {
                connects++;
            }
        },
    });
    app2.context.AppState.liveAudioOutputManager.resume = () => {};
    app2.context.AppState.customAvatar = null;
    assert.doesNotThrow(() => app2.context.connectBtnClick());
    assert.equal(connects, 1);
    assert.equal(app2.element("disconnected").hidden, true);
    assert.deepEqual(plainJson(avatars), [["", "image/png"]]);

    // 3. Throwing window.isSecureContext getter does not crash window load or deviceErrorReason().
    const loadHandlers = [];
    const hostileWindow = {
        location: { protocol: "http:", host: "localhost:1234" },
        addEventListener(type, fn) {
            if (type === "load") loadHandlers.push(fn);
        },
    };
    Object.defineProperty(hostileWindow, "isSecureContext", {
        configurable: true,
        get() {
            throw new Error("isSecureContext getter boom");
        },
    });
    const app3 = loadApp({ window: hostileWindow, navigator: {}, requestAnimationFrame: () => 0 });
    assert.equal(loadHandlers.length, 1);
    assert.doesNotThrow(() => loadHandlers[0]());
    assert.equal(app3.context.deviceErrorReason(new Error("mic failed")), "mic failed");
});

test("startAudioInput() tears down mic stream and restores #micOffBtn when #micBtn is missing or hidden mid-prompt", async () => {
    // 1. Missing #micBtn on entry: returns false without leaving WebRTC micStream active and keeps #micOffBtn visible.
    let stopMicCalls = 0;
    let startMicCalls = 0;
    const app1 = loadWithWebRtcManager({
        navigator: {},
        requestAnimationFrame: () => 0,
    });
    app1.context.AppState.geminiLiveApi.transportMode = "webrtc";
    app1.webRtc.micStream = { id: "lingering" };
    app1.webRtc.startMicrophone = async () => {
        startMicCalls++;
        app1.webRtc.micStream = { id: "new-mic" };
    };
    app1.webRtc.stopMicrophone = () => {
        stopMicCalls++;
        app1.webRtc.micStream = null;
    };
    const origGetById1 = app1.document.getElementById;
    app1.document.getElementById = (id) => (id === "micBtn" ? null : origGetById1(id));
    app1.element("micOffBtn").hidden = true;
    assert.equal(await app1.context.startAudioInput(), false);
    assert.equal(startMicCalls, 0);
    assert.equal(stopMicCalls, 1);
    assert.equal(app1.webRtc.micStream, null);
    assert.equal(app1.element("micOffBtn").hidden, false);

    // 2. #micBtn hidden mid-prompt on WebSocket path: stops acquired mic, skips meter/wsAudioStreamActive, returns false.
    let meterStarts = 0;
    let disconnects = 0;
    const prompt = Promise.withResolvers();
    const app2 = loadApp({
        navigator: {},
        requestAnimationFrame: () => 0,
        MicLevelMeter: class {
            start() {
                meterStarts++;
            }
            stop() {}
        },
        LiveAudioInputManager: class {
            constructor() {
                this.stream = null;
                this.processor = null;
            }
            recordChunk() {}
            disconnectMicrophone() {
                disconnects++;
                this.stream = null;
                this.processor = null;
            }
            async updateAudioInterval() {
                await prompt.promise;
                this.stream = { id: "ws-mic" };
                this.processor = { id: "ws-proc" };
            }
        },
    });
    app2.context.AppState.geminiLiveApi.transportMode = "websocket";
    app2.context.AppState.geminiLiveApi.isSetupComplete = true;
    app2.element("micBtn").hidden = false;
    app2.element("micOffBtn").hidden = true;
    const pending = app2.context.startAudioInput();
    // Hide #micBtn directly without calling stopAudioInput() while prompt is pending.
    app2.element("micBtn").hidden = true;
    prompt.resolve();
    assert.equal(await pending, false);
    assert.equal(disconnects, 1);
    assert.equal(app2.context.AppState.liveAudioInputManager.stream, null);
    assert.equal(app2.context.AppState.wsAudioStreamActive, false);
    assert.equal(meterStarts, 0);
    assert.equal(app2.element("micOffBtn").hidden, false);
});

test("overlapping connectBtnClick() stops prior connectionTimer, media managers, and pendingFunctionCalls while preserving #handle", async () => {
    const intervals = new Map();
    let nextIntervalId = 1;
    let clearedIntervals = 0;
    const fcCalls = [];
    const resumptionArgs = [];
    let toolResponsesSent = 0;
    let webcamStops = 0;
    let screenStops = 0;
    let audioDisconnects = 0;
    let audioClears = 0;
    let videoResets = 0;

    const app = loadApp({
        AbortController,
        getAvatarVideoElement: () => null,
        setInterval(fn) {
            const id = nextIntervalId++;
            intervals.set(id, fn);
            return id;
        },
        clearInterval(id) {
            if (intervals.delete(id)) clearedIntervals++;
        },
        setTimeout: () => 1,
        clearTimeout() {},
        GeminiLiveAPI: class extends FakeGeminiLiveAPI {
            constructor(...args) {
                super(...args);
                this.isSetupComplete = true;
                this.transportMode = "websocket";
                this.sessionId = "s1";
                return new Proxy(this, { get: (target, name) => (name in target ? target[name] : () => {}) });
            }
            setResumption(enabled, handle) {
                resumptionArgs.push([enabled, handle]);
            }
            sendMessage() {
                toolResponsesSent++;
            }
            sendPostRequest(url, payload, options) {
                const deferred = Promise.withResolvers();
                const entry = { url, payload, signal: options?.signal, aborted: false, deferred };
                options?.signal?.addEventListener("abort", () => {
                    entry.aborted = true;
                    deferred.reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
                });
                fcCalls.push(entry);
                return deferred.promise;
            }
            connect() {}
        },
    });
    app.context.AppState.liveAudioOutputManager.resume = () => {};
    app.context.AppState.liveAudioOutputManager.clear = () => {
        audioClears++;
    };
    app.context.AppState.liveVideoOutputManager.resetPlayer = () => {
        videoResets++;
    };
    app.context.AppState.liveAudioInputManager.disconnectMicrophone = () => {
        audioDisconnects++;
        app.context.AppState.liveAudioInputManager.stream = null;
    };
    app.context.AppState.liveAudioInputManager.stream = { id: "active-mic" };
    app.context.AppState.liveVideoManager.stopWebcam = () => {
        webcamStops++;
    };
    app.context.AppState.liveScreenManager.stopCapture = () => {
        screenStops++;
    };

    // Simulate active prior session: running connection timer, active mic/camera UI, and in-flight function call.
    app.context.handleReceiveResponse({ type: "SETUP COMPLETE", sessionId: "s1" });
    assert.equal(intervals.size, 1);
    app.element("micBtn").hidden = false;
    app.element("cameraBtn").hidden = false;
    app.element("resumption").checked = true;
    app.element("handle").value = "keep-this-handle";
    app.context.AppState.geminiLiveApi.webSocket = { readyState: 1 };
    const fcPromise = app.context.handleFunctionCallRequest([{ id: "call-1", name: "lookup", args: {} }]);
    assert.equal(fcCalls.length, 1);

    // Overlap connectBtnClick() directly without endSession().
    app.context.connectBtnClick();
    await fcPromise;

    assert.equal(intervals.size, 0, "prior connectionTimer must be cleared");
    assert.equal(clearedIntervals, 1);
    assert.equal(audioDisconnects, 1);
    assert.equal(app.context.AppState.liveAudioInputManager.stream, null);
    assert.equal(webcamStops, 1);
    assert.equal(screenStops, 1);
    assert.equal(audioClears, 1);
    assert.equal(videoResets, 1);
    assert.equal(fcCalls[0].aborted, true, "prior in-flight function call must be aborted");
    assert.equal(toolResponsesSent, 0, "aborted prior function call must not send toolResponse");
    assert.equal(app.element("micBtn").hidden, true);
    assert.equal(app.element("cameraBtn").hidden, true);
    assert.deepEqual(plainJson(resumptionArgs), [[true, "keep-this-handle"]]);
});

test("initApplicationManagers() media-manager callbacks isolate throwing chat writes", () => {
    const errors = [];
    const { context, element } = loadApp({
        console: { error: (...args) => errors.push(args.map(String).join(" ")), warn() {}, log() {} },
    });
    let appendCalls = 0;
    element("text-chat").appendChild = () => {
        appendCalls++;
        throw new Error("chat append boom");
    };

    // 1. liveVideoOutputManager.onPlaybackError isolates throwing chat writes.
    assert.doesNotThrow(() =>
        context.AppState.liveVideoOutputManager.onPlaybackError("Avatar playback failed.")
    );
    assert.equal(appendCalls, 1);
    assert.ok(errors.some((e) => e.includes("Failed to append chat message") && e.includes("chat append boom")));

    // 2. liveVideoOutputManager.onRecordingLimit isolates throwing chat writes.
    errors.length = 0;
    assert.doesNotThrow(() =>
        context.AppState.liveVideoOutputManager.onRecordingLimit("Stopped saving at 512 MB.")
    );
    assert.equal(appendCalls, 2);
    assert.ok(errors.some((e) => e.includes("Failed to append chat message") && e.includes("chat append boom")));

    // 3. liveAudioOutputManager.onPlayerError isolates throwing chat writes while connected.
    errors.length = 0;
    element("disconnected").hidden = true;
    assert.doesNotThrow(() =>
        context.AppState.liveAudioOutputManager.onPlayerError("Audio player stopped.")
    );
    assert.equal(appendCalls, 3);
    assert.ok(errors.some((e) => e.includes("Failed to append chat message") && e.includes("chat append boom")));

    // 4. liveAudioOutputManager.onPlayerError still skips chat writes when disconnected.
    errors.length = 0;
    element("disconnected").hidden = false;
    assert.doesNotThrow(() =>
        context.AppState.liveAudioOutputManager.onPlayerError("Late post-disconnect error.")
    );
    assert.equal(appendCalls, 3);
    assert.equal(errors.length, 0);
});

test("handleSessionResumptionReconnect() guards throwing onErrorMessage, latestResumptionHandle, and resume getters", async () => {
    // 1. Throwing api.onErrorMessage getter during setup failure falls back to endSession(), chat error, and modal.
    const app1 = loadFunctionCalls();
    app1.context.AppState.liveVideoOutputManager.initMediaSource = () => {
        throw new Error("mse setup boom");
    };
    Object.defineProperty(app1.api, "onErrorMessage", {
        configurable: true,
        get() {
            throw new Error("onErrorMessage getter boom");
        },
    });
    app1.element("disconnected").hidden = true;
    app1.element("dialogMessage").textContent = "";
    await assert.doesNotReject(() => app1.context.handleSessionResumptionReconnect());
    assert.equal(app1.element("disconnected").hidden, false);
    assert.ok(app1.errors.some((line) => /Session resumption error callback failed/.test(line)));
    assert.ok(app1.chat.some((line) => /Could not resume the session: mse setup boom/.test(line)));
    assert.match(app1.element("dialogMessage").textContent, /Could not resume the session: mse setup boom/);

    // 2. Throwing api.latestResumptionHandle getter is reported and ends the session instead of sticking in connecting.
    const app2 = loadFunctionCalls();
    let resumeCalls2 = 0;
    app2.api.resume = async () => {
        resumeCalls2++;
    };
    app2.api.onErrorMessage = null;
    Object.defineProperty(app2.api, "latestResumptionHandle", {
        configurable: true,
        get() {
            throw new Error("handle getter boom");
        },
    });
    app2.element("disconnected").hidden = true;
    app2.element("dialogMessage").textContent = "";
    await assert.doesNotReject(() => app2.context.handleSessionResumptionReconnect());
    assert.equal(resumeCalls2, 0);
    assert.equal(app2.element("disconnected").hidden, false);
    assert.ok(app2.chat.some((line) => /Could not resume the session: handle getter boom/.test(line)));
    assert.match(app2.element("dialogMessage").textContent, /Could not resume the session: handle getter boom/);

    // 3. api.resume getter is read once and invoked with this === api; a throwing second read never happens.
    const app3 = loadFunctionCalls();
    let resumeGetterReads = 0;
    let resumeThis = null;
    const resumedHandles = [];
    app3.api.latestResumptionHandle = "resume-handle-once";
    Object.defineProperty(app3.api, "resume", {
        configurable: true,
        get() {
            resumeGetterReads++;
            if (resumeGetterReads > 1) throw new Error("resume getter read twice");
            return async function (handle) {
                resumeThis = this;
                resumedHandles.push(handle);
            };
        },
    });
    await assert.doesNotReject(() => app3.context.handleSessionResumptionReconnect());
    assert.equal(resumeGetterReads, 1);
    assert.equal(resumeThis, app3.api);
    assert.deepEqual(resumedHandles, ["resume-handle-once"]);

    // 4. api.onErrorMessage getter is read once and invoked with this === api.
    const app4 = loadFunctionCalls();
    app4.context.AppState.liveVideoOutputManager.initMediaSource = () => {
        throw new Error("mse single read boom");
    };
    let onErrorReads = 0;
    let onErrorThis = null;
    const reportedMessages = [];
    Object.defineProperty(app4.api, "onErrorMessage", {
        configurable: true,
        get() {
            onErrorReads++;
            if (onErrorReads > 1) throw new Error("onErrorMessage getter read twice");
            return function (msg) {
                onErrorThis = this;
                reportedMessages.push(msg);
            };
        },
    });
    await assert.doesNotReject(() => app4.context.handleSessionResumptionReconnect());
    assert.equal(onErrorReads, 1);
    assert.equal(onErrorThis, app4.api);
    assert.deepEqual(reportedMessages, ["Could not resume the session: mse single read boom"]);
});

test('offersValue() guards throwing Symbol.iterator and setAppStatus("disconnected") isolates multi-part recording link failures', () => {
    // 1. Throwing options[Symbol.iterator] getter returns false instead of escaping offersValue().
    {
        const { context } = loadApp();
        const hostileOptions = {};
        Object.defineProperty(hostileOptions, Symbol.iterator, {
            get() {
                throw new Error("iterator getter boom");
            },
        });
        assert.equal(context.offersValue({ options: hostileOptions }, "ok"), false);
    }

    // 2. Non-array ChatState.savedVideoLinks resets to an array, keeps all links live, and tracks them for release.
    {
        const created = [];
        const revoked = [];
        const lines = [];
        const errors = [];
        const { context, element } = loadApp({
            console: { error: (...args) => errors.push(args.join(" ")), warn() {}, log() {} },
            URL: {
                createObjectURL(blob) {
                    const url = `blob:${created.length + 1}`;
                    created.push({ blob, url });
                    return url;
                },
                revokeObjectURL(url) {
                    revoked.push(url);
                },
            },
        });
        element("text-chat").appendChild = (node) => {
            node.children = [];
            node.append = (...items) => node.children.push(...items.filter((x) => typeof x !== "string"));
            lines.push(node);
        };
        context.ChatState.savedVideoLinks = null;
        context.AppState.liveVideoOutputManager = {
            getRecordings: () => ["part1", "part2"],
            clearRecordedChunks() {},
        };
        assert.doesNotThrow(() => context.setAppStatus("disconnected"));
        assert.equal(errors.length, 0);
        assert.equal(lines.length, 1);
        assert.equal(lines[0].children.length, 2);
        assert.deepEqual(
            lines[0].children.map((c) => c.href),
            ["blob:1", "blob:2"]
        );
        assert.deepEqual(revoked, []);
        assert.equal(Array.isArray(context.ChatState.savedVideoLinks), true);
        assert.equal(context.ChatState.savedVideoLinks.length, 2);
        context.releaseSavedVideoLinks();
        assert.deepEqual(revoked, ["blob:1", "blob:2"]);
    }

    // 3. Frozen ChatState.savedVideoLinks falls back to a fresh array without revoking appended links.
    {
        const revoked = [];
        const lines = [];
        const { context, element } = loadApp({
            URL: {
                createObjectURL: (blob) => `blob:${blob}`,
                revokeObjectURL: (url) => revoked.push(url),
            },
        });
        element("text-chat").appendChild = (node) => {
            node.children = [];
            node.append = (...items) => node.children.push(...items.filter((x) => typeof x !== "string"));
            lines.push(node);
        };
        context.ChatState.savedVideoLinks = Object.freeze([]);
        context.AppState.liveVideoOutputManager = {
            getRecordings: () => ["p1", "p2"],
            clearRecordedChunks() {},
        };
        assert.doesNotThrow(() => context.setAppStatus("disconnected"));
        assert.equal(lines[0].children.length, 2);
        assert.deepEqual(revoked, []);
        assert.equal(context.ChatState.savedVideoLinks.length, 2);
        context.releaseSavedVideoLinks();
        assert.deepEqual(revoked, ["blob:p1", "blob:p2"]);
    }

    // 4. Unwritable ChatState.savedVideoLinks logs tracking error without revoking appended links or aborting remaining parts.
    {
        const revoked = [];
        const lines = [];
        const errors = [];
        const { context, element } = loadApp({
            console: { error: (...args) => errors.push(args.join(" ")), warn() {}, log() {} },
            URL: {
                createObjectURL: (blob) => `blob:${blob}`,
                revokeObjectURL: (url) => revoked.push(url),
            },
        });
        element("text-chat").appendChild = (node) => {
            node.children = [];
            node.append = (...items) => node.children.push(...items.filter((x) => typeof x !== "string"));
            lines.push(node);
        };
        Object.defineProperty(context.ChatState, "savedVideoLinks", {
            configurable: true,
            get() {
                return null;
            },
            set() {
                throw new Error("savedVideoLinks readonly");
            },
        });
        context.AppState.liveVideoOutputManager = {
            getRecordings: () => ["p1", "p2"],
            clearRecordedChunks() {},
        };
        assert.doesNotThrow(() => context.setAppStatus("disconnected"));
        assert.equal(lines[0].children.length, 2);
        assert.deepEqual(revoked, []);
        assert.equal(errors.length, 2);
        assert.match(errors[0], /savedVideoLinks readonly/);
    }

    // 5. Throwing URL.revokeObjectURL getter on part 1 preserves the original append error and still offers part 2.
    {
        const lines = [];
        const errors = [];
        let cleared = 0;
        let appendCalls = 0;
        const fakeUrl = {
            createObjectURL: (blob) => `blob:${blob}`,
        };
        Object.defineProperty(fakeUrl, "revokeObjectURL", {
            get() {
                throw new Error("revoke getter boom");
            },
        });
        const { context, element } = loadApp({
            console: { error: (...args) => errors.push(args.join(" ")), warn() {}, log() {} },
            URL: fakeUrl,
        });
        element("text-chat").appendChild = (node) => {
            node.children = [];
            node.append = (...items) => {
                appendCalls++;
                if (appendCalls === 1) throw new Error("part1 append boom");
                node.children.push(...items.filter((x) => typeof x !== "string"));
            };
            lines.push(node);
        };
        context.AppState.liveVideoOutputManager = {
            getRecordings: () => ["part1", "part2"],
            clearRecordedChunks: () => {
                cleared++;
            },
        };
        assert.doesNotThrow(() => context.setAppStatus("disconnected"));
        assert.equal(cleared, 1);
        assert.equal(errors.length, 1);
        assert.match(errors[0], /part1 append boom/);
        assert.doesNotMatch(errors[0], /revoke getter boom/);
        assert.equal(lines[0].children.length, 1);
        assert.equal(lines[0].children[0].href, "blob:part2");
        assert.equal(lines[0].children[0].textContent, "part 2");
        assert.equal(context.ChatState.savedVideoLinks.length, 1);
    }

    // 6. Per-part createObjectURL or append failure revokes only failed unappended URLs and continues offering later parts.
    {
        const revoked = [];
        const lines = [];
        const errors = [];
        const { context, element } = loadApp({
            console: { error: (...args) => errors.push(args.join(" ")), warn() {}, log() {} },
            URL: {
                createObjectURL(blob) {
                    if (blob === "bad-create") throw new Error("createObjectURL boom");
                    return `blob:${blob}`;
                },
                revokeObjectURL(url) {
                    revoked.push(url);
                },
            },
        });
        element("text-chat").appendChild = (node) => {
            node.children = [];
            node.append = (...items) => {
                const anchor = items.find((x) => x && typeof x === "object");
                if (anchor && anchor.href === "blob:bad-append") {
                    throw new Error("append part2 boom");
                }
                node.children.push(...items.filter((x) => typeof x !== "string"));
            };
            lines.push(node);
        };
        context.AppState.liveVideoOutputManager = {
            getRecordings: () => ["bad-create", "bad-append", "good-part3"],
            clearRecordedChunks() {},
        };
        assert.doesNotThrow(() => context.setAppStatus("disconnected"));
        assert.deepEqual(revoked, ["blob:bad-append"]);
        assert.equal(errors.length, 2);
        assert.match(errors[0], /createObjectURL boom/);
        assert.match(errors[1], /append part2 boom/);
        assert.equal(lines[0].children.length, 1);
        assert.equal(lines[0].children[0].href, "blob:good-part3");
        assert.equal(lines[0].children[0].textContent, "part 3");
        assert.equal(context.ChatState.savedVideoLinks.length, 1);
    }
});

test("AppUI.getElement(), initDOMEventListeners(), getResponseModalityRadios(), and downloadBlob() guard throwing document and URL getters", () => {
    // 1. AppUI.getElement() guards throwing document.getElementById and global document getters,
    //    and reads a one-shot document.getElementById getter once with document as this.
    {
        const { context, document, element } = loadApp();
        const target = element("connectBtn");
        let reads = 0;
        let seenThis = null;
        Object.defineProperty(document, "getElementById", {
            configurable: true,
            get() {
                reads++;
                if (reads > 1) throw new Error("getElementById second read");
                return function (id) {
                    seenThis = this;
                    return id === "connectBtn" ? target : null;
                };
            },
        });
        assert.equal(context.AppUI.getElement("connectBtn"), target);
        assert.equal(reads, 1);
        assert.equal(seenThis, document);

        Object.defineProperty(document, "getElementById", {
            configurable: true,
            get() {
                throw new Error("getElementById getter boom");
            },
        });
        assert.equal(context.AppUI.getElement("connectBtn"), null);
        assert.equal(context.AppUI.getValue("connectBtn", "fallback"), "fallback");
        assert.equal(context.AppUI.isHidden("connectBtn"), true);
        assert.doesNotThrow(() => context.AppUI.setText("connectBtn", "x"));

        Object.defineProperty(context, "document", {
            configurable: true,
            get() {
                throw new Error("global document getter boom");
            },
        });
        assert.equal(context.AppUI.getElement("connectBtn"), null);
    }

    // 2. initDOMEventListeners() survives a throwing document.querySelector getter and still binds
    //    getElementById-based controls and metrics disclosure, and reads a one-shot getter once.
    {
        const warnings = [];
        const { context, document, element } = loadApp({
            console: { warn: (...args) => warnings.push(args.join(" ")), error() {}, log() {} },
        });
        element("metrics-icon").parentElement = fakeElement("");
        Object.defineProperty(document, "querySelector", {
            configurable: true,
            get() {
                throw new Error("querySelector getter boom");
            },
        });
        assert.doesNotThrow(() => context.initDOMEventListeners());
        assert.ok(warnings.some((w) => w.includes("Could not access document.querySelector")));
        assert.ok(Array.isArray(element("audioFileInput").listeners.change));
        assert.ok(Array.isArray(element("fcFileInput").listeners.change));
        assert.ok(Array.isArray(element("avatarFileInput").listeners.change));
        assert.ok(Array.isArray(element("createVoiceBtn").listeners.click));
        assert.ok(Array.isArray(element("recordButton").listeners.click));
        assert.ok(Array.isArray(element("envApiHost").listeners.change));
        assert.ok(Array.isArray(element("liveApiModel").listeners.change));
        assert.ok(Array.isArray(element("transportMode").listeners.change));
        assert.ok(Array.isArray(element("text-message").listeners.keydown));
        assert.ok(Array.isArray(element("metrics-icon").listeners.click));

        let qsReads = 0;
        let qsCalls = 0;
        let qsThis = null;
        Object.defineProperty(document, "querySelector", {
            configurable: true,
            get() {
                qsReads++;
                if (qsReads > 1) throw new Error("querySelector second read");
                return function (selector) {
                    qsCalls++;
                    qsThis = this;
                    return selector === "#connectBtn" ? element("connectBtn") : null;
                };
            },
        });
        assert.doesNotThrow(() => context.initDOMEventListeners());
        assert.equal(qsReads, 1);
        assert.ok(qsCalls > 1);
        assert.equal(qsThis, document);
        assert.ok(Array.isArray(element("connectBtn").listeners.click));
    }

    // 3. getResponseModalityRadios() guards throwing document.querySelectorAll and global document
    //    getters, and reads a one-shot querySelectorAll getter once with document as this.
    {
        const radioAudio = fakeElement("AUDIO", { checked: true });
        const { context, document } = loadApp();
        let qsaReads = 0;
        let qsaThis = null;
        Object.defineProperty(document, "querySelectorAll", {
            configurable: true,
            get() {
                qsaReads++;
                if (qsaReads > 1) throw new Error("querySelectorAll second read");
                return function () {
                    qsaThis = this;
                    return [radioAudio];
                };
            },
        });
        assert.deepEqual(Array.from(context.getResponseModalityRadios()), [radioAudio]);
        assert.equal(qsaReads, 1);
        assert.equal(qsaThis, document);

        Object.defineProperty(document, "querySelectorAll", {
            configurable: true,
            get() {
                throw new Error("querySelectorAll getter boom");
            },
        });
        assert.deepEqual(Array.from(context.getResponseModalityRadios()), []);
        assert.equal(context.getSelectedResponseModality(), "VIDEO");
        assert.doesNotThrow(() => context.saveSettings());
        assert.doesNotThrow(() => context.restoreSettings());

        Object.defineProperty(context, "document", {
            configurable: true,
            get() {
                throw new Error("global document getter boom");
            },
        });
        assert.deepEqual(Array.from(context.getResponseModalityRadios()), []);
    }

    // 4. downloadBlob() guards throwing URL.createObjectURL, global URL, and global document getters,
    //    reads one-shot getters once with proper receivers, and still propagates createObjectURL() call errors.
    {
        const warnings = [];
        let createElementCalls = 0;
        const fakeUrlThrowingGetter = {};
        Object.defineProperty(fakeUrlThrowingGetter, "createObjectURL", {
            configurable: true,
            get() {
                throw new Error("createObjectURL getter boom");
            },
        });
        const { context, document } = loadApp({
            console: { warn: (...args) => warnings.push(args.join(" ")), error() {}, log() {} },
            URL: fakeUrlThrowingGetter,
        });
        document.createElement = () => {
            createElementCalls++;
            return fakeElement("");
        };
        assert.doesNotThrow(() => context.downloadBlob("blob-getter-throw", "clip.mp4"));
        assert.equal(createElementCalls, 0);
        assert.ok(warnings.some((w) => w.includes("Could not create download link")));

        // One-shot getters for URL.createObjectURL, document.createElement, a.click, and URL.revokeObjectURL.
        let createUrlReads = 0;
        let createUrlThis = null;
        let revokeUrlReads = 0;
        let revokeUrlThis = null;
        let createElReads = 0;
        let createElThis = null;
        let clickReads = 0;
        let clickThis = null;
        const createdUrls = [];
        const revokedUrls = [];
        const oneShotUrl = {};
        Object.defineProperty(oneShotUrl, "createObjectURL", {
            configurable: true,
            get() {
                createUrlReads++;
                if (createUrlReads > 1) throw new Error("createObjectURL second read");
                return function (blob) {
                    createUrlThis = this;
                    createdUrls.push(blob);
                    return "blob:one-shot";
                };
            },
        });
        Object.defineProperty(oneShotUrl, "revokeObjectURL", {
            configurable: true,
            get() {
                revokeUrlReads++;
                if (revokeUrlReads > 1) throw new Error("revokeObjectURL second read");
                return function (url) {
                    revokeUrlThis = this;
                    revokedUrls.push(url);
                };
            },
        });
        context.URL = oneShotUrl;
        let anchor = null;
        Object.defineProperty(document, "createElement", {
            configurable: true,
            get() {
                createElReads++;
                if (createElReads > 1) throw new Error("createElement second read");
                return function () {
                    createElThis = this;
                    anchor = fakeElement("");
                    Object.defineProperty(anchor, "click", {
                        configurable: true,
                        get() {
                            clickReads++;
                            if (clickReads > 1) throw new Error("click second read");
                            return function () {
                                clickThis = this;
                            };
                        },
                    });
                    return anchor;
                };
            },
        });
        assert.doesNotThrow(() => context.downloadBlob("blob-one-shot", "one-shot.mp4"));
        assert.equal(createUrlReads, 1);
        assert.equal(createUrlThis, oneShotUrl);
        assert.equal(revokeUrlReads, 1);
        assert.equal(revokeUrlThis, oneShotUrl);
        assert.equal(createElReads, 1);
        assert.equal(createElThis, document);
        assert.equal(clickReads, 1);
        assert.equal(clickThis, anchor);
        assert.deepEqual(createdUrls, ["blob-one-shot"]);
        assert.deepEqual(revokedUrls, ["blob:one-shot"]);

        // Actual createObjectURL(blob) call error still propagates.
        context.URL = {
            createObjectURL() {
                throw new Error("createObjectURL call boom");
            },
            revokeObjectURL() {},
        };
        Object.defineProperty(document, "createElement", {
            configurable: true,
            writable: true,
            value: () => {
                const a = fakeElement("");
                a.click = () => {};
                return a;
            },
        });
        assert.throws(() => context.downloadBlob("blob-call-err", "err.mp4"), /createObjectURL call boom/);

        // Throwing global URL and document getters return cleanly.
        Object.defineProperty(context, "URL", {
            configurable: true,
            get() {
                throw new Error("global URL getter boom");
            },
        });
        assert.doesNotThrow(() => context.downloadBlob("blob-url-global", "err.mp4"));

        Object.defineProperty(context, "document", {
            configurable: true,
            get() {
                throw new Error("global document getter boom");
            },
        });
        assert.doesNotThrow(() => context.downloadBlob("blob-doc-global", "err.mp4"));
    }
});

test("addMessageToChat() and appendTranscript() guard throwing DOM getters, one-shot getters, and append/textContent throws", () => {
    // 1. Throwing textChat.appendChild, document.createElement, and globalThis.document getters
    //    return null and log without escaping addMessageToChat/newSystemMessage/newErrorMessage.
    {
        const errors = [];
        const { context, element, document } = loadApp({
            console: { error: (...args) => errors.push(args.map(String).join(" ")), warn() {}, log() {} },
        });
        const textChat = element("text-chat");
        Object.defineProperty(textChat, "appendChild", {
            configurable: true,
            get() {
                throw new Error("appendChild getter boom");
            },
        });
        assert.equal(context.addMessageToChat("hello", "system"), null);
        assert.equal(context.newSystemMessage("sys"), null);
        assert.equal(context.newErrorMessage("err"), null);
        assert.ok(errors.some((e) => e.includes("Failed to append chat message") && e.includes("appendChild getter boom")));

        errors.length = 0;
        Object.defineProperty(textChat, "appendChild", {
            configurable: true,
            writable: true,
            value() {},
        });
        Object.defineProperty(document, "createElement", {
            configurable: true,
            get() {
                throw new Error("createElement getter boom");
            },
        });
        assert.equal(context.addMessageToChat("hello", "user"), null);
        assert.equal(context.newSystemMessage("sys"), null);
        assert.equal(context.newErrorMessage("err"), null);
        assert.ok(
            errors.some((e) => e.includes("Failed to append chat message") && e.includes("createElement getter boom"))
        );

        // Global document getter throwing after AppUI.getElement("text-chat") succeeds.
        errors.length = 0;
        const origGetElement = context.AppUI.getElement;
        context.AppUI.getElement = () => textChat;
        Object.defineProperty(context.globalThis, "document", {
            configurable: true,
            get() {
                throw new Error("global document getter boom");
            },
        });
        assert.equal(context.addMessageToChat("after-getElement", "system"), null);
        context.AppUI.getElement = origGetElement;
        assert.ok(
            errors.some(
                (e) => e.includes("Failed to append chat message") && e.includes("global document getter boom")
            )
        );
    }

    // 2. Throwing document.createElement("p") call, line.className setter, line.textContent setter,
    //    and textChat.appendChild(line) call return null and log cleanly.
    {
        const errors = [];
        const { context, element, document } = loadApp({
            console: { error: (...args) => errors.push(args.map(String).join(" ")), warn() {}, log() {} },
        });
        const textChat = element("text-chat");

        document.createElement = () => {
            throw new Error("createElement call boom");
        };
        assert.equal(context.addMessageToChat("a", "system"), null);
        assert.ok(errors.some((e) => e.includes("Failed to append chat message") && e.includes("createElement call boom")));

        errors.length = 0;
        document.createElement = () => ({
            set className(_) {
                throw new Error("className setter boom");
            },
        });
        assert.equal(context.addMessageToChat("b", "user"), null);
        assert.ok(errors.some((e) => e.includes("Failed to append chat message") && e.includes("className setter boom")));

        errors.length = 0;
        document.createElement = () => ({
            className: "",
            set textContent(_) {
                throw new Error("line textContent setter boom");
            },
        });
        assert.equal(context.addMessageToChat("c", "model"), null);
        assert.ok(
            errors.some((e) => e.includes("Failed to append chat message") && e.includes("line textContent setter boom"))
        );

        errors.length = 0;
        document.createElement = () => fakeElement("");
        textChat.appendChild = () => {
            throw new Error("appendChild call boom");
        };
        assert.equal(context.newErrorMessage("d"), null);
        assert.ok(errors.some((e) => e.includes("Failed to append chat message") && e.includes("appendChild call boom")));
    }

    // 3. One-shot getters for textChat.appendChild and document.createElement are read once with proper receivers.
    {
        const { context, element, document } = loadApp();
        const textChat = element("text-chat");
        let appendReads = 0;
        let appendThis = null;
        let createReads = 0;
        let createThis = null;
        const appended = [];
        Object.defineProperty(textChat, "appendChild", {
            configurable: true,
            get() {
                appendReads++;
                if (appendReads > 1) throw new Error("appendChild second read");
                return function (node) {
                    appendThis = this;
                    appended.push(node);
                    return node;
                };
            },
        });
        Object.defineProperty(document, "createElement", {
            configurable: true,
            get() {
                createReads++;
                if (createReads > 1) throw new Error("createElement second read");
                return function (tag) {
                    createThis = this;
                    const el = fakeElement("");
                    el.tagName = tag;
                    return el;
                };
            },
        });
        const line = context.addMessageToChat("one-shot ok", "user");
        assert.ok(line);
        assert.equal(appendReads, 1);
        assert.equal(appendThis, textChat);
        assert.equal(createReads, 1);
        assert.equal(createThis, document);
        assert.equal(appended.length, 1);
        assert.equal(appended[0].className, "chat-line chat-user");
        assert.equal(appended[0].textContent, "one-shot ok");
    }

    // 4. appendTranscript() catches throwing line.textContent getter/setter (skipping scrollToBottom)
    //    and reads a one-shot line.textContent getter once while preserving sentence spacing.
    {
        const errors = [];
        const { context, element } = loadApp({
            console: { error: (...args) => errors.push(args.map(String).join(" ")), warn() {}, log() {} },
        });
        const textChat = element("text-chat");
        let scrollWrites = 0;
        textChat.scrollHeight = 100;
        textChat.clientHeight = 100;
        Object.defineProperty(textChat, "scrollTop", {
            configurable: true,
            get() {
                return 0;
            },
            set() {
                scrollWrites++;
            },
        });

        // Throwing textContent getter.
        context.ChatState.transcriptLines.output = {
            isConnected: true,
            get textContent() {
                throw new Error("transcript textContent get boom");
            },
        };
        assert.doesNotThrow(() => context.appendTranscript("output", "hello"));
        assert.equal(scrollWrites, 0);
        assert.ok(
            errors.some(
                (e) => e.includes("Failed to update transcript line") && e.includes("transcript textContent get boom")
            )
        );

        // Throwing textContent setter.
        errors.length = 0;
        context.ChatState.transcriptLines.output = {
            isConnected: true,
            get textContent() {
                return "Gemini: Hi.";
            },
            set textContent(_) {
                throw new Error("transcript textContent set boom");
            },
        };
        assert.doesNotThrow(() => context.appendTranscript("output", "Next"));
        assert.equal(scrollWrites, 0);
        assert.ok(
            errors.some(
                (e) => e.includes("Failed to update transcript line") && e.includes("transcript textContent set boom")
            )
        );

        // One-shot textContent getter: read once, spacing added, scrollToBottom runs.
        errors.length = 0;
        let textReads = 0;
        let writtenText = "";
        context.ChatState.transcriptLines.output = {
            isConnected: true,
            get textContent() {
                textReads++;
                if (textReads > 1) throw new Error("textContent second read");
                return "Gemini: Done.";
            },
            set textContent(value) {
                writtenText = value;
            },
        };
        assert.doesNotThrow(() => context.appendTranscript("output", "Next"));
        assert.equal(textReads, 1);
        assert.equal(writtenText, "Gemini: Done. Next");
        assert.equal(scrollWrites, 1);
        assert.equal(errors.length, 0);
    }
});

test("newUserMessage(), addBrandedVoice(), and setMaterialSelect() guard throwing and one-shot method/global getters", () => {
    // 1. newUserMessage(): throwing api.sendTextMessage getter shows error modal and keeps text;
    //    one-shot getter is read once with api as receiver.
    {
        const errors = [];
        const { context, element } = loadApp({
            console: { error: (...args) => errors.push(args.map(String).join(" ")), warn() {}, log() {} },
        });
        const input = element("text-message");
        const dialog = element("dialog");
        const dialogMessage = element("dialogMessage");
        let dialogShown = 0;
        dialog.show = () => {
            dialogShown++;
        };

        input.value = "keep me";
        context.AppState.geminiLiveApi = {
            get sendTextMessage() {
                throw new Error("sendTextMessage getter boom");
            },
        };
        assert.doesNotThrow(() => context.newUserMessage());
        assert.equal(input.value, "keep me");
        assert.equal(dialogShown, 1);
        assert.match(dialogMessage.textContent, /Could not send message: sendTextMessage getter boom/);
        assert.ok(
            errors.some((e) => e.includes("Failed to send text message") && e.includes("sendTextMessage getter boom"))
        );

        // One-shot getter returning a function: read once, receiver bound, input cleared.
        errors.length = 0;
        let sendReads = 0;
        let sendThis = null;
        const sentTexts = [];
        const api = {
            get sendTextMessage() {
                sendReads++;
                if (sendReads > 1) throw new Error("sendTextMessage second read");
                return function (text) {
                    sendThis = this;
                    sentTexts.push(text);
                    return true;
                };
            },
        };
        context.AppState.geminiLiveApi = api;
        assert.doesNotThrow(() => context.newUserMessage());
        assert.equal(sendReads, 1);
        assert.equal(sendThis, api);
        assert.deepEqual(sentTexts, ["keep me"]);
        assert.equal(input.value, "");
        assert.equal(errors.length, 0);

        // One-shot non-function getter: read once, falls through to not-ready modal, keeps text.
        let nonFnReads = 0;
        input.value = "still here";
        context.AppState.geminiLiveApi = {
            get sendTextMessage() {
                nonFnReads++;
                if (nonFnReads > 1) throw new Error("nonFn second read");
                return null;
            },
        };
        assert.doesNotThrow(() => context.newUserMessage());
        assert.equal(nonFnReads, 1);
        assert.equal(input.value, "still here");
        assert.equal(dialogShown, 2);
    }

    // 2. addBrandedVoice(): throwing globalThis.document, dropdown.appendChild, and
    //    document.createElement getters return false without mutating state; one-shot getters succeed.
    {
        const errors = [];
        const { context, element, document } = loadApp({
            console: { error: (...args) => errors.push(args.map(String).join(" ")), warn() {}, log() {} },
        });
        const dropdown = element("voice-dropdown");
        const origGetControl = context.AppUI.getControl;
        context.AppUI.getControl = (id) => (id === "voice-dropdown" ? dropdown : origGetControl.call(context.AppUI, id));

        // Throwing globalThis.document getter.
        const origDoc = context.globalThis.document;
        Object.defineProperty(context.globalThis, "document", {
            configurable: true,
            get() {
                throw new Error("global document getter boom");
            },
        });
        const attemptBefore = context.AppState.voiceAttempt;
        assert.equal(context.addBrandedVoice("HostileDoc", "AQID"), false);
        assert.equal(context.BrandedVoices.size, 0);
        assert.equal(context.AppState.voiceAttempt, attemptBefore);
        assert.ok(
            errors.some((e) => e.includes("Could not add branded voice option") && e.includes("global document getter boom"))
        );

        // Undefined globalThis.document returns false quietly without logging.
        errors.length = 0;
        Object.defineProperty(context.globalThis, "document", {
            configurable: true,
            writable: true,
            value: undefined,
        });
        assert.equal(context.addBrandedVoice("NoDoc", "AQID"), false);
        assert.equal(errors.length, 0);

        // Restore document and test throwing dropdown.appendChild and document.createElement getters.
        Object.defineProperty(context.globalThis, "document", {
            configurable: true,
            writable: true,
            value: origDoc,
        });
        Object.defineProperty(dropdown, "appendChild", {
            configurable: true,
            get() {
                throw new Error("dropdown appendChild getter boom");
            },
        });
        assert.equal(context.addBrandedVoice("BadAppend", "AQID"), false);
        assert.equal(context.BrandedVoices.size, 0);
        assert.ok(
            errors.some(
                (e) => e.includes("Could not add branded voice option") && e.includes("dropdown appendChild getter boom")
            )
        );

        errors.length = 0;
        const dropdownChildren = [];
        Object.defineProperty(dropdown, "appendChild", {
            configurable: true,
            writable: true,
            value(node) {
                dropdownChildren.push(node);
                return node;
            },
        });
        Object.defineProperty(document, "createElement", {
            configurable: true,
            get() {
                throw new Error("doc createElement getter boom");
            },
        });
        assert.equal(context.addBrandedVoice("BadCreate", "AQID"), false);
        assert.equal(context.BrandedVoices.size, 0);
        assert.ok(
            errors.some(
                (e) => e.includes("Could not add branded voice option") && e.includes("doc createElement getter boom")
            )
        );

        // One-shot globalThis.document, document.createElement, and dropdown.appendChild getters.
        errors.length = 0;
        let docReads = 0;
        let createReads = 0;
        let createThis = null;
        let appendReads = 0;
        let appendThis = null;
        const appended = [];
        const oneShotDoc = {};
        Object.defineProperty(oneShotDoc, "createElement", {
            configurable: true,
            get() {
                createReads++;
                if (createReads > 1) throw new Error("createElement second read");
                return function (tag) {
                    createThis = this;
                    const opt = fakeElement("");
                    opt.tagName = tag;
                    return opt;
                };
            },
        });
        Object.defineProperty(context.globalThis, "document", {
            configurable: true,
            get() {
                docReads++;
                if (docReads > 1) throw new Error("document second read");
                return oneShotDoc;
            },
        });
        Object.defineProperty(dropdown, "appendChild", {
            configurable: true,
            get() {
                appendReads++;
                if (appendReads > 1) throw new Error("appendChild second read");
                return function (node) {
                    appendThis = this;
                    appended.push(node);
                    return node;
                };
            },
        });
        assert.equal(context.addBrandedVoice("OneShot", "AQID"), true);
        assert.equal(docReads, 1);
        assert.equal(createReads, 1);
        assert.equal(createThis, oneShotDoc);
        assert.equal(appendReads, 1);
        assert.equal(appendThis, dropdown);
        assert.equal(appended.length, 1);
        assert.equal(appended[0].textContent, "OneShot");
        assert.equal(context.BrandedVoices.get("custom-1"), "AQID");
        assert.equal(errors.length, 0);

        context.AppUI.getControl = origGetControl;
    }

    // 3. setMaterialSelect(): throwing globalThis.requestAnimationFrame, globalThis.document,
    //    replaceChildren, createElement, appendChild getters are isolated; one-shot getters work.
    {
        const errors = [];
        const { context } = loadApp({
            console: { error: (...args) => errors.push(args.map(String).join(" ")), warn() {}, log() {} },
        });

        // Throwing globalThis.requestAnimationFrame getter still populates and sets value.
        Object.defineProperty(context.globalThis, "requestAnimationFrame", {
            configurable: true,
            get() {
                throw new Error("global rAF getter boom");
            },
        });
        const select1 = fakeElement("");
        select1.children = [];
        select1.appendChild = (node) => {
            select1.children.push(node);
            return node;
        };
        assert.doesNotThrow(() =>
            context.setMaterialSelect(
                [
                    { id: "cam-1", name: "Cam 1" },
                    { id: "cam-2", name: "Cam 2" },
                ],
                select1
            )
        );
        assert.equal(select1.value, "cam-1");
        assert.equal(select1.children.length, 2);
        assert.ok(
            errors.some((e) => e.includes("Failed to schedule select value sync") && e.includes("global rAF getter boom"))
        );

        // Throwing globalThis.document getter still clears, sets value, and schedules rAF.
        errors.length = 0;
        let rafScheduled = 0;
        Object.defineProperty(context.globalThis, "requestAnimationFrame", {
            configurable: true,
            writable: true,
            value(fn) {
                rafScheduled++;
                fn();
            },
        });
        Object.defineProperty(context.globalThis, "document", {
            configurable: true,
            get() {
                throw new Error("select global doc getter boom");
            },
        });
        const select2 = fakeElement("old");
        let cleared = false;
        select2.replaceChildren = () => {
            cleared = true;
        };
        assert.doesNotThrow(() => context.setMaterialSelect([{ id: "mic-1", name: "Mic 1" }], select2));
        assert.equal(cleared, true);
        assert.equal(select2.value, "mic-1");
        assert.equal(rafScheduled, 1);
        assert.ok(
            errors.some(
                (e) => e.includes("Failed to populate select options") && e.includes("select global doc getter boom")
            )
        );

        // One-shot getters for replaceChildren, document, createElement, select.appendChild,
        // option.appendChild, and requestAnimationFrame each read once with proper receivers.
        errors.length = 0;
        let replaceReads = 0;
        let replaceThis = null;
        let docReads = 0;
        let createReads = 0;
        let createThis = null;
        let selectAppendReads = 0;
        let selectAppendThis = null;
        let optionAppendReads = 0;
        let optionAppendThis = null;
        let rafReads = 0;
        let rafThis = null;
        const rafCallbacks = [];
        const appendedOptions = [];

        const oneShotDoc = {};
        Object.defineProperty(oneShotDoc, "createElement", {
            configurable: true,
            get() {
                createReads++;
                if (createReads > 1) throw new Error("setMaterialSelect createElement second read");
                return function (tag) {
                    createThis = this;
                    const el = fakeElement("");
                    el.tagName = tag;
                    el.children = [];
                    if (tag === "md-select-option") {
                        Object.defineProperty(el, "appendChild", {
                            configurable: true,
                            get() {
                                optionAppendReads++;
                                if (optionAppendReads > 1) throw new Error("option appendChild second read");
                                return function (child) {
                                    optionAppendThis = this;
                                    el.children.push(child);
                                    return child;
                                };
                            },
                        });
                    }
                    return el;
                };
            },
        });
        Object.defineProperty(context.globalThis, "document", {
            configurable: true,
            get() {
                docReads++;
                if (docReads > 1) throw new Error("setMaterialSelect document second read");
                return oneShotDoc;
            },
        });
        Object.defineProperty(context.globalThis, "requestAnimationFrame", {
            configurable: true,
            get() {
                rafReads++;
                if (rafReads > 1) throw new Error("requestAnimationFrame second read");
                return function (cb) {
                    rafThis = this;
                    rafCallbacks.push(cb);
                };
            },
        });

        const select3 = fakeElement("cam-a");
        Object.defineProperty(select3, "replaceChildren", {
            configurable: true,
            get() {
                replaceReads++;
                if (replaceReads > 1) throw new Error("replaceChildren second read");
                return function () {
                    replaceThis = this;
                };
            },
        });
        Object.defineProperty(select3, "appendChild", {
            configurable: true,
            get() {
                selectAppendReads++;
                if (selectAppendReads > 1) throw new Error("select appendChild second read");
                return function (node) {
                    selectAppendThis = this;
                    appendedOptions.push(node);
                    return node;
                };
            },
        });

        assert.doesNotThrow(() => context.setMaterialSelect([{ id: "cam-a", name: "Cam A" }], select3));
        assert.equal(replaceReads, 1);
        assert.equal(replaceThis, select3);
        assert.equal(docReads, 1);
        assert.equal(createReads, 1);
        assert.equal(createThis, oneShotDoc);
        assert.equal(selectAppendReads, 1);
        assert.equal(selectAppendThis, select3);
        assert.equal(optionAppendReads, 1);
        assert.equal(optionAppendThis, appendedOptions[0]);
        assert.equal(rafReads, 1);
        assert.equal(rafThis, context.globalThis);
        assert.equal(appendedOptions.length, 1);
        assert.equal(appendedOptions[0].children[0].textContent, "Cam A");
        assert.equal(select3.value, "cam-a");
        assert.equal(rafCallbacks.length, 1);
        assert.doesNotThrow(() => rafCallbacks[0]());
        assert.equal(errors.length, 0);

        // Absent requestAnimationFrame logs no error and still sets select value.
        delete context.globalThis.requestAnimationFrame;
        Object.defineProperty(context.globalThis, "document", {
            configurable: true,
            writable: true,
            value: { createElement: () => fakeElement("") },
        });
        const select4 = fakeElement("");
        assert.doesNotThrow(() => context.setMaterialSelect([{ id: "x", name: "X" }], select4));
        assert.equal(select4.value, "x");
        assert.equal(errors.length, 0);
    }
});

test("stopConnectionTimer(), simulateFunctionResponse(), and handleRecordClick() guard clearInterval/clearTimeout throws and timer ID 0", async () => {
    // 1. stopConnectionTimer(): timer ID 0 is cleared, null/undefined skipped, and throwing/missing
    //    clearInterval does not abort stopConnectionTimer(), startConnectionTimer(), SETUP COMPLETE,
    //    or handleSessionResumptionReconnect().
    {
        let nextIntervalId = 0;
        let returnIntervalId = null;
        const clearedIntervals = [];
        let throwClearInterval = false;
        const { context, element } = loadApp({
            setInterval: () => (returnIntervalId !== null ? returnIntervalId : nextIntervalId++),
            clearInterval: (id) => {
                clearedIntervals.push(id);
                if (throwClearInterval) throw new Error("clearInterval boom");
            },
        });

        // Timer ID 0 is cleared; a second stopConnectionTimer() is a no-op (state cleared first).
        context.startConnectionTimer();
        context.stopConnectionTimer();
        context.stopConnectionTimer();
        assert.deepEqual(clearedIntervals, [0]);

        // Throwing clearInterval does not escape stopConnectionTimer(), startConnectionTimer(),
        // SETUP COMPLETE handling, or handleSessionResumptionReconnect().
        context.startConnectionTimer(); // id 1
        throwClearInterval = true;
        assert.doesNotThrow(() => context.stopConnectionTimer());
        assert.deepEqual(clearedIntervals, [0, 1]);
        // Timer state was cleared before clearInterval threw, so another stop does not re-invoke it.
        assert.doesNotThrow(() => context.stopConnectionTimer());
        assert.deepEqual(clearedIntervals, [0, 1]);

        // startConnectionTimer() calling stopConnectionTimer() with throwing clearInterval still starts a new timer.
        context.startConnectionTimer(); // id 2
        assert.doesNotThrow(() => context.startConnectionTimer()); // clears 2 (throws), starts 3
        assert.deepEqual(clearedIntervals, [0, 1, 2]);
        assert.equal(element("connection-age").textContent, "0:00");

        // SETUP COMPLETE and handleSessionResumptionReconnect() succeed despite throwing clearInterval.
        let resumeCalls = 0;
        context.AppState.geminiLiveApi = {
            transportMode: "websocket",
            latestResumptionHandle: "h1",
            resume: async () => {
                resumeCalls++;
            },
            onErrorMessage() {},
        };
        assert.doesNotThrow(() => context.handleReceiveResponse({ type: "SETUP COMPLETE" })); // clears 3 (throws), starts 4
        assert.deepEqual(clearedIntervals, [0, 1, 2, 3]);
        await assert.doesNotReject(() => context.handleSessionResumptionReconnect()); // clears 4 (throws)
        assert.deepEqual(clearedIntervals, [0, 1, 2, 3, 4]);
        assert.equal(resumeCalls, 1);

        // Undefined/null timer IDs skip clearInterval, and missing clearInterval is guarded.
        throwClearInterval = false;
        returnIntervalId = undefined;
        context.startConnectionTimer();
        assert.doesNotThrow(() => context.stopConnectionTimer());
        assert.deepEqual(clearedIntervals, [0, 1, 2, 3, 4]);

        returnIntervalId = null;
        nextIntervalId = 9;
        context.startConnectionTimer();
        delete context.globalThis.clearInterval;
        assert.doesNotThrow(() => context.stopConnectionTimer());
    }

    // 2. simulateFunctionResponse() and handleFunctionCallRequest(): timer ID 0 is cleared,
    //    null/undefined skipped, and throwing/missing clearTimeout preserves { result }, { error },
    //    and null returns while delivering toolResponse and clearing pendingFunctionCalls.
    {
        const clearedTimeouts = [];
        let nextTimeoutId = 0;
        let returnTimeoutId = null;
        let throwClearTimeout = false;
        const sent = [];
        const posts = [];
        const { context } = loadApp({
            AbortController,
            setTimeout: () => (returnTimeoutId !== null ? returnTimeoutId : nextTimeoutId++),
            clearTimeout: (id) => {
                clearedTimeouts.push(id);
                if (throwClearTimeout) throw new Error("clearTimeout boom");
            },
        });
        const ws = {};
        const api = {
            frUrl: "/api/post_endpoint",
            sessionId: "s-timer",
            webSocket: ws,
            toolBehavior: "BLOCKING",
            sendPostRequest: () =>
                new Promise((resolve, reject) => {
                    posts.push({ resolve, reject });
                }),
            sendMessage: (msg) => {
                sent.push(msg);
                return true;
            },
        };
        context.AppState.geminiLiveApi = api;

        // Timer ID 0 is cleared on normal completion.
        const c0 = { controller: new AbortController(), cancelled: false };
        const p0 = context.simulateFunctionResponse({ id: "f0", name: "fn0", args: {} }, "s-timer", ws, c0);
        posts[0].resolve({ ok: true });
        assert.deepEqual(JSON.parse(JSON.stringify(await p0)), { result: { ok: true } });
        assert.deepEqual(clearedTimeouts, [0]);

        // Throwing clearTimeout preserves { result }, { error }, and null (cancelled) returns.
        throwClearTimeout = true;
        const c1 = { controller: new AbortController(), cancelled: false };
        const p1 = context.simulateFunctionResponse({ id: "f1", name: "fn1", args: {} }, "s-timer", ws, c1);
        posts[1].resolve({ answer: 42 });
        assert.deepEqual(JSON.parse(JSON.stringify(await p1)), { result: { answer: 42 } });

        const c2 = { controller: new AbortController(), cancelled: false };
        const p2 = context.simulateFunctionResponse({ id: "f2", name: "fn2", args: {} }, "s-timer", ws, c2);
        posts[2].reject(new Error("sim failed"));
        assert.deepEqual(JSON.parse(JSON.stringify(await p2)), { error: "sim failed" });

        const c3 = { controller: new AbortController(), cancelled: true };
        const p3 = context.simulateFunctionResponse({ id: "f3", name: "fn3", args: {} }, "s-timer", ws, c3);
        posts[3].reject(new Error("cancelled"));
        assert.equal(await p3, null);
        assert.deepEqual(clearedTimeouts, [0, 1, 2, 3]);

        // Multi-call batch via handleFunctionCallRequest() completes, cleans pendingFunctionCalls
        // and activeFunctionCalls, and sends toolResponse even when clearTimeout throws.
        const batch = context.handleFunctionCallRequest([
            { id: "b1", name: "first", args: { a: 1 } },
            { id: "b2", name: "second", args: { b: 2 } },
        ]);
        posts[4].resolve({ v: 1 });
        await new Promise((r) => setImmediate(r));
        posts[5].resolve({ v: 2 });
        await assert.doesNotReject(() => batch);
        assert.equal(context.pendingFunctionCalls.size, 0);
        assert.equal(context.activeFunctionCalls.size, 0);
        assert.deepEqual(JSON.parse(JSON.stringify(sent)), [
            {
                toolResponse: {
                    functionResponses: [
                        { id: "b1", name: "first", response: { result: { v: 1 } } },
                        { id: "b2", name: "second", response: { result: { v: 2 } } },
                    ],
                },
            },
        ]);

        // Undefined timer ID skips clearTimeout, and missing clearTimeout is guarded.
        throwClearTimeout = false;
        returnTimeoutId = undefined;
        const c4 = { controller: new AbortController(), cancelled: false };
        const p4 = context.simulateFunctionResponse({ id: "f4", name: "fn4", args: {} }, "s-timer", ws, c4);
        posts[6].resolve({ ok: "undef" });
        assert.deepEqual(JSON.parse(JSON.stringify(await p4)), { result: { ok: "undef" } });
        assert.deepEqual(clearedTimeouts, [0, 1, 2, 3, 4, 5]);

        returnTimeoutId = null;
        nextTimeoutId = 10;
        delete context.globalThis.clearTimeout;
        const c5 = { controller: new AbortController(), cancelled: false };
        const p5 = context.simulateFunctionResponse({ id: "f5", name: "fn5", args: {} }, "s-timer", ws, c5);
        posts[7].resolve({ ok: "missing" });
        assert.deepEqual(JSON.parse(JSON.stringify(await p5)), { result: { ok: "missing" } });
    }

    // 3. handleRecordClick(): timer ID 0 is cleared, null/undefined skipped, and throwing/missing
    //    clearTimeout in cleanupTake() does not leak recording state or break error handling or onstop.
    {
        const clearedTimeouts = [];
        let nextTimeoutId = 0;
        let returnTimeoutId = null;
        let throwClearTimeout = false;
        let throwOnStart = false;
        const recorders = [];

        class RecorderStub {
            constructor(stream) {
                this.stream = stream;
                this.mimeType = "audio/webm";
                this.state = "inactive";
                recorders.push(this);
            }
            start() {
                if (throwOnStart) throw new Error("recorder start boom");
                this.state = "recording";
            }
            stop() {
                this.state = "inactive";
            }
        }

        const devices = fakeRecordingDevices();
        const { context, element } = loadApp({
            ...devices.globals,
            MediaRecorder: RecorderStub,
            Blob,
            FileReader: FakeFileReader,
            OfflineAudioContext: fakeOfflineAudioContext(11),
            setTimeout: () => (returnTimeoutId !== null ? returnTimeoutId : nextTimeoutId++),
            clearTimeout: (id) => {
                clearedTimeouts.push(id);
                if (throwClearTimeout) throw new Error("record clearTimeout boom");
            },
        });
        context.openModal();
        element("newVoiceName").value = "TimerVoice";

        // 3a. Timer ID 0 is cleared on onstop.
        const take0 = context.handleRecordClick();
        devices.prompts[0].grant();
        await take0;
        recorders[0].ondataavailable({ data: new Blob([new Uint8Array([1, 2, 3])], { type: "audio/webm" }) });
        context.AppState.isRecording = false;
        await assert.doesNotReject(() => recorders[0].onstop());
        assert.deepEqual(clearedTimeouts, [0]);
        assert.equal(context.AppState.mediaRecorder, null);
        assert.equal(context.AppState.cancelRecording, null);
        assert.equal(context.AppState.cleanupRecording, null);
        assert.equal(devices.prompts[0].track.stopped, true);

        // 3b. Throwing clearTimeout during recorder.start() failure still cleans state, stops tracks,
        //     and reports the start error modal without rejecting.
        context.openModal();
        element("newVoiceName").value = "FailStartVoice";
        throwOnStart = true;
        throwClearTimeout = true;
        const take1 = context.handleRecordClick();
        devices.prompts[1].grant();
        await assert.doesNotReject(() => take1);
        assert.deepEqual(clearedTimeouts, [0, 1]);
        assert.equal(context.AppState.isRecording, false);
        assert.equal(context.AppState.mediaRecorder, null);
        assert.equal(context.AppState.cancelRecording, null);
        assert.equal(context.AppState.cleanupRecording, null);
        assert.equal(devices.prompts[1].track.stopped, true);
        assert.match(element("dialogMessage").textContent, /recorder start boom/);

        // 3c. Throwing clearTimeout during normal recorder.onstop still clears recording state
        //     and completes saving the branded voice.
        throwOnStart = false;
        element("dialogMessage").textContent = "";
        const take2 = context.handleRecordClick();
        devices.prompts[2].grant();
        await take2;
        recorders[2].ondataavailable({ data: new Blob([new Uint8Array([4, 5, 6])], { type: "audio/webm" }) });
        context.AppState.isRecording = false;
        await assert.doesNotReject(() => recorders[2].onstop());
        assert.deepEqual(clearedTimeouts, [0, 1, 2]);
        assert.equal(context.AppState.mediaRecorder, null);
        assert.equal(context.AppState.cancelRecording, null);
        assert.equal(context.AppState.cleanupRecording, null);
        assert.equal(devices.prompts[2].track.stopped, true);
        assert.equal(context.BrandedVoices.size, 2);
        assert.match(
            element("dialogMessage").textContent,
            /New branded voice "FailStartVoice" has been created and selected\./
        );

        // 3d. Undefined timer ID skips clearTimeout, and missing clearTimeout is guarded.
        throwClearTimeout = false;
        returnTimeoutId = undefined;
        context.openModal();
        element("newVoiceName").value = "UndefTimerVoice";
        const take3 = context.handleRecordClick();
        devices.prompts[3].grant();
        await take3;
        context.AppState.isRecording = false;
        await assert.doesNotReject(() => recorders[3].onstop());
        assert.deepEqual(clearedTimeouts, [0, 1, 2]);

        returnTimeoutId = null;
        nextTimeoutId = 7;
        delete context.globalThis.clearTimeout;
        context.openModal();
        element("newVoiceName").value = "MissingClearVoice";
        const take4 = context.handleRecordClick();
        devices.prompts[4].grant();
        await take4;
        context.AppState.isRecording = false;
        await assert.doesNotReject(() => recorders[4].onstop());
        assert.equal(context.AppState.mediaRecorder, null);
        assert.equal(context.AppState.cancelRecording, null);
        assert.equal(context.AppState.cleanupRecording, null);
    }
});

test('setAppStatus("disconnected") and releaseSavedVideoLinks() guard throwing slots and one-shot method getters', () => {
    // 1. releaseSavedVideoLinks(): throwing array slot, throwing Symbol.iterator, and throwing
    //    savedVideoLinks/URL/removeAttribute getters do not escape or skip remaining links;
    //    one-shot URL.revokeObjectURL and link.removeAttribute getters are read once with receivers.
    {
        const revoked = [];
        const removedAttrs = [];
        let revokeGetterReads = 0;
        let revokeThis = null;
        const fakeUrl = {};
        Object.defineProperty(fakeUrl, "revokeObjectURL", {
            configurable: true,
            get() {
                revokeGetterReads++;
                if (revokeGetterReads > 1) throw new Error("revokeObjectURL second read");
                return function (url) {
                    revokeThis = this;
                    revoked.push(url);
                };
            },
        });

        const { context } = loadApp({ URL: fakeUrl });

        const makeOneShotLink = (href, text) => {
            let removeReads = 0;
            const link = {
                href,
                download: `${text}.mp4`,
                textContent: text,
            };
            Object.defineProperty(link, "removeAttribute", {
                configurable: true,
                get() {
                    removeReads++;
                    if (removeReads > 1) throw new Error("removeAttribute second read");
                    return function (attr) {
                        assert.equal(this, link);
                        removedAttrs.push(`${text}:${attr}`);
                        delete this[attr];
                    };
                },
            });
            return { link, getRemoveReads: () => removeReads };
        };

        const first = makeOneShotLink("blob:one", "part 1");
        const third = makeOneShotLink("blob:three", "part 3");
        const hostileLinks = [first.link, null, third.link];
        Object.defineProperty(hostileLinks, 1, {
            configurable: true,
            get() {
                throw new Error("slot 1 boom");
            },
        });
        Object.defineProperty(hostileLinks, Symbol.iterator, {
            configurable: true,
            get() {
                throw new Error("iterator boom");
            },
        });

        context.ChatState.savedVideoLinks = hostileLinks;
        assert.doesNotThrow(() => context.releaseSavedVideoLinks());
        assert.equal(Array.isArray(context.ChatState.savedVideoLinks), true);
        assert.equal(context.ChatState.savedVideoLinks.length, 0);
        assert.equal(revokeGetterReads, 1);
        assert.equal(revokeThis, fakeUrl);
        assert.deepEqual(revoked, ["blob:one", "blob:three"]);
        assert.equal(first.getRemoveReads(), 1);
        assert.equal(third.getRemoveReads(), 1);
        assert.deepEqual(removedAttrs, ["part 1:href", "part 1:download", "part 3:href", "part 3:download"]);
        assert.equal(first.link.textContent, "part 1 (expired)");
        assert.equal(third.link.textContent, "part 3 (expired)");

        // Throwing ChatState.savedVideoLinks getter/setter and throwing global URL getter do not escape.
        Object.defineProperty(context.globalThis, "URL", {
            configurable: true,
            get() {
                throw new Error("global URL getter boom");
            },
        });
        const expiringOnly = makeOneShotLink("blob:four", "part 4");
        context.ChatState.savedVideoLinks = [expiringOnly.link];
        assert.doesNotThrow(() => context.releaseSavedVideoLinks());
        assert.equal(expiringOnly.getRemoveReads(), 1);
        assert.equal(expiringOnly.link.href, undefined);
        assert.equal(expiringOnly.link.textContent, "part 4 (expired)");

        Object.defineProperty(context.ChatState, "savedVideoLinks", {
            configurable: true,
            get() {
                throw new Error("savedVideoLinks getter boom");
            },
            set() {
                throw new Error("savedVideoLinks setter boom");
            },
        });
        assert.doesNotThrow(() => context.releaseSavedVideoLinks());
    }

    // 2. setAppStatus("disconnected"): one-shot getters for getRecordings, clearRecordedChunks,
    //    document.createElement, URL.createObjectURL, line.append, and URL.revokeObjectURL are
    //    each read once with receiver binding, saving all valid parts and revoking failed ones.
    {
        const errors = [];
        const lines = [];
        const created = [];
        const revoked = [];
        let getRecordingsReads = 0;
        let getRecordingsThis = null;
        let clearReads = 0;
        let clearThis = null;
        let clearCalls = 0;
        let createElReads = 0;
        let createElThis = null;
        let createUrlReads = 0;
        let createUrlThis = null;
        let revokeUrlReads = 0;
        let revokeUrlThis = null;
        let lineAppendReads = 0;
        let lineAppendThis = null;

        const fakeUrl = {};
        Object.defineProperty(fakeUrl, "createObjectURL", {
            configurable: true,
            get() {
                createUrlReads++;
                if (createUrlReads > 1) throw new Error("createObjectURL second read");
                return function (blob) {
                    createUrlThis = this;
                    created.push(blob);
                    return `blob:${blob}`;
                };
            },
        });
        Object.defineProperty(fakeUrl, "revokeObjectURL", {
            configurable: true,
            get() {
                revokeUrlReads++;
                if (revokeUrlReads > 1) throw new Error("revokeObjectURL second read");
                return function (url) {
                    revokeUrlThis = this;
                    revoked.push(url);
                };
            },
        });

        const { context, element, document } = loadApp({
            console: { error: (...args) => errors.push(args.map(String).join(" ")), warn() {}, log() {} },
            URL: fakeUrl,
        });

        Object.defineProperty(document, "createElement", {
            configurable: true,
            get() {
                createElReads++;
                if (createElReads > 1) throw new Error("createElement second read");
                return function (tag) {
                    createElThis = this;
                    return fakeElement(tag);
                };
            },
        });

        element("text-chat").appendChild = (node) => {
            node.children = [];
            Object.defineProperty(node, "append", {
                configurable: true,
                get() {
                    lineAppendReads++;
                    if (lineAppendReads > 1) throw new Error("line.append second read");
                    return function (...items) {
                        lineAppendThis = this;
                        const anchor = items.find((x) => x && typeof x === "object");
                        if (anchor && (anchor.href === "blob:fail1" || anchor.href === "blob:fail2")) {
                            throw new Error(`append ${anchor.href} boom`);
                        }
                        this.children.push(...items.filter((x) => typeof x !== "string"));
                    };
                },
            });
            lines.push(node);
            return node;
        };

        const manager = {};
        Object.defineProperty(manager, "getRecordings", {
            configurable: true,
            get() {
                getRecordingsReads++;
                if (getRecordingsReads > 1) throw new Error("getRecordings second read");
                return function () {
                    getRecordingsThis = this;
                    return ["ok1", "fail1", "fail2", "ok2"];
                };
            },
        });
        Object.defineProperty(manager, "clearRecordedChunks", {
            configurable: true,
            get() {
                clearReads++;
                if (clearReads > 1) throw new Error("clearRecordedChunks second read");
                return function () {
                    clearThis = this;
                    clearCalls++;
                };
            },
        });
        context.AppState.liveVideoOutputManager = manager;

        assert.doesNotThrow(() => context.setAppStatus("disconnected"));
        assert.equal(getRecordingsReads, 1);
        assert.equal(getRecordingsThis, manager);
        assert.equal(clearReads, 1);
        assert.equal(clearThis, manager);
        assert.equal(clearCalls, 1);
        assert.equal(createElReads, 1);
        assert.equal(createElThis, document);
        assert.equal(createUrlReads, 1);
        assert.equal(createUrlThis, fakeUrl);
        assert.equal(revokeUrlReads, 1);
        assert.equal(revokeUrlThis, fakeUrl);
        assert.equal(lineAppendReads, 1);
        assert.equal(lineAppendThis, lines[0]);
        assert.deepEqual(created, ["ok1", "fail1", "fail2", "ok2"]);
        assert.deepEqual(revoked, ["blob:fail1", "blob:fail2"]);
        assert.equal(lines.length, 1);
        assert.deepEqual(
            lines[0].children.map((c) => c.href),
            ["blob:ok1", "blob:ok2"]
        );
        assert.equal(context.ChatState.savedVideoLinks.length, 2);
        assert.equal(errors.length, 2);
        assert.match(errors[0], /append blob:fail1 boom/);
        assert.match(errors[1], /append blob:fail2 boom/);
    }
});

test("AppUI.getElement(), AppUI.setSelectDisabled(), AppUI.showModal(), AppUI.setButtonWithIcon(), and setMediaButtonsEnabled() use single bound DOM reads", () => {
    // 0. AppUI.getElement(): one-shot globalThis.document getter is read once.
    {
        const { context, element, document } = loadApp();
        let docReads = 0;
        const expected = element("fcScheduling");
        Object.defineProperty(context.globalThis, "document", {
            configurable: true,
            get() {
                docReads++;
                return docReads === 1 ? document : undefined;
            },
        });
        assert.equal(context.AppUI.getElement("fcScheduling"), expected);
        assert.equal(docReads, 1);
    }

    // 1. AppUI.setSelectDisabled(): one-shot el.setAttribute getter is read once with receiver binding.
    {
        const { context, element } = loadApp();
        const select = element("fcScheduling");
        let reads = 0;
        let receiver = null;
        const attrs = [];
        Object.defineProperty(select, "setAttribute", {
            configurable: true,
            get() {
                reads++;
                if (reads > 1) return undefined;
                return function (name, value) {
                    receiver = this;
                    attrs.push([name, value]);
                };
            },
        });
        assert.doesNotThrow(() => context.AppUI.setSelectDisabled("fcScheduling", true));
        assert.equal(select.disabled, true);
        assert.equal(reads, 1);
        assert.equal(receiver, select);
        assert.deepEqual(attrs, [["aria-disabled", "true"]]);
    }

    // 2. AppUI.showModal(): one-shot dialog.show getter is read once with receiver binding.
    {
        const { context, element } = loadApp();
        const dialog = element("dialog");
        let showReads = 0;
        let showCalls = 0;
        let showReceiver = null;
        Object.defineProperty(dialog, "show", {
            configurable: true,
            get() {
                showReads++;
                if (showReads > 1) return undefined;
                return function () {
                    showReceiver = this;
                    showCalls++;
                };
            },
        });
        assert.doesNotThrow(() => context.AppUI.showModal("Single bound show"));
        assert.equal(element("dialogMessage").textContent, "Single bound show");
        assert.equal(showReads, 1);
        assert.equal(showCalls, 1);
        assert.equal(showReceiver, dialog);
    }

    // 3. AppUI.setButtonWithIcon(): one-shot DOM/global getters are read once with receiver binding,
    //    throwing document.createElement getter still renders the text label, and missing appendChild
    //    falls back to textContent without re-reading globalThis.document.
    {
        const errors = [];
        const { context, element, document } = loadApp({
            console: { error: (...args) => errors.push(args.map(String).join(" ")), warn() {}, log() {} },
        });
        const button = element("recordButton");
        let replaceReads = 0;
        let replaceCalls = 0;
        let replaceReceiver = null;
        let appendReads = 0;
        const appendReceivers = [];
        const appended = [];
        let docReads = 0;
        let createTextReads = 0;
        let createTextReceiver = null;
        let createElReads = 0;
        let createElReceiver = null;
        let spanSetAttrReads = 0;
        let spanSetAttrReceiver = null;
        const spanAttrs = [];

        Object.defineProperty(button, "replaceChildren", {
            configurable: true,
            get() {
                replaceReads++;
                if (replaceReads > 1) return undefined;
                return function () {
                    replaceReceiver = this;
                    replaceCalls++;
                };
            },
        });
        Object.defineProperty(button, "appendChild", {
            configurable: true,
            get() {
                appendReads++;
                if (appendReads > 1) return undefined;
                return function (node) {
                    appendReceivers.push(this);
                    appended.push(node);
                    return node;
                };
            },
        });

        let createdSpan = null;
        const oneShotDoc = {
            getElementById: document.getElementById.bind(document),
        };
        Object.defineProperty(oneShotDoc, "createTextNode", {
            configurable: true,
            get() {
                createTextReads++;
                if (createTextReads > 1) return undefined;
                return function (text) {
                    createTextReceiver = this;
                    return { textContent: text };
                };
            },
        });
        Object.defineProperty(oneShotDoc, "createElement", {
            configurable: true,
            get() {
                createElReads++;
                if (createElReads > 1) return undefined;
                return function (tag) {
                    createElReceiver = this;
                    const span = fakeElement(tag);
                    Object.defineProperty(span, "setAttribute", {
                        configurable: true,
                        get() {
                            spanSetAttrReads++;
                            if (spanSetAttrReads > 1) return undefined;
                            return function (name, value) {
                                spanSetAttrReceiver = this;
                                spanAttrs.push([name, value]);
                            };
                        },
                    });
                    createdSpan = span;
                    return span;
                };
            },
        });

        // Allow 1 read inside AppUI.getElement("recordButton") and 1 read inside setButtonWithIcon().
        Object.defineProperty(context.globalThis, "document", {
            configurable: true,
            get() {
                docReads++;
                return docReads <= 2 ? oneShotDoc : undefined;
            },
        });

        assert.doesNotThrow(() => context.AppUI.setButtonWithIcon("recordButton", "mic", "Record"));
        assert.equal(errors.length, 0);
        assert.equal(replaceReads, 1);
        assert.equal(replaceCalls, 1);
        assert.equal(replaceReceiver, button);
        assert.equal(appendReads, 1);
        assert.equal(docReads, 2);
        assert.equal(createTextReads, 1);
        assert.equal(createTextReceiver, oneShotDoc);
        assert.equal(createElReads, 1);
        assert.equal(createElReceiver, oneShotDoc);
        assert.equal(spanSetAttrReads, 1);
        assert.equal(spanSetAttrReceiver, createdSpan);
        assert.deepEqual(spanAttrs, [["aria-hidden", "true"]]);
        assert.equal(appended.length, 2);
        assert.equal(appendReceivers[0], button);
        assert.equal(appendReceivers[1], button);
        assert.equal(appended[0], createdSpan);
        assert.equal(createdSpan.className, "material-icons");
        assert.equal(createdSpan.textContent, "mic");
        assert.equal(appended[1].textContent, " Record");

        // 3b. Throwing document.createElement getter is isolated so the text label still appends.
        const appendedFallback = [];
        const button2 = element("turnBtn");
        button2.replaceChildren = () => {};
        button2.appendChild = (node) => {
            appendedFallback.push(node);
            return node;
        };
        const throwingCreateElDoc = {
            getElementById: document.getElementById.bind(document),
            createTextNode: (text) => ({ textContent: text }),
        };
        Object.defineProperty(throwingCreateElDoc, "createElement", {
            configurable: true,
            get() {
                throw new Error("createElement getter boom");
            },
        });
        Object.defineProperty(context.globalThis, "document", {
            configurable: true,
            value: throwingCreateElDoc,
        });
        assert.doesNotThrow(() => context.AppUI.setButtonWithIcon("turnBtn", "mic", "Keep label"));
        assert.equal(appendedFallback.length, 1);
        assert.equal(appendedFallback[0].textContent, " Keep label");
        assert.ok(errors.some((e) => e.includes("createElement getter boom")));

        // 3c. Missing appendChild falls back to textContent without reading globalThis.document again.
        let fallbackDocReads = 0;
        const noAppendBtn = fakeElement("md-filled-button");
        delete noAppendBtn.appendChild;
        const origGetElement = context.AppUI.getElement;
        context.AppUI.getElement = () => noAppendBtn;
        Object.defineProperty(context.globalThis, "document", {
            configurable: true,
            get() {
                fallbackDocReads++;
                throw new Error("should not read document");
            },
        });
        try {
            assert.doesNotThrow(() => context.AppUI.setButtonWithIcon("recordButton", "mic", "Plain"));
            assert.equal(fallbackDocReads, 0);
            assert.equal(noAppendBtn.textContent, "Plain");
        } finally {
            context.AppUI.getElement = origGetElement;
        }
    }

    // 4. setMediaButtonsEnabled(): one-shot element.querySelector getter is read once with receiver binding.
    {
        const { context, element } = loadApp();
        const probes = {};
        for (const id of ["micOffBtn", "cameraOffBtn", "screenBtn"]) {
            const container = element(id);
            const iconBtn = fakeElement("md-filled-icon-button");
            iconBtn.disabled = true;
            const state = { reads: 0, receiver: null, selector: null, iconBtn };
            Object.defineProperty(container, "querySelector", {
                configurable: true,
                get() {
                    state.reads++;
                    if (state.reads > 1) return undefined;
                    return function (sel) {
                        state.receiver = this;
                        state.selector = sel;
                        return iconBtn;
                    };
                },
            });
            probes[id] = state;
        }

        assert.doesNotThrow(() => context.setMediaButtonsEnabled(true));
        for (const id of ["micOffBtn", "cameraOffBtn", "screenBtn"]) {
            const state = probes[id];
            assert.equal(state.reads, 1, `${id} querySelector should be read once`);
            assert.equal(state.receiver, element(id));
            assert.equal(state.selector, "md-filled-icon-button");
            assert.equal(state.iconBtn.disabled, false, `${id} icon button should be enabled`);
        }
    }
});

test("handleFunctionCallRequest(), simulateFunctionResponse(), and handleReceiveResponse() use single bound reads and isolate throwing API/event getters", async () => {
    // 1. handleFunctionCallRequest(): one-shot sendMessage getter, sync sendMessage throw,
    //    and throwing api.webSocket / api.sessionId / api.toolBehavior / api.fcScheduling getters.
    {
        const { context, api, posts, errors } = loadFunctionCalls();
        let sendReads = 0;
        let sendReceiver = null;
        const sent = [];
        Object.defineProperty(api, "sendMessage", {
            configurable: true,
            get() {
                sendReads++;
                if (sendReads > 1) return undefined;
                return function (msg) {
                    sendReceiver = this;
                    sent.push(msg);
                    return true;
                };
            },
        });
        const done1 = context.handleFunctionCallRequest([{ id: "c1", name: "lookup", args: { q: 1 } }]);
        assert.equal(posts.length, 1);
        posts[0].resolve({ ok: true });
        await done1;
        assert.equal(sendReads, 1);
        assert.equal(sendReceiver, api);
        assert.equal(sent.length, 1);
        assert.deepEqual(JSON.parse(JSON.stringify(sent[0].toolResponse.functionResponses)), [
            { id: "c1", name: "lookup", response: { result: { ok: true } } },
        ]);
        assert.equal(errors.length, 0);

        // 1b. Sync throw from sendMessage is isolated and logged rather than rejecting uncaught.
        Object.defineProperty(api, "sendMessage", {
            configurable: true,
            writable: true,
            value: () => {
                throw new Error("sendMessage sync boom");
            },
        });
        const done2 = context.handleFunctionCallRequest([{ id: "c2", name: "lookup2", args: {} }]);
        assert.equal(posts.length, 2);
        posts[1].resolve({ ok: 2 });
        await assert.doesNotReject(() => done2);
        assert.ok(errors.some((e) => e.includes("Failed to handle function call request:") && e.includes("sendMessage sync boom")));

        // 1c. Throwing toolBehavior / fcScheduling getters fall back cleanly and still execute the call.
        const sent3 = [];
        api.sendMessage = (msg) => sent3.push(msg);
        Object.defineProperty(api, "toolBehavior", {
            configurable: true,
            get() {
                throw new Error("toolBehavior boom");
            },
        });
        const done3 = context.handleFunctionCallRequest([{ id: "c3", name: "lookup3", args: {} }]);
        assert.equal(posts.length, 3);
        posts[2].resolve({ ok: 3 });
        await assert.doesNotReject(() => done3);
        assert.equal(sent3.length, 1);
        assert.equal(sent3[0].toolResponse.functionResponses[0].response.scheduling, undefined);

        Object.defineProperty(api, "toolBehavior", { configurable: true, value: "NON_BLOCKING" });
        Object.defineProperty(api, "fcScheduling", {
            configurable: true,
            get() {
                throw new Error("fcScheduling boom");
            },
        });
        const done4 = context.handleFunctionCallRequest([{ id: "c4", name: "lookup4", args: {} }]);
        assert.equal(posts.length, 4);
        posts[3].resolve({ ok: 4 });
        await assert.doesNotReject(() => done4);
        assert.equal(sent3.length, 2);
        assert.equal(sent3[1].toolResponse.functionResponses[0].response.scheduling, "WHEN_IDLE");

        // 1d. Throwing api.webSocket / api.sessionId getters at entry or before send resolve cleanly without throwing.
        const { context: ctxWs, api: apiWs, posts: postsWs } = loadFunctionCalls();
        Object.defineProperty(apiWs, "webSocket", {
            configurable: true,
            get() {
                throw new Error("ws entry boom");
            },
        });
        await assert.doesNotReject(() => ctxWs.handleFunctionCallRequest([{ id: "c5", name: "fn5", args: {} }]));
        assert.equal(postsWs.length, 0);

        const { context: ctxWs2, api: apiWs2, posts: postsWs2 } = loadFunctionCalls();
        const origWs = apiWs2.webSocket;
        let wsReads = 0;
        Object.defineProperty(apiWs2, "webSocket", {
            configurable: true,
            get() {
                wsReads++;
                // Read 1: initial snapshot; Read 2: loop check; Read 3: simulateFunctionResponse (not hit on resolve);
                // Read 3 here: post-loop sameConnection check throws.
                if (wsReads >= 3) throw new Error("ws verify boom");
                return origWs;
            },
        });
        const done6 = ctxWs2.handleFunctionCallRequest([{ id: "c6", name: "fn6", args: {} }]);
        assert.equal(postsWs2.length, 1);
        postsWs2[0].resolve({ ok: 6 });
        await assert.doesNotReject(() => done6);
        assert.equal(apiWs2.sent.length, 0);
    }

    // 2. simulateFunctionResponse(): one-shot sendPostRequest getter with receiver binding,
    //    and throwing currentApi.webSocket / currentApi.sessionId getters in catch path.
    {
        const { context, api, chat } = loadFunctionCalls();
        let postReads = 0;
        let postReceiver = null;
        Object.defineProperty(api, "sendPostRequest", {
            configurable: true,
            get() {
                postReads++;
                if (postReads > 1) return undefined;
                return async function (url, body) {
                    postReceiver = this;
                    return { echoed: body.functionName, url };
                };
            },
        });
        const call1 = { controller: new context.AbortController(), cancelled: false };
        const res1 = await context.simulateFunctionResponse(
            { id: "s1", name: "boundFn", args: {} },
            api.sessionId,
            api.webSocket,
            call1
        );
        assert.equal(postReads, 1);
        assert.equal(postReceiver, api);
        assert.deepEqual(JSON.parse(JSON.stringify(res1)), { result: { echoed: "boundFn", url: api.frUrl } });

        // 2b. Throwing currentApi.webSocket or currentApi.sessionId in catch path still returns { error } cleanly.
        Object.defineProperty(api, "sendPostRequest", {
            configurable: true,
            writable: true,
            value: async () => {
                throw new Error("sim failed");
            },
        });
        const origWs = api.webSocket;
        Object.defineProperty(api, "webSocket", {
            configurable: true,
            get() {
                throw new Error("catch ws getter boom");
            },
        });
        const call2 = { controller: new context.AbortController(), cancelled: false };
        const res2 = await context.simulateFunctionResponse({ id: "s2", name: "errFn", args: {} }, "sess-1", origWs, call2);
        assert.deepEqual(JSON.parse(JSON.stringify(res2)), { error: "sim failed" });
        assert.equal(chat.length, 0);
    }

    // 3. handleReceiveResponse(): throwing messageResponse.type & payload/API getters,
    //    and single bound reads for playAudioChunk, playVideoChunk, clear, and goAwayAction.
    {
        const errors = [];
        const { context, element } = loadApp({
            setInterval: () => 1,
            clearInterval() {},
            console: {
                log() {},
                warn() {},
                error: (...args) => errors.push(args.map((a) => (a && a.message) || String(a)).join(" ")),
            },
        });
        const chatLines = [];
        element("text-chat").appendChild = (node) => chatLines.push(node.textContent);
        const api = context.AppState.geminiLiveApi;
        api.transportMode = "websocket";

        // 3a. Throwing messageResponse.type getter is caught.
        assert.doesNotThrow(() =>
            context.handleReceiveResponse({
                get type() {
                    throw new Error("type getter boom");
                },
            })
        );
        assert.ok(errors.some((e) => e.includes("type getter boom")));

        // 3b. SETUP COMPLETE throwing api.resolvedModel / api.model / api.endPoint / transportMode getters
        //     still post chat fallback, update #server-session-id, and start connection timer.
        Object.defineProperty(api, "resolvedModel", {
            configurable: true,
            get() {
                throw new Error("resolvedModel boom");
            },
        });
        Object.defineProperty(api, "model", {
            configurable: true,
            get() {
                throw new Error("model boom");
            },
        });
        Object.defineProperty(api, "endPoint", {
            configurable: true,
            get() {
                throw new Error("endPoint boom");
            },
        });
        assert.doesNotThrow(() =>
            context.handleReceiveResponse({ type: "SETUP COMPLETE", sessionId: "srv-421" })
        );
        assert.equal(element("server-session-id").textContent, "srv-421");
        assert.notEqual(element("connection-age").textContent, "--");
        assert.ok(chatLines.some((t) => t.includes("unknown model") && t.includes("unknown endpoint") && t.includes("srv-421")));

        // 3c. GENERATION_STARTED with throwing api.enableOutputTranscript and VOICE_ACTIVITY with throwing api.disableDetection.
        api.transportMode = "webrtc";
        Object.defineProperty(api, "enableOutputTranscript", {
            configurable: true,
            get() {
                throw new Error("enableOutputTranscript boom");
            },
        });
        assert.doesNotThrow(() => context.handleReceiveResponse({ type: "GENERATION_STARTED" }));

        element("micOffBtn").hidden = false;
        Object.defineProperty(api, "disableDetection", {
            configurable: true,
            get() {
                throw new Error("disableDetection boom");
            },
        });
        assert.doesNotThrow(() => context.handleReceiveResponse({ type: "VOICE_ACTIVITY", data: "ACTIVITY_START" }));
        assert.equal(element("hearing-indicator").hidden, false);

        // 3d. AUDIO, VIDEO, INTERRUPT, and GO_AWAY use single bound method reads with receiver binding
        //     and isolate synchronous method throws.
        api.transportMode = "websocket";
        const audioOut = context.AppState.liveAudioOutputManager;
        let audioReads = 0;
        let audioReceiver = null;
        const playedAudio = [];
        Object.defineProperty(audioOut, "playAudioChunk", {
            configurable: true,
            get() {
                audioReads++;
                if (audioReads > 1) return undefined;
                return function (chunk) {
                    audioReceiver = this;
                    playedAudio.push(chunk);
                };
            },
        });
        assert.doesNotThrow(() => context.handleReceiveResponse({ type: "AUDIO", data: "QUJD" }));
        assert.equal(audioReads, 1);
        assert.equal(audioReceiver, audioOut);
        assert.deepEqual(playedAudio, ["QUJD"]);

        Object.defineProperty(audioOut, "playAudioChunk", {
            configurable: true,
            writable: true,
            value: () => {
                throw new Error("playAudioChunk boom");
            },
        });
        assert.doesNotThrow(() => context.handleReceiveResponse({ type: "AUDIO", data: "QUJD" }));
        assert.ok(errors.some((e) => e.includes("playAudioChunk boom")));

        const videoOut = context.AppState.liveVideoOutputManager;
        let videoReads = 0;
        let videoReceiver = null;
        const playedVideo = [];
        Object.defineProperty(videoOut, "playVideoChunk", {
            configurable: true,
            get() {
                videoReads++;
                if (videoReads > 1) return undefined;
                return function (data, mime) {
                    videoReceiver = this;
                    playedVideo.push([data, mime]);
                };
            },
        });
        assert.doesNotThrow(() =>
            context.handleReceiveResponse({ type: "VIDEO", data: "AAAA", mimeType: "video/mp4" })
        );
        assert.equal(videoReads, 1);
        assert.equal(videoReceiver, videoOut);
        assert.deepEqual(playedVideo, [["AAAA", "video/mp4"]]);

        Object.defineProperty(videoOut, "playVideoChunk", {
            configurable: true,
            writable: true,
            value: () => {
                throw new Error("playVideoChunk boom");
            },
        });
        assert.doesNotThrow(() =>
            context.handleReceiveResponse({ type: "VIDEO", data: "AAAA", mimeType: "video/mp4" })
        );
        assert.ok(errors.some((e) => e.includes("playVideoChunk boom")));

        let clearReads = 0;
        let clearReceiver = null;
        let clearCalls = 0;
        Object.defineProperty(audioOut, "clear", {
            configurable: true,
            get() {
                clearReads++;
                if (clearReads > 1) return undefined;
                return function () {
                    clearReceiver = this;
                    clearCalls++;
                };
            },
        });
        assert.doesNotThrow(() => context.handleReceiveResponse({ type: "INTERRUPT" }));
        assert.equal(clearReads, 1);
        assert.equal(clearReceiver, audioOut);
        assert.equal(clearCalls, 1);

        let goAwayReads = 0;
        let goAwayReceiver = null;
        Object.defineProperty(api, "goAwayAction", {
            configurable: true,
            get() {
                goAwayReads++;
                if (goAwayReads > 1) return undefined;
                return function () {
                    goAwayReceiver = this;
                    return "limited";
                };
            },
        });
        assert.doesNotThrow(() => context.handleReceiveResponse({ type: "GO_AWAY", data: "10s" }));
        assert.equal(goAwayReads, 1);
        assert.equal(goAwayReceiver, api);
        assert.ok(chatLines.some((t) => t.includes("keeps closing connections")));

        // 3e. Throwing messageResponse.data / finished getters on TEXT / INPUT_TRANSCRIPTION / OUTPUT_TRANSCRIPTION / RESUMPTION / VOICE_ACTIVITY.
        for (const type of ["TEXT", "INPUT_TRANSCRIPTION", "OUTPUT_TRANSCRIPTION", "RESUMPTION", "VOICE_ACTIVITY", "GO_AWAY", "FUNCTION_CALL", "FUNCTION_CALL_CANCELLATION", "USAGE"]) {
            assert.doesNotThrow(() =>
                context.handleReceiveResponse({
                    type,
                    get data() {
                        throw new Error(`${type} data boom`);
                    },
                    get finished() {
                        throw new Error(`${type} finished boom`);
                    },
                })
            );
        }
    }
});

test("restoreSettings(), window load, addElementListener(), and initDOMEventListeners() use single bound reads and fix waitingForDialog ordering", async () => {
    // 1. restoreSettings(): one-shot customElements/whenDefined, checkbox/radio/field addEventListener, radio.value, and transportMode.value.
    {
        const storage = fakeStorage(
            new Map([
                [
                    SETTINGS_KEY,
                    JSON.stringify({
                        enableGoogleSearch: true,
                        responseModality: "TEXT",
                        systemInstructions: "be concise",
                    }),
                ],
            ])
        );
        let whenDefinedReads = 0;
        const definedNames = [];
        const definedReceivers = [];
        const registry = {};
        Object.defineProperty(registry, "whenDefined", {
            configurable: true,
            get() {
                whenDefinedReads++;
                if (whenDefinedReads > 1) return undefined;
                return function (name) {
                    definedReceivers.push(this);
                    definedNames.push(name);
                    return Promise.resolve();
                };
            },
        });

        const radioAudio = fakeElement("modality-audio");
        radioAudio.value = "AUDIO";
        radioAudio.checked = true;
        let audioRadioValReads = 0;
        Object.defineProperty(radioAudio, "value", {
            configurable: true,
            get() {
                audioRadioValReads++;
                return audioRadioValReads === 1 ? "AUDIO" : "MUTATED";
            },
        });
        const radioText = fakeElement("modality-text");
        radioText.checked = false;
        let textRadioValReads = 0;
        Object.defineProperty(radioText, "value", {
            configurable: true,
            get() {
                textRadioValReads++;
                return textRadioValReads === 1 ? "TEXT" : "MUTATED";
            },
        });
        let radioAddReads = 0;
        let radioAddReceiver = null;
        Object.defineProperty(radioText, "addEventListener", {
            configurable: true,
            get() {
                radioAddReads++;
                if (radioAddReads > 1) return undefined;
                return function (type, fn) {
                    radioAddReceiver = this;
                    (this.listeners[type] ||= []).push(fn);
                };
            },
        });

        const { context, element } = loadApp({ localStorage: storage }, { radios: [radioAudio, radioText] });
        let ceReads = 0;
        Object.defineProperty(context.globalThis, "customElements", {
            configurable: true,
            get() {
                ceReads++;
                return ceReads === 1 ? registry : undefined;
            },
        });

        const cb = element("enableGoogleSearch");
        let cbAddReads = 0;
        let cbAddReceiver = null;
        Object.defineProperty(cb, "addEventListener", {
            configurable: true,
            get() {
                cbAddReads++;
                if (cbAddReads > 1) return undefined;
                return function (type, fn) {
                    cbAddReceiver = this;
                    (this.listeners[type] ||= []).push(fn);
                };
            },
        });

        const field = element("systemInstructions");
        let fieldAddReads = 0;
        const fieldAddReceivers = [];
        Object.defineProperty(field, "addEventListener", {
            configurable: true,
            get() {
                fieldAddReads++;
                if (fieldAddReads > 1) return undefined;
                return function (type, fn) {
                    fieldAddReceivers.push(this);
                    (this.listeners[type] ||= []).push(fn);
                };
            },
        });

        const transportSelect = element("transportMode");
        transportSelect.options = [{ value: "webrtc" }, { value: "websocket" }];
        let transportValReads = 0;
        Object.defineProperty(transportSelect, "value", {
            configurable: true,
            get() {
                transportValReads++;
                return transportValReads === 1 ? "websocket" : "MUTATED";
            },
            set() {},
        });

        await context.restoreSettings();
        assert.equal(ceReads, 1);
        assert.equal(whenDefinedReads, 1);
        assert.deepEqual(definedNames, [
            "md-outlined-select",
            "md-outlined-text-field",
            "md-checkbox",
            "md-radio",
        ]);
        assert.ok(definedReceivers.every((r) => r === registry));
        assert.equal(cb.checked, true);
        assert.equal(cbAddReads, 1);
        assert.equal(cbAddReceiver, cb);
        assert.equal((cb.listeners.change || []).length, 1);
        assert.equal(audioRadioValReads, 1);
        assert.equal(textRadioValReads, 2); // once during restoreSettings() matching, once in saveSettings()->getSelectedResponseModality()
        assert.equal(radioAudio.checked, false);
        assert.equal(radioText.checked, true);
        assert.equal(radioAddReads, 1);
        assert.equal(radioAddReceiver, radioText);
        assert.equal((radioText.listeners.change || []).length, 1);
        assert.equal(field.value, "be concise");
        assert.equal(fieldAddReads, 1);
        assert.deepEqual(fieldAddReceivers, [field, field]);
        assert.equal((field.listeners.input || []).length, 1);
        assert.equal((field.listeners.change || []).length, 1);
        assert.equal(transportValReads, 2); // once in restoreSettings() preferredTransport, once in saveSettings()
        assert.equal(context.AppState.preferredTransport, "websocket");
    }

    // 2. window load: one-shot customElements/whenDefined & navigator/mediaDevices/addEventListener,
    //    and waitingForDialog falls back to showInsecureNotice() when whenDefined() throws synchronously.
    {
        // 2a. Synchronous throw in customElements.whenDefined() still triggers showInsecureNotice().
        const loadHandlers = [];
        const warnings = [];
        const { context, element } = loadApp({
            window: {
                location: { protocol: "http:", host: "192.168.1.5:8080" },
                isSecureContext: false,
                addEventListener: (type, fn) => type === "load" && loadHandlers.push(fn),
            },
            customElements: {
                whenDefined() {
                    throw new Error("sync whenDefined boom");
                },
            },
            navigator: {},
            requestAnimationFrame: () => 0,
            console: { log() {}, warn: (...a) => warnings.push(a.map(String).join(" ")), error() {} },
        });
        let shown = 0;
        element("dialog").show = () => {
            shown++;
        };
        assert.equal(loadHandlers.length, 1);
        loadHandlers[0]();
        assert.equal(shown, 1);
        assert.ok(element("dialogMessage").textContent.includes("plain http"));
        assert.ok(warnings.some((w) => w.includes("md-dialog")));
        void context;

        // 2b. One-shot customElements/whenDefined (with receiver check) and one-shot navigator/mediaDevices/addEventListener.
        const loadHandlers2 = [];
        let ceReads = 0;
        let wdReads = 0;
        let wdReceiver = null;
        let resolveDialog;
        const dialogReady = new Promise((r) => {
            resolveDialog = r;
        });
        const ce = {};
        Object.defineProperty(ce, "whenDefined", {
            configurable: true,
            get() {
                wdReads++;
                if (wdReads > 1) return undefined;
                return function (name) {
                    wdReceiver = this;
                    assert.equal(name, "md-dialog");
                    return dialogReady;
                };
            },
        });
        let navReads = 0;
        let mdReads = 0;
        let mdAddReads = 0;
        let mdAddReceiver = null;
        const registeredDeviceChange = [];
        const mediaDevices = {};
        Object.defineProperty(mediaDevices, "addEventListener", {
            configurable: true,
            get() {
                mdAddReads++;
                if (mdAddReads > 1) return undefined;
                return function (type, fn) {
                    mdAddReceiver = this;
                    registeredDeviceChange.push([type, fn]);
                };
            },
        });
        const nav = {};
        Object.defineProperty(nav, "mediaDevices", {
            configurable: true,
            get() {
                mdReads++;
                // Read twice in refreshDeviceListsSafely() (camera + mic getAvailableDevices), then once in window load.
                return mdReads <= 3 ? mediaDevices : undefined;
            },
        });
        const app2 = loadApp({
            window: {
                location: { protocol: "http:", host: "192.168.1.5:8080" },
                isSecureContext: false,
                addEventListener: (type, fn) => type === "load" && loadHandlers2.push(fn),
            },
            requestAnimationFrame: () => 0,
        });
        Object.defineProperty(app2.context.globalThis, "customElements", {
            configurable: true,
            get() {
                ceReads++;
                // First read in window load; second read in restoreSettings().
                return ceReads === 1 ? ce : undefined;
            },
        });
        Object.defineProperty(app2.context.globalThis, "navigator", {
            configurable: true,
            get() {
                navReads++;
                // Read in both getAvailableDevices() calls (camera + mic) before window load registers devicechange.
                return navReads <= 7 ? nav : undefined;
            },
        });
        let shown2 = 0;
        app2.element("dialog").show = () => {
            shown2++;
        };
        loadHandlers2[0]();
        assert.equal(ceReads, 2); // once in window load, once in restoreSettings()
        assert.equal(wdReads, 1);
        assert.equal(wdReceiver, ce);
        assert.equal(shown2, 0);
        assert.equal(mdReads, 3); // twice in refreshDeviceListsSafely(), once in window load
        assert.equal(mdAddReads, 1);
        assert.equal(mdAddReceiver, mediaDevices);
        assert.equal(registeredDeviceChange.length, 1);
        assert.equal(registeredDeviceChange[0][0], "devicechange");
        resolveDialog();
        await new Promise((r) => setImmediate(r));
        assert.equal(shown2, 1);
    }

    // 3. addElementListener() and initDOMEventListeners() clickToOpen() / #enableS2ST / document.querySelector single bound reads.
    {
        const { context, element, document } = loadApp();

        // 3a. addElementListener() with and without options binds receiver and reads addEventListener once.
        const target1 = { calls: [] };
        let addReads1 = 0;
        let receiver1 = null;
        Object.defineProperty(target1, "addEventListener", {
            configurable: true,
            get() {
                addReads1++;
                if (addReads1 > 1) return undefined;
                return function (type, handler) {
                    receiver1 = this;
                    this.calls.push([type, handler, arguments.length]);
                };
            },
        });
        const fn1 = () => {};
        context.addElementListener(target1, "click", fn1);
        assert.equal(addReads1, 1);
        assert.equal(receiver1, target1);
        assert.deepEqual(target1.calls, [["click", fn1, 2]]);

        const target2 = { calls: [] };
        let addReads2 = 0;
        let receiver2 = null;
        Object.defineProperty(target2, "addEventListener", {
            configurable: true,
            get() {
                addReads2++;
                if (addReads2 > 1) return undefined;
                return function (type, handler, opts) {
                    receiver2 = this;
                    this.calls.push([type, handler, opts, arguments.length]);
                };
            },
        });
        const opts = { passive: true };
        context.addElementListener(target2, "scroll", fn1, opts);
        assert.equal(addReads2, 1);
        assert.equal(receiver2, target2);
        assert.deepEqual(target2.calls, [["scroll", fn1, opts, 3]]);

        // 3b. clickToOpen() reads input.click once with bound receiver, and #enableS2ST reads event.target once.
        const uploadBtn = fakeElement("audioUploadBtn");
        const s2stCheckbox = fakeElement("enableS2ST");
        let qsReads = 0;
        let qsReceiver = null;
        Object.defineProperty(document, "querySelector", {
            configurable: true,
            get() {
                qsReads++;
                if (qsReads > 1) return undefined;
                return function (selector) {
                    qsReceiver = this;
                    if (selector === "#audioUploadBtn") return uploadBtn;
                    if (selector === "#enableS2ST") return s2stCheckbox;
                    return null;
                };
            },
        });
        context.initDOMEventListeners();
        assert.equal(qsReads, 1);
        assert.equal(qsReceiver, document);

        const audioInput = element("audioFileInput");
        let clickReads = 0;
        let clickReceiver = null;
        let clickCount = 0;
        Object.defineProperty(audioInput, "click", {
            configurable: true,
            get() {
                clickReads++;
                if (clickReads > 1) return undefined;
                return function () {
                    clickReceiver = this;
                    clickCount++;
                };
            },
        });
        assert.equal((uploadBtn.listeners.click || []).length, 1);
        uploadBtn.listeners.click[0]();
        assert.equal(clickReads, 1);
        assert.equal(clickReceiver, audioInput);
        assert.equal(clickCount, 1);

        let targetReads = 0;
        const s2stSelect = element("s2stTargetLanguage");
        s2stSelect.disabled = true;
        s2stCheckbox.listeners.change[0]({
            get target() {
                targetReads++;
                return targetReads === 1 ? { checked: true } : undefined;
            },
        });
        assert.equal(targetReads, 1);
        assert.equal(s2stSelect.disabled, false);
    }
});

test("setMetricsOpen(), initMetricsDisclosure(), downloadBlob(), and getOfflineAudioContextConstructor() use single bound reads", () => {
    // 1. setMetricsOpen() reads classList[method] and icon.setAttribute once with explicit receivers.
    {
        const { context, element } = loadApp();
        const panel = element("metrics-panel");
        const icon = element("metrics-icon");
        let addReads = 0;
        let addReceiver = null;
        let removeReads = 0;
        let removeReceiver = null;
        const origAdd = panel.classList.add;
        const origRemove = panel.classList.remove;
        Object.defineProperty(panel.classList, "add", {
            configurable: true,
            get() {
                addReads++;
                if (addReads > 1) return undefined;
                return function (cls) {
                    addReceiver = this;
                    return origAdd.call(this, cls);
                };
            },
        });
        Object.defineProperty(panel.classList, "remove", {
            configurable: true,
            get() {
                removeReads++;
                if (removeReads > 1) return undefined;
                return function (cls) {
                    removeReceiver = this;
                    return origRemove.call(this, cls);
                };
            },
        });

        let setAttrReads = 0;
        const setAttrReceivers = [];
        const setAttrCalls = [];
        const makeOneShotSetAttribute = () => {
            let reads = 0;
            Object.defineProperty(icon, "setAttribute", {
                configurable: true,
                get() {
                    reads++;
                    setAttrReads++;
                    if (reads > 1) return undefined;
                    return function (name, value) {
                        setAttrReceivers.push(this);
                        setAttrCalls.push([name, value]);
                        this.attributes[name] = value;
                    };
                },
            });
        };

        makeOneShotSetAttribute();
        context.setMetricsOpen(true);
        assert.equal(addReads, 1);
        assert.equal(addReceiver, panel.classList);
        assert.equal(panel.classList.contains("open"), true);
        assert.equal(setAttrReads, 1);
        assert.equal(setAttrReceivers[0], icon);
        assert.deepEqual(setAttrCalls[0], ["aria-expanded", "true"]);

        makeOneShotSetAttribute();
        context.setMetricsOpen(false);
        assert.equal(removeReads, 1);
        assert.equal(removeReceiver, panel.classList);
        assert.equal(panel.classList.contains("open"), false);
        assert.equal(setAttrReads, 2);
        assert.equal(setAttrReceivers[1], icon);
        assert.deepEqual(setAttrCalls[1], ["aria-expanded", "false"]);
    }

    // 2. initMetricsDisclosure() reads classList.contains, event.key, event.preventDefault, icon.focus, and container.contains once with receivers.
    {
        const { context, element } = loadApp();
        const icon = element("metrics-icon");
        const panel = element("metrics-panel");
        const container = fakeElement("metrics-container");
        icon.parentElement = container;
        context.initMetricsDisclosure();

        // 2a. Icon Space keydown reads event.key, event.preventDefault, and panel.classList.contains once.
        let keyReads = 0;
        let pdReads = 0;
        let pdReceiver = null;
        let pdCalls = 0;
        let containsReads = 0;
        let containsReceiver = null;
        const origContains = panel.classList.contains;
        Object.defineProperty(panel.classList, "contains", {
            configurable: true,
            get() {
                containsReads++;
                if (containsReads > 1) return undefined;
                return function (cls) {
                    containsReceiver = this;
                    return origContains.call(this, cls);
                };
            },
        });
        const spaceEvent = {
            get key() {
                keyReads++;
                return keyReads === 1 ? " " : "Other";
            },
            get preventDefault() {
                pdReads++;
                if (pdReads > 1) return undefined;
                return function () {
                    pdReceiver = this;
                    pdCalls++;
                };
            },
        };
        icon.listeners.keydown[0](spaceEvent);
        assert.equal(keyReads, 1);
        assert.equal(pdReads, 1);
        assert.equal(pdReceiver, spaceEvent);
        assert.equal(pdCalls, 1);
        assert.equal(containsReads, 1);
        assert.equal(containsReceiver, panel.classList);
        assert.equal(origContains.call(panel.classList, "open"), true);

        // 2b. Container Escape keydown reads panel.classList.contains, event.preventDefault, and icon.focus once.
        containsReads = 0;
        containsReceiver = null;
        let escPdReads = 0;
        let escPdReceiver = null;
        let escPdCalls = 0;
        let focusReads = 0;
        let focusReceiver = null;
        let focusCalls = 0;
        Object.defineProperty(icon, "focus", {
            configurable: true,
            get() {
                focusReads++;
                if (focusReads > 1) return undefined;
                return function () {
                    focusReceiver = this;
                    focusCalls++;
                };
            },
        });
        const escEvent = {
            key: "Escape",
            get preventDefault() {
                escPdReads++;
                if (escPdReads > 1) return undefined;
                return function () {
                    escPdReceiver = this;
                    escPdCalls++;
                };
            },
        };
        container.listeners.keydown[0](escEvent);
        assert.equal(containsReads, 1);
        assert.equal(containsReceiver, panel.classList);
        assert.equal(escPdReads, 1);
        assert.equal(escPdReceiver, escEvent);
        assert.equal(escPdCalls, 1);
        assert.equal(focusReads, 1);
        assert.equal(focusReceiver, icon);
        assert.equal(focusCalls, 1);
        assert.equal(origContains.call(panel.classList, "open"), false);

        // 2c. Container focusout reads container.contains once with explicit receiver so focus inside keeps panel open.
        context.setMetricsOpen(true);
        let contContainsReads = 0;
        let contContainsReceiver = null;
        const innerNode = fakeElement("inner");
        Object.defineProperty(container, "contains", {
            configurable: true,
            get() {
                contContainsReads++;
                if (contContainsReads > 1) return undefined;
                return function (target) {
                    contContainsReceiver = this;
                    return target === innerNode;
                };
            },
        });
        container.listeners.focusout[0]({ relatedTarget: innerNode });
        assert.equal(contContainsReads, 1);
        assert.equal(contContainsReceiver, container);
        assert.equal(origContains.call(panel.classList, "open"), true);
    }

    // 3. downloadBlob() reads globalThis.document, globalThis.URL, a.style, body.appendChild, and body.removeChild once with explicit receivers.
    {
        const styleObj = { display: "" };
        let styleReads = 0;
        let clicked = 0;
        const anchor = {
            parentNode: null,
            href: "",
            download: "",
            get style() {
                styleReads++;
                return styleReads === 1 ? styleObj : undefined;
            },
            click() {
                clicked++;
            },
        };
        let appendReads = 0;
        let appendReceiver = null;
        let appended = 0;
        let removeReads = 0;
        let removeReceiver = null;
        let removed = 0;
        const body = {};
        Object.defineProperty(body, "appendChild", {
            configurable: true,
            get() {
                appendReads++;
                if (appendReads > 1) return undefined;
                return function (node) {
                    appendReceiver = this;
                    appended++;
                    node.parentNode = this;
                    return node;
                };
            },
        });
        Object.defineProperty(body, "removeChild", {
            configurable: true,
            get() {
                removeReads++;
                if (removeReads > 1) return undefined;
                return function (node) {
                    removeReceiver = this;
                    removed++;
                    node.parentNode = null;
                    return node;
                };
            },
        });
        const customDoc = {
            body,
            createElement(tag) {
                return tag === "a" ? anchor : fakeElement(tag);
            },
        };
        const revoked = [];
        const customUrl = {
            createObjectURL: () => "blob:one-shot",
            revokeObjectURL: (u) => revoked.push(u),
        };
        const { context } = loadApp();
        let docReads = 0;
        let urlReads = 0;
        Object.defineProperty(context.globalThis, "document", {
            configurable: true,
            get() {
                docReads++;
                return docReads === 1 ? customDoc : undefined;
            },
        });
        Object.defineProperty(context.globalThis, "URL", {
            configurable: true,
            get() {
                urlReads++;
                return urlReads === 1 ? customUrl : undefined;
            },
        });

        context.downloadBlob({ size: 2 }, "clip.mp4");
        assert.equal(docReads, 1);
        assert.equal(urlReads, 1);
        assert.equal(styleReads, 1);
        assert.equal(styleObj.display, "none");
        assert.equal(appendReads, 1);
        assert.equal(appendReceiver, body);
        assert.equal(appended, 1);
        assert.equal(clicked, 1);
        assert.equal(removeReads, 1);
        assert.equal(removeReceiver, body);
        assert.equal(removed, 1);
        assert.equal(anchor.parentNode, null);
        assert.deepEqual(revoked, ["blob:one-shot"]);
    }

    // 4. getOfflineAudioContextConstructor() reads globalThis.OfflineAudioContext and globalThis.window once.
    {
        class FakeGlobalOffline {}
        const { context } = loadApp({ OfflineAudioContext: undefined });
        let globalReads = 0;
        Object.defineProperty(context.globalThis, "OfflineAudioContext", {
            configurable: true,
            get() {
                globalReads++;
                return globalReads === 1 ? FakeGlobalOffline : undefined;
            },
        });
        context.globalThis.window = {};
        assert.equal(context.getOfflineAudioContextConstructor(), FakeGlobalOffline);
        assert.equal(globalReads, 1);

        // Falls back through a one-shot globalThis.window getter to window.webkitOfflineAudioContext.
        class FakeWebkitOffline {}
        const fallbackWin = { OfflineAudioContext: undefined, webkitOfflineAudioContext: FakeWebkitOffline };
        const app2 = loadApp({ OfflineAudioContext: undefined });
        let winReads = 0;
        Object.defineProperty(app2.context.globalThis, "window", {
            configurable: true,
            get() {
                winReads++;
                return winReads === 1 ? fallbackWin : undefined;
            },
        });
        assert.equal(app2.context.getOfflineAudioContextConstructor(), FakeWebkitOffline);
        assert.equal(winReads, 1);
    }
});

test("connectBtnClick(), handleSessionResumptionReconnect(), endAudioStream(), stopAudioInput(), resetSessionResources(), and endSession() use single bound reads", async () => {
    /** Installs a one-shot getter that records read count, call count, and `this` receiver. */
    function defineOneShotMethod(target, prop, impl = () => {}) {
        const stats = { reads: 0, calls: 0, receiver: null, args: [] };
        Object.defineProperty(target, prop, {
            configurable: true,
            get() {
                stats.reads++;
                if (stats.reads > 1) return undefined;
                return function (...args) {
                    stats.calls++;
                    stats.receiver = this;
                    stats.args.push(args);
                    return impl.apply(this, args);
                };
            },
        });
        return stats;
    }

    // 1. endAudioStream() and stopAudioInput() read recordChunk, sendAudioStreamEnd,
    //    micLevelMeter.stop, webRtcManager.stopMicrophone, and disconnectMicrophone once with receivers.
    {
        const { context, element } = loadSession();
        const { AppState } = context;
        const api = AppState.geminiLiveApi;
        api.isSetupComplete = true;
        api.disableDetection = false;
        api.transportMode = "websocket";
        api.webRtcManager = {};
        element("micBtn").hidden = false;
        AppState.wsAudioStreamActive = true;

        const recordChunk = defineOneShotMethod(AppState.liveAudioInputManager, "recordChunk");
        const sendEnd = defineOneShotMethod(api, "sendAudioStreamEnd");
        const meterStop = defineOneShotMethod(AppState.micLevelMeter, "stop");
        const rtcStopMic = defineOneShotMethod(api.webRtcManager, "stopMicrophone");
        const disconnectMic = defineOneShotMethod(AppState.liveAudioInputManager, "disconnectMicrophone");

        context.stopAudioInput();
        assert.equal(recordChunk.reads, 1);
        assert.equal(recordChunk.calls, 1);
        assert.equal(recordChunk.receiver, AppState.liveAudioInputManager);
        assert.equal(sendEnd.reads, 1);
        assert.equal(sendEnd.calls, 1);
        assert.equal(sendEnd.receiver, api);
        assert.equal(meterStop.reads, 1);
        assert.equal(meterStop.calls, 1);
        assert.equal(meterStop.receiver, AppState.micLevelMeter);
        assert.equal(rtcStopMic.reads, 1);
        assert.equal(rtcStopMic.calls, 1);
        assert.equal(rtcStopMic.receiver, api.webRtcManager);
        assert.equal(disconnectMic.reads, 1);
        assert.equal(disconnectMic.calls, 1);
        assert.equal(disconnectMic.receiver, AppState.liveAudioInputManager);
    }

    // 2. resetSessionResources() and endSession() read stopWebcam, stopCapture, disconnect,
    //    liveAudioOutputManager.close, api.latestResumptionHandle, and resetPlayer once with receivers.
    {
        const { context, element } = loadSession();
        const { AppState } = context;
        const api = AppState.geminiLiveApi;
        const chatLines = [];
        element("text-chat").appendChild = (line) => chatLines.push(line.textContent);
        element("handle").value = "old-pasted";

        const stopWebcam = defineOneShotMethod(AppState.liveVideoManager, "stopWebcam");
        const stopCapture = defineOneShotMethod(AppState.liveScreenManager, "stopCapture");
        const disconnect = defineOneShotMethod(api, "disconnect");
        const closeAudio = defineOneShotMethod(AppState.liveAudioOutputManager, "close");
        const resetPlayer = defineOneShotMethod(AppState.liveVideoOutputManager, "resetPlayer");

        let handleReads = 0;
        let handleWritten = null;
        Object.defineProperty(api, "latestResumptionHandle", {
            configurable: true,
            get() {
                handleReads++;
                return handleReads === 1 ? "resume-handle-once" : undefined;
            },
            set(value) {
                handleWritten = value;
            },
        });

        context.endSession();
        assert.equal(disconnect.reads, 1);
        assert.equal(disconnect.calls, 1);
        assert.equal(disconnect.receiver, api);
        assert.equal(stopWebcam.reads, 1);
        assert.equal(stopWebcam.calls, 1);
        assert.equal(stopWebcam.receiver, AppState.liveVideoManager);
        assert.equal(stopCapture.reads, 1);
        assert.equal(stopCapture.calls, 1);
        assert.equal(stopCapture.receiver, AppState.liveScreenManager);
        assert.equal(closeAudio.reads, 1);
        assert.equal(closeAudio.calls, 1);
        assert.equal(closeAudio.receiver, AppState.liveAudioOutputManager);
        assert.equal(resetPlayer.reads, 1);
        assert.equal(resetPlayer.calls, 1);
        assert.equal(resetPlayer.receiver, AppState.liveVideoOutputManager);
        assert.equal(handleReads, 1);
        assert.equal(handleWritten, "");
        assert.equal(element("handle").value, "");
        assert.ok(chatLines.some((line) => line.includes("resume-handle-once")));
    }

    // 3. connectBtnClick() reads clear, resetPlayer, api.connect, resume, and initMediaSource once with receivers.
    {
        const { context, element } = loadApp({
            getAvatarVideoElement: () => null,
            GeminiLiveAPI: class extends FakeGeminiLiveAPI {
                constructor(...args) {
                    super(...args);
                    this.setTransportMode = () => {};
                    this.setModel = () => {};
                    this.setTranscript = () => {};
                    this.setResumption = () => {};
                    this.setBitrates = () => {};
                    this.setVoice = () => {};
                    this.setVad = () => {};
                    this.setCustomVoice = () => {};
                    this.setCustomizedAvatar = () => {};
                    this.setFunctionCall = () => {};
                    this.setProactiveVideo = () => {};
                    this.setS2ST = () => {};
                    this.setLocation = () => {};
                    this.setApiHost = () => {};
                    this.connect = () => Promise.resolve();
                }
            },
        });
        const { AppState } = context;
        const api = AppState.geminiLiveApi;
        element("transportMode").value = "websocket";
        element("dialog").show = () => {
            element("dialog").shown = true;
        };

        const clearAudio = defineOneShotMethod(AppState.liveAudioOutputManager, "clear");
        const resetPlayer = defineOneShotMethod(AppState.liveVideoOutputManager, "resetPlayer");
        const resumeAudio = defineOneShotMethod(AppState.liveAudioOutputManager, "resume");
        const initMse = defineOneShotMethod(AppState.liveVideoOutputManager, "initMediaSource");
        const connect = defineOneShotMethod(api, "connect", () => Promise.resolve());

        context.connectBtnClick();
        await Promise.resolve();

        assert.equal(clearAudio.reads, 1);
        assert.equal(clearAudio.calls, 1);
        assert.equal(clearAudio.receiver, AppState.liveAudioOutputManager);
        assert.equal(resetPlayer.reads, 1);
        assert.equal(resetPlayer.calls, 1);
        assert.equal(resetPlayer.receiver, AppState.liveVideoOutputManager);
        assert.equal(resumeAudio.reads, 1);
        assert.equal(resumeAudio.calls, 1);
        assert.equal(resumeAudio.receiver, AppState.liveAudioOutputManager);
        assert.equal(initMse.reads, 1);
        assert.equal(initMse.calls, 1);
        assert.equal(initMse.receiver, AppState.liveVideoOutputManager);
        assert.equal(connect.reads, 1);
        assert.equal(connect.calls, 1);
        assert.equal(connect.receiver, api);
        assert.equal(element("dialog").shown, undefined);
    }

    // 4. handleSessionResumptionReconnect() reads liveVideoOutputManager.initMediaSource once with receiver.
    {
        const { context, element } = loadSession();
        const { AppState } = context;
        const api = AppState.geminiLiveApi;
        api.transportMode = "websocket";
        api.latestResumptionHandle = "h-reconnect";
        const resumeCalls = [];
        api.resume = function (handle) {
            resumeCalls.push({ receiver: this, handle });
            return Promise.resolve();
        };
        element("dialog").show = () => {
            element("dialog").shown = true;
        };

        const initMse = defineOneShotMethod(AppState.liveVideoOutputManager, "initMediaSource");
        await context.handleSessionResumptionReconnect();

        assert.equal(initMse.reads, 1);
        assert.equal(initMse.calls, 1);
        assert.equal(initMse.receiver, AppState.liveVideoOutputManager);
        assert.equal(resumeCalls.length, 1);
        assert.equal(resumeCalls[0].receiver, api);
        assert.equal(resumeCalls[0].handle, "h-reconnect");
        assert.equal(element("dialog").shown, undefined);
    }
});

test("initApplicationManagers() callbacks and media/turn helpers use single bound reads", async () => {
    /** Installs a one-shot getter that records read count, call count, and `this` receiver. */
    function defineOneShotMethod(target, prop, impl = () => {}) {
        const stats = { reads: 0, calls: 0, receiver: null, args: [] };
        Object.defineProperty(target, prop, {
            configurable: true,
            get() {
                stats.reads++;
                if (stats.reads > 1) return undefined;
                return function (...args) {
                    stats.calls++;
                    stats.receiver = this;
                    stats.args.push(args);
                    return impl.apply(this, args);
                };
            },
        });
        return stats;
    }

    // 1. initApplicationManagers() callbacks read initMediaSource, startSendingFrames, noteActivity,
    //    micLevelBar.style, sendAudioMessage, and sendImageMessage once with explicit receivers.
    {
        const docListeners = {};
        const micLevelBar = fakeElement("micLevelBar");
        let styleReads = 0;
        const styleObj = { transform: "" };
        Object.defineProperty(micLevelBar, "style", {
            configurable: true,
            get() {
                styleReads++;
                return styleReads === 1 ? styleObj : null;
            },
        });
        const customDoc = {
            getElementById(id) {
                return id === "micLevelBar" ? micLevelBar : null;
            },
            addEventListener(type, fn) {
                (docListeners[type] ||= []).push(fn);
            },
        };
        const { context } = loadSession();
        const { AppState } = context;
        const api = AppState.geminiLiveApi;
        api.isSetupComplete = true;
        api.transportMode = "websocket";

        let docReads = 0;
        Object.defineProperty(context.globalThis, "document", {
            configurable: true,
            get() {
                docReads++;
                return docReads === 1 ? customDoc : undefined;
            },
        });
        // Re-wire managers with one-shot document and micLevelBar.style; restore normal document afterwards
        // so AppUI lookups inside callbacks don't fail on the one-shot document.
        const savedDoc = customDoc;
        context.initApplicationManagers();
        assert.equal(docReads, 1);
        assert.equal((docListeners.pointerdown || []).length, 1);
        Object.defineProperty(context.globalThis, "document", {
            configurable: true,
            value: savedDoc,
        });

        // onTransportFallback: initMediaSource, liveVideoManager.startSendingFrames, liveScreenManager.startSendingFrames
        const initMse = defineOneShotMethod(AppState.liveVideoOutputManager, "initMediaSource");
        const startVideoFrames = defineOneShotMethod(AppState.liveVideoManager, "startSendingFrames");
        const startScreenFrames = defineOneShotMethod(AppState.liveScreenManager, "startSendingFrames");
        api.onTransportFallback();
        assert.equal(initMse.reads, 1);
        assert.equal(initMse.calls, 1);
        assert.equal(initMse.receiver, AppState.liveVideoOutputManager);
        assert.equal(startVideoFrames.reads, 1);
        assert.equal(startVideoFrames.calls, 1);
        assert.equal(startVideoFrames.receiver, AppState.liveVideoManager);
        assert.equal(startScreenFrames.reads, 1);
        assert.equal(startScreenFrames.calls, 1);
        assert.equal(startScreenFrames.receiver, AppState.liveScreenManager);

        // notePageActivity: geminiLiveApi.noteActivity
        const noteActivity = defineOneShotMethod(api, "noteActivity");
        docListeners.pointerdown[0]();
        assert.equal(noteActivity.reads, 1);
        assert.equal(noteActivity.calls, 1);
        assert.equal(noteActivity.receiver, api);

        // micLevelMeter.onLevel: micLevelBar.style
        AppState.micLevelMeter.onLevel(0.5);
        assert.equal(styleReads, 1);
        assert.equal(styleObj.transform, "scaleY(0.500)");

        // onNewAudioRecordingChunk: sendAudioMessage
        const sendAudio = defineOneShotMethod(api, "sendAudioMessage", () => true);
        AppState.wsAudioStreamActive = false;
        AppState.liveAudioInputManager.onNewAudioRecordingChunk("QUJD");
        assert.equal(sendAudio.reads, 1);
        assert.equal(sendAudio.calls, 1);
        assert.equal(sendAudio.receiver, api);
        assert.deepEqual(sendAudio.args[0], ["QUJD"]);
        assert.equal(AppState.wsAudioStreamActive, true);

        // liveVideoManager.onNewFrame & liveScreenManager.onNewFrame: sendImageMessage
        const sendVideoImage = defineOneShotMethod(api, "sendImageMessage");
        AppState.liveVideoManager.onNewFrame("VID_IMG");
        assert.equal(sendVideoImage.reads, 1);
        assert.equal(sendVideoImage.calls, 1);
        assert.equal(sendVideoImage.receiver, api);
        assert.deepEqual(sendVideoImage.args[0], ["VID_IMG"]);

        const sendScreenImage = defineOneShotMethod(api, "sendImageMessage");
        AppState.liveScreenManager.onNewFrame("SCR_IMG");
        assert.equal(sendScreenImage.reads, 1);
        assert.equal(sendScreenImage.calls, 1);
        assert.equal(sendScreenImage.receiver, api);
        assert.deepEqual(sendScreenImage.args[0], ["SCR_IMG"]);
    }

    // 2. startAudioInput() reads startMicrophone (WebRTC) and updateAudioInterval/recordChunk (WebSocket) once.
    {
        const { context, element } = loadSession();
        const { AppState } = context;
        const api = AppState.geminiLiveApi;
        api.transportMode = "webrtc";
        api.webRtcManager = { micStream: null };
        element("micBtn").hidden = false;
        element("audioSource").value = "mic-1";

        const startMic = defineOneShotMethod(api.webRtcManager, "startMicrophone", () => Promise.resolve());
        const okRtc = await context.startAudioInput();
        assert.equal(okRtc, true);
        assert.equal(startMic.reads, 1);
        assert.equal(startMic.calls, 1);
        assert.equal(startMic.receiver, api.webRtcManager);
        assert.deepEqual(startMic.args[0], ["mic-1"]);

        // WebSocket branch
        api.transportMode = "websocket";
        element("audioInterval").value = "150";
        const recordChunk = defineOneShotMethod(AppState.liveAudioInputManager, "recordChunk");
        const updateInterval = defineOneShotMethod(AppState.liveAudioInputManager, "updateAudioInterval", () =>
            Promise.resolve()
        );
        const okWs = await context.startAudioInput();
        assert.equal(okWs, true);
        assert.equal(recordChunk.reads, 1);
        assert.equal(recordChunk.calls, 1);
        assert.equal(recordChunk.receiver, AppState.liveAudioInputManager);
        assert.equal(updateInterval.reads, 1);
        assert.equal(updateInterval.calls, 1);
        assert.equal(updateInterval.receiver, AppState.liveAudioInputManager);
        assert.deepEqual(updateInterval.args[0], ["150"]);
    }

    // 3. turnBtnClick() and endUserTurn() read recordChunk and sendVoiceActivityMessage once with receivers.
    {
        const { context, element } = loadSession();
        const { AppState } = context;
        const api = AppState.geminiLiveApi;
        api.isSetupComplete = true;
        api.transportMode = "websocket";
        element("micBtn").hidden = false;

        const startRecord = defineOneShotMethod(AppState.liveAudioInputManager, "recordChunk");
        const startVad = defineOneShotMethod(api, "sendVoiceActivityMessage", () => true);
        await context.turnBtnClick();
        assert.equal(startRecord.reads, 1);
        assert.equal(startRecord.calls, 1);
        assert.equal(startRecord.receiver, AppState.liveAudioInputManager);
        assert.equal(startVad.reads, 1);
        assert.equal(startVad.calls, 1);
        assert.equal(startVad.receiver, api);
        assert.deepEqual(startVad.args[0], [true]);
        assert.equal(AppState.userTurnActive, true);

        const endRecord = defineOneShotMethod(AppState.liveAudioInputManager, "recordChunk");
        const endVad = defineOneShotMethod(api, "sendVoiceActivityMessage", () => true);
        context.endUserTurn();
        assert.equal(endRecord.reads, 1);
        assert.equal(endRecord.calls, 1);
        assert.equal(endRecord.receiver, AppState.liveAudioInputManager);
        assert.equal(endVad.reads, 1);
        assert.equal(endVad.calls, 1);
        assert.equal(endVad.receiver, api);
        assert.deepEqual(endVad.args[0], [false]);
        assert.equal(AppState.userTurnActive, false);
    }

    // 4. startCameraCapture(), startScreenCapture(), sendFramesIfWebSocket(), stopSendingVideoTrack(),
    //    and cameraBtnClick() read manager and WebRTC methods once with explicit receivers.
    {
        // (a) startCameraCapture() happy path (WebSocket) and started === false + catch cleanup (WebRTC)
        const { context, element } = loadSession();
        const { AppState } = context;
        const api = AppState.geminiLiveApi;
        api.transportMode = "websocket";
        element("cameraSource").value = "cam-1";

        const stopScreen = defineOneShotMethod(AppState.liveScreenManager, "stopCapture");
        const stopCamPre = defineOneShotMethod(AppState.liveVideoManager, "stopWebcam");
        const startCam = defineOneShotMethod(AppState.liveVideoManager, "startWebcam", () => Promise.resolve(true));
        const startFrames = defineOneShotMethod(AppState.liveVideoManager, "startSendingFrames");
        await context.startCameraCapture();
        assert.equal(stopScreen.reads, 1);
        assert.equal(stopScreen.calls, 1);
        assert.equal(stopScreen.receiver, AppState.liveScreenManager);
        assert.equal(stopCamPre.reads, 1);
        assert.equal(stopCamPre.calls, 1);
        assert.equal(stopCamPre.receiver, AppState.liveVideoManager);
        assert.equal(startCam.reads, 1);
        assert.equal(startCam.calls, 1);
        assert.equal(startCam.receiver, AppState.liveVideoManager);
        assert.equal(startFrames.reads, 1);
        assert.equal(startFrames.calls, 1);
        assert.equal(startFrames.receiver, AppState.liveVideoManager);

        // started === false branch detaches WebRTC video stream with a single bound read
        api.transportMode = "webrtc";
        api.webRtcManager = {};
        defineOneShotMethod(AppState.liveScreenManager, "stopCapture");
        defineOneShotMethod(AppState.liveVideoManager, "stopWebcam");
        defineOneShotMethod(AppState.liveVideoManager, "startWebcam", () => Promise.resolve(false));
        const detachFalse = defineOneShotMethod(api.webRtcManager, "detachVideoStream");
        await context.startCameraCapture();
        assert.equal(detachFalse.reads, 1);
        assert.equal(detachFalse.calls, 1);
        assert.equal(detachFalse.receiver, api.webRtcManager);

        // catch branch cleans up camera.stopWebcam and webRtcManager.detachVideoStream with single bound reads
        defineOneShotMethod(AppState.liveScreenManager, "stopCapture");
        let camStopCalls = 0;
        let camStopReads = 0;
        let camStopPhase = 0;
        Object.defineProperty(AppState.liveVideoManager, "stopWebcam", {
            configurable: true,
            get() {
                camStopReads++;
                // Read #1 is pre-start cleanup; read #2 is catch cleanup (each path must read only once).
                if (camStopReads > camStopPhase + 1) return undefined;
                return function () {
                    camStopCalls++;
                };
            },
        });
        defineOneShotMethod(AppState.liveVideoManager, "startWebcam", () => {
            camStopPhase = 1;
            return Promise.reject(new Error("cam boom"));
        });
        const detachCatch = defineOneShotMethod(api.webRtcManager, "detachVideoStream");
        await context.startCameraCapture();
        assert.equal(camStopReads, 2);
        assert.equal(camStopCalls, 2);
        assert.equal(detachCatch.reads, 1);
        assert.equal(detachCatch.calls, 1);
        assert.equal(detachCatch.receiver, api.webRtcManager);

        // (b) startScreenCapture() happy path (WebSocket) and attach-error cleanup (WebRTC)
        api.transportMode = "websocket";
        const startScr = defineOneShotMethod(AppState.liveScreenManager, "startCapture", () => Promise.resolve(true));
        const stopCamForScr = defineOneShotMethod(AppState.liveVideoManager, "stopWebcam");
        const startScrFrames = defineOneShotMethod(AppState.liveScreenManager, "startSendingFrames");
        await context.startScreenCapture();
        assert.equal(startScr.reads, 1);
        assert.equal(startScr.calls, 1);
        assert.equal(startScr.receiver, AppState.liveScreenManager);
        assert.equal(stopCamForScr.reads, 1);
        assert.equal(stopCamForScr.calls, 1);
        assert.equal(stopCamForScr.receiver, AppState.liveVideoManager);
        assert.equal(startScrFrames.reads, 1);
        assert.equal(startScrFrames.calls, 1);
        assert.equal(startScrFrames.receiver, AppState.liveScreenManager);

        api.transportMode = "webrtc";
        api.webRtcManager = {
            attachVideoStream: () => Promise.reject(new Error("attach boom")),
        };
        defineOneShotMethod(AppState.liveScreenManager, "startCapture", () => Promise.resolve(true));
        defineOneShotMethod(AppState.liveVideoManager, "stopWebcam");
        const stopScrCatch = defineOneShotMethod(AppState.liveScreenManager, "stopCapture");
        const detachScrCatch = defineOneShotMethod(api.webRtcManager, "detachVideoStream");
        await context.startScreenCapture();
        assert.equal(stopScrCatch.reads, 1);
        assert.equal(stopScrCatch.calls, 1);
        assert.equal(stopScrCatch.receiver, AppState.liveScreenManager);
        assert.equal(detachScrCatch.reads, 1);
        assert.equal(detachScrCatch.calls, 1);
        assert.equal(detachScrCatch.receiver, api.webRtcManager);

        // (c) stopSendingVideoTrack() reads videoTrack and detachVideoStream once with receiver
        const track = { readyState: "ended" };
        api.webRtcManager = {};
        let trackReads = 0;
        Object.defineProperty(api.webRtcManager, "videoTrack", {
            configurable: true,
            get() {
                trackReads++;
                return trackReads === 1 ? track : null;
            },
        });
        const detachTrack = defineOneShotMethod(api.webRtcManager, "detachVideoStream");
        context.stopSendingVideoTrack(track, "camera");
        assert.equal(trackReads, 1);
        assert.equal(detachTrack.reads, 1);
        assert.equal(detachTrack.calls, 1);
        assert.equal(detachTrack.receiver, api.webRtcManager);

        // (d) cameraBtnClick() reads detachVideoStream and stopWebcam once with receivers
        api.transportMode = "webrtc";
        api.webRtcManager = {};
        const detachBtn = defineOneShotMethod(api.webRtcManager, "detachVideoStream");
        const stopCamBtn = defineOneShotMethod(AppState.liveVideoManager, "stopWebcam");
        context.cameraBtnClick();
        assert.equal(detachBtn.reads, 1);
        assert.equal(detachBtn.calls, 1);
        assert.equal(detachBtn.receiver, api.webRtcManager);
        assert.equal(stopCamBtn.reads, 1);
        assert.equal(stopCamBtn.calls, 1);
        assert.equal(stopCamBtn.receiver, AppState.liveVideoManager);
    }
});

test("newSystemMessage, isModalOpen, focusElement, and keydown listeners use single bound reads", () => {
    const defineOneShotValue = (obj, prop, value) => {
        const state = { reads: 0 };
        Object.defineProperty(obj, prop, {
            configurable: true,
            get() {
                state.reads++;
                return state.reads === 1 ? value : undefined;
            },
        });
        return state;
    };
    const defineOneShotMethod = (obj, prop, impl = () => {}) => {
        const state = { reads: 0, calls: 0, receiver: null, args: null };
        Object.defineProperty(obj, prop, {
            configurable: true,
            get() {
                state.reads++;
                if (state.reads > 1) return undefined;
                return function (...args) {
                    state.calls++;
                    state.receiver = this;
                    state.args = args;
                    return impl.apply(this, args);
                };
            },
        });
        return state;
    };

    // 1. newSystemMessage() reads last.classList, classList.contains, last.dataset, and line.dataset once.
    {
        const { context, element } = loadApp();
        const textChat = element("text-chat");
        const createdLines = [];
        const doc = context.document;
        const origCreateElement = doc.createElement.bind(doc);
        doc.createElement = (tag) => {
            const node = origCreateElement(tag);
            const datasetStore = {};
            const dsState = defineOneShotValue(node, "dataset", datasetStore);
            createdLines.push({ node, datasetStore, dsState });
            return node;
        };

        const first = context.newSystemMessage("Interrupted");
        assert.ok(first);
        assert.equal(createdLines.length, 1);
        assert.equal(createdLines[0].dsState.reads, 1);
        assert.equal(createdLines[0].datasetStore.message, "Interrupted");

        const classList = {};
        const containsState = defineOneShotMethod(classList, "contains", (cls) => cls === "chat-system");
        const lastDatasetStore = { message: "Interrupted" };
        const last = { textContent: "Interrupted" };
        const classListState = defineOneShotValue(last, "classList", classList);
        const lastDatasetState = defineOneShotValue(last, "dataset", lastDatasetStore);
        textChat.lastElementChild = last;

        const collapsed = context.newSystemMessage("Interrupted");
        assert.equal(collapsed, last);
        assert.equal(classListState.reads, 1);
        assert.equal(containsState.reads, 1);
        assert.equal(containsState.calls, 1);
        assert.equal(containsState.receiver, classList);
        assert.deepEqual(containsState.args, ["chat-system"]);
        assert.equal(lastDatasetState.reads, 1);
        assert.equal(lastDatasetStore.count, "2");
        assert.equal(last.textContent, "Interrupted (×2)");
    }

    // 2. isModalOpen() reads modal.style once; focusElement() reads element.focus once with receiver.
    {
        const { context, element } = loadApp();
        const modal = element("brandedVoiceModal");
        const styleState = defineOneShotValue(modal, "style", { display: "flex" });
        assert.equal(context.isModalOpen(), true);
        assert.equal(styleState.reads, 1);

        const target = {};
        const focusState = defineOneShotMethod(target, "focus");
        context.focusElement(target);
        assert.equal(focusState.reads, 1);
        assert.equal(focusState.calls, 1);
        assert.equal(focusState.receiver, target);
    }

    // 3. Modal Escape and #text-message Enter keydown listeners read event.preventDefault once with receiver.
    {
        const { context, element } = loadApp();
        context.initDOMEventListeners();
        const modal = element("brandedVoiceModal");
        modal.style.display = "flex";
        const modalKeydowns = modal.listeners.keydown || [];
        assert.equal(modalKeydowns.length, 1);
        const escEvent = { key: "Escape" };
        const escPrevent = defineOneShotMethod(escEvent, "preventDefault");
        modalKeydowns[0](escEvent);
        assert.equal(escPrevent.reads, 1);
        assert.equal(escPrevent.calls, 1);
        assert.equal(escPrevent.receiver, escEvent);
        assert.equal(modal.style.display, "none");

        const textInput = element("text-message");
        const inputKeydowns = textInput.listeners.keydown || [];
        assert.equal(inputKeydowns.length, 1);
        const enterEvent = { key: "Enter", shiftKey: false, isComposing: false };
        const enterPrevent = defineOneShotMethod(enterEvent, "preventDefault");
        inputKeydowns[0](enterEvent);
        assert.equal(enterPrevent.reads, 1);
        assert.equal(enterPrevent.calls, 1);
        assert.equal(enterPrevent.receiver, enterEvent);
    }
});

test("getAvailableDevices, bufferToWave, and toVoiceSample use single bound reads", async () => {
    const defineOneShotValue = (obj, prop, value) => {
        const state = { reads: 0 };
        Object.defineProperty(obj, prop, {
            configurable: true,
            get() {
                state.reads++;
                return state.reads === 1 ? value : undefined;
            },
        });
        return state;
    };
    const defineOneShotMethod = (obj, prop, impl = () => {}) => {
        const state = { reads: 0, calls: 0, receivers: [], argsList: [] };
        Object.defineProperty(obj, prop, {
            configurable: true,
            get() {
                state.reads++;
                if (state.reads > 1) return undefined;
                return function (...args) {
                    state.calls++;
                    state.receivers.push(this);
                    state.argsList.push(args);
                    return impl.apply(this, args);
                };
            },
        });
        return state;
    };

    // 1. getAvailableDevices() reads globalThis.navigator, mediaDevices, and enumerateDevices once with receiver.
    {
        const { context } = loadApp();
        const mediaDevices = {};
        const enumState = defineOneShotMethod(mediaDevices, "enumerateDevices", async () => [
            { kind: "audioinput", deviceId: "mic-1", label: "USB Mic" },
            { kind: "videoinput", deviceId: "cam-1", label: "Webcam" },
        ]);
        const nav = {};
        const mdState = defineOneShotValue(nav, "mediaDevices", mediaDevices);
        const navState = defineOneShotValue(context.globalThis, "navigator", nav);

        const mics = await context.getAvailableDevices("audioinput", "Microphone");
        assert.equal(navState.reads, 1);
        assert.equal(mdState.reads, 1);
        assert.equal(enumState.reads, 1);
        assert.equal(enumState.calls, 1);
        assert.equal(enumState.receivers[0], mediaDevices);
        assert.deepEqual(plainJson(mics), [{ id: "mic-1", name: "USB Mic" }]);

        // Throwing globalThis.navigator getter returns [] cleanly.
        const throwingApp = loadApp();
        Object.defineProperty(throwingApp.context.globalThis, "navigator", {
            configurable: true,
            get() {
                throw new Error("navigator blocked");
            },
        });
        assert.deepEqual(plainJson(await throwingApp.context.getAvailableDevices("audioinput", "Microphone")), []);
    }

    // 2. bufferToWave() reads abuffer.getChannelData once across channels and channel.length once per channel.
    {
        const { context } = loadApp();
        const ch0 = { 0: 0.5, 1: -0.5 };
        const ch1 = { 0: 0.25, 1: -0.25 };
        const ch0Len = defineOneShotValue(ch0, "length", 2);
        const ch1Len = defineOneShotValue(ch1, "length", 2);
        const channelList = [ch0, ch1];
        const abuffer = {
            numberOfChannels: 2,
            length: 2,
            sampleRate: 24000,
        };
        const gcdState = defineOneShotMethod(abuffer, "getChannelData", (idx) => channelList[idx]);

        const wavBlob = context.bufferToWave(abuffer);
        assert.equal(gcdState.reads, 1);
        assert.equal(gcdState.calls, 2);
        assert.deepEqual(gcdState.receivers, [abuffer, abuffer]);
        assert.deepEqual(gcdState.argsList, [[0], [1]]);
        assert.equal(ch0Len.reads, 1);
        assert.equal(ch1Len.reads, 1);
        assert.equal(wavBlob.type, "audio/wav");
        assert.equal(wavBlob.size, 44 + 2 * 2 * 2);
        const view = new DataView(await wavBlob.arrayBuffer());
        assert.equal(view.getUint32(0, true), 0x46464952); // "RIFF"
        assert.equal(view.getUint16(22, true), 2); // stereo
        assert.equal(view.getUint32(24, true), 24000); // sample rate
        assert.equal(view.getInt16(44, true), (0.5 * 32767) | 0);
        assert.equal(view.getInt16(46, true), (0.25 * 32767) | 0);
        assert.equal(view.getInt16(48, true), (-0.5 * 32768) | 0);
        assert.equal(view.getInt16(50, true), (-0.25 * 32768) | 0);
    }

    // 3. toVoiceSample() reads decoded.duration once on normal, clipped, and over-limit error paths.
    {
        let nextDecoded = null;
        const createdContexts = [];
        const validRendered = {
            numberOfChannels: 1,
            length: 2,
            sampleRate: 24000,
            getChannelData: () => Float32Array.from([0.25, -0.25]),
        };
        class FakeOfflineAudioContext {
            constructor(channels, length, sampleRate) {
                createdContexts.push({ channels, length, sampleRate });
                this.destination = {};
            }
            decodeAudioData() {
                return Promise.resolve(nextDecoded);
            }
            createBufferSource() {
                return { buffer: null, connect() {}, start() {} };
            }
            startRendering() {
                return Promise.resolve(validRendered);
            }
        }
        class FakeFileReader {
            readAsDataURL() {
                this.result = "data:audio/wav;base64,UklGRg==";
                queueMicrotask(() => this.onload && this.onload());
            }
        }
        const app = loadApp({
            OfflineAudioContext: FakeOfflineAudioContext,
            FileReader: FakeFileReader,
        });

        // 3a. Normal duration within limit.
        const decodedOk = {};
        const durOk = defineOneShotValue(decodedOk, "duration", 12);
        nextDecoded = decodedOk;
        const sampleOk = await app.context.toVoiceSample(new ArrayBuffer(8));
        assert.equal(durOk.reads, 1);
        assert.equal(sampleOk.durationS, 12);
        assert.equal(sampleOk.base64, "UklGRg==");
        assert.equal(createdContexts[createdContexts.length - 1].length, 12 * 24000);

        // 3b. Over-limit duration with clip: true.
        const decodedClip = {};
        const durClip = defineOneShotValue(decodedClip, "duration", 400);
        nextDecoded = decodedClip;
        const sampleClip = await app.context.toVoiceSample(new ArrayBuffer(8), { clip: true });
        assert.equal(durClip.reads, 1);
        assert.equal(sampleClip.durationS, 300);
        assert.equal(createdContexts[createdContexts.length - 1].length, 300 * 24000);

        // 3c. Over-limit duration without clip formats the single-read duration accurately.
        const decodedOver = {};
        const durOver = defineOneShotValue(decodedOver, "duration", 400);
        nextDecoded = decodedOver;
        await assert.rejects(
            () => app.context.toVoiceSample(new ArrayBuffer(8)),
            /it is 6\.7 min long; samples are limited to 5 min\./
        );
        assert.equal(durOver.reads, 1);
    }
});

test("toggleAvatarMode, recorderMimeType, getResponseModalityRadios, isInsecureContext, and loadSavedSettings use single bound reads", () => {
    const defineOneShotValue = (obj, prop, value) => {
        const state = { reads: 0 };
        Object.defineProperty(obj, prop, {
            configurable: true,
            get() {
                state.reads++;
                return state.reads === 1 ? value : undefined;
            },
        });
        return state;
    };
    const defineOneShotMethod = (obj, prop, impl = () => {}) => {
        const state = { reads: 0, calls: 0, receivers: [], argsList: [] };
        Object.defineProperty(obj, prop, {
            configurable: true,
            get() {
                state.reads++;
                if (state.reads > 1) return undefined;
                return function (...args) {
                    state.calls++;
                    state.receivers.push(this);
                    state.argsList.push(args);
                    return impl.apply(this, args);
                };
            },
        });
        return state;
    };

    // 1. toggleAvatarMode() reads classList[classMethod] once and binds classList as receiver.
    {
        const { context, element } = loadApp();
        const classes = new Set();
        const classList = {};
        const addState = defineOneShotMethod(classList, "add", (name) => classes.add(name));
        const removeState = defineOneShotMethod(classList, "remove", (name) => classes.delete(name));
        element("video-preview-container").classList = classList;

        element("enableAvatarMode").checked = true;
        context.toggleAvatarMode();
        assert.equal(addState.reads, 1);
        assert.equal(addState.calls, 1);
        assert.equal(addState.receivers[0], classList);
        assert.deepEqual(addState.argsList, [["avatar-mode"]]);
        assert.equal(classes.has("avatar-mode"), true);

        element("enableAvatarMode").checked = false;
        context.toggleAvatarMode();
        assert.equal(removeState.reads, 1);
        assert.equal(removeState.calls, 1);
        assert.equal(removeState.receivers[0], classList);
        assert.deepEqual(removeState.argsList, [["avatar-mode"]]);
        assert.equal(classes.has("avatar-mode"), false);
    }

    // 2. recorderMimeType() reads recorder.mimeType once.
    {
        const { context } = loadApp();
        const recorder = {};
        const mimeState = defineOneShotValue(recorder, "mimeType", "audio/webm;codecs=opus");
        assert.equal(context.recorderMimeType(recorder), "audio/webm;codecs=opus");
        assert.equal(mimeState.reads, 1);

        const nonStringRecorder = {};
        const badState = defineOneShotValue(nonStringRecorder, "mimeType", 42);
        assert.equal(context.recorderMimeType(nonStringRecorder), "");
        assert.equal(badState.reads, 1);
    }

    // 3. getResponseModalityRadios() reads globalThis.document, querySelectorAll, and Symbol.iterator/length once.
    {
        const radioAudio = fakeElement("AUDIO", { checked: true });
        const { context } = loadApp();
        const iterableNodes = {};
        const iterState = defineOneShotMethod(iterableNodes, Symbol.iterator, () => [radioAudio][Symbol.iterator]());
        const doc = {};
        const qsaState = defineOneShotMethod(doc, "querySelectorAll", () => iterableNodes);
        const docState = defineOneShotValue(context.globalThis, "document", doc);

        const result = context.getResponseModalityRadios();
        assert.equal(docState.reads, 1);
        assert.equal(qsaState.reads, 1);
        assert.equal(qsaState.calls, 1);
        assert.equal(qsaState.receivers[0], doc);
        assert.equal(iterState.reads, 1);
        assert.equal(iterState.calls, 1);
        assert.equal(iterState.receivers[0], iterableNodes);
        assert.deepEqual(Array.from(result), [radioAudio]);

        // Array-like result (no Symbol.iterator): reads length once.
        const radioText = fakeElement("TEXT", { checked: true });
        const arrayLike = { 0: radioText };
        const lenState = defineOneShotValue(arrayLike, "length", 1);
        const doc2 = {};
        const qsaState2 = defineOneShotMethod(doc2, "querySelectorAll", () => arrayLike);
        const docState2 = defineOneShotValue(context.globalThis, "document", doc2);

        const result2 = context.getResponseModalityRadios();
        assert.equal(docState2.reads, 1);
        assert.equal(qsaState2.reads, 1);
        assert.equal(lenState.reads, 1);
        assert.deepEqual(Array.from(result2), [radioText]);

        // Throwing globalThis.document getter returns [] cleanly.
        Object.defineProperty(context.globalThis, "document", {
            configurable: true,
            get() {
                throw new Error("document blocked");
            },
        });
        assert.deepEqual(Array.from(context.getResponseModalityRadios()), []);
    }

    // 4. isInsecureContext() reads globalThis.window once and guards throwing getters.
    {
        const { context } = loadApp();
        const win = {};
        const secureState = defineOneShotValue(win, "isSecureContext", false);
        const winState = defineOneShotValue(context.globalThis, "window", win);

        assert.equal(context.isInsecureContext(), true);
        assert.equal(winState.reads, 1);
        assert.equal(secureState.reads, 1);

        Object.defineProperty(context.globalThis, "window", {
            configurable: true,
            get() {
                throw new Error("window blocked");
            },
        });
        assert.equal(context.isInsecureContext(), false);
    }

    // 5. loadSavedSettings() reads globalThis.localStorage, localStorage.getItem, and globalThis.document once
    //    across cookie read and migration expiry writes.
    {
        const { context } = loadApp();
        const storage = {};
        const getItemState = defineOneShotMethod(storage, "getItem", () => JSON.stringify({ model: "m1" }));
        const storageState = defineOneShotValue(context.globalThis, "localStorage", storage);

        const cookieWrites = [];
        const doc = {};
        let cookieReads = 0;
        Object.defineProperty(doc, "cookie", {
            configurable: true,
            get() {
                cookieReads++;
                return cookieReads === 1
                    ? "CookieJar_systemInstructions=hello%20world; CookieJar_location=us-central1"
                    : "";
            },
            set(val) {
                cookieWrites.push(val);
            },
        });
        const docState = defineOneShotValue(context.globalThis, "document", doc);

        const saved = context.loadSavedSettings();
        assert.equal(storageState.reads, 1);
        assert.equal(getItemState.reads, 1);
        assert.equal(getItemState.calls, 1);
        assert.equal(getItemState.receivers[0], storage);
        assert.equal(docState.reads, 1);
        assert.equal(cookieReads, 1);
        assert.deepEqual(plainJson(saved), {
            model: "m1",
            systemInstructions: "hello world",
            location: "us-central1",
        });
        assert.equal(cookieWrites.length, 2);
        assert.match(cookieWrites[0], /^CookieJar_systemInstructions=;/);
        assert.match(cookieWrites[1], /^CookieJar_location=;/);

        // Throwing globalThis.document and globalThis.localStorage getters return {} cleanly.
        Object.defineProperty(context.globalThis, "localStorage", {
            configurable: true,
            get() {
                throw new Error("storage blocked");
            },
        });
        Object.defineProperty(context.globalThis, "document", {
            configurable: true,
            get() {
                throw new Error("document blocked");
            },
        });
        assert.deepEqual(plainJson(context.loadSavedSettings()), {});
    }
});

test('setAppStatus("disconnected"), releaseSavedVideoLinks(), and setModalOpen() use single bound global reads', () => {
    const defineOneShotValue = (obj, prop, value) => {
        const state = { reads: 0 };
        Object.defineProperty(obj, prop, {
            configurable: true,
            get() {
                state.reads++;
                return state.reads === 1 ? value : undefined;
            },
        });
        return state;
    };
    const defineOneShotMethod = (obj, prop, impl = () => {}) => {
        const state = { reads: 0, calls: 0, receivers: [], argsList: [] };
        Object.defineProperty(obj, prop, {
            configurable: true,
            get() {
                state.reads++;
                if (state.reads > 1) return undefined;
                return function (...args) {
                    state.calls++;
                    state.receivers.push(this);
                    state.argsList.push(args);
                    return impl.apply(this, args);
                };
            },
        });
        return state;
    };

    // 1. setAppStatus("disconnected") reads globalThis.document, document.createElement, globalThis.URL,
    //    and URL.createObjectURL once each for multi-part avatar recordings and binds receivers.
    {
        const errors = [];
        const { context, element } = loadApp({
            console: { error: (...a) => errors.push(a.join(" ")) },
        });
        const textChat = element("text-chat");
        const lines = [];
        textChat.appendChild = (node) => {
            node.children = [];
            node.append = (...items) => node.children.push(...items.filter((x) => typeof x !== "string"));
            lines.push(node);
            return node;
        };

        const origGetElement = context.AppUI.getElement;
        context.AppUI.getElement = (id) => element(id);

        const doc = {};
        const createElState = defineOneShotMethod(doc, "createElement", (tag) => fakeElement(tag));
        const urlApi = {};
        let seq = 0;
        const createUrlState = defineOneShotMethod(urlApi, "createObjectURL", (blob) => `blob:${++seq}:${blob}`);

        const docState = defineOneShotValue(context.globalThis, "document", doc);
        const urlState = defineOneShotValue(context.globalThis, "URL", urlApi);

        let cleared = 0;
        context.AppState.liveVideoOutputManager = {
            getRecordings: () => ["partA", "partB"],
            clearRecordedChunks: () => {
                cleared++;
            },
        };

        assert.doesNotThrow(() => context.setAppStatus("disconnected"));
        assert.equal(errors.length, 0);
        assert.equal(docState.reads, 1);
        assert.equal(createElState.reads, 1);
        assert.equal(createElState.calls, 3); // 1 <p> + 2 <a>
        assert.deepEqual(createElState.receivers, [doc, doc, doc]);
        assert.equal(urlState.reads, 1);
        assert.equal(createUrlState.reads, 1);
        assert.equal(createUrlState.calls, 2);
        assert.deepEqual(createUrlState.receivers, [urlApi, urlApi]);
        assert.equal(lines.length, 1);
        assert.equal(lines[0].children.length, 2);
        assert.equal(lines[0].children[0].href, "blob:1:partA");
        assert.equal(lines[0].children[1].href, "blob:2:partB");
        assert.equal(cleared, 1);

        // Throwing globalThis.document / globalThis.URL getters still clear recorded chunks without throwing.
        Object.defineProperty(context.globalThis, "document", {
            configurable: true,
            get() {
                throw new Error("document blocked");
            },
        });
        assert.doesNotThrow(() => context.setAppStatus("disconnected"));
        assert.equal(cleared, 2);
        assert.ok(errors.some((e) => e.includes("Failed to save avatar video:")));

        Object.defineProperty(context.globalThis, "document", {
            configurable: true,
            value: { createElement: (tag) => fakeElement(tag) },
        });
        Object.defineProperty(context.globalThis, "URL", {
            configurable: true,
            get() {
                throw new Error("URL blocked");
            },
        });
        assert.doesNotThrow(() => context.setAppStatus("disconnected"));
        assert.equal(cleared, 3);
        context.AppUI.getElement = origGetElement;
    }

    // 2. releaseSavedVideoLinks() reads globalThis.URL and URL.revokeObjectURL once and binds URL as receiver.
    {
        const { context } = loadApp();
        const urlApi = {};
        const revoked = [];
        const revokeState = defineOneShotMethod(urlApi, "revokeObjectURL", (url) => revoked.push(url));
        const urlState = defineOneShotValue(context.globalThis, "URL", urlApi);

        const makeLink = (href, text) => {
            const removed = [];
            return {
                href,
                download: "part.mp4",
                textContent: text,
                removed,
                removeAttribute(name) {
                    removed.push(name);
                },
            };
        };
        const link1 = makeLink("blob:part-1", "part 1");
        const link2 = makeLink("blob:part-2", "part 2");
        context.ChatState.savedVideoLinks = [link1, link2];

        assert.doesNotThrow(() => context.releaseSavedVideoLinks());
        assert.equal(urlState.reads, 1);
        assert.equal(revokeState.reads, 1);
        assert.equal(revokeState.calls, 2);
        assert.deepEqual(revokeState.receivers, [urlApi, urlApi]);
        assert.deepEqual(revoked, ["blob:part-1", "blob:part-2"]);
        assert.deepEqual(link1.removed, ["href", "download"]);
        assert.deepEqual(link2.removed, ["href", "download"]);
        assert.equal(link1.textContent, "part 1 (expired)");
        assert.equal(link2.textContent, "part 2 (expired)");
        assert.equal(context.ChatState.savedVideoLinks.length, 0);

        // Throwing globalThis.URL getter still expires links cleanly.
        Object.defineProperty(context.globalThis, "URL", {
            configurable: true,
            get() {
                throw new Error("URL blocked");
            },
        });
        const link3 = makeLink("blob:part-3", "part 3");
        context.ChatState.savedVideoLinks = [link3];
        assert.doesNotThrow(() => context.releaseSavedVideoLinks());
        assert.deepEqual(link3.removed, ["href", "download"]);
        assert.equal(link3.textContent, "part 3 (expired)");
    }

    // 3. setModalOpen(true) reads globalThis.document and document.activeElement once to save modalOpener.
    {
        const { context, element } = loadApp();
        const modal = element("brandedVoiceModal");
        modal.style = { display: "none" };
        const header = element("appHeader");
        const container = element("appContainer");

        const origGetElement = context.AppUI.getElement;
        context.AppUI.getElement = (id) => element(id);

        let focused = 0;
        const opener = {
            focus() {
                focused++;
            },
        };
        const doc = {};
        const activeState = defineOneShotValue(doc, "activeElement", opener);
        const docState = defineOneShotValue(context.globalThis, "document", doc);

        assert.doesNotThrow(() => context.setModalOpen(true));
        assert.equal(docState.reads, 1);
        assert.equal(activeState.reads, 1);
        assert.equal(context.AppState.modalOpener, opener);
        assert.equal(modal.style.display, "flex");
        assert.equal(header.inert, true);
        assert.equal(container.inert, true);

        assert.doesNotThrow(() => context.setModalOpen(false));
        assert.equal(focused, 1);
        assert.equal(context.AppState.modalOpener, null);
        assert.equal(header.inert, false);
        assert.equal(container.inert, false);

        // Throwing globalThis.document getter clears modalOpener and still opens the modal.
        context.AppState.modalOpener = opener;
        Object.defineProperty(context.globalThis, "document", {
            configurable: true,
            get() {
                throw new Error("document blocked");
            },
        });
        assert.doesNotThrow(() => context.setModalOpen(true));
        assert.equal(context.AppState.modalOpener, null);
        assert.equal(modal.style.display, "flex");
        assert.equal(header.inert, true);
        assert.equal(container.inert, true);
        context.AppUI.getElement = origGetElement;
    }
});

test("handleEnvironmentChange(), handleModelChange(), syncTransportForEnvironment(), and saveSettings() use single bound reads", () => {
    const defineOneShotValue = (obj, prop, value) => {
        const state = { reads: 0 };
        Object.defineProperty(obj, prop, {
            configurable: true,
            get() {
                state.reads++;
                return state.reads === 1 ? value : undefined;
            },
        });
        return state;
    };
    const defineOneShotMethod = (obj, prop, impl = () => {}) => {
        const state = { reads: 0, calls: 0, receivers: [], argsList: [] };
        Object.defineProperty(obj, prop, {
            configurable: true,
            get() {
                state.reads++;
                if (state.reads > 1) return undefined;
                return function (...args) {
                    state.calls++;
                    state.receivers.push(this);
                    state.argsList.push(args);
                    return impl.apply(this, args);
                };
            },
        });
        return state;
    };

    // 1. handleEnvironmentChange() reads modelSelect.value once so a one-shot getter still switches COMMON_ONLY_MODELS.
    {
        const items = new Map();
        const { context, element } = loadApp({ localStorage: fakeStorage(items) });
        element("envApiHost").value = "prod";
        element("transportMode").value = "webrtc";
        const modelSelect = element("liveApiModel");
        let reads = 0;
        let written = null;
        Object.defineProperty(modelSelect, "value", {
            configurable: true,
            get() {
                reads++;
                return reads === 1 ? "live_avatar_v2_rev25_rc2" : undefined;
            },
            set(v) {
                written = v;
            },
        });

        assert.doesNotThrow(() => context.handleEnvironmentChange());
        assert.equal(reads, 2); // once in handleEnvironmentChange(), once in saveSettings()
        assert.equal(written, "gemini-3.1-flash-live-preview-04-2026");
        assert.equal(element("transportMode").value, "websocket");
    }

    // 2. handleModelChange() reads envSelect.value once so a one-shot getter still switches prod-us-rep to prod.
    {
        const items = new Map();
        const { context, element } = loadApp({ localStorage: fakeStorage(items) });
        element("liveApiModel").value = "gemini-3.5-live-early-exp";
        element("location").value = "us-central1";
        element("transportMode").value = "webrtc";
        const envSelect = element("envApiHost");
        let reads = 0;
        let written = null;
        Object.defineProperty(envSelect, "value", {
            configurable: true,
            get() {
                reads++;
                if (reads === 1) return "prod-us-rep";
                return written;
            },
            set(v) {
                written = v;
            },
        });

        assert.doesNotThrow(() => context.handleModelChange());
        assert.equal(reads, 2); // once in handleModelChange(), once in saveSettings()
        assert.equal(written, "prod");
        assert.equal(element("transportMode").value, "websocket");
    }

    // 3. syncTransportForEnvironment() reads AppState.preferredTransport once when restoring transport.
    {
        const { context, element } = loadApp();
        element("transportMode").value = "websocket";
        const prefState = defineOneShotValue(context.AppState, "preferredTransport", "webrtc");

        assert.doesNotThrow(() => context.syncTransportForEnvironment("prod-us-rep"));
        assert.equal(prefState.reads, 1);
        assert.equal(element("transportMode").value, "webrtc");
    }

    // 4. saveSettings() reads AppState.preferredTransport, globalThis.localStorage, and localStorage.setItem once
    //    with explicit receiver binding, and isolates a throwing AppState.preferredTransport getter.
    {
        const warnings = [];
        const items = new Map();
        const { context, element } = loadApp({
            console: { warn: (...args) => warnings.push(args.join(" ")), error() {}, log() {} },
        });
        element("liveApiModel").value = "gemini-3.8-live";
        const prefState = defineOneShotValue(context.AppState, "preferredTransport", "webrtc");
        const storage = {};
        const setItemState = defineOneShotMethod(storage, "setItem", (key, val) => items.set(key, val));
        const storageState = defineOneShotValue(context.globalThis, "localStorage", storage);

        assert.doesNotThrow(() => context.saveSettings());
        assert.equal(prefState.reads, 1);
        assert.equal(storageState.reads, 1);
        assert.equal(setItemState.reads, 1);
        assert.equal(setItemState.calls, 1);
        assert.deepEqual(setItemState.receivers, [storage]);
        const saved = JSON.parse(items.get("liveapi-demo-settings"));
        assert.equal(saved.liveApiModel, "gemini-3.8-live");
        assert.equal(saved.preferredTransport, "webrtc");

        // Throwing AppState.preferredTransport getter still persists the remaining settings.
        items.clear();
        Object.defineProperty(context.AppState, "preferredTransport", {
            configurable: true,
            get() {
                throw new Error("preferredTransport boom");
            },
        });
        Object.defineProperty(context.globalThis, "localStorage", {
            configurable: true,
            value: fakeStorage(items),
        });
        assert.doesNotThrow(() => context.saveSettings());
        const savedAfterThrow = JSON.parse(items.get("liveapi-demo-settings"));
        assert.equal(savedAfterThrow.liveApiModel, "gemini-3.8-live");
        assert.equal(Object.hasOwn(savedAfterThrow, "preferredTransport"), false);
        assert.ok(warnings.some((w) => w.includes("Could not read preferred transport:")));
    }
});

test("addMessageToChat(), setAvatarImage(), and safeFileName() use single bound reads", async () => {
    const defineOneShotValue = (obj, prop, value) => {
        const state = { reads: 0 };
        Object.defineProperty(obj, prop, {
            configurable: true,
            get() {
                state.reads++;
                return state.reads === 1 ? value : undefined;
            },
        });
        return state;
    };
    const defineOneShotMethod = (obj, prop, impl = () => {}) => {
        const state = { reads: 0, calls: 0, receivers: [], argsList: [] };
        Object.defineProperty(obj, prop, {
            configurable: true,
            get() {
                state.reads++;
                if (state.reads > 1) return undefined;
                return function (...args) {
                    state.calls++;
                    state.receivers.push(this);
                    state.argsList.push(args);
                    return impl.apply(this, args);
                };
            },
        });
        return state;
    };

    // 1. addMessageToChat() with explicit dom reads dom.doc, dom.createElement, and textChat.appendChild once
    //    with explicit receiver binding and never reads globalThis.document inside its try block.
    {
        const errors = [];
        const { context, element } = loadApp({
            console: { error: (...args) => errors.push(args.join(" ")), warn() {}, log() {} },
        });
        const textChat = element("text-chat");
        const appended = [];
        const appendState = defineOneShotMethod(textChat, "appendChild", (node) => {
            appended.push(node);
            return node;
        });

        const origGetElement = context.AppUI.getElement;
        context.AppUI.getElement = (id) => (id === "text-chat" ? textChat : element(id));
        const globalDocReads = { count: 0 };
        Object.defineProperty(context.globalThis, "document", {
            configurable: true,
            get() {
                globalDocReads.count++;
                throw new Error("should not read global document when dom is valid");
            },
        });

        const domDoc = {};
        const dom = {};
        const domDocState = defineOneShotValue(dom, "doc", domDoc);
        const domCeState = defineOneShotMethod(dom, "createElement", (tag) => fakeElement(tag));

        const line = context.addMessageToChat("hello from dom", "user", dom);
        assert.equal(errors.length, 0);
        assert.equal(globalDocReads.count, 0);
        assert.equal(domDocState.reads, 1);
        assert.equal(domCeState.reads, 1);
        assert.equal(domCeState.calls, 1);
        assert.deepEqual(domCeState.receivers, [domDoc]);
        assert.deepEqual(domCeState.argsList, [["p"]]);
        assert.equal(appendState.reads, 1);
        assert.equal(appendState.calls, 1);
        assert.deepEqual(appendState.receivers, [textChat]);
        assert.ok(line);
        assert.equal(line.className, "chat-line chat-user");
        assert.equal(line.textContent, "hello from dom");
        assert.deepEqual(appended, [line]);

        // Throwing dom.doc or dom.createElement getters log and return null without escaping.
        const throwingDomDoc = {};
        Object.defineProperty(throwingDomDoc, "doc", {
            configurable: true,
            get() {
                throw new Error("dom.doc boom");
            },
        });
        Object.defineProperty(textChat, "appendChild", {
            configurable: true,
            value: (node) => node,
        });
        assert.equal(context.addMessageToChat("throw dom.doc", "system", throwingDomDoc), null);
        assert.ok(errors.some((e) => e.includes("dom.doc boom")));

        errors.length = 0;
        const throwingDomCe = { doc: domDoc };
        Object.defineProperty(throwingDomCe, "createElement", {
            configurable: true,
            get() {
                throw new Error("dom.createElement boom");
            },
        });
        assert.equal(context.addMessageToChat("throw dom.ce", "system", throwingDomCe), null);
        assert.ok(errors.some((e) => e.includes("dom.createElement boom")));
        context.AppUI.getElement = origGetElement;
    }

    // 2. addMessageToChat() without dom reads globalThis.document and doc.createElement once with explicit receiver.
    {
        const errors = [];
        const { context, element } = loadApp({
            console: { error: (...args) => errors.push(args.join(" ")), warn() {}, log() {} },
        });
        const textChat = element("text-chat");
        const appended = [];
        const appendState = defineOneShotMethod(textChat, "appendChild", (node) => {
            appended.push(node);
            return node;
        });

        const origGetElement = context.AppUI.getElement;
        context.AppUI.getElement = (id) => (id === "text-chat" ? textChat : element(id));

        const doc = {};
        const createElState = defineOneShotMethod(doc, "createElement", (tag) => fakeElement(tag));
        const docState = defineOneShotValue(context.globalThis, "document", doc);

        const line = context.addMessageToChat("hello from doc", "model");
        context.AppUI.getElement = origGetElement;

        assert.equal(errors.length, 0);
        assert.equal(docState.reads, 1);
        assert.equal(createElState.reads, 1);
        assert.equal(createElState.calls, 1);
        assert.deepEqual(createElState.receivers, [doc]);
        assert.deepEqual(createElState.argsList, [["p"]]);
        assert.equal(appendState.reads, 1);
        assert.equal(appendState.calls, 1);
        assert.deepEqual(appendState.receivers, [textChat]);
        assert.ok(line);
        assert.equal(line.className, "chat-line chat-model");
        assert.equal(line.textContent, "hello from doc");
        assert.deepEqual(appended, [line]);
    }

    // 3. setAvatarImage() reads blob.type once and normalizes parameterized/mixed-case MIME types.
    {
        class StaticAvatarReader {
            readAsDataURL() {
                this.result = "data:image/png;base64,aGVsbG8=";
                this.onload?.();
            }
        }
        const { context, element } = loadApp({ FileReader: StaticAvatarReader });
        const blob = {};
        const typeState = defineOneShotValue(blob, "type", "IMAGE/PNG; charset=utf-8");
        const sizeState = defineOneShotValue(blob, "size", 128);

        const attempt = ++context.AppState.avatarAttempt;
        await context.setAvatarImage(blob, "portrait.png", attempt);

        assert.equal(typeState.reads, 1);
        assert.equal(sizeState.reads, 1);
        assert.deepEqual(JSON.parse(JSON.stringify(context.AppState.customAvatar)), {
            image: "aGVsbG8=",
            mimeType: "image/png",
        });
        assert.equal(element("avatarName").textContent, "Avatar: portrait.png");
        assert.equal(element("avatarStockLink").hidden, false);

        // Throwing blob.type getter rejects cleanly.
        const throwingBlob = {};
        Object.defineProperty(throwingBlob, "type", {
            configurable: true,
            get() {
                throw new Error("blob.type boom");
            },
        });
        await assert.rejects(() => context.setAvatarImage(throwingBlob, "bad.png", attempt), /blob\.type boom/);
    }

    // 4. safeFileName() reads file.name once across valid, blank, non-string, and throwing getters.
    {
        const { context } = loadApp();

        const validFile = {};
        const validState = defineOneShotValue(validFile, "name", "  portrait.png  ");
        assert.equal(context.safeFileName(validFile), "  portrait.png  ");
        assert.equal(validState.reads, 1);

        const blankFile = {};
        const blankState = defineOneShotValue(blankFile, "name", "   ");
        assert.equal(context.safeFileName(blankFile), "file");
        assert.equal(blankState.reads, 1);

        const nonStringFile = {};
        const nonStringState = defineOneShotValue(nonStringFile, "name", 42);
        assert.equal(context.safeFileName(nonStringFile), "file");
        assert.equal(nonStringState.reads, 1);

        const throwingFile = {};
        Object.defineProperty(throwingFile, "name", {
            configurable: true,
            get() {
                throw new Error("file.name boom");
            },
        });
        assert.equal(context.safeFileName(throwingFile), "file");
    }
});

test("restoreSettings(), handleFcFileInputChange(), markUserTurnEnd(), and handleRecordClick() use single reads", async () => {
    const defineOneShotValue = (obj, prop, value) => {
        const state = { reads: 0, written: [] };
        Object.defineProperty(obj, prop, {
            configurable: true,
            get() {
                state.reads++;
                return state.reads === 1 ? value : undefined;
            },
            set(next) {
                state.written.push(next);
            },
        });
        return state;
    };

    // 1. restoreSettings() reads saved.responseModality once and isolates throwing getters.
    {
        const radioAudio = fakeElement("modality-audio");
        radioAudio.value = "AUDIO";
        radioAudio.checked = false;
        const radioVideo = fakeElement("modality-video");
        radioVideo.value = "VIDEO";
        radioVideo.checked = true;
        const warnings = [];
        const { context, element } = loadApp(
            { console: { warn: (...args) => warnings.push(args.join(" ")), error() {}, log() {} } },
            { radios: [radioAudio, radioVideo] }
        );
        const saved = { systemInstructions: "kept" };
        const modalityState = defineOneShotValue(saved, "responseModality", "AUDIO");
        context.loadSavedSettings = () => saved;

        await context.restoreSettings();
        assert.equal(modalityState.reads, 1);
        assert.equal(radioAudio.checked, true);
        assert.equal(radioVideo.checked, false);
        assert.equal(element("systemInstructions").value, "kept");
        assert.equal(warnings.length, 0);

        // Throwing saved.responseModality getter logs a warning and still restores listeners and other fields.
        const throwRadioAudio = fakeElement("modality-audio");
        throwRadioAudio.value = "AUDIO";
        throwRadioAudio.checked = false;
        const throwRadioVideo = fakeElement("modality-video");
        throwRadioVideo.value = "VIDEO";
        throwRadioVideo.checked = true;
        const throwWarnings = [];
        const app2 = loadApp(
            { console: { warn: (...args) => throwWarnings.push(args.join(" ")), error() {}, log() {} } },
            { radios: [throwRadioAudio, throwRadioVideo] }
        );
        const throwingSaved = { systemInstructions: "still restored" };
        Object.defineProperty(throwingSaved, "responseModality", {
            configurable: true,
            get() {
                throw new Error("responseModality boom");
            },
        });
        app2.context.loadSavedSettings = () => throwingSaved;

        await assert.doesNotReject(() => app2.context.restoreSettings());
        assert.equal(throwRadioAudio.checked, false);
        assert.equal(throwRadioVideo.checked, true);
        assert.equal(throwRadioAudio.listeners.change.length, 1);
        assert.equal(throwRadioVideo.listeners.change.length, 1);
        assert.equal(app2.element("systemInstructions").value, "still restored");
        assert.ok(throwWarnings.some((w) => w.includes('Could not restore setting "responseModality":')));
    }

    // 2. handleFcFileInputChange() reads each declaration's .name once across valid, invalid, and throwing getters.
    {
        const decl1 = {};
        const decl1State = defineOneShotValue(decl1, "name", "  get_weather  ");
        const decl2 = {};
        const decl2State = defineOneShotValue(decl2, "name", "search_docs");
        let returnedDeclarations = [decl1, decl2];
        class FcGeminiLiveAPI extends FakeGeminiLiveAPI {
            static toFunctionDeclarations() {
                return returnedDeclarations;
            }
        }
        const { context, element } = loadApp({ GeminiLiveAPI: FcGeminiLiveAPI });

        await context.handleFcFileInputChange({
            target: {
                value: "tools.json",
                files: [{ name: "tools.json", size: 32, text: async () => "[]" }],
            },
        });
        assert.equal(decl1State.reads, 1);
        assert.equal(decl2State.reads, 1);
        assert.equal(context.AppState.functionCallDefinition.length, 2);
        assert.equal(element("fcFileName").textContent, "File: tools.json (get_weather, search_docs)");
        assert.equal(element("fcRemove").hidden, false);
        assert.match(element("dialogMessage").textContent, /Loaded 2 function declaration\(s\)/);

        // Blank one-shot name is read once and rejected with the expected validation error.
        const blankDecl = {};
        const blankState = defineOneShotValue(blankDecl, "name", "   ");
        returnedDeclarations = [blankDecl];
        element("dialogMessage").textContent = "";
        await context.handleFcFileInputChange({
            target: {
                value: "blank.json",
                files: [{ name: "blank.json", size: 16, text: async () => "[]" }],
            },
        });
        assert.equal(blankState.reads, 1);
        assert.match(element("dialogMessage").textContent, /non-empty name/);

        // Throwing name getter is normalized as an unnamed declaration via readProp().
        const throwingDecl = {};
        Object.defineProperty(throwingDecl, "name", {
            configurable: true,
            get() {
                throw new Error("decl.name boom");
            },
        });
        returnedDeclarations = [throwingDecl];
        element("dialogMessage").textContent = "";
        await context.handleFcFileInputChange({
            target: {
                value: "boom.json",
                files: [{ name: "boom.json", size: 16, text: async () => "[]" }],
            },
        });
        assert.match(element("dialogMessage").textContent, /non-empty name/);
    }

    // 3. markUserTurnEnd() reads LatencyState.source and LatencyState.responding once.
    {
        let now = 2000;
        const { context } = loadApp({ performance: { now: () => now } });

        // Lower-ranked "speech" does not overwrite higher-ranked one-shot "end of turn".
        context.LatencyState.responding = false;
        context.LatencyState.speechOverModel = false;
        context.LatencyState.turnEndedAt = 1000;
        const highSourceState = defineOneShotValue(context.LatencyState, "source", "end of turn");
        context.markUserTurnEnd("speech");
        assert.equal(highSourceState.reads, 1);
        assert.deepEqual(highSourceState.written, []);
        assert.equal(context.LatencyState.turnEndedAt, 1000);

        // Higher-ranked "end of turn" replaces lower-ranked one-shot "speech" with a single read.
        now = 2500;
        const lowSourceState = defineOneShotValue(context.LatencyState, "source", "speech");
        context.markUserTurnEnd("end of turn");
        assert.equal(lowSourceState.reads, 1);
        assert.deepEqual(lowSourceState.written, ["end of turn"]);
        assert.equal(context.LatencyState.turnEndedAt, 2500);

        // force: true reads LatencyState.responding once and sets speechOverModel.
        const app2 = loadApp({ performance: { now: () => 3000 } });
        app2.context.LatencyState.speechOverModel = false;
        app2.context.LatencyState.turnEndedAt = null;
        const respondingState = defineOneShotValue(app2.context.LatencyState, "responding", true);
        app2.context.markUserTurnEnd("text", { force: true });
        assert.equal(respondingState.reads, 1);
        assert.equal(app2.context.LatencyState.speechOverModel, true);
        assert.equal(app2.context.LatencyState.turnEndedAt, 3000);
        assert.equal(app2.context.LatencyState.source, "text");
    }

    // 4. handleRecordClick() reads AppState.recordingStartTime once when stopping a recording.
    {
        let now = 50_000;
        const { context, element } = loadApp({ performance: { now: () => now } });
        let stopCalls = 0;
        const fakeRecorder = {
            state: "recording",
            stop() {
                stopCalls++;
            },
        };

        // >= 10 s recording stops cleanly on a one-shot recordingStartTime getter.
        element("dialogMessage").textContent = "";
        context.AppState.isRecording = true;
        context.AppState.mediaRecorder = fakeRecorder;
        const okStartState = defineOneShotValue(context.AppState, "recordingStartTime", 39_500);
        await context.handleRecordClick();
        assert.equal(okStartState.reads, 1);
        assert.equal(stopCalls, 1);
        assert.equal(context.AppState.isRecording, false);
        assert.equal(element("dialogMessage").textContent, "");

        // < 10 s recording is refused with a single read.
        context.AppState.isRecording = true;
        context.AppState.mediaRecorder = fakeRecorder;
        const shortStartState = defineOneShotValue(context.AppState, "recordingStartTime", 45_000);
        await context.handleRecordClick();
        assert.equal(shortStartState.reads, 1);
        assert.equal(stopCalls, 1);
        assert.equal(context.AppState.isRecording, true);
        assert.match(element("dialogMessage").textContent, /at least 10 seconds/);
    }
});

test("offersValue(), markModelResponse(), newCameraSelected()/newMicSelected(), and setModalOpen() use single bound reads", () => {
    const defineOneShotValue = (obj, prop, value) => {
        const state = { reads: 0, written: [] };
        Object.defineProperty(obj, prop, {
            configurable: true,
            get() {
                state.reads++;
                return state.reads === 1 ? value : undefined;
            },
            set(next) {
                state.written.push(next);
            },
        });
        return state;
    };

    // 1. offersValue() reads options[Symbol.iterator] once and binds `this === options`.
    {
        const { context } = loadApp();
        const receivers = [];
        const options = {
            _entries: [{ value: "websocket" }, { value: "webrtc" }],
        };
        const iterState = defineOneShotValue(options, Symbol.iterator, function () {
            receivers.push(this);
            return this._entries[Symbol.iterator]();
        });
        assert.equal(context.offersValue({ options }, "webrtc"), true);
        assert.equal(iterState.reads, 1);
        assert.deepEqual(receivers, [options]);

        const missOptions = { _entries: [{ value: "websocket" }] };
        const missIterState = defineOneShotValue(missOptions, Symbol.iterator, function () {
            return this._entries[Symbol.iterator]();
        });
        assert.equal(context.offersValue({ options: missOptions }, "webrtc"), false);
        assert.equal(missIterState.reads, 1);
    }

    // 2. markModelResponse() reads LatencyState.source once and preserves the turn-end label.
    {
        const { context, element } = loadApp({ performance: { now: () => 1500 } });
        context.LatencyState.responding = false;
        context.LatencyState.speechOverModel = false;
        context.LatencyState.turnEndedAt = 1000;
        const sourceState = defineOneShotValue(context.LatencyState, "source", "text");

        context.markModelResponse();
        assert.equal(sourceState.reads, 1);
        assert.equal(element("response-latency").textContent, "500 ms after text");

        context.LatencyState.responding = false;
        context.LatencyState.turnEndedAt = 1000;
        const nonStringSource = defineOneShotValue(context.LatencyState, "source", 42);
        context.markModelResponse("generation start");
        assert.equal(nonStringSource.reads, 1);
        assert.equal(element("response-latency").textContent, "500 ms (to generation start)");
    }

    // 3. newCameraSelected() and newMicSelected() read their AppState managers once.
    {
        const { context, element } = loadApp();
        element("cameraBtn").hidden = true;
        element("micBtn").hidden = true;

        const videoManager = { deviceId: null };
        const camState = defineOneShotValue(context.AppState, "liveVideoManager", videoManager);
        element("cameraSource").value = "cam-2";
        assert.doesNotThrow(() => context.newCameraSelected());
        assert.equal(camState.reads, 1);
        assert.equal(videoManager.deviceId, "cam-2");

        const videoManagerEmpty = { deviceId: "cam-old" };
        const camEmptyState = defineOneShotValue(context.AppState, "liveVideoManager", videoManagerEmpty);
        element("cameraSource").value = "";
        assert.doesNotThrow(() => context.newCameraSelected());
        assert.equal(camEmptyState.reads, 1);
        assert.equal(videoManagerEmpty.deviceId, null);

        const audioInputManager = { deviceId: null };
        const micState = defineOneShotValue(context.AppState, "liveAudioInputManager", audioInputManager);
        element("audioSource").value = "mic-3";
        assert.doesNotThrow(() => context.newMicSelected());
        assert.equal(micState.reads, 1);
        assert.equal(audioInputManager.deviceId, "mic-3");

        const audioInputEmpty = { deviceId: "mic-old" };
        const micEmptyState = defineOneShotValue(context.AppState, "liveAudioInputManager", audioInputEmpty);
        element("audioSource").value = "";
        assert.doesNotThrow(() => context.newMicSelected());
        assert.equal(micEmptyState.reads, 1);
        assert.equal(audioInputEmpty.deviceId, null);
    }

    // 4. setModalOpen(false) reads AppState.modalOpener once, clears it, and restores focus.
    {
        const { context, element } = loadApp();
        element("brandedVoiceModal").style.display = "flex";
        let focusCalls = 0;
        const opener = {
            focus() {
                focusCalls++;
            },
        };
        const openerState = defineOneShotValue(context.AppState, "modalOpener", opener);

        assert.doesNotThrow(() => context.setModalOpen(false));
        assert.equal(openerState.reads, 1);
        assert.deepEqual(openerState.written, [null]);
        assert.equal(focusCalls, 1);

        // Opening the modal does not read AppState.modalOpener before replacing it.
        const openState = defineOneShotValue(context.AppState, "modalOpener", opener);
        assert.doesNotThrow(() => context.setModalOpen(true));
        assert.equal(openState.reads, 0);
        assert.deepEqual(openState.written, [null]);
    }
});

test("initApplicationManagers() reads each AppState manager once", () => {
    const defineOneShotValue = (obj, prop, value) => {
        const state = { reads: 0 };
        Object.defineProperty(obj, prop, {
            configurable: true,
            get() {
                state.reads++;
                return state.reads === 1 ? value : undefined;
            },
        });
        return state;
    };

    // 1. All six AppState managers are read once and fully wired on one-shot getters.
    {
        const { context } = loadApp();
        const previewListeners = {};
        const previewVideo = {
            addEventListener(type, fn) {
                previewListeners[type] = fn;
            },
        };
        const videoOutput = {};
        const audioOutput = {};
        const micLevelMeter = {};
        const audioInput = {};
        const videoManager = { previewVideoElement: previewVideo };
        const screenManager = {};

        const states = {
            liveVideoOutputManager: defineOneShotValue(context.AppState, "liveVideoOutputManager", videoOutput),
            liveAudioOutputManager: defineOneShotValue(context.AppState, "liveAudioOutputManager", audioOutput),
            micLevelMeter: defineOneShotValue(context.AppState, "micLevelMeter", micLevelMeter),
            liveAudioInputManager: defineOneShotValue(context.AppState, "liveAudioInputManager", audioInput),
            liveVideoManager: defineOneShotValue(context.AppState, "liveVideoManager", videoManager),
            liveScreenManager: defineOneShotValue(context.AppState, "liveScreenManager", screenManager),
        };

        assert.doesNotThrow(() => context.initApplicationManagers());

        for (const [name, state] of Object.entries(states)) {
            assert.equal(state.reads, 1, `AppState.${name} should be read once`);
        }

        assert.equal(typeof videoOutput.onAutoplayBlocked, "function");
        assert.equal(typeof videoOutput.onPlaybackError, "function");
        assert.equal(typeof videoOutput.onRecordingLimit, "function");
        assert.equal(typeof audioOutput.onPlayerError, "function");
        assert.equal(typeof micLevelMeter.onLevel, "function");
        assert.equal(typeof audioInput.onNewAudioRecordingChunk, "function");
        assert.equal(typeof audioInput.onMicrophoneEnded, "function");
        assert.equal(typeof audioInput.onMicrophoneFailed, "function");
        assert.equal(typeof previewListeners.loadedmetadata, "function");
        assert.equal(typeof previewListeners.emptied, "function");
        assert.equal(typeof videoManager.onNewFrame, "function");
        assert.equal(typeof videoManager.onEnded, "function");
        assert.equal(typeof screenManager.onNewFrame, "function");
        assert.equal(typeof screenManager.onEnded, "function");
    }

    // 2. A throwing previewVideoElement getter still reads AppState.liveVideoManager once and wires callbacks.
    {
        const warnings = [];
        const { context } = loadApp({
            console: {
                log() {},
                warn(...args) {
                    warnings.push(args);
                },
                error() {},
            },
        });
        const videoManager = {};
        Object.defineProperty(videoManager, "previewVideoElement", {
            configurable: true,
            get() {
                throw new Error("preview getter failed");
            },
        });
        const videoState = defineOneShotValue(context.AppState, "liveVideoManager", videoManager);

        assert.doesNotThrow(() => context.initApplicationManagers());
        assert.equal(videoState.reads, 1);
        assert.equal(warnings.length, 1);
        assert.equal(typeof videoManager.onNewFrame, "function");
        assert.equal(typeof videoManager.onEnded, "function");
    }
});

test("isWebRtcTransport/webRtcManagerIfActive, turnBtnClick, startAudioInput, handleFunctionCallRequest, and setAppStatus use single guarded reads", async () => {
    const defineOneShotValue = (obj, prop, value) => {
        const state = { reads: 0 };
        Object.defineProperty(obj, prop, {
            configurable: true,
            get() {
                state.reads++;
                return state.reads === 1 ? value : undefined;
            },
        });
        return state;
    };

    // 1. webRtcManagerIfActive(), isWebRtcTransport(), and callers read AppState.geminiLiveApi once.
    {
        // 1a. webRtcManagerIfActive() / sendFramesIfWebSocket() with one-shot AppState.geminiLiveApi
        //     and throwing webRtcManager getter; explicit undefined does not re-read AppState.
        const { context } = loadApp();
        const mgr = { id: "rtc-mgr" };
        const rtcApi = { transportMode: "webrtc", webRtcManager: mgr };
        const state1 = defineOneShotValue(context.AppState, "geminiLiveApi", rtcApi);
        assert.equal(context.webRtcManagerIfActive(), mgr);
        assert.equal(state1.reads, 1);

        let framesStarted = 0;
        const state2 = defineOneShotValue(context.AppState, "geminiLiveApi", rtcApi);
        assert.doesNotThrow(() =>
            context.sendFramesIfWebSocket({
                startSendingFrames() {
                    framesStarted++;
                },
            })
        );
        assert.equal(state2.reads, 1);
        assert.equal(framesStarted, 0);

        const throwingRtcApi = { transportMode: "webrtc" };
        Object.defineProperty(throwingRtcApi, "webRtcManager", {
            configurable: true,
            get() {
                throw new Error("webRtcManager boom");
            },
        });
        const state3 = defineOneShotValue(context.AppState, "geminiLiveApi", throwingRtcApi);
        assert.equal(context.webRtcManagerIfActive(), null);
        assert.equal(state3.reads, 1);

        const stateExplicitUndef = defineOneShotValue(context.AppState, "geminiLiveApi", rtcApi);
        assert.equal(context.isWebRtcTransport(undefined), false);
        assert.equal(context.webRtcManagerIfActive(undefined), null);
        assert.equal(stateExplicitUndef.reads, 0);
    }

    {
        // 1b. onNewAudioRecordingChunk(), SETUP COMPLETE, GENERATION_STARTED, and endAudioStream()
        //     each read AppState.geminiLiveApi once.
        const { context, element } = loadApp({
            setInterval: () => 1,
            clearInterval() {},
        });
        const audioInput = {};
        context.AppState.liveAudioInputManager = audioInput;
        context.initApplicationManagers();

        const rtcAudioApi = {
            transportMode: "webrtc",
            isSetupComplete: true,
            sendAudioMessage: () => true,
        };
        const chunkState = defineOneShotValue(context.AppState, "geminiLiveApi", rtcAudioApi);
        audioInput.onNewAudioRecordingChunk("QUJD");
        assert.equal(chunkState.reads, 1);
        assert.equal(context.AppState.wsAudioStreamActive, false);

        const chatLines = [];
        element("text-chat").appendChild = (node) => {
            chatLines.push(node.textContent);
        };
        const setupApi = {
            transportMode: "webrtc",
            resolvedModel: "gemini-3.8-live",
            endPoint: "aiplatform.us.rep.googleapis.com",
        };
        const setupState = defineOneShotValue(context.AppState, "geminiLiveApi", setupApi);
        context.handleReceiveResponse({ type: "SETUP COMPLETE", sessionId: "srv-1" });
        assert.equal(setupState.reads, 1);
        assert.ok(chatLines.some((line) => line.includes("over WebRTC")));

        context.LatencyState.turnEndedAt = 100;
        const genApi = { transportMode: "webrtc", enableOutputTranscript: false };
        const genState = defineOneShotValue(context.AppState, "geminiLiveApi", genApi);
        context.handleReceiveResponse({ type: "GENERATION_STARTED" });
        assert.equal(genState.reads, 1);
        assert.equal(context.LatencyState.turnEndedAt, null);

        element("micBtn").hidden = false;
        context.AppState.wsAudioStreamActive = true;
        let streamEndCalls = 0;
        const endRtcApi = {
            transportMode: "webrtc",
            isSetupComplete: true,
            disableDetection: false,
            sendAudioStreamEnd() {
                streamEndCalls++;
            },
        };
        const endRtcState = defineOneShotValue(context.AppState, "geminiLiveApi", endRtcApi);
        context.endAudioStream();
        assert.equal(endRtcState.reads, 1);
        assert.equal(streamEndCalls, 0);

        const endWsApi = {
            transportMode: "websocket",
            isSetupComplete: true,
            disableDetection: false,
            sendAudioStreamEnd() {
                streamEndCalls++;
            },
        };
        const endWsState = defineOneShotValue(context.AppState, "geminiLiveApi", endWsApi);
        context.endAudioStream();
        assert.equal(endWsState.reads, 1);
        assert.equal(streamEndCalls, 1);
    }

    // 2. turnBtnClick() reads AppState.geminiLiveApi once and guards throwing isSetupComplete.
    {
        const { context, element } = loadApp();
        let shown = 0;
        element("dialog").show = () => {
            shown++;
        };
        const stateOneShot = defineOneShotValue(context.AppState, "geminiLiveApi", { isSetupComplete: false });
        await assert.doesNotReject(() => context.turnBtnClick());
        assert.equal(stateOneShot.reads, 1);
        assert.equal(shown, 1);

        const throwingApi = {};
        Object.defineProperty(throwingApi, "isSetupComplete", {
            configurable: true,
            get() {
                throw new Error("isSetupComplete boom");
            },
        });
        const stateThrowing = defineOneShotValue(context.AppState, "geminiLiveApi", throwingApi);
        await assert.doesNotReject(() => context.turnBtnClick());
        assert.equal(stateThrowing.reads, 1);
        assert.equal(shown, 2);
    }

    // 3. startAudioInput() reuses cached audioInput across await and reads isSetupComplete safely.
    {
        const { context, element } = loadApp();
        element("micBtn").hidden = false;
        element("micOffBtn").hidden = true;
        element("micLevel").hidden = true;
        context.AppState.geminiLiveApi = { transportMode: "websocket", isSetupComplete: true };

        let meterStream = null;
        context.AppState.micLevelMeter = {
            start(s) {
                meterStream = s;
            },
            stop() {},
        };
        const fakeStream = { id: "mic-stream-1" };
        const audioInput = {
            processor: null,
            stream: null,
            deviceId: null,
            recordChunk() {},
            async updateAudioInterval() {
                this.processor = { id: "proc-1" };
                this.stream = fakeStream;
            },
        };
        const inputState = defineOneShotValue(context.AppState, "liveAudioInputManager", audioInput);
        const ok = await context.startAudioInput();
        assert.equal(ok, true);
        assert.equal(inputState.reads, 1);
        assert.equal(context.AppState.wsAudioStreamActive, true);
        assert.equal(meterStream, fakeStream);
        assert.equal(element("micLevel").hidden, false);

        // Throwing isSetupComplete getter does not fail startAudioInput().
        const { context: ctx2, element: el2 } = loadApp();
        el2("micBtn").hidden = false;
        el2("micOffBtn").hidden = true;
        ctx2.AppState.micLevelMeter = { start() {}, stop() {} };
        const throwingSetupApi = { transportMode: "websocket" };
        Object.defineProperty(throwingSetupApi, "isSetupComplete", {
            configurable: true,
            get() {
                throw new Error("setup getter boom");
            },
        });
        ctx2.AppState.geminiLiveApi = throwingSetupApi;
        ctx2.AppState.wsAudioStreamActive = false;
        ctx2.AppState.liveAudioInputManager = {
            processor: { id: "proc-old" },
            stream: fakeStream,
            deviceId: null,
            recordChunk() {},
            async updateAudioInterval() {},
        };
        const ok2 = await ctx2.startAudioInput();
        assert.equal(ok2, true);
        assert.equal(ctx2.AppState.wsAudioStreamActive, false);
    }

    // 4. handleFunctionCallRequest() and setAppStatus("disconnected") guard Proxy arrays and read .length once.
    {
        // 4a. Revoked Proxy and throwing .length Proxy do not reject uncaught.
        const { context } = loadApp({ setTimeout: () => 1, clearTimeout() {} });
        const { proxy: revokedCalls, revoke } = Proxy.revocable([], {});
        revoke();
        await assert.doesNotReject(() => context.handleFunctionCallRequest(revokedCalls));

        const throwingLenCalls = new Proxy([{ id: "c1", name: "fn1", args: {} }], {
            get(target, prop, receiver) {
                if (prop === "length") throw new Error("proxy length boom");
                return Reflect.get(target, prop, receiver);
            },
        });
        await assert.doesNotReject(() => context.handleFunctionCallRequest(throwingLenCalls));

        // 4b. One-shot .length Proxy (2 then 0) processes both sequential calls and reads .length once.
        const posted = [];
        const sent = [];
        const fakeWs = { readyState: 1 };
        context.AppState.geminiLiveApi = {
            webSocket: fakeWs,
            sessionId: "sess-f4",
            toolBehavior: "BLOCKING",
            sendPostRequest: async (payload) => {
                posted.push(payload);
                return { response: `ok-${posted.length}` };
            },
            sendMessage: (msg) => {
                sent.push(msg);
                return true;
            },
        };
        let fcLenReads = 0;
        const oneShotCalls = new Proxy(
            [
                { id: "c1", name: "fn1", args: { a: 1 } },
                { id: "c2", name: "fn2", args: { b: 2 } },
            ],
            {
                get(target, prop, receiver) {
                    if (prop === "length") {
                        fcLenReads++;
                        return fcLenReads === 1 ? 2 : 0;
                    }
                    return Reflect.get(target, prop, receiver);
                },
            }
        );
        await context.handleFunctionCallRequest(oneShotCalls);
        assert.equal(fcLenReads, 1);
        assert.equal(posted.length, 2);
        assert.equal(sent.length, 1);
        assert.equal(sent[0].toolResponse.functionResponses.length, 2);

        // 4c. setAppStatus("disconnected") reads recordings.length once for both 1-part and multi-part Proxies
        //     and tolerates throwing .length Proxies.
        const createdUrls = [];
        let downloadClicks = 0;
        const { context: discCtx, element: discEl } = loadApp({
            URL: {
                createObjectURL(blob) {
                    const url = `blob:rec-${createdUrls.length + 1}`;
                    createdUrls.push({ url, blob });
                    return url;
                },
                revokeObjectURL() {},
            },
        });
        const origCreateElement = discCtx.globalThis.document.createElement;
        discCtx.globalThis.document.createElement = (tag) => {
            const el = origCreateElement(tag);
            if (tag === "a") {
                el.click = () => {
                    downloadClicks++;
                };
            }
            return el;
        };
        discEl("text-chat").appendChild = (node) => {
            node.children = [];
            node.append = (...items) => node.children.push(...items.filter((x) => typeof x !== "string"));
        };

        const throwingRecs = new Proxy([{}], {
            get(target, prop, receiver) {
                if (prop === "length") throw new Error("rec length boom");
                return Reflect.get(target, prop, receiver);
            },
        });
        discCtx.AppState.liveVideoOutputManager = { getRecordings: () => throwingRecs };
        assert.doesNotThrow(() => discCtx.setAppStatus("disconnected"));
        assert.equal(createdUrls.length, 0);

        let singleLenReads = 0;
        const singleRecs = new Proxy([{ part: 1 }], {
            get(target, prop, receiver) {
                if (prop === "length") {
                    singleLenReads++;
                    return singleLenReads === 1 ? 1 : 0;
                }
                return Reflect.get(target, prop, receiver);
            },
        });
        discCtx.AppState.liveVideoOutputManager = { getRecordings: () => singleRecs };
        discCtx.setAppStatus("disconnected");
        assert.equal(singleLenReads, 1);
        assert.equal(downloadClicks, 1);
        assert.equal(createdUrls.length, 1);

        let multiLenReads = 0;
        const multiRecs = new Proxy([{ part: 1 }, { part: 2 }], {
            get(target, prop, receiver) {
                if (prop === "length") {
                    multiLenReads++;
                    return multiLenReads === 1 ? 2 : 0;
                }
                return Reflect.get(target, prop, receiver);
            },
        });
        discCtx.AppState.liveVideoOutputManager = { getRecordings: () => multiRecs };
        discCtx.setAppStatus("disconnected");
        assert.equal(multiLenReads, 1);
        assert.equal(discCtx.ChatState.savedVideoLinks.length, 2);
        assert.equal(createdUrls.length, 3);
    }
});

test("handleModelChange(), simulateFunctionResponse(), and cancelFunctionCalls() use single guarded reads", async () => {
    // 1. handleModelChange() tracks nextEnv without re-reading envSelect.value before syncTransportForEnvironment().
    {
        // 1a. Non-storing / one-shot envSelect.value accessor still switches #transportMode to websocket.
        const items = new Map();
        const { context, element } = loadApp({ localStorage: fakeStorage(items) });
        element("liveApiModel").value = "gemini-3.5-live-early-exp";
        element("location").value = "us-central1";
        element("transportMode").value = "webrtc";
        const envSelect = element("envApiHost");
        let envReads = 0;
        const envWrites = [];
        Object.defineProperty(envSelect, "value", {
            configurable: true,
            get() {
                envReads++;
                return envReads === 1 ? "prod-us-rep" : "";
            },
            set(v) {
                envWrites.push(v);
            },
        });
        assert.doesNotThrow(() => context.handleModelChange());
        assert.equal(envReads, 2); // once in handleModelChange(), once in saveSettings()
        assert.deepEqual(envWrites, ["prod"]);
        assert.equal(element("transportMode").value, "websocket");

        // 1b. One-shot envSelect.value already on "prod" (no rewrite) still syncs #transportMode to websocket.
        const { context: ctxProd, element: elProd } = loadApp({ localStorage: fakeStorage(new Map()) });
        elProd("liveApiModel").value = "gemini-3.5-live-early-exp";
        elProd("location").value = "us-central1";
        elProd("transportMode").value = "webrtc";
        let prodReads = 0;
        const prodWrites = [];
        Object.defineProperty(elProd("envApiHost"), "value", {
            configurable: true,
            get() {
                prodReads++;
                return prodReads === 1 ? "prod" : "";
            },
            set(v) {
                prodWrites.push(v);
            },
        });
        assert.doesNotThrow(() => ctxProd.handleModelChange());
        assert.equal(prodReads, 2); // once in handleModelChange(), once in saveSettings()
        assert.deepEqual(prodWrites, []);
        assert.equal(elProd("transportMode").value, "websocket");

        // 1c. Throwing envSelect.value setter keeps nextEnv on the prior value ("prod-us-rep") instead of "prod".
        const errors = [];
        const { context: ctxThrow, element: elThrow } = loadApp({
            localStorage: fakeStorage(new Map()),
            console: { error: (...a) => errors.push(a.join(" ")), warn() {}, log() {} },
        });
        elThrow("liveApiModel").value = "gemini-3.5-live-early-exp";
        elThrow("location").value = "us-central1";
        elThrow("transportMode").value = "webrtc";
        let throwReads = 0;
        Object.defineProperty(elThrow("envApiHost"), "value", {
            configurable: true,
            get() {
                throwReads++;
                return throwReads === 1 ? "prod-us-rep" : "";
            },
            set() {
                throw new Error("env write boom");
            },
        });
        assert.doesNotThrow(() => ctxThrow.handleModelChange());
        assert.equal(throwReads, 2);
        assert.equal(elThrow("transportMode").value, "webrtc");
        assert.ok(errors.some((e) => e.includes("Failed to update environment for model")));
    }

    // 2. simulateFunctionResponse() reads call.controller and controller.signal once and guards throwing getters.
    {
        const { context, api } = loadFunctionCalls();
        const posted = [];
        api.sendPostRequest = async (url, body, opts) => {
            posted.push({ url, body, signal: opts && opts.signal });
            return { answer: 42 };
        };

        // 2a. One-shot call.controller getter posts and returns { result }.
        const realCtrl = new context.AbortController();
        let ctrlReads = 0;
        const oneShotCall = {
            cancelled: false,
            get controller() {
                ctrlReads++;
                return ctrlReads === 1 ? realCtrl : undefined;
            },
        };
        const res1 = await context.simulateFunctionResponse(
            { id: "f1", name: "getWeather", args: { city: "NYC" } },
            api.sessionId,
            api.webSocket,
            oneShotCall
        );
        assert.equal(ctrlReads, 1);
        assert.equal(posted.length, 1);
        assert.equal(posted[0].signal, realCtrl.signal);
        assert.deepEqual(JSON.parse(JSON.stringify(res1)), { result: { answer: 42 } });

        // 2b. Throwing call.controller getter returns null without rejecting.
        const throwingCtrlCall = {
            cancelled: false,
            get controller() {
                throw new Error("controller boom");
            },
        };
        const res2 = await context.simulateFunctionResponse(
            { id: "f2", name: "getWeather", args: {} },
            api.sessionId,
            api.webSocket,
            throwingCtrlCall
        );
        assert.equal(res2, null);

        // 2c. One-shot controller.signal getter on a cancelled rejection reuses the cached signal and returns null.
        const abortCtrl = new context.AbortController();
        let signalReads = 0;
        const oneShotSignalCtrl = {
            abort: (reason) => abortCtrl.abort(reason),
            get signal() {
                signalReads++;
                return signalReads === 1 ? abortCtrl.signal : undefined;
            },
        };
        api.sendPostRequest = async () => {
            abortCtrl.abort("cancelled");
            throw new Error("aborted");
        };
        const res3 = await context.simulateFunctionResponse(
            { id: "f3", name: "getWeather", args: {} },
            api.sessionId,
            api.webSocket,
            { controller: oneShotSignalCtrl, cancelled: false }
        );
        assert.equal(signalReads, 1);
        assert.equal(res3, null);

        // 2d. Throwing call.cancelled getter in the error path still returns { error }.
        api.sendPostRequest = async () => {
            throw new Error("backend down");
        };
        const res4 = await context.simulateFunctionResponse(
            { id: "f4", name: "getWeather", args: {} },
            api.sessionId,
            api.webSocket,
            {
                controller: new context.AbortController(),
                get cancelled() {
                    throw new Error("cancelled boom");
                },
            }
        );
        assert.deepEqual(JSON.parse(JSON.stringify(res4)), { error: "backend down" });
    }

    // 3. cancelFunctionCalls() guards revoked Proxies, throwing .length, one-shot .length, and throwing element slots.
    {
        const errors = [];
        const { context, element } = loadApp({
            console: { error: (...a) => errors.push(a.join(" ")), warn() {}, log() {} },
        });
        const chatLines = [];
        element("text-chat").appendChild = (node) => chatLines.push(node.textContent);

        // 3a. Revoked Proxy ids returns cleanly without throwing.
        const { proxy: revokedIds, revoke } = Proxy.revocable(["c1"], {});
        revoke();
        assert.doesNotThrow(() => context.cancelFunctionCalls(revokedIds));
        assert.equal(chatLines.length, 0);

        // 3b. Proxy ids with throwing length getter returns cleanly without throwing.
        const throwingLenIds = new Proxy(["c1"], {
            get(target, prop, receiver) {
                if (prop === "length") throw new Error("length boom");
                return Reflect.get(target, prop, receiver);
            },
        });
        assert.doesNotThrow(() => context.cancelFunctionCalls(throwingLenIds));
        assert.equal(chatLines.length, 0);

        // 3c. Proxy ids with one-shot length and throwing element slot skips the bad slot and cancels valid IDs.
        const c1 = { controller: new context.AbortController(), cancelled: false };
        const c2 = { controller: new context.AbortController(), cancelled: false };
        context.pendingFunctionCalls.set("c1", new Set([c1]));
        context.pendingFunctionCalls.set("c2", new Set([c2]));
        let lenReads = 0;
        const mixedIds = new Proxy(["c1", "bad", "c2", ""], {
            get(target, prop, receiver) {
                if (prop === "length") {
                    lenReads++;
                    return lenReads === 1 ? 4 : 0;
                }
                if (prop === "1") throw new Error("slot 1 boom");
                return Reflect.get(target, prop, receiver);
            },
        });
        assert.doesNotThrow(() => context.cancelFunctionCalls(mixedIds));
        assert.equal(lenReads, 1);
        assert.equal(c1.cancelled, true);
        assert.equal(c1.controller.signal.aborted, true);
        assert.equal(c2.cancelled, true);
        assert.equal(c2.controller.signal.aborted, true);
        assert.equal(chatLines.length, 1);
        assert.ok(chatLines[0].includes("c1, c2"));
        assert.ok(errors.some((e) => e.includes("Skipping malformed function call cancellation ID")));
    }
});

test("setModalOpen(), addBrandedVoice(), and setMaterialSelect() use single guarded reads", () => {
    // 1. setModalOpen() reads modal.style once without re-querying modal.style through isModalOpen().
    {
        const { context, element } = loadApp();
        const modal = element("brandedVoiceModal");
        const header = element("appHeader");
        const container = element("appContainer");
        header.inert = true;
        container.inert = true;

        let openerFocused = 0;
        const opener = {
            focus() {
                openerFocused++;
            },
        };
        context.AppState.modalOpener = opener;

        // 1a. setModalOpen(false) closes the modal when modal.style is a one-shot getter.
        const styleObj = { display: "flex" };
        let styleReads = 0;
        Object.defineProperty(modal, "style", {
            configurable: true,
            get() {
                styleReads++;
                return styleReads === 1 ? styleObj : null;
            },
        });
        assert.doesNotThrow(() => context.setModalOpen(false));
        assert.equal(styleReads, 1);
        assert.equal(styleObj.display, "none");
        assert.equal(header.inert, false);
        assert.equal(container.inert, false);
        assert.equal(openerFocused, 1);
        assert.equal(context.AppState.modalOpener, null);

        // 1b. setModalOpen(true) on an already-open modal with a one-shot style getter returns early without clobbering modalOpener.
        styleObj.display = "flex";
        styleReads = 0;
        context.AppState.modalOpener = opener;
        assert.doesNotThrow(() => context.setModalOpen(true));
        assert.equal(styleReads, 1);
        assert.equal(context.AppState.modalOpener, opener);

        // 1c. setModalOpen(false) with a throwing style.display getter reads modal.style once and returns cleanly.
        const throwingDisplayStyle = {
            get display() {
                throw new Error("display boom");
            },
            set display(_v) {
                throw new Error("should not write display");
            },
        };
        let throwingStyleReads = 0;
        Object.defineProperty(modal, "style", {
            configurable: true,
            get() {
                throwingStyleReads++;
                return throwingStyleReads === 1 ? throwingDisplayStyle : null;
            },
        });
        assert.doesNotThrow(() => context.setModalOpen(false));
        assert.equal(throwingStyleReads, 1);
    }

    // 2. addBrandedVoice() passes the applied voice ID directly without re-reading #voice-dropdown,
    //    and falls back to reading dropdown.value on the cached element when the setter throws.
    {
        const { context, element, document } = loadApp();
        const dropdown = element("voice-dropdown");

        // 2a. Non-storing dropdown.value accessor keeps customVoiceBase64 set to the new voice with 0 getter reads.
        const writes = [];
        let valueReads = 0;
        Object.defineProperty(dropdown, "value", {
            configurable: true,
            get() {
                valueReads++;
                return "";
            },
            set(v) {
                writes.push(v);
            },
        });
        const origGetById = document.getElementById;
        let dropdownLookups = 0;
        document.getElementById = (id) => {
            if (id === "voice-dropdown") dropdownLookups++;
            return origGetById(id);
        };
        assert.equal(context.addBrandedVoice("OneShotVoice", "QUJD"), true);
        assert.deepEqual(writes, ["custom-1"]);
        assert.equal(valueReads, 0);
        assert.equal(dropdownLookups, 1);
        assert.equal(context.AppState.customVoiceBase64, "QUJD");

        // 2b. Throwing dropdown.value setter reads the cached dropdown.value once even if getElementById is one-shot.
        let currentValue = "custom-1";
        let fallbackReads = 0;
        Object.defineProperty(dropdown, "value", {
            configurable: true,
            get() {
                fallbackReads++;
                return currentValue;
            },
            set() {
                throw new Error("setter boom");
            },
        });
        let oneShotLookups = 0;
        document.getElementById = (id) => {
            if (id === "voice-dropdown") {
                oneShotLookups++;
                return oneShotLookups === 1 ? dropdown : null;
            }
            return origGetById(id);
        };
        context.AppState.customVoiceBase64 = "STALE";
        assert.equal(context.addBrandedVoice("ThrowSetterVoice", "RVFG"), true);
        assert.equal(oneShotLookups, 1);
        assert.equal(fallbackReads, 1);
        assert.equal(context.AppState.customVoiceBase64, "QUJD");

        // 2c. Throwing setter + throwing getter falls back cleanly to "".
        oneShotLookups = 0;
        Object.defineProperty(dropdown, "value", {
            configurable: true,
            get() {
                throw new Error("getter boom");
            },
            set() {
                throw new Error("setter boom");
            },
        });
        assert.equal(context.addBrandedVoice("ThrowBothVoice", "R0hJ"), true);
        assert.equal(oneShotLookups, 1);
        assert.equal(context.AppState.customVoiceBase64, "");

        // 2d. Direct selectBrandedVoice() with no argument (or non-string) still reads AppUI.getValue("voice-dropdown").
        document.getElementById = origGetById;
        Object.defineProperty(dropdown, "value", {
            configurable: true,
            writable: true,
            value: "custom-2",
        });
        context.selectBrandedVoice();
        assert.equal(context.AppState.customVoiceBase64, "RVFG");
        context.AppState.customVoiceBase64 = "";
        context.selectBrandedVoice(/** @type {any} */ ({ type: "change" }));
        assert.equal(context.AppState.customVoiceBase64, "RVFG");
    }

    // 3. setMaterialSelect() guards revoked Proxies, throwing .length, throwing Symbol.iterator,
    //    one-shot .length, and throwing element slots.
    {
        const errors = [];
        const { context, element } = loadApp({
            console: { error: (...a) => errors.push(a.join(" ")), warn() {}, log() {} },
        });
        const select = element("cameraSource");
        const populated = [];
        select.replaceChildren = () => {
            populated.length = 0;
        };
        select.appendChild = (node) => {
            populated.push(node.value);
            return node;
        };

        // 3a. Revoked Proxy options array does not throw and resets select cleanly.
        const { proxy: revokedOptions, revoke } = Proxy.revocable([{ id: "c1", name: "Cam 1" }], {});
        revoke();
        assert.doesNotThrow(() => context.setMaterialSelect(revokedOptions, select));
        assert.deepEqual(populated, []);
        assert.equal(select.value, "");

        // 3b. Proxy with throwing length getter does not throw.
        const throwingLenOptions = new Proxy([{ id: "c1", name: "Cam 1" }], {
            get(target, prop, receiver) {
                if (prop === "length") throw new Error("len boom");
                return Reflect.get(target, prop, receiver);
            },
        });
        assert.doesNotThrow(() => context.setMaterialSelect(throwingLenOptions, select));
        assert.deepEqual(populated, []);

        // 3c. Proxy with throwing Symbol.iterator, one-shot length, and throwing slot 0 populates slots 1-2.
        let lenReads = 0;
        const hostileOptions = new Proxy(
            [
                { id: "c0", name: "Bad Slot" },
                { id: "c1", name: "Good Cam" },
                { id: "c2", name: "Backup Cam" },
            ],
            {
                get(target, prop, receiver) {
                    if (prop === Symbol.iterator) throw new Error("iter boom");
                    if (prop === "length") {
                        lenReads++;
                        return lenReads === 1 ? 3 : 0;
                    }
                    if (prop === "0") throw new Error("slot 0 boom");
                    return Reflect.get(target, prop, receiver);
                },
            }
        );
        assert.doesNotThrow(() => context.setMaterialSelect(hostileOptions, select));
        assert.equal(lenReads, 1);
        assert.deepEqual(populated, ["c1", "c2"]);
        assert.equal(select.value, "c1");
        assert.ok(errors.some((e) => e.includes("Failed to read select option") && e.includes("slot 0 boom")));
    }
});

test('showUsage(), releaseSavedVideoLinks(), setAppStatus("disconnected"), and getAvailableDevices() guard Proxies and savedVideoLinks reads', async () => {
    // 1. showUsage() ignores revoked object/array Proxies without throwing or clobbering #usage-tokens.
    {
        const { context, element } = loadApp();
        element("usage-tokens").textContent = "12 in / 34 total";

        const revokedObj = Proxy.revocable({ promptTokenCount: 1, totalTokenCount: 2 }, {});
        revokedObj.revoke();
        assert.doesNotThrow(() => context.showUsage(revokedObj.proxy));
        assert.equal(element("usage-tokens").textContent, "12 in / 34 total");

        const revokedArr = Proxy.revocable([], {});
        revokedArr.revoke();
        assert.doesNotThrow(() => context.showUsage(revokedArr.proxy));
        assert.equal(element("usage-tokens").textContent, "12 in / 34 total");
    }

    // 2. releaseSavedVideoLinks() ignores revoked Proxies and non-finite Proxy lengths and resets savedVideoLinks.
    {
        const { context } = loadApp();

        const revokedLinks = Proxy.revocable([], {});
        revokedLinks.revoke();
        context.ChatState.savedVideoLinks = revokedLinks.proxy;
        assert.doesNotThrow(() => context.releaseSavedVideoLinks());
        assert.equal(Array.isArray(context.ChatState.savedVideoLinks), true);
        assert.equal(context.ChatState.savedVideoLinks.length, 0);

        const infiniteLinks = new Proxy([], {
            get(target, prop, receiver) {
                if (prop === "length") return Infinity;
                return Reflect.get(target, prop, receiver);
            },
        });
        context.ChatState.savedVideoLinks = infiniteLinks;
        assert.doesNotThrow(() => context.releaseSavedVideoLinks());
        assert.equal(Array.isArray(context.ChatState.savedVideoLinks), true);
        assert.equal(context.ChatState.savedVideoLinks.length, 0);
    }

    // 3. setAppStatus("disconnected") reads ChatState.savedVideoLinks once per disconnect, handles
    //    one-shot frozen getters, revoked Proxies, throwing iterators/slots, and throwing getters.
    {
        const makeDisconnectApp = (errors = []) => {
            const revoked = [];
            const lines = [];
            const app = loadApp({
                console: { error: (...a) => errors.push(a.join(" ")), warn() {}, log() {} },
                URL: {
                    createObjectURL: (blob) => `blob:${blob}`,
                    revokeObjectURL: (url) => revoked.push(url),
                },
            });
            app.element("text-chat").appendChild = (node) => {
                node.children = [];
                node.append = (...items) => node.children.push(...items.filter((x) => typeof x !== "string"));
                lines.push(node);
            };
            app.context.AppState.liveVideoOutputManager = {
                getRecordings: () => ["p1", "p2"],
                clearRecordedChunks() {},
            };
            return { ...app, revoked, lines, errors };
        };

        // 3a. Normal mutable savedVideoLinks is read once across both parts and keeps prior link.
        {
            const { context, errors, lines } = makeDisconnectApp();
            const existing = { href: "blob:old" };
            const backing = [existing];
            let reads = 0;
            Object.defineProperty(context.ChatState, "savedVideoLinks", {
                configurable: true,
                get() {
                    reads++;
                    return backing;
                },
                set() {
                    throw new Error("unexpected setter");
                },
            });
            assert.doesNotThrow(() => context.setAppStatus("disconnected"));
            assert.equal(errors.length, 0);
            assert.equal(reads, 1);
            assert.equal(backing.length, 3);
            assert.equal(backing[0], existing);
            assert.deepEqual(
                backing.slice(1).map((l) => l.href),
                ["blob:p1", "blob:p2"]
            );
            assert.equal(lines[0].children.length, 2);
        }

        // 3b. One-shot frozen getter preserves existing link plus both new parts with 1 read.
        {
            const { context, errors } = makeDisconnectApp();
            const existing = { href: "blob:old" };
            const frozenInitial = Object.freeze([existing]);
            let reads = 0;
            let stored = null;
            Object.defineProperty(context.ChatState, "savedVideoLinks", {
                configurable: true,
                get() {
                    reads++;
                    return reads === 1 ? frozenInitial : undefined;
                },
                set(value) {
                    stored = value;
                },
            });
            assert.doesNotThrow(() => context.setAppStatus("disconnected"));
            assert.equal(errors.length, 0);
            assert.equal(reads, 1);
            assert.ok(Array.isArray(stored));
            assert.equal(stored.length, 3);
            assert.equal(stored[0], existing);
            assert.deepEqual(
                plainJson(stored.slice(1).map((l) => l.href)),
                ["blob:p1", "blob:p2"]
            );
        }

        // 3c. Revoked Proxy in ChatState.savedVideoLinks resets cleanly and tracks both parts.
        {
            const { context, errors } = makeDisconnectApp();
            const revokedLinks = Proxy.revocable([], {});
            revokedLinks.revoke();
            context.ChatState.savedVideoLinks = revokedLinks.proxy;
            assert.doesNotThrow(() => context.setAppStatus("disconnected"));
            assert.equal(errors.length, 0);
            assert.equal(Array.isArray(context.ChatState.savedVideoLinks), true);
            assert.equal(context.ChatState.savedVideoLinks.length, 2);
        }

        // 3d. Unpushable Proxy with throwing Symbol.iterator and throwing slot 0 keeps slot 1 + new parts.
        {
            const { context, errors } = makeDisconnectApp();
            const validOld = { href: "blob:keep" };
            const hostileSaved = new Proxy([{ href: "blob:bad" }, validOld], {
                get(target, prop, receiver) {
                    if (prop === "push") {
                        return () => {
                            throw new Error("push boom");
                        };
                    }
                    if (prop === Symbol.iterator) throw new Error("iter boom");
                    if (prop === "0") throw new Error("slot 0 boom");
                    return Reflect.get(target, prop, receiver);
                },
            });
            context.ChatState.savedVideoLinks = hostileSaved;
            assert.doesNotThrow(() => context.setAppStatus("disconnected"));
            assert.equal(errors.length, 0);
            assert.equal(context.ChatState.savedVideoLinks.length, 3);
            assert.equal(context.ChatState.savedVideoLinks[0], validOld);
            assert.deepEqual(
                plainJson(context.ChatState.savedVideoLinks.slice(1).map((l) => l.href)),
                ["blob:p1", "blob:p2"]
            );
        }

        // 3e. Throwing ChatState.savedVideoLinks getter with normal setter still tracks both parts.
        {
            const { context, errors } = makeDisconnectApp();
            let stored = null;
            Object.defineProperty(context.ChatState, "savedVideoLinks", {
                configurable: true,
                get() {
                    throw new Error("getter boom");
                },
                set(value) {
                    stored = value;
                },
            });
            assert.doesNotThrow(() => context.setAppStatus("disconnected"));
            assert.equal(errors.length, 0);
            assert.ok(Array.isArray(stored));
            assert.equal(stored.length, 2);
        }
    }

    // 4. getAvailableDevices() guards revoked Proxies, throwing Symbol.iterator, one-shot length,
    //    throwing slots, and non-finite lengths.
    {
        // 4a. Proxy revoked right before Array.isArray() returns [] cleanly without logging an error.
        {
            const errors = [];
            let revokeDevices = () => {};
            const rev = Proxy.revocable([], {
                get(target, prop, receiver) {
                    if (prop === "then") {
                        revokeDevices();
                        return undefined;
                    }
                    return Reflect.get(target, prop, receiver);
                },
            });
            revokeDevices = rev.revoke;
            const { context } = loadApp({
                console: { error: (...a) => errors.push(a.join(" ")), warn() {}, log() {} },
                navigator: {
                    mediaDevices: {
                        enumerateDevices: () => rev.proxy,
                    },
                },
            });
            assert.deepEqual(plainJson(await context.getAvailableDevices("videoinput", "Camera")), []);
            assert.equal(errors.length, 0);
        }

        // 4b. Proxy with throwing Symbol.iterator, one-shot length, and throwing slot 1 returns slots 0 and 2.
        {
            const errors = [];
            let lenReads = 0;
            const hostileDevices = new Proxy(
                [
                    { kind: "audioinput", deviceId: "m1", label: "Mic 1" },
                    { kind: "audioinput", deviceId: "bad", label: "Bad Mic" },
                    { kind: "audioinput", deviceId: "m2", label: "Mic 2" },
                ],
                {
                    get(target, prop, receiver) {
                        if (prop === Symbol.iterator) throw new Error("iter boom");
                        if (prop === "length") {
                            lenReads++;
                            return lenReads === 1 ? 3 : 0;
                        }
                        if (prop === "1") throw new Error("slot 1 boom");
                        return Reflect.get(target, prop, receiver);
                    },
                }
            );
            const { context } = loadApp({
                console: { error: (...a) => errors.push(a.join(" ")), warn() {}, log() {} },
                navigator: {
                    mediaDevices: {
                        enumerateDevices: async () => hostileDevices,
                    },
                },
            });
            const found = plainJson(await context.getAvailableDevices("audioinput", "Microphone"));
            assert.equal(lenReads, 1);
            assert.deepEqual(found, [
                { id: "m1", name: "Mic 1" },
                { id: "m2", name: "Mic 2" },
            ]);
            assert.equal(errors.length, 0);
        }

        // 4c. Proxy with non-finite length (Infinity) returns [] cleanly.
        {
            const errors = [];
            const infiniteDevices = new Proxy([], {
                get(target, prop, receiver) {
                    if (prop === "length") return Infinity;
                    return Reflect.get(target, prop, receiver);
                },
            });
            const { context } = loadApp({
                console: { error: (...a) => errors.push(a.join(" ")), warn() {}, log() {} },
                navigator: {
                    mediaDevices: {
                        enumerateDevices: async () => infiniteDevices,
                    },
                },
            });
            assert.deepEqual(plainJson(await context.getAvailableDevices("audioinput", "Microphone")), []);
            assert.equal(errors.length, 0);
        }
    }
});

test("getResponseModalityRadios() and handleFcFileInputChange() guard hostile array/NodeList iteration and multi-read .length", async () => {
    const makeRadio = (value, checked) => Object.assign(fakeElement(`radio-${value}`), { value, checked });

    // 1. getResponseModalityRadios(): hostile NodeList / Proxy iteration, slots, length, and revoked elements.
    {
        // 1a. Array-like NodeList (no Symbol.iterator) with one-shot length and a throwing slot skips the bad slot.
        {
            const radioAudio = makeRadio("AUDIO", false);
            const radioText = makeRadio("TEXT", true);
            let lenReads = 0;
            const hostileNodeList = {
                0: radioAudio,
                2: radioText,
                get length() {
                    lenReads++;
                    return lenReads === 1 ? 3 : 0;
                },
                get 1() {
                    throw new Error("slot 1 boom");
                },
            };
            const { context } = loadApp();
            context.globalThis.document = {
                querySelectorAll: () => hostileNodeList,
            };
            const radios = Array.from(context.getResponseModalityRadios());
            assert.equal(lenReads, 1);
            assert.deepEqual(radios, [radioAudio, radioText]);
            assert.equal(context.getSelectedResponseModality(), "VIDEO"); // lenReads > 1 now returns [] -> default VIDEO
        }

        // 1b. Proxy array whose Symbol.iterator throws falls back to indexed reads and skips throwing slots.
        {
            const radioAudio = makeRadio("AUDIO", true);
            const radioVideo = makeRadio("VIDEO", false);
            let lenReads = 0;
            const hostileProxy = new Proxy([radioAudio, null, radioVideo], {
                get(target, prop, receiver) {
                    if (prop === Symbol.iterator) throw new Error("iterator boom");
                    if (prop === "length") {
                        lenReads++;
                        return lenReads === 1 ? 3 : 0;
                    }
                    if (prop === "1") throw new Error("slot 1 boom");
                    return Reflect.get(target, prop, receiver);
                },
            });
            const { context } = loadApp();
            context.globalThis.document = {
                querySelectorAll: () => hostileProxy,
            };
            const radios = Array.from(context.getResponseModalityRadios());
            assert.equal(lenReads, 1);
            assert.deepEqual(radios, [radioAudio, radioVideo]);
        }

        // 1c. Iterable Proxy array whose slot 1 throws mid-iteration falls back to indexed reads without duplicating slot 0.
        {
            const radioAudio = makeRadio("AUDIO", false);
            const radioText = makeRadio("TEXT", true);
            const throwingMidIter = new Proxy([radioAudio, null, radioText], {
                get(target, prop, receiver) {
                    if (prop === "1") throw new Error("mid-iter slot 1 boom");
                    return Reflect.get(target, prop, receiver);
                },
            });
            const { context } = loadApp();
            context.globalThis.document = {
                querySelectorAll: () => throwingMidIter,
            };
            const radios = Array.from(context.getResponseModalityRadios());
            assert.deepEqual(radios, [radioAudio, radioText]);
            assert.equal(context.getSelectedResponseModality(), "TEXT");
        }

        // 1d. Pure iterable (no length) that yields one valid radio then throws keeps the yielded item.
        {
            const radioAudio = makeRadio("AUDIO", true);
            const partialIterable = {
                [Symbol.iterator]() {
                    let count = 0;
                    return {
                        next() {
                            if (count++ === 0) return { value: radioAudio, done: false };
                            throw new Error("next boom");
                        },
                    };
                },
            };
            const { context } = loadApp();
            context.globalThis.document = {
                querySelectorAll: () => partialIterable,
            };
            assert.deepEqual(Array.from(context.getResponseModalityRadios()), [radioAudio]);
            assert.equal(context.getSelectedResponseModality(), "AUDIO");
        }

        // 1e. Array-like with non-finite length (Infinity) returns [] cleanly instead of RangeError.
        {
            const { context } = loadApp();
            context.globalThis.document = {
                querySelectorAll: () => ({ length: Infinity }),
            };
            assert.deepEqual(Array.from(context.getResponseModalityRadios()), []);
        }

        // 1f. Revoked Proxy elements and array elements are filtered out; revoked Proxy NodeList returns [].
        {
            const radioText = makeRadio("TEXT", true);
            const revokedRadio = Proxy.revocable(makeRadio("AUDIO", true), {});
            revokedRadio.revoke();
            const revokedList = Proxy.revocable([radioText], {});
            revokedList.revoke();

            const { context } = loadApp();
            context.globalThis.document = {
                querySelectorAll: () => [revokedRadio.proxy, [radioText], null, "x", radioText],
            };
            const radios = Array.from(context.getResponseModalityRadios());
            assert.deepEqual(radios, [radioText]);
            assert.equal(context.getSelectedResponseModality(), "TEXT");

            context.globalThis.document = {
                querySelectorAll: () => revokedList.proxy,
            };
            assert.deepEqual(Array.from(context.getResponseModalityRadios()), []);
        }

        // 1g. Broken iterator returning a non-object step falls back to indexed reads.
        {
            const radioAudio = makeRadio("AUDIO", true);
            const brokenIterNodes = {
                0: radioAudio,
                length: 1,
                [Symbol.iterator]() {
                    return { next: () => null };
                },
            };
            const { context } = loadApp();
            context.globalThis.document = {
                querySelectorAll: () => brokenIterNodes,
            };
            assert.deepEqual(Array.from(context.getResponseModalityRadios()), [radioAudio]);
            assert.equal(context.getSelectedResponseModality(), "AUDIO");
        }
    }

    // 2. handleFcFileInputChange(): single .length read, plain-array normalization, and hostile return guards.
    {
        let returnedDeclarations;
        class HostileFcGeminiLiveAPI extends FakeGeminiLiveAPI {
            static toFunctionDeclarations() {
                return returnedDeclarations;
            }
        }
        const { context, element } = loadApp({ GeminiLiveAPI: HostileFcGeminiLiveAPI });
        const runPick = (name) =>
            context.handleFcFileInputChange({
                target: {
                    value: name,
                    files: [{ name, size: 32, text: async () => "[]" }],
                },
            });

        // 2a. One-shot .length Proxy (2 -> 0) reads length once and stores a plain array.
        {
            let lenReads = 0;
            const d1 = { name: "get_weather" };
            const d2 = { name: "search_docs" };
            returnedDeclarations = new Proxy([d1, d2], {
                get(target, prop, receiver) {
                    if (prop === "length") {
                        lenReads++;
                        return lenReads === 1 ? target.length : 0;
                    }
                    return Reflect.get(target, prop, receiver);
                },
            });
            await runPick("oneshot.json");
            assert.equal(lenReads, 1);
            assert.equal(Array.isArray(context.AppState.functionCallDefinition), true);
            assert.notEqual(context.AppState.functionCallDefinition, returnedDeclarations);
            assert.equal(context.AppState.functionCallDefinition.length, 2);
            assert.deepEqual(Array.from(context.AppState.functionCallDefinition), [d1, d2]);
            assert.equal(element("fcFileName").textContent, "File: oneshot.json (get_weather, search_docs)");
            assert.equal(element("fcRemove").hidden, false);
            assert.match(element("dialogMessage").textContent, /Loaded 2 function declaration\(s\)/);
        }

        // 2b. Proxy array whose Symbol.iterator throws still loads via indexed reads.
        {
            const d1 = { name: "lookup_order" };
            returnedDeclarations = new Proxy([d1], {
                get(target, prop, receiver) {
                    if (prop === Symbol.iterator) throw new Error("iter boom");
                    return Reflect.get(target, prop, receiver);
                },
            });
            await runPick("noiter.json");
            assert.equal(context.AppState.functionCallDefinition.length, 1);
            assert.deepEqual(Array.from(context.AppState.functionCallDefinition), [d1]);
            assert.equal(element("fcFileName").textContent, "File: noiter.json (lookup_order)");
            assert.match(element("dialogMessage").textContent, /Loaded 1 function declaration\(s\)/);
        }

        const savedValid = context.AppState.functionCallDefinition;

        // 2c. Revoked Proxy, non-array, and non-finite length fail validation cleanly without clobbering prior state.
        {
            const revokedDecls = Proxy.revocable([{ name: "x" }], {});
            revokedDecls.revoke();
            const infiniteDecls = new Proxy([], {
                get(target, prop, receiver) {
                    if (prop === "length") return Infinity;
                    return Reflect.get(target, prop, receiver);
                },
            });
            for (const [label, badReturn] of [
                ["revoked.json", revokedDecls.proxy],
                ["null.json", null],
                ["obj.json", { name: "not_array" }],
                ["inf.json", infiniteDecls],
            ]) {
                returnedDeclarations = badReturn;
                element("dialogMessage").textContent = "";
                await runPick(label);
                assert.match(
                    element("dialogMessage").textContent,
                    /expected a list of function declarations, each with a non-empty name/,
                    `case ${label}`
                );
                assert.equal(context.AppState.functionCallDefinition, savedValid);
            }
        }

        // 2d. Throwing slot getter and revoked Proxy declaration fail validation cleanly without clobbering prior state.
        {
            const throwingSlotDecls = new Proxy([null, { name: "ok" }], {
                get(target, prop, receiver) {
                    if (prop === "0") throw new Error("slot 0 boom");
                    return Reflect.get(target, prop, receiver);
                },
            });
            const revokedItem = Proxy.revocable({ name: "revoked" }, {});
            revokedItem.revoke();
            for (const [label, badReturn] of [
                ["badslot.json", throwingSlotDecls],
                ["revokeditem.json", [{ name: "ok" }, revokedItem.proxy]],
            ]) {
                returnedDeclarations = badReturn;
                element("dialogMessage").textContent = "";
                await runPick(label);
                assert.match(
                    element("dialogMessage").textContent,
                    /expected a list of function declarations, each with a non-empty name/,
                    `case ${label}`
                );
                assert.equal(context.AppState.functionCallDefinition, savedValid);
            }
        }
    }
});

test("ChatState.transcriptLines, toVoiceSample() options, and handleFunctionCallRequest() controller.signal are guarded", async () => {
    // 1. ChatState.transcriptLines: corrupted, frozen, unwritable, and one-shot states in
    //    appendTranscript(), closeTranscriptLine(), and endSession() / resetSessionResources().
    {
        // 1a. Null, primitive, array, revoked Proxy, and throwing getter recover in appendTranscript() & closeTranscriptLine().
        const { context, element } = loadApp();
        const textChat = element("text-chat");
        const chatLines = [];
        textChat.appendChild = (node) => {
            node.isConnected = true;
            chatLines.push(node);
            return node;
        };
        const revokedLines = Proxy.revocable({ input: null, output: null }, {});
        revokedLines.revoke();

        for (const [label, badState] of [
            ["null", null],
            ["primitive", "corrupted"],
            ["array", []],
            ["revokedProxy", revokedLines.proxy],
        ]) {
            context.ChatState.transcriptLines = badState;
            assert.doesNotThrow(() => context.appendTranscript("input", `hello-${label}`), label);
            assert.equal(typeof context.ChatState.transcriptLines, "object");
            assert.notEqual(context.ChatState.transcriptLines, null);
            assert.equal(Array.isArray(context.ChatState.transcriptLines), false);
            assert.ok(context.ChatState.transcriptLines.input, `${label} stored input line`);
            assert.equal(context.ChatState.transcriptLines.output, null, `${label} initialized output slot`);
            assert.equal(
                chatLines[chatLines.length - 1].textContent,
                `You: hello-${label}`,
                `${label} rendered transcript`
            );

            context.ChatState.transcriptLines = badState;
            assert.doesNotThrow(() => context.closeTranscriptLine("output"), `${label} close`);
            assert.deepEqual(JSON.parse(JSON.stringify(context.ChatState.transcriptLines)), {
                input: null,
                output: null,
            });
        }

        // 1b. Frozen ChatState.transcriptLines and throwing property setter fall back to a fresh object preserving the other stream.
        const keepOut = { isConnected: true, textContent: "Gemini: hi" };
        context.ChatState.transcriptLines = Object.freeze({
            input: { isConnected: true, textContent: "You: old" },
            output: keepOut,
        });
        assert.doesNotThrow(() => context.closeTranscriptLine("input"));
        assert.equal(context.ChatState.transcriptLines.input, null);
        assert.equal(context.ChatState.transcriptLines.output, keepOut);

        const keepIn = { isConnected: true, textContent: "You: stay" };
        const throwingSlotLines = { output: null };
        Object.defineProperty(throwingSlotLines, "input", {
            configurable: true,
            enumerable: true,
            get() {
                return keepIn;
            },
            set() {
                throw new Error("input slot boom");
            },
        });
        context.ChatState.transcriptLines = throwingSlotLines;
        assert.doesNotThrow(() => context.closeTranscriptLine("input"));
        assert.equal(context.ChatState.transcriptLines.input, null);
        assert.equal(context.ChatState.transcriptLines.output, null);

        context.ChatState.transcriptLines = Object.freeze({ input: keepIn, output: null });
        assert.doesNotThrow(() => context.appendTranscript("output", "reply"));
        assert.equal(context.ChatState.transcriptLines.input, keepIn);
        assert.ok(context.ChatState.transcriptLines.output);
        assert.equal(context.ChatState.transcriptLines.output.textContent, "Gemini: reply");

        // 1c. Throwing ChatState.transcriptLines getter + unwritable setter still renders chat line and doesn't throw.
        const { context: badCtx, element: badEl } = loadApp();
        const badLines = [];
        badEl("text-chat").appendChild = (node) => {
            node.isConnected = true;
            badLines.push(node);
            return node;
        };
        Object.defineProperty(badCtx.ChatState, "transcriptLines", {
            configurable: true,
            get() {
                throw new Error("transcriptLines get boom");
            },
            set() {
                throw new Error("transcriptLines set boom");
            },
        });
        assert.doesNotThrow(() => badCtx.appendTranscript("output", "works"));
        assert.equal(badLines.length, 1);
        assert.equal(badLines[0].textContent, "Gemini: works");
        assert.doesNotThrow(() => badCtx.closeTranscriptLine("input"));
        assert.doesNotThrow(() => badCtx.closeTranscriptLine("output"));

        // 1d. One-shot ChatState.transcriptLines getter is read once in appendTranscript() and closeTranscriptLine().
        const { context: onceCtx } = loadApp();
        const backing = { input: null, output: null };
        let linesReads = 0;
        Object.defineProperty(onceCtx.ChatState, "transcriptLines", {
            configurable: true,
            get() {
                linesReads++;
                return linesReads === 1 ? backing : null;
            },
            set(v) {
                Object.defineProperty(onceCtx.ChatState, "transcriptLines", {
                    configurable: true,
                    writable: true,
                    value: v,
                });
            },
        });
        onceCtx.appendTranscript("input", "one");
        assert.equal(linesReads, 1);
        assert.ok(backing.input);

        linesReads = 0;
        onceCtx.closeTranscriptLine("input");
        assert.equal(linesReads, 1);
        assert.equal(backing.input, null);

        // 1e. endSession() completes audio close, resumption handle posting, disconnected status, and video reset
        //     even when ChatState.transcriptLines is null, a revoked Proxy, or a throwing getter/setter.
        for (const [label, corrupt] of [
            ["null", (ctx) => { ctx.ChatState.transcriptLines = null; }],
            [
                "revokedProxy",
                (ctx) => {
                    const r = Proxy.revocable({ input: null, output: null }, {});
                    r.revoke();
                    ctx.ChatState.transcriptLines = r.proxy;
                },
            ],
            [
                "throwingAccessor",
                (ctx) => {
                    Object.defineProperty(ctx.ChatState, "transcriptLines", {
                        configurable: true,
                        get() {
                            throw new Error("lines get boom");
                        },
                        set() {
                            throw new Error("lines set boom");
                        },
                    });
                },
            ],
        ]) {
            const { context: sCtx, element: sEl } = loadApp();
            const sLines = [];
            sEl("text-chat").appendChild = (node) => {
                node.isConnected = true;
                sLines.push(node);
                return node;
            };
            let audioClosed = 0;
            let videoReset = 0;
            sCtx.AppState.liveAudioOutputManager = {
                close() {
                    audioClosed++;
                },
            };
            sCtx.AppState.liveVideoOutputManager = {
                resetPlayer() {
                    videoReset++;
                },
                getRecordings: () => [],
            };
            sCtx.AppState.geminiLiveApi.latestResumptionHandle = `handle-${label}`;
            sEl("disconnected").hidden = true;
            corrupt(sCtx);

            assert.doesNotThrow(() => sCtx.endSession(), `endSession ${label}`);
            assert.equal(audioClosed, 1, `audio closed (${label})`);
            assert.equal(videoReset, 1, `video reset (${label})`);
            assert.equal(sEl("disconnected").hidden, false, `disconnected shown (${label})`);
            assert.equal(sCtx.AppState.geminiLiveApi.latestResumptionHandle, "", `handle cleared (${label})`);
            assert.ok(
                sLines.some((c) => c.textContent.includes(`handle-${label}`)),
                `handle posted (${label})`
            );
        }
    }

    // 2. toVoiceSample(): throwing options.clip getter, revoked Proxy options, non-object/array options,
    //    and one-shot options.clip getter.
    {
        let nextDuration = 10;
        const validRendered = {
            numberOfChannels: 1,
            length: 2,
            sampleRate: 24000,
            getChannelData: () => Float32Array.from([0.1, -0.1]),
        };
        class FakeOfflineAudioContext {
            constructor() {
                this.destination = {};
            }
            decodeAudioData() {
                return Promise.resolve({ duration: nextDuration });
            }
            createBufferSource() {
                return { buffer: null, connect() {}, start() {} };
            }
            startRendering() {
                return Promise.resolve(validRendered);
            }
        }
        class FakeFileReader {
            readAsDataURL() {
                this.result = "data:audio/wav;base64,UklGRg==";
                queueMicrotask(() => this.onload && this.onload());
            }
        }
        const { context } = loadApp({
            OfflineAudioContext: FakeOfflineAudioContext,
            FileReader: FakeFileReader,
        });

        // 2a. Throwing options.clip getter defaults clip = false.
        const throwingOpts = {
            get clip() {
                throw new Error("clip getter boom");
            },
        };
        nextDuration = 10;
        const okThrowing = await context.toVoiceSample(new ArrayBuffer(8), throwingOpts);
        assert.equal(okThrowing.durationS, 10);
        nextDuration = 400;
        await assert.rejects(
            () => context.toVoiceSample(new ArrayBuffer(8), throwingOpts),
            /samples are limited to 5 min\./
        );

        // 2b. Revoked Proxy options defaults clip = false.
        const revokedOpts = Proxy.revocable({ clip: true }, {});
        revokedOpts.revoke();
        nextDuration = 10;
        const okRevoked = await context.toVoiceSample(new ArrayBuffer(8), revokedOpts.proxy);
        assert.equal(okRevoked.durationS, 10);
        nextDuration = 400;
        await assert.rejects(
            () => context.toVoiceSample(new ArrayBuffer(8), revokedOpts.proxy),
            /samples are limited to 5 min\./
        );

        // 2c. Array or primitive options default clip = false; one-shot object getter reads clip once.
        const arrayOpts = Object.assign([], { clip: true });
        nextDuration = 400;
        await assert.rejects(
            () => context.toVoiceSample(new ArrayBuffer(8), arrayOpts),
            /samples are limited to 5 min\./
        );
        await assert.rejects(
            () => context.toVoiceSample(new ArrayBuffer(8), "yes"),
            /samples are limited to 5 min\./
        );

        let clipReads = 0;
        const oneShotOpts = {
            get clip() {
                clipReads++;
                return clipReads === 1;
            },
        };
        const clipped = await context.toVoiceSample(new ArrayBuffer(8), oneShotOpts);
        assert.equal(clipReads, 1);
        assert.equal(clipped.durationS, 300);
    }

    // 3. handleFunctionCallRequest(): throwing controller.signal / signal.aborted getters,
    //    null/revoked signal, and normal pre-aborted signal.
    {
        const runBatch = async (controllerModes, callsToRun) => {
            let idx = 0;
            class CustomAbortController {
                constructor() {
                    const mode = controllerModes[idx++] || "normal";
                    this._aborted = mode === "aborted";
                    if (mode === "throwingSignal") {
                        Object.defineProperty(this, "signal", {
                            configurable: true,
                            get() {
                                throw new Error("signal getter boom");
                            },
                        });
                    } else if (mode === "nullSignal") {
                        this.signal = null;
                    } else if (mode === "revokedSignal") {
                        const r = Proxy.revocable({ aborted: false }, {});
                        r.revoke();
                        this.signal = r.proxy;
                    } else if (mode === "throwingAborted") {
                        const self = this;
                        this.signal = {
                            get aborted() {
                                throw new Error("aborted getter boom");
                            },
                            get reason() {
                                return self._reason;
                            },
                        };
                    } else {
                        const self = this;
                        this.signal = {
                            get aborted() {
                                return self._aborted;
                            },
                            get reason() {
                                return self._reason;
                            },
                        };
                    }
                }
                abort(reason) {
                    this._aborted = true;
                    this._reason = reason;
                }
            }

            const timers = [];
            const sent = [];
            const posted = [];
            const app = loadApp({
                AbortController: CustomAbortController,
                clearInterval() {},
                setTimeout: (cb, ms) => timers.push({ cb, ms, cleared: false }) - 1,
                clearTimeout: (id) => {
                    if (timers[id]) timers[id].cleared = true;
                },
            });
            const api = app.context.AppState.geminiLiveApi;
            api.webSocket = {};
            api.sessionId = "s-guard";
            api.frUrl = "/api/post_endpoint";
            api.sendMessage = (msg) => {
                sent.push(msg);
                return true;
            };
            api.sendPostRequest = async (_url, body) => {
                posted.push(body.functionName);
                return { ok: body.functionName };
            };

            await assert.doesNotReject(() => app.context.handleFunctionCallRequest(callsToRun));
            return { sent, posted, timers };
        };

        // 3a. Throwing signal.aborted getter does not reject and completes all calls in the batch.
        const rAborted = await runBatch(
            ["throwingAborted", "normal"],
            [
                { id: "c1", name: "first", args: {} },
                { id: "c2", name: "second", args: {} },
            ]
        );
        assert.deepEqual(rAborted.posted, ["first", "second"]);
        assert.equal(rAborted.sent.length, 1);
        assert.deepEqual(
            JSON.parse(JSON.stringify(rAborted.sent[0].toolResponse.functionResponses)),
            [
                { id: "c1", name: "first", response: { result: { ok: "first" } } },
                { id: "c2", name: "second", response: { result: { ok: "second" } } },
            ]
        );

        // 3b. Throwing controller.signal getter on call 1 fails that call cleanly without skipping call 2.
        const rSignal = await runBatch(
            ["throwingSignal", "normal"],
            [
                { id: "c1", name: "bad_sig", args: {} },
                { id: "c2", name: "good_sig", args: {} },
            ]
        );
        assert.deepEqual(rSignal.posted, ["good_sig"]);
        assert.equal(rSignal.sent.length, 1);
        const resps = JSON.parse(JSON.stringify(rSignal.sent[0].toolResponse.functionResponses));
        assert.equal(resps.length, 2);
        assert.equal(resps[0].id, "c1");
        assert.match(resps[0].response.error, /signal getter boom/);
        assert.deepEqual(resps[1], { id: "c2", name: "good_sig", response: { result: { ok: "good_sig" } } });
        assert.equal(rSignal.timers.every((t) => t.cleared), true);

        // 3c. Null and revoked Proxy signal do not reject and still run the batch.
        const rNullRevoked = await runBatch(
            ["nullSignal", "revokedSignal"],
            [
                { id: "c1", name: "null_sig", args: {} },
                { id: "c2", name: "revoked_sig", args: {} },
            ]
        );
        assert.deepEqual(rNullRevoked.posted, ["null_sig", "revoked_sig"]);
        assert.equal(rNullRevoked.sent.length, 1);
        assert.equal(rNullRevoked.sent[0].toolResponse.functionResponses.length, 2);

        // 3d. Pre-aborted signal still skips the aborted call without calling sendPostRequest.
        const rPreAborted = await runBatch(
            ["aborted", "normal"],
            [
                { id: "c1", name: "skip_me", args: {} },
                { id: "c2", name: "run_me", args: {} },
            ]
        );
        assert.deepEqual(rPreAborted.posted, ["run_me"]);
        assert.equal(rPreAborted.sent.length, 1);
        assert.deepEqual(
            JSON.parse(JSON.stringify(rPreAborted.sent[0].toolResponse.functionResponses)),
            [{ id: "c2", name: "run_me", response: { result: { ok: "run_me" } } }]
        );
    }
});

test("startAudioInput, turnBtnClick, endUserTurn, endSession, stopAudioInput, endAudioStream, and connectBtnClick guard single API reads, customAvatar, disableDetection, and processor", async () => {
    // 1. startAudioInput() reads AppState.geminiLiveApi once before await in WebSocket mic-switch mode.
    {
        const { context, element } = loadApp();
        element("micBtn").hidden = false;
        element("micOffBtn").hidden = true;
        const realApi = context.AppState.geminiLiveApi;
        realApi.transportMode = "websocket";
        realApi.isSetupComplete = true;

        let wsActiveBeforeAwait = false;
        context.AppState.liveAudioInputManager = {
            processor: { port: {} },
            stream: null,
            deviceId: null,
            recordChunk() {
                wsActiveBeforeAwait = context.AppState.wsAudioStreamActive;
            },
            async updateAudioInterval() {},
        };

        let apiReads = 0;
        Object.defineProperty(context.AppState, "geminiLiveApi", {
            configurable: true,
            get() {
                apiReads++;
                return apiReads === 1 ? realApi : undefined;
            },
        });

        const started = await context.startAudioInput();
        assert.equal(started, true);
        assert.equal(wsActiveBeforeAwait, true);
        // 1 read before await, 1 read after await.
        assert.equal(apiReads, 2);
    }

    // 2. turnBtnClick() with mic on and endUserTurn() read AppState.geminiLiveApi once across non-await checks.
    {
        const { context, element } = loadApp();
        element("micBtn").hidden = false;
        element("micOffBtn").hidden = true;
        const realApi = context.AppState.geminiLiveApi;
        realApi.transportMode = "websocket";
        realApi.isSetupComplete = true;
        const activityCalls = [];
        realApi.sendVoiceActivityMessage = (active) => {
            activityCalls.push(active);
            return true;
        };
        let flushed = 0;
        context.AppState.liveAudioInputManager = {
            recordChunk() {
                flushed++;
            },
        };

        let turnReads = 0;
        Object.defineProperty(context.AppState, "geminiLiveApi", {
            configurable: true,
            get() {
                turnReads++;
                return turnReads === 1 ? realApi : undefined;
            },
        });
        await context.turnBtnClick();
        assert.equal(turnReads, 1);
        assert.equal(flushed, 1);
        assert.deepEqual(activityCalls, [true]);
        assert.equal(context.AppState.userTurnActive, true);

        let endReads = 0;
        Object.defineProperty(context.AppState, "geminiLiveApi", {
            configurable: true,
            get() {
                endReads++;
                return endReads === 1 ? realApi : undefined;
            },
        });
        context.endUserTurn();
        assert.equal(endReads, 1);
        assert.equal(flushed, 2);
        assert.deepEqual(activityCalls, [true, false]);
        assert.equal(context.AppState.userTurnActive, false);
    }

    // 3. endSession() and stopAudioInput() read AppState.geminiLiveApi once across disconnect, audio teardown, and handle posting.
    {
        const { context, element } = loadApp();
        element("micBtn").hidden = false;
        element("micOffBtn").hidden = true;
        const chatLines = [];
        element("text-chat").appendChild = (node) => {
            node.isConnected = true;
            chatLines.push(node);
            return node;
        };
        let disconnected = 0;
        let audioEnded = 0;
        let rtcMicStopped = 0;
        const realApi = context.AppState.geminiLiveApi;
        realApi.transportMode = "websocket";
        realApi.isSetupComplete = true;
        realApi.disableDetection = false;
        realApi.latestResumptionHandle = "resume-once-504";
        realApi.disconnect = () => {
            disconnected++;
        };
        realApi.sendAudioStreamEnd = () => {
            audioEnded++;
        };
        realApi.webRtcManager = {
            stopMicrophone() {
                rtcMicStopped++;
            },
        };
        context.AppState.wsAudioStreamActive = true;

        let sessionReads = 0;
        Object.defineProperty(context.AppState, "geminiLiveApi", {
            configurable: true,
            get() {
                sessionReads++;
                return sessionReads === 1 ? realApi : undefined;
            },
        });

        context.endSession();
        assert.equal(sessionReads, 1);
        assert.equal(disconnected, 1);
        assert.equal(audioEnded, 1);
        assert.equal(rtcMicStopped, 1);
        assert.equal(realApi.latestResumptionHandle, "");
        assert.ok(chatLines.some((n) => n.textContent.includes("resume-once-504")));

        // Direct stopAudioInput() also reads AppState.geminiLiveApi once.
        element("micBtn").hidden = false;
        element("micOffBtn").hidden = true;
        context.AppState.wsAudioStreamActive = true;
        let stopReads = 0;
        Object.defineProperty(context.AppState, "geminiLiveApi", {
            configurable: true,
            get() {
                stopReads++;
                return stopReads === 1 ? realApi : undefined;
            },
        });
        context.stopAudioInput();
        assert.equal(stopReads, 1);
        assert.equal(audioEnded, 2);
        assert.equal(rtcMicStopped, 2);
    }

    // 4. endAudioStream() guards throwing audioInput.processor, AppState.geminiLiveApi, and liveAudioInputManager getters.
    {
        const { context, element } = loadApp();
        element("micBtn").hidden = false;
        element("micOffBtn").hidden = true;
        context.AppState.wsAudioStreamActive = false;
        context.AppState.geminiLiveApi.transportMode = "websocket";
        context.AppState.geminiLiveApi.isSetupComplete = true;
        context.AppState.geminiLiveApi.disableDetection = false;
        let ended = 0;
        context.AppState.geminiLiveApi.sendAudioStreamEnd = () => {
            ended++;
        };
        Object.defineProperty(context.AppState.liveAudioInputManager, "processor", {
            configurable: true,
            get() {
                throw new Error("processor boom");
            },
        });
        assert.doesNotThrow(() => context.endAudioStream());
        assert.equal(ended, 0);

        Object.defineProperty(context.AppState, "liveAudioInputManager", {
            configurable: true,
            get() {
                throw new Error("audioInput getter boom");
            },
        });
        assert.doesNotThrow(() => context.endAudioStream());

        Object.defineProperty(context.AppState, "geminiLiveApi", {
            configurable: true,
            get() {
                throw new Error("api getter boom");
            },
        });
        assert.doesNotThrow(() => context.endAudioStream());
    }

    // 5. connectBtnClick() guards AppState.customAvatar (revoked Proxy, throwing getter, array, throwing fields)
    //    and api.onConnectionStarted() guards throwing api.disableDetection.
    {
        const avatarCases = [
            [
                "revokedProxy",
                () => {
                    const r = Proxy.revocable({ image: "YWJj", mimeType: "image/png" }, {});
                    r.revoke();
                    return { value: r.proxy };
                },
            ],
            [
                "array",
                () => ({ value: Object.assign([], { image: "YWJj", mimeType: "image/png" }) }),
            ],
            [
                "throwingAvatarGetter",
                () => ({
                    define(state) {
                        Object.defineProperty(state, "customAvatar", {
                            configurable: true,
                            get() {
                                throw new Error("customAvatar boom");
                            },
                        });
                    },
                }),
            ],
            [
                "throwingFieldGetters",
                () => ({
                    value: {
                        get image() {
                            throw new Error("image boom");
                        },
                        get mimeType() {
                            throw new Error("mimeType boom");
                        },
                    },
                }),
            ],
            [
                "nonStringFields",
                () => ({ value: { image: 123, mimeType: null } }),
            ],
        ];

        const makeConnectApp = () => {
            const avatarCalls = [];
            let connects = 0;
            const app = loadApp({
                getAvatarVideoElement: () => null,
                GeminiLiveAPI: class extends FakeGeminiLiveAPI {
                    constructor(...args) {
                        super(...args);
                        return new Proxy(this, {
                            get: (target, name) => (name in target ? target[name] : () => {}),
                        });
                    }
                    setCustomizedAvatar(image, mimeType) {
                        avatarCalls.push({ image, mimeType });
                    }
                    connect() {
                        connects++;
                    }
                },
            });
            app.context.AppState.liveAudioOutputManager.resume = () => {};
            app.element("transportMode").value = "websocket";
            return { app, avatarCalls, getConnects: () => connects };
        };

        for (const [label, setup] of avatarCases) {
            const { app, avatarCalls, getConnects } = makeConnectApp();
            let showedDialog = false;
            app.element("dialog").show = () => {
                showedDialog = true;
            };
            const cfg = setup();
            if (cfg.define) {
                cfg.define(app.context.AppState);
            } else {
                app.context.AppState.customAvatar = cfg.value;
            }
            assert.doesNotThrow(() => app.context.connectBtnClick(), label);
            assert.equal(showedDialog, false, `${label} should not show error dialog`);
            assert.equal(getConnects(), 1, `${label} connects`);
            assert.deepEqual(
                plainJson(avatarCalls),
                [{ image: "", mimeType: "image/png" }],
                `${label} falls back to stock avatar`
            );
        }

        // Valid custom avatar is still forwarded unchanged.
        const { app: okApp, avatarCalls: validCalls, getConnects: okConnects } = makeConnectApp();
        okApp.context.AppState.customAvatar = { image: "YWJj", mimeType: "image/jpeg" };
        okApp.context.connectBtnClick();
        assert.equal(okConnects(), 1);
        assert.deepEqual(plainJson(validCalls), [{ image: "YWJj", mimeType: "image/jpeg" }]);

        // Throwing api.disableDetection in onConnectionStarted hides turnBtnWrap and still sets connected status.
        const okApi = okApp.context.AppState.geminiLiveApi;
        okApp.element("connected").hidden = true;
        okApp.element("turnBtnWrap").hidden = false;
        Object.defineProperty(okApi, "disableDetection", {
            configurable: true,
            get() {
                throw new Error("disableDetection boom");
            },
        });
        assert.doesNotThrow(() => okApi.onConnectionStarted());
        assert.equal(okApp.element("turnBtnWrap").hidden, true);
        assert.equal(okApp.element("connected").hidden, false);
    }
});

test("handleRecordClick() guards throwing AppState accessors during cleanup in catch, cleanupTake, and onstop", async () => {
    // 1a. Throwing AppState.isRecording setter after recorder.start() still cancels recorder, stops stream,
    //     clears limitTimer and AppState recording hooks, resets UI, shows the error dialog, and resolves.
    {
        const errors = [];
        const devices = fakeRecordingDevices({ deferStop: true });
        const { context, element } = loadApp({
            ...devices.globals,
            Blob,
            console: { error: (...a) => errors.push(a.map(String).join(" ")), log() {}, warn() {} },
        });
        context.openModal();
        element("newVoiceName").value = "IsRecThrowVoice";
        Object.defineProperty(context.AppState, "isRecording", {
            configurable: true,
            get() {
                return false;
            },
            set() {
                throw new Error("isRecording set boom");
            },
        });

        const click = context.handleRecordClick();
        devices.prompts[0].grant();
        await assert.doesNotReject(() => click);

        assert.equal(devices.recorders.length, 1);
        assert.equal(devices.recorders[0].state, "inactive");
        assert.equal(devices.prompts[0].track.stopped, true);
        assert.equal(devices.timers[0].cleared, true);
        assert.equal(context.AppState.cancelRecording, null);
        assert.equal(context.AppState.cleanupRecording, null);
        assert.equal(context.AppState.mediaRecorder, null);
        assert.equal(element("recordButton").disabled, false);
        assert.equal(element("processingSpinner").hidden, true);
        assert.equal(element("recordStatus").textContent, "");
        assert.equal(element("dialogMessage").textContent, "Could not start recording: isRecording set boom");
        assert.ok(errors.some((e) => e.includes("Cleanup step failed (clear isRecording)")));
    }

    // 1b. Throwing AppState.isRecording setter before cleanupTake exists (new MediaRecorder throws)
    //     still stops stream tracks, shows the error dialog, and resolves.
    {
        const devices = fakeRecordingDevices();
        const { context, element } = loadApp({
            ...devices.globals,
            MediaRecorder: class {
                constructor() {
                    throw new Error("ctor boom");
                }
            },
        });
        context.openModal();
        element("newVoiceName").value = "CtorThrowVoice";
        Object.defineProperty(context.AppState, "isRecording", {
            configurable: true,
            get() {
                return false;
            },
            set() {
                throw new Error("isRecording set boom");
            },
        });

        const click = context.handleRecordClick();
        devices.prompts[0].grant();
        await assert.doesNotReject(() => click);

        assert.equal(devices.prompts[0].track.stopped, true);
        assert.equal(element("dialogMessage").textContent, "Could not start recording: ctor boom");
    }

    // 2a. Throwing AppState.mediaRecorder setter/getter in catch's else branch still stops stream tracks,
    //     clears isRecording, shows the error dialog, and resolves.
    {
        const errors = [];
        const devices = fakeRecordingDevices();
        const { context, element } = loadApp({
            ...devices.globals,
            console: { error: (...a) => errors.push(a.map(String).join(" ")), log() {}, warn() {} },
        });
        context.openModal();
        element("newVoiceName").value = "MediaRecThrowVoice";
        Object.defineProperty(context.AppState, "mediaRecorder", {
            configurable: true,
            get() {
                throw new Error("mediaRecorder get boom");
            },
            set() {
                throw new Error("mediaRecorder set boom");
            },
        });

        const click = context.handleRecordClick();
        devices.prompts[0].grant();
        await assert.doesNotReject(() => click);

        assert.equal(devices.prompts[0].track.stopped, true);
        assert.equal(context.AppState.isRecording, false);
        assert.equal(element("dialogMessage").textContent, "Could not start recording: mediaRecorder set boom");
        assert.ok(errors.some((e) => e.includes("Cleanup step failed (clear mediaRecorder)")));
    }

    // 2b. Throwing setTimeout before cleanupTake exists with throwing AppState.mediaRecorder setter
    //     stops stream tracks unconditionally before AppState resets.
    {
        const order = [];
        const devices = fakeRecordingDevices();
        const { context, element } = loadApp({
            ...devices.globals,
            setTimeout: () => {
                throw new Error("setTimeout boom");
            },
        });
        context.openModal();
        element("newVoiceName").value = "TimeoutThrowVoice";
        let storedRecorder = null;
        Object.defineProperty(context.AppState, "mediaRecorder", {
            configurable: true,
            get() {
                order.push("read:mediaRecorder");
                return storedRecorder;
            },
            set(value) {
                if (value === null) {
                    order.push("clear:mediaRecorder");
                    throw new Error("clear mediaRecorder boom");
                }
                storedRecorder = value;
            },
        });

        const click = context.handleRecordClick();
        const origStop = devices.prompts[0].track.stop;
        devices.prompts[0].track.stop = function () {
            order.push("stop:track");
            return origStop.call(this);
        };
        devices.prompts[0].grant();
        await assert.doesNotReject(() => click);

        assert.equal(devices.prompts[0].track.stopped, true);
        assert.deepEqual(order, ["stop:track", "read:mediaRecorder", "clear:mediaRecorder"]);
        assert.equal(element("dialogMessage").textContent, "Could not start recording: setTimeout boom");
    }

    // 3a. Throwing AppState.cancelRecording read/write inside cleanupTake() still stops stream, clears limitTimer,
    //     clears AppState.cleanupRecording and AppState.mediaRecorder, shows the error dialog, and resolves.
    {
        const errors = [];
        const devices = fakeRecordingDevices();
        const { context, element } = loadApp({
            ...devices.globals,
            console: { error: (...a) => errors.push(a.map(String).join(" ")), log() {}, warn() {} },
        });
        context.openModal();
        element("newVoiceName").value = "CancelHookThrowVoice";
        Object.defineProperty(context.AppState, "cancelRecording", {
            configurable: true,
            get() {
                throw new Error("cancelRecording get boom");
            },
            set() {
                throw new Error("cancelRecording set boom");
            },
        });

        const click = context.handleRecordClick();
        devices.prompts[0].grant();
        await assert.doesNotReject(() => click);

        assert.equal(devices.prompts[0].track.stopped, true);
        assert.equal(devices.timers[0].cleared, true);
        assert.equal(context.AppState.cleanupRecording, null);
        assert.equal(context.AppState.mediaRecorder, null);
        assert.equal(context.AppState.isRecording, false);
        assert.equal(element("dialogMessage").textContent, "Could not start recording: cancelRecording set boom");
        assert.ok(errors.some((e) => e.includes("Cleanup step failed (clear cancelRecording)")));
    }

    // 3b. Throwing AppState.cleanupRecording setter before cancel is created skips reading cancelRecording,
    //     still stops stream, clears limitTimer and mediaRecorder, and shows the error dialog.
    {
        const devices = fakeRecordingDevices();
        const { context, element } = loadApp(devices.globals);
        context.openModal();
        element("newVoiceName").value = "CleanupHookThrowVoice";
        let cancelReads = 0;
        Object.defineProperty(context.AppState, "cancelRecording", {
            configurable: true,
            get() {
                cancelReads++;
                return null;
            },
            set() {
                throw new Error("unexpected cancelRecording write");
            },
        });
        Object.defineProperty(context.AppState, "cleanupRecording", {
            configurable: true,
            get() {
                throw new Error("cleanupRecording get boom");
            },
            set() {
                throw new Error("cleanupRecording set boom");
            },
        });

        const click = context.handleRecordClick();
        devices.prompts[0].grant();
        await assert.doesNotReject(() => click);

        assert.equal(cancelReads, 0);
        assert.equal(devices.prompts[0].track.stopped, true);
        assert.equal(devices.timers[0].cleared, true);
        assert.equal(context.AppState.mediaRecorder, null);
        assert.equal(element("dialogMessage").textContent, "Could not start recording: cleanupRecording set boom");
    }

    // 3c. Throwing AppState.cancelRecording inside cleanupTake() during normal recorder.onstop still clears
    //     cleanupRecording and mediaRecorder, stops stream, clears limitTimer, and completes voice processing.
    {
        const devices = fakeRecordingDevices({ deferStop: true });
        const { context, element } = loadApp({
            ...devices.globals,
            Blob,
            FileReader: FakeFileReader,
            OfflineAudioContext: fakeOfflineAudioContext(11),
        });
        context.openModal();
        element("newVoiceName").value = "OnStopCleanupVoice";

        const click = context.handleRecordClick();
        devices.prompts[0].grant();
        await click;

        Object.defineProperty(context.AppState, "cancelRecording", {
            configurable: true,
            get() {
                throw new Error("cancelRecording onstop boom");
            },
            set() {
                throw new Error("cancelRecording onstop set boom");
            },
        });
        devices.recorders[0].ondataavailable({ data: new Blob([new Uint8Array([1, 2, 3])], { type: "audio/webm" }) });
        context.AppState.isRecording = false;
        await assert.doesNotReject(() => devices.recorders[0].finishStop());

        assert.equal(devices.prompts[0].track.stopped, true);
        assert.equal(devices.timers[0].cleared, true);
        assert.equal(context.AppState.cleanupRecording, null);
        assert.equal(context.AppState.mediaRecorder, null);
        assert.equal(context.BrandedVoices.size, 1);
        assert.match(
            element("dialogMessage").textContent,
            /New branded voice "OnStopCleanupVoice" has been created and selected\./
        );
    }

    // 4a. Throwing AppState.recordingAttempt getter right after getUserMedia() still stops stream and resolves.
    {
        const devices = fakeRecordingDevices();
        const { context, element } = loadApp(devices.globals);
        context.openModal();
        element("newVoiceName").value = "AttemptThrowVoice";

        const click = context.handleRecordClick();
        Object.defineProperty(context.AppState, "recordingAttempt", {
            configurable: true,
            get() {
                throw new Error("recordingAttempt boom");
            },
            set() {
                throw new Error("recordingAttempt set boom");
            },
        });
        devices.prompts[0].grant();
        await assert.doesNotReject(() => click);
        assert.equal(devices.prompts[0].track.stopped, true);
    }

    // 4b. Throwing AppState.recordingAttempt getter in onstop and limitTimer callback does not throw/reject.
    {
        const devices = fakeRecordingDevices({ deferStop: true });
        const { context, element } = loadApp({
            ...devices.globals,
            Blob,
        });
        context.openModal();
        element("newVoiceName").value = "TimerAttemptThrowVoice";

        const click = context.handleRecordClick();
        devices.prompts[0].grant();
        await click;

        Object.defineProperty(context.AppState, "recordingAttempt", {
            configurable: true,
            get() {
                throw new Error("recordingAttempt late boom");
            },
            set() {},
        });
        assert.doesNotThrow(() => devices.timers[0].callback());
        await assert.doesNotReject(() => devices.recorders[0].finishStop());
        assert.equal(devices.prompts[0].track.stopped, true);
        assert.equal(devices.timers[0].cleared, true);
    }

    // 4c. Catch reads AppState.recordingAttempt only once (one-shot getter stays consistent for clear + dialog).
    {
        const devices = fakeRecordingDevices();
        const { context, element } = loadApp({
            ...devices.globals,
            MediaRecorder: class {
                constructor() {
                    throw new Error("single-read boom");
                }
            },
        });
        context.openModal();
        element("newVoiceName").value = "OneShotAttemptVoice";

        let attemptValue = 0;
        let catchReads = 0;
        let inCatchWindow = false;
        Object.defineProperty(context.AppState, "recordingAttempt", {
            configurable: true,
            get() {
                if (inCatchWindow) {
                    catchReads++;
                    return catchReads === 1 ? attemptValue : attemptValue + 99;
                }
                return attemptValue;
            },
            set(v) {
                attemptValue = v;
            },
        });

        const click = context.handleRecordClick();
        inCatchWindow = true;
        devices.prompts[0].grant();
        await assert.doesNotReject(() => click);

        // One read at post-getUserMedia check + one read in catch (not two in catch).
        assert.equal(devices.prompts[0].track.stopped, true);
        assert.equal(catchReads, 2);
        // Second test with post-getUserMedia check returning attemptValue, then catch reading once:
        inCatchWindow = false;
        const click2 = context.handleRecordClick();
        let readsAfterStart = 0;
        Object.defineProperty(context.AppState, "recordingAttempt", {
            configurable: true,
            get() {
                readsAfterStart++;
                return readsAfterStart <= 2 ? attemptValue : attemptValue + 99;
            },
            set(v) {
                attemptValue = v;
            },
        });
        devices.prompts[1].grant();
        await assert.doesNotReject(() => click2);
        assert.equal(readsAfterStart, 2);
        assert.equal(element("dialogMessage").textContent, "Could not start recording: single-read boom");
    }

    // 5. All AppState recording hooks throwing on write simultaneously after recorder.start() (hostile/frozen-like)
    //    still stops recorder and stream, clears timer, resets button, shows modal, and resolves.
    {
        const devices = fakeRecordingDevices({ deferStop: true });
        const { context, element } = loadApp({
            ...devices.globals,
            Blob,
        });
        context.openModal();
        element("newVoiceName").value = "AllThrowVoice";
        const origStart = devices.globals.MediaRecorder.prototype.start;
        devices.globals.MediaRecorder.prototype.start = function () {
            origStart.call(this);
            for (const key of ["isRecording", "cancelRecording", "cleanupRecording", "mediaRecorder"]) {
                const current = context.AppState[key];
                Object.defineProperty(context.AppState, key, {
                    configurable: true,
                    get() {
                        return current;
                    },
                    set() {
                        throw new Error(`${key} frozen boom`);
                    },
                });
            }
        };

        const click = context.handleRecordClick();
        devices.prompts[0].grant();
        await assert.doesNotReject(() => click);

        assert.equal(devices.recorders[0].state, "inactive");
        assert.equal(devices.prompts[0].track.stopped, true);
        assert.equal(devices.timers[0].cleared, true);
        assert.equal(element("recordButton").disabled, false);
        assert.equal(element("processingSpinner").hidden, true);
        assert.equal(element("recordStatus").textContent, "");
        assert.equal(element("dialogMessage").textContent, "Could not start recording: isRecording frozen boom");
    }

    // 6. abandonActiveRecording(), cleanupActiveRecording(), stopRecording(), and showRecordingProcessing()
    //    isolate throwing AppState accessors and still stop active streams/recorders and report errors.
    {
        const devices = fakeRecordingDevices({ deferStop: true });
        const { context, element } = loadApp({
            ...devices.globals,
            Blob,
        });
        context.openModal();
        element("newVoiceName").value = "StopCleanupVoice";

        // 6a. stopRecording() when recorder.stop() throws and AppState.isRecording / cleanupRecording /
        //     mediaRecorder / cancelRecording throw still stops stream tracks, clears limitTimer, resets UI,
        //     and displays the stop error modal.
        const take1 = context.handleRecordClick();
        devices.prompts[0].grant();
        await take1;
        devices.recorders[0].stop = () => {
            throw new Error("stop boom");
        };
        const savedCleanup = context.AppState.cleanupRecording;
        const savedRecorder = context.AppState.mediaRecorder;
        Object.defineProperty(context.AppState, "isRecording", {
            configurable: true,
            get() {
                return true;
            },
            set() {
                throw new Error("isRecording stop boom");
            },
        });
        Object.defineProperty(context.AppState, "cleanupRecording", {
            configurable: true,
            get() {
                return savedCleanup;
            },
            set() {
                throw new Error("cleanupRecording stop boom");
            },
        });
        Object.defineProperty(context.AppState, "mediaRecorder", {
            configurable: true,
            get() {
                return savedRecorder;
            },
            set() {
                throw new Error("mediaRecorder stop boom");
            },
        });
        Object.defineProperty(context.AppState, "cancelRecording", {
            configurable: true,
            get() {
                throw new Error("cancelRecording stop boom");
            },
            set() {
                throw new Error("cancelRecording set boom");
            },
        });

        context.AppState.recordingStartTime -= 11000;
        await assert.doesNotReject(() => context.handleRecordClick());
        assert.equal(devices.prompts[0].track.stopped, true);
        assert.equal(devices.timers[0].cleared, true);
        assert.equal(element("recordButton").disabled, false);
        assert.equal(element("dialogMessage").textContent, "Could not stop recording: stop boom");

        // 6b. closeModal() -> abandonActiveRecording() with throwing recordingAttempt/isRecording/cancelRecording
        //     setters still invokes cancel() and falls back to stopping stream tracks if cancel() throws.
        const devices2 = fakeRecordingDevices({ deferStop: true });
        const app2 = loadApp({
            ...devices2.globals,
            Blob,
        });
        app2.context.openModal();
        app2.element("newVoiceName").value = "AbandonThrowVoice";
        const take2 = app2.context.handleRecordClick();
        devices2.prompts[0].grant();
        await take2;
        let cancelCalled = false;
        const fakeStreamTrack = devices2.prompts[0].track;
        app2.context.AppState.cancelRecording = () => {
            cancelCalled = true;
            throw new Error("cancel boom");
        };
        Object.defineProperty(app2.context.AppState, "recordingAttempt", {
            configurable: true,
            get() {
                throw new Error("attempt boom");
            },
            set() {
                throw new Error("attempt set boom");
            },
        });
        Object.defineProperty(app2.context.AppState, "isRecording", {
            configurable: true,
            get() {
                return true;
            },
            set() {
                throw new Error("isRecording abandon boom");
            },
        });
        const savedCancel = app2.context.AppState.cancelRecording;
        Object.defineProperty(app2.context.AppState, "cancelRecording", {
            configurable: true,
            get() {
                return savedCancel;
            },
            set() {
                throw new Error("cancelRecording clear boom");
            },
        });
        const savedCleanup2 = app2.context.AppState.cleanupRecording;
        Object.defineProperty(app2.context.AppState, "cleanupRecording", {
            configurable: true,
            get() {
                return savedCleanup2;
            },
            set() {
                throw new Error("cleanupRecording clear boom");
            },
        });

        assert.doesNotThrow(() => app2.context.closeModal());
        assert.equal(cancelCalled, true);
        assert.equal(fakeStreamTrack.stopped, true);
        assert.equal(devices2.timers[0].cleared, true);
        assert.equal(app2.context.AppState.mediaRecorder, null);
    }
});

test("startCameraCapture/startScreenCapture reuse null webRtcManager, teardown isolates AppState writes, and handleReceiveResponse/handleFcFileInputChange guard getters", async () => {
    // 1. startCameraCapture() and startScreenCapture() pass null into sendFramesIfWebSocket()
    //    when webRtcManagerIfActive() returns null after the prompt (no extra AppState.geminiLiveApi read).
    {
        const { context, element } = loadSession();
        const wsApi = { transportMode: "websocket", webRtcManager: null };
        const rtcApi = {
            transportMode: "webrtc",
            webRtcManager: { attachVideoStream: async () => {} },
        };
        let cameraFramesStarted = 0;
        let cameraReads = 0;
        context.AppState.liveVideoManager = {
            deviceId: null,
            intervalMs: 1000,
            stream: { id: "cam-stream" },
            stopWebcam() {},
            async startWebcam() {
                return true;
            },
            startSendingFrames() {
                cameraFramesStarted++;
            },
        };
        context.AppState.liveScreenManager = {
            intervalMs: 1000,
            stream: { id: "screen-stream" },
            stopCapture() {},
            async startCapture() {
                return true;
            },
            startSendingFrames() {},
        };
        Object.defineProperty(context.AppState, "geminiLiveApi", {
            configurable: true,
            get() {
                cameraReads++;
                // Read 1 (before startWebcam): rtcApi -> sendFrames: false;
                // Read 2 (after startWebcam): wsApi -> null webRtcManager;
                // Read 3 (would happen if sendFramesIfWebSocket re-read): rtcApi -> skips frames.
                return cameraReads === 2 ? wsApi : rtcApi;
            },
        });
        element("cameraBtn").hidden = false;
        element("cameraOffBtn").hidden = true;
        await context.startCameraCapture();
        assert.equal(cameraFramesStarted, 1);
        assert.equal(cameraReads, 2);

        // When attachVideoStream() DOES run (an intervening await), sendFramesIfWebSocket()
        // still re-checks webRtcManagerIfActive() afterward in case fallback happened during attach.
        let cameraAttachFramesStarted = 0;
        let attachChecks = 0;
        let fallbackDuringAttach = false;
        context.AppState.liveVideoManager.startSendingFrames = () => {
            cameraAttachFramesStarted++;
        };
        const rtcFallbackApi = {
            transportMode: "webrtc",
            webRtcManager: {
                async attachVideoStream() {
                    fallbackDuringAttach = true;
                },
            },
        };
        Object.defineProperty(context.AppState, "geminiLiveApi", {
            configurable: true,
            get() {
                attachChecks++;
                return fallbackDuringAttach ? wsApi : rtcFallbackApi;
            },
        });
        await context.startCameraCapture();
        assert.equal(cameraAttachFramesStarted, 1);
        assert.equal(attachChecks, 3);

        // Same single post-prompt check in startScreenCapture().
        let screenFramesStarted = 0;
        let screenReads = 0;
        context.AppState.liveScreenManager.startSendingFrames = () => {
            screenFramesStarted++;
        };
        Object.defineProperty(context.AppState, "geminiLiveApi", {
            configurable: true,
            get() {
                screenReads++;
                return screenReads === 2 ? wsApi : rtcApi;
            },
        });
        await context.startScreenCapture();
        assert.equal(screenFramesStarted, 1);
        assert.equal(screenReads, 2);
    }

    // 2. resetSessionResources(), endSession(), stopAudioInput(), endAudioStream(),
    //    cancelTurnStart(), and endUserTurn() isolate throwing AppState setters and frozen AppState.
    {
        const { context, element } = loadSession();
        let webcamStopped = false;
        let screenStopped = false;
        let audioClosed = false;
        let videoReset = false;
        let disconnectedCalled = false;
        context.AppState.geminiLiveApi.disconnect = () => {
            disconnectedCalled = true;
        };
        context.AppState.liveVideoManager = {
            stopWebcam() {
                webcamStopped = true;
            },
        };
        context.AppState.liveScreenManager = {
            stopCapture() {
                screenStopped = true;
            },
        };
        context.AppState.liveAudioOutputManager = {
            close() {
                audioClosed = true;
            },
        };
        context.AppState.liveVideoOutputManager = {
            resetPlayer() {
                videoReset = true;
            },
            getRecordings() {
                return [];
            },
        };
        element("disconnected").hidden = true;
        element("connected").hidden = false;
        for (const key of ["videoAttempt", "videoOwner", "userTurnActive"]) {
            Object.defineProperty(context.AppState, key, {
                configurable: true,
                get() {
                    return key === "videoAttempt" ? 1 : key === "userTurnActive";
                },
                set() {
                    throw new Error(`${key} set boom`);
                },
            });
        }
        assert.doesNotThrow(() => context.endSession());
        assert.equal(disconnectedCalled, true);
        assert.equal(webcamStopped, true);
        assert.equal(screenStopped, true);
        assert.equal(audioClosed, true);
        assert.equal(videoReset, true);
        assert.equal(element("disconnected").hidden, false);
        assert.equal(element("turnBtn").textContent, "Start speaking");

        // stopAudioInput() with throwing micAttempt, turnAttempt, turnStarting, and wsAudioStreamActive
        // setters still stops micLevelMeter, WebRTC mic, and liveAudioInputManager.
        const app2 = loadSession();
        let streamEnded = false;
        let meterStopped = false;
        let rtcMicStopped = false;
        let wsMicDisconnected = false;
        app2.context.AppState.geminiLiveApi.isSetupComplete = true;
        app2.context.AppState.geminiLiveApi.disableDetection = false;
        app2.context.AppState.geminiLiveApi.transportMode = "websocket";
        app2.context.AppState.geminiLiveApi.sendAudioStreamEnd = () => {
            streamEnded = true;
        };
        app2.context.AppState.geminiLiveApi.webRtcManager = {
            stopMicrophone() {
                rtcMicStopped = true;
            },
        };
        app2.context.AppState.micLevelMeter = {
            stop() {
                meterStopped = true;
            },
        };
        app2.context.AppState.liveAudioInputManager = {
            processor: {},
            recordChunk() {},
            disconnectMicrophone() {
                wsMicDisconnected = true;
            },
        };
        app2.element("micBtn").hidden = false;
        app2.element("micOffBtn").hidden = true;
        for (const key of ["micAttempt", "turnAttempt", "turnStarting", "wsAudioStreamActive"]) {
            Object.defineProperty(app2.context.AppState, key, {
                configurable: true,
                get() {
                    return key === "wsAudioStreamActive" ? true : 0;
                },
                set() {
                    throw new Error(`${key} set boom`);
                },
            });
        }
        assert.doesNotThrow(() => app2.context.stopAudioInput());
        assert.equal(streamEnded, true);
        assert.equal(meterStopped, true);
        assert.equal(rtcMicStopped, true);
        assert.equal(wsMicDisconnected, true);

        // endUserTurn() with throwing userTurnActive setter still sends activity_end and updates turnBtn.
        const app3 = loadSession();
        let activityEndSent = false;
        app3.context.AppState.geminiLiveApi.sendVoiceActivityMessage = (active) => {
            if (active === false) activityEndSent = true;
        };
        Object.defineProperty(app3.context.AppState, "userTurnActive", {
            configurable: true,
            get() {
                return true;
            },
            set() {
                throw new Error("userTurnActive set boom");
            },
        });
        assert.doesNotThrow(() => app3.context.endUserTurn());
        assert.equal(activityEndSent, true);
        assert.equal(app3.element("turnBtn").textContent, "Start speaking");

        // Frozen AppState in endSession() still disconnects and stops media without throwing.
        const app4 = loadSession();
        let frozenWebcamStopped = false;
        let frozenMicDisconnected = false;
        app4.context.AppState.liveVideoManager = {
            stopWebcam() {
                frozenWebcamStopped = true;
            },
        };
        app4.context.AppState.liveAudioInputManager = {
            disconnectMicrophone() {
                frozenMicDisconnected = true;
            },
        };
        app4.context.AppState.liveScreenManager = { stopCapture() {} };
        app4.context.AppState.liveAudioOutputManager = { close() {} };
        app4.context.AppState.liveVideoOutputManager = {
            resetPlayer() {},
            getRecordings() {
                return [];
            },
        };
        Object.freeze(app4.context.AppState);
        assert.doesNotThrow(() => app4.context.endSession());
        assert.equal(frozenWebcamStopped, true);
        assert.equal(frozenMicDisconnected, true);
    }

    // 3. handleReceiveResponse() guards throwing AppState.geminiLiveApi, userTurnActive,
    //    liveAudioOutputManager, and liveVideoOutputManager getters across message types.
    {
        const { context, element } = loadSession({ setInterval: () => 1, clearInterval: () => {} });
        element("micBtn").hidden = false;
        element("micOffBtn").hidden = true;
        Object.defineProperty(context.AppState, "geminiLiveApi", {
            configurable: true,
            get() {
                throw new Error("geminiLiveApi getter boom");
            },
        });
        Object.defineProperty(context.AppState, "userTurnActive", {
            configurable: true,
            get() {
                throw new Error("userTurnActive getter boom");
            },
        });
        Object.defineProperty(context.AppState, "liveAudioOutputManager", {
            configurable: true,
            get() {
                throw new Error("audioOutput getter boom");
            },
        });
        Object.defineProperty(context.AppState, "liveVideoOutputManager", {
            configurable: true,
            get() {
                throw new Error("videoOutput getter boom");
            },
        });
        assert.doesNotThrow(() =>
            context.handleReceiveResponse({ type: "SETUP COMPLETE", sessionId: "srv-1" })
        );
        assert.equal(element("server-session-id").textContent, "srv-1");
        assert.doesNotThrow(() => context.handleReceiveResponse({ type: "GENERATION_STARTED" }));
        assert.doesNotThrow(() => context.handleReceiveResponse({ type: "AUDIO", data: "AAAA" }));
        assert.doesNotThrow(() =>
            context.handleReceiveResponse({ type: "VIDEO", data: "AAAA", mimeType: "image/jpeg" })
        );
        assert.doesNotThrow(() => context.handleReceiveResponse({ type: "GO_AWAY", data: "10s" }));
        assert.doesNotThrow(() =>
            context.handleReceiveResponse({ type: "VOICE_ACTIVITY", data: "ACTIVITY_START" })
        );
        assert.equal(element("hearingUser").hidden, false);
        // Clean up the connection timer started by SETUP COMPLETE.
        context.stopConnectionTimer();
    }
});

test("cameraBtnClick(), stopSendingVideoTrack(), and handleSessionResumptionReconnect() isolate throwing AppState accessors and frozen AppState", async () => {
    // 1. cameraBtnClick(): throwing videoAttempt setter still clears videoOwner, detaches WebRTC, stops webcam, and hides camera UI.
    {
        let detached = 0;
        let stoppedWebcam = 0;
        const { context, element } = loadSession();
        context.AppState.geminiLiveApi.transportMode = "webrtc";
        context.AppState.geminiLiveApi.webRtcManager = {
            detachVideoStream() {
                detached++;
            },
        };
        context.AppState.liveVideoManager = {
            stopWebcam() {
                stoppedWebcam++;
            },
        };
        context.AppState.videoOwner = "camera";
        Object.defineProperty(context.AppState, "videoAttempt", {
            configurable: true,
            get() {
                return 1;
            },
            set() {
                throw new Error("videoAttempt set boom");
            },
        });
        element("cameraBtn").hidden = false;
        element("cameraOffBtn").hidden = true;

        assert.doesNotThrow(() => context.cameraBtnClick());
        assert.equal(context.AppState.videoOwner, null);
        assert.equal(detached, 1);
        assert.equal(stoppedWebcam, 1);
        assert.equal(element("cameraBtn").hidden, true);
        assert.equal(element("cameraOffBtn").hidden, false);
    }

    // 2. cameraBtnClick(): frozen AppState still detaches WebRTC, stops webcam, and flips camera UI off.
    {
        let detached = 0;
        let stoppedWebcam = 0;
        const { context, element } = loadSession();
        context.AppState.geminiLiveApi.transportMode = "webrtc";
        context.AppState.geminiLiveApi.webRtcManager = {
            detachVideoStream() {
                detached++;
            },
        };
        context.AppState.liveVideoManager = {
            stopWebcam() {
                stoppedWebcam++;
            },
        };
        context.AppState.videoOwner = "camera";
        element("cameraBtn").hidden = false;
        element("cameraOffBtn").hidden = true;
        Object.freeze(context.AppState);

        assert.doesNotThrow(() => context.cameraBtnClick());
        assert.equal(detached, 1);
        assert.equal(stoppedWebcam, 1);
        assert.equal(element("cameraBtn").hidden, true);
        assert.equal(element("cameraOffBtn").hidden, false);
    }

    // 3. stopSendingVideoTrack(): throwing videoOwner getter still detaches WebRTC track without bumping videoAttempt.
    {
        let detached = 0;
        const track = { kind: "video", readyState: "ended" };
        const { context } = loadSession();
        context.AppState.geminiLiveApi.webRtcManager = {
            videoTrack: track,
            detachVideoStream() {
                detached++;
            },
        };
        const beforeAttempt = context.AppState.videoAttempt;
        Object.defineProperty(context.AppState, "videoOwner", {
            configurable: true,
            get() {
                throw new Error("videoOwner get boom");
            },
        });

        assert.doesNotThrow(() => context.stopSendingVideoTrack(track, "camera"));
        assert.equal(context.AppState.videoAttempt, beforeAttempt);
        assert.equal(detached, 1);
    }

    // 4. stopSendingVideoTrack(): throwing videoAttempt setter still clears videoOwner and detaches WebRTC track.
    {
        let detached = 0;
        const track = { kind: "video", readyState: "ended" };
        const { context } = loadSession();
        context.AppState.geminiLiveApi.webRtcManager = {
            videoTrack: track,
            detachVideoStream() {
                detached++;
            },
        };
        context.AppState.videoOwner = "screen";
        Object.defineProperty(context.AppState, "videoAttempt", {
            configurable: true,
            get() {
                return 2;
            },
            set() {
                throw new Error("videoAttempt set boom");
            },
        });

        assert.doesNotThrow(() => context.stopSendingVideoTrack(track, "screen"));
        assert.equal(context.AppState.videoOwner, null);
        assert.equal(detached, 1);
    }

    // 5. stopSendingVideoTrack(): frozen AppState still detaches WebRTC track with or without a source argument.
    {
        let detached = 0;
        const track = { kind: "video", readyState: "ended" };
        const { context } = loadSession();
        context.AppState.geminiLiveApi.webRtcManager = {
            videoTrack: track,
            detachVideoStream() {
                detached++;
            },
        };
        context.AppState.videoOwner = "camera";
        Object.freeze(context.AppState);

        assert.doesNotThrow(() => context.stopSendingVideoTrack(track, "camera"));
        assert.doesNotThrow(() => context.stopSendingVideoTrack(track));
        assert.equal(detached, 2);
    }

    // 6. handleSessionResumptionReconnect(): throwing AppState.geminiLiveApi getter resolves quietly without rejecting.
    {
        const { context } = loadSession();
        Object.defineProperty(context.AppState, "geminiLiveApi", {
            configurable: true,
            get() {
                throw new Error("geminiLiveApi get boom");
            },
        });
        await assert.doesNotReject(() => context.handleSessionResumptionReconnect());
    }

    // 7. handleSessionResumptionReconnect(): throwing wsAudioStreamActive setter and liveVideoOutputManager getter
    //    do not abort api.resume().
    {
        const resumed = [];
        const { context } = loadSession();
        context.AppState.geminiLiveApi = {
            transportMode: "websocket",
            latestResumptionHandle: "h-res-1",
            async resume(handle) {
                resumed.push(handle);
            },
            onErrorMessage() {
                throw new Error("should not call onErrorMessage");
            },
        };
        Object.defineProperty(context.AppState, "wsAudioStreamActive", {
            configurable: true,
            get() {
                return true;
            },
            set() {
                throw new Error("wsAudioStreamActive set boom");
            },
        });
        Object.defineProperty(context.AppState, "liveVideoOutputManager", {
            configurable: true,
            get() {
                throw new Error("liveVideoOutputManager get boom");
            },
        });

        await assert.doesNotReject(() => context.handleSessionResumptionReconnect());
        assert.deepEqual(resumed, ["h-res-1"]);
    }

    // 8. handleSessionResumptionReconnect(): frozen AppState still re-initializes MediaSource and calls api.resume().
    {
        let initCalls = 0;
        const resumed = [];
        const { context } = loadSession();
        context.AppState.geminiLiveApi = {
            transportMode: "websocket",
            latestResumptionHandle: "h-frozen",
            async resume(handle) {
                resumed.push(handle);
            },
            onErrorMessage() {
                throw new Error("should not call onErrorMessage");
            },
        };
        context.AppState.liveVideoOutputManager = {
            initMediaSource() {
                initCalls++;
            },
        };
        Object.freeze(context.AppState);

        await assert.doesNotReject(() => context.handleSessionResumptionReconnect());
        assert.equal(initCalls, 1);
        assert.deepEqual(resumed, ["h-frozen"]);
    }
});

test("connectBtnClick() continues connecting when liveAudioOutputManager.resume() or accessors throw", async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
        // 1. Real LiveAudioOutputManager with throwing audioContext setter and frozen instance still lets Connect run.
        for (const mode of ["throwingSetter", "frozen"]) {
            const contexts = [];
            const errors = [];
            let connectCalls = 0;
            const { LiveAudioOutputManager } = loadScript("live-media-manager.js", ["LiveAudioOutputManager"], {
                AudioContext: class {
                    constructor() {
                        this.state = "suspended";
                        this.closeCalls = 0;
                        this.audioWorklet = { addModule: async () => {} };
                        contexts.push(this);
                    }
                    resume() {
                        return Promise.resolve();
                    }
                    close() {
                        this.closeCalls++;
                        this.state = "closed";
                        return Promise.resolve();
                    }
                },
                console: { error: (...a) => errors.push(a.map(String).join(" ")), log() {}, warn() {} },
            });
            const { context, element } = loadApp({
                clearInterval() {},
                getAvatarVideoElement: () => null,
                LiveAudioOutputManager,
                console: { error: (...a) => errors.push(a.map(String).join(" ")), log() {}, warn() {} },
                GeminiLiveAPI: class extends FakeGeminiLiveAPI {
                    constructor(...args) {
                        super(...args);
                        return new Proxy(this, {
                            get: (target, name) => {
                                if (name === "connect") {
                                    return () => {
                                        connectCalls++;
                                    };
                                }
                                return name in target ? target[name] : () => {};
                            },
                        });
                    }
                },
            });
            const dialogs = recordDialogs(context);
            context.AppState.liveVideoOutputManager.initMediaSource = () => {};
            context.AppState.liveVideoOutputManager.resetPlayer = () => {};
            context.AppState.liveVideoOutputManager.getRecordings = () => [];
            context.AppState.liveVideoOutputManager.clearRecordedChunks = () => {};

            const audioOut = context.AppState.liveAudioOutputManager;
            if (mode === "throwingSetter") {
                Object.defineProperty(audioOut, "audioContext", {
                    configurable: true,
                    get() {
                        return null;
                    },
                    set(v) {
                        if (v !== null) throw new Error("audioContext setter boom");
                    },
                });
            } else {
                Object.freeze(audioOut);
            }

            assert.doesNotThrow(() => context.connectBtnClick());
            await new Promise((resolve) => setImmediate(resolve));
            assert.equal(connectCalls, 1, `mode=${mode}: api.connect() still runs`);
            assert.equal(element("connecting").hidden, false, `mode=${mode}: UI stays connecting`);
            assert.equal(dialogs.length, 0, `mode=${mode}: no fatal connect dialog`);
            assert.equal(contexts.length, 1, `mode=${mode}: created context`);
            assert.equal(contexts[0].closeCalls, 1, `mode=${mode}: created context closed cleanly`);
            assert.ok(errors.some((e) => e.includes("Could not start the audio player:")), `mode=${mode}: error logged`);
        }

        // 2. Throwing AppState.liveAudioOutputManager getter and throwing audioOutput.resume getter do not abort Connect.
        for (const mode of ["appStateGetter", "resumeGetter"]) {
            const errors = [];
            let connectCalls = 0;
            const { context, element } = loadApp({
                clearInterval() {},
                getAvatarVideoElement: () => null,
                console: { error: (...a) => errors.push(a.map(String).join(" ")), log() {}, warn() {} },
                GeminiLiveAPI: class extends FakeGeminiLiveAPI {
                    constructor(...args) {
                        super(...args);
                        return new Proxy(this, {
                            get: (target, name) => {
                                if (name === "connect") {
                                    return () => {
                                        connectCalls++;
                                    };
                                }
                                return name in target ? target[name] : () => {};
                            },
                        });
                    }
                },
            });
            const dialogs = recordDialogs(context);
            context.AppState.liveVideoOutputManager.initMediaSource = () => {};
            context.AppState.liveVideoOutputManager.resetPlayer = () => {};
            context.AppState.liveVideoOutputManager.getRecordings = () => [];
            context.AppState.liveVideoOutputManager.clearRecordedChunks = () => {};

            if (mode === "appStateGetter") {
                Object.defineProperty(context.AppState, "liveAudioOutputManager", {
                    configurable: true,
                    get() {
                        throw new Error("audioManager getter boom");
                    },
                });
            } else {
                Object.defineProperty(context.AppState.liveAudioOutputManager, "resume", {
                    configurable: true,
                    get() {
                        throw new Error("resume getter boom");
                    },
                });
            }

            assert.doesNotThrow(() => context.connectBtnClick());
            assert.equal(connectCalls, 1, `mode=${mode}: api.connect() still runs`);
            assert.equal(element("connecting").hidden, false, `mode=${mode}: UI stays connecting`);
            assert.equal(dialogs.length, 0, `mode=${mode}: no fatal connect dialog`);
            assert.ok(
                errors.some((e) => e.includes("Cleanup step failed (liveAudioOutputManager.resume):")),
                `mode=${mode}: cleanup error logged`
            );
        }
        assert.deepEqual(unhandled, []);
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
});

test("startCameraCapture(), startScreenCapture(), and startAudioInput() isolate throwing AppState accessors and frozen AppState", async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
        // 1. startCameraCapture(): started === false with throwing videoOwner setter or frozen AppState
        //    still flips camera UI off and detaches WebRTC video without rejecting or showing an error dialog.
        for (const mode of ["throwingOwnerSetter", "frozenAfterStart"]) {
            let detached = 0;
            const { context, element } = loadSession();
            const dialogs = recordDialogs(context);
            context.showCameraState(true);
            context.AppState.geminiLiveApi.transportMode = "webrtc";
            context.AppState.geminiLiveApi.webRtcManager = {
                closed: false,
                detachVideoStream() {
                    detached++;
                },
            };
            let ownerValue = null;
            if (mode === "throwingOwnerSetter") {
                Object.defineProperty(context.AppState, "videoOwner", {
                    configurable: true,
                    get() {
                        return ownerValue;
                    },
                    set(v) {
                        if (v === null) throw new Error("videoOwner null set boom");
                        ownerValue = v;
                    },
                });
            }
            context.AppState.liveVideoManager = {
                stopWebcam() {},
                async startWebcam() {
                    if (mode === "frozenAfterStart") Object.freeze(context.AppState);
                    return false;
                },
            };

            await assert.doesNotReject(() => context.startCameraCapture());
            assert.equal(element("cameraBtn").hidden, true, `mode=${mode}: camera button hidden`);
            assert.equal(element("cameraOffBtn").hidden, false, `mode=${mode}: camera-off button shown`);
            assert.equal(detached, 1, `mode=${mode}: WebRTC video detached`);
            assert.deepEqual(dialogs, [], `mode=${mode}: no spurious error dialog on started === false`);
        }

        // 2. startCameraCapture(): catch path with throwing videoAttempt getter, throwing videoOwner setter,
        //    or frozen AppState (both during startWebcam and before entry) still stops camera, resets UI,
        //    detaches WebRTC video, and shows an error dialog without unhandled rejections.
        for (const mode of ["throwingAttemptGetter", "throwingOwnerSetter", "frozenOnEntry"]) {
            let stopCalls = 0;
            let detached = 0;
            const { context, element } = loadSession();
            const dialogs = recordDialogs(context);
            context.showCameraState(true);
            context.AppState.geminiLiveApi.transportMode = "webrtc";
            context.AppState.geminiLiveApi.webRtcManager = {
                closed: false,
                detachVideoStream() {
                    detached++;
                },
            };
            let attemptVal = 0;
            let attemptReads = 0;
            context.AppState.liveVideoManager = {
                stopWebcam() {
                    stopCalls++;
                },
                async startWebcam() {
                    throw new Error("camera denied");
                },
            };
            if (mode === "throwingAttemptGetter") {
                Object.defineProperty(context.AppState, "videoAttempt", {
                    configurable: true,
                    get() {
                        attemptReads++;
                        if (attemptReads >= 3) throw new Error("videoAttempt get boom");
                        return attemptVal;
                    },
                    set(v) {
                        attemptVal = v;
                    },
                });
                let ownerVal = null;
                Object.defineProperty(context.AppState, "videoOwner", {
                    configurable: true,
                    get() {
                        return ownerVal;
                    },
                    set(v) {
                        if (v === null) throw new Error("videoOwner null boom");
                        ownerVal = v;
                    },
                });
            } else if (mode === "throwingOwnerSetter") {
                let ownerVal = null;
                Object.defineProperty(context.AppState, "videoOwner", {
                    configurable: true,
                    get() {
                        return ownerVal;
                    },
                    set(v) {
                        if (v === null) throw new Error("videoOwner null boom");
                        ownerVal = v;
                    },
                });
            } else {
                Object.freeze(context.AppState);
            }

            if (mode === "frozenOnEntry") {
                assert.doesNotThrow(() => context.cameraOffBtnClick());
                await new Promise((resolve) => setImmediate(resolve));
            } else {
                await assert.doesNotReject(() => context.startCameraCapture());
            }
            assert.ok(stopCalls >= 1, `mode=${mode}: camera.stopWebcam() ran`);
            assert.equal(element("cameraBtn").hidden, true, `mode=${mode}: camera button hidden`);
            assert.equal(element("cameraOffBtn").hidden, false, `mode=${mode}: camera-off button shown`);
            assert.equal(detached, 1, `mode=${mode}: WebRTC video detached`);
            assert.equal(dialogs.length, 1, `mode=${mode}: error dialog shown`);
            assert.match(dialogs[0], /^Could not start the camera:/);
        }

        // 3. startScreenCapture(): post-pick throwing videoAttempt/videoOwner accessors or frozen AppState,
        //    attachVideoStream() catch with throwing videoAttempt/videoOwner, and throwing liveScreenManager getter
        //    all stop any live screen stream, detach WebRTC video, and show the modal without unhandled rejections.
        for (const mode of [
            "frozenPostPick",
            "throwingOwnerPostPick",
            "attachCatchThrowingAttemptAndOwner",
            "throwingScreenGetter",
        ]) {
            let stopCaptureCalls = 0;
            let detached = 0;
            const { context } = loadSession();
            const dialogs = recordDialogs(context);
            context.AppState.geminiLiveApi.transportMode = "webrtc";
            context.AppState.geminiLiveApi.webRtcManager = {
                closed: false,
                async attachVideoStream() {
                    throw new Error("attach boom");
                },
                detachVideoStream() {
                    detached++;
                },
            };
            context.AppState.liveScreenManager = {
                stream: { id: "screen-stream" },
                async startCapture() {
                    if (mode === "frozenPostPick") Object.freeze(context.AppState);
                    return true;
                },
                stopCapture() {
                    stopCaptureCalls++;
                },
            };
            if (mode === "throwingOwnerPostPick") {
                Object.defineProperty(context.AppState, "videoOwner", {
                    configurable: true,
                    get() {
                        return null;
                    },
                    set() {
                        throw new Error("videoOwner set boom");
                    },
                });
            } else if (mode === "attachCatchThrowingAttemptAndOwner") {
                let attemptVal = 0;
                let attemptReads = 0;
                Object.defineProperty(context.AppState, "videoAttempt", {
                    configurable: true,
                    get() {
                        attemptReads++;
                        if (attemptReads >= 3) throw new Error("videoAttempt catch get boom");
                        return attemptVal;
                    },
                    set(v) {
                        attemptVal = v;
                    },
                });
                let ownerVal = null;
                Object.defineProperty(context.AppState, "videoOwner", {
                    configurable: true,
                    get() {
                        return ownerVal;
                    },
                    set(v) {
                        if (v === null) throw new Error("videoOwner null set boom");
                        ownerVal = v;
                    },
                });
            } else if (mode === "throwingScreenGetter") {
                Object.defineProperty(context.AppState, "liveScreenManager", {
                    configurable: true,
                    get() {
                        throw new Error("liveScreenManager get boom");
                    },
                });
            }

            assert.doesNotThrow(() => context.screenShareBtnClick());
            await new Promise((resolve) => setImmediate(resolve));
            if (mode !== "throwingScreenGetter") {
                assert.equal(stopCaptureCalls, 1, `mode=${mode}: live screen stream stopped`);
                assert.equal(detached, 1, `mode=${mode}: WebRTC video detached`);
            }
            assert.equal(dialogs.length, 1, `mode=${mode}: error dialog shown`);
            assert.match(dialogs[0], /^Could not share the screen:/);
        }

        // 4. startAudioInput(): throwing micAttempt getter in catch and frozen AppState on entry
        //    still end the user turn, stop audio input, reset mic UI, and show the error dialog.
        for (const mode of ["throwingAttemptInCatch", "frozenOnEntry"]) {
            let disconnected = 0;
            let voiceEndCalls = 0;
            const { context, element } = loadSession();
            const dialogs = recordDialogs(context);
            context.showMicState(true);
            context.AppState.userTurnActive = true;
            context.AppState.geminiLiveApi.transportMode = "websocket";
            context.AppState.geminiLiveApi.isSetupComplete = true;
            context.AppState.geminiLiveApi.sendVoiceActivityMessage = (active) => {
                if (!active) voiceEndCalls++;
                return true;
            };
            context.AppState.liveAudioInputManager = {
                async updateAudioInterval() {
                    throw new Error("mic denied");
                },
                disconnectMicrophone() {
                    disconnected++;
                },
            };
            if (mode === "throwingAttemptInCatch") {
                let attemptVal = 0;
                let reads = 0;
                Object.defineProperty(context.AppState, "micAttempt", {
                    configurable: true,
                    get() {
                        reads++;
                        if (reads >= 3) throw new Error("micAttempt catch get boom");
                        return attemptVal;
                    },
                    set(v) {
                        attemptVal = v;
                    },
                });
            } else {
                Object.freeze(context.AppState);
            }

            if (mode === "frozenOnEntry") {
                assert.doesNotThrow(() => context.micOffBtnClick());
                await new Promise((resolve) => setImmediate(resolve));
            } else {
                const started = await context.startAudioInput();
                assert.equal(started, false);
            }
            assert.equal(voiceEndCalls, 1, `mode=${mode}: endUserTurn() ran`);
            assert.equal(disconnected, 1, `mode=${mode}: stopAudioInput() disconnected mic`);
            assert.equal(element("micBtn").hidden, true, `mode=${mode}: mic button hidden`);
            assert.equal(element("micOffBtn").hidden, false, `mode=${mode}: mic-off button shown`);
            assert.equal(dialogs.length, 1, `mode=${mode}: error dialog shown`);
            assert.match(dialogs[0], /^Could not start the microphone:/);
        }

        // 5. startAudioInput(): throwing wsAudioStreamActive setter does not abort a working WebSocket mic start.
        {
            const { context } = loadSession();
            const dialogs = recordDialogs(context);
            context.showMicState(true);
            context.AppState.geminiLiveApi.transportMode = "websocket";
            context.AppState.geminiLiveApi.isSetupComplete = true;
            context.AppState.liveAudioInputManager = {
                processor: { id: "proc" },
                stream: { id: "mic-stream" },
                recordChunk() {},
                async updateAudioInterval() {},
            };
            context.AppState.micLevelMeter = { start() {}, stop() {} };
            Object.defineProperty(context.AppState, "wsAudioStreamActive", {
                configurable: true,
                get() {
                    return false;
                },
                set() {
                    throw new Error("wsAudioStreamActive set boom");
                },
            });

            const started = await context.startAudioInput();
            assert.equal(started, true);
            assert.deepEqual(dialogs, []);
        }

        assert.deepEqual(unhandled, []);
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
});

test("turnBtnClick() and file/avatar upload handlers isolate throwing AppState accessors and frozen AppState", async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
        // 1. turnBtnClick(): throwing userTurnActive / turnStarting getters do not reject and still start the turn.
        for (const key of ["userTurnActive", "turnStarting"]) {
            const sentActivities = [];
            const { context } = loadSession();
            const dialogs = recordDialogs(context);
            context.showMicState(true);
            context.AppState.geminiLiveApi.isSetupComplete = true;
            context.AppState.geminiLiveApi.sendVoiceActivityMessage = (active) => {
                sentActivities.push(active);
                return true;
            };
            Object.defineProperty(context.AppState, key, {
                configurable: true,
                get() {
                    throw new Error(`${key} get boom`);
                },
                set() {},
            });

            await assert.doesNotReject(() => context.turnBtnClick());
            assert.deepEqual(sentActivities, [true], `key=${key}: activity_start sent`);
            assert.deepEqual(dialogs, [], `key=${key}: no spurious error modal`);
        }

        // 2. turnBtnClick(): throwing turnAttempt getter, throwing turnStarting setter, and frozen AppState
        //    on entry show an error modal without unhandled rejections or silently dropping the turn.
        for (const mode of ["throwingAttemptGet", "throwingTurnStartingSet", "frozenAppState"]) {
            let startAudioCalls = 0;
            let voiceActivityCalls = 0;
            const { context, element } = loadSession();
            const dialogs = recordDialogs(context);
            context.showMicState(false);
            context.AppState.geminiLiveApi.isSetupComplete = true;
            context.AppState.geminiLiveApi.sendVoiceActivityMessage = () => {
                voiceActivityCalls++;
                return true;
            };
            context.AppState.liveAudioInputManager = {
                async updateAudioInterval() {
                    startAudioCalls++;
                },
                disconnectMicrophone() {},
            };
            if (mode === "throwingAttemptGet") {
                Object.defineProperty(context.AppState, "turnAttempt", {
                    configurable: true,
                    get() {
                        throw new Error("turnAttempt get boom");
                    },
                    set() {},
                });
            } else if (mode === "throwingTurnStartingSet") {
                Object.defineProperty(context.AppState, "turnStarting", {
                    configurable: true,
                    get() {
                        return false;
                    },
                    set() {
                        throw new Error("turnStarting set boom");
                    },
                });
            } else {
                Object.freeze(context.AppState);
            }

            await assert.doesNotReject(() => context.turnBtnClick());
            assert.equal(startAudioCalls, 0, `mode=${mode}: did not start mic`);
            assert.equal(voiceActivityCalls, 0, `mode=${mode}: did not send activity_start`);
            assert.equal(element("micBtn").hidden, true, `mode=${mode}: mic button stayed off`);
            assert.equal(dialogs.length, 1, `mode=${mode}: error modal shown`);
            assert.match(dialogs[0], /^Could not start speaking:/);
        }

        // 3. turnBtnClick(): throwing turnAttempt getter in try/finally still clears turnStarting, and
        //    throwing turnStarting setter in finally does not reject unhandled.
        for (const mode of ["throwingAttemptInTryAndFinally", "throwingAttemptInFinally", "throwingTurnStartingInFinally"]) {
            let turnStartingVal = false;
            const { context } = loadSession();
            const dialogs = recordDialogs(context);
            context.showMicState(true);
            context.AppState.geminiLiveApi.isSetupComplete = true;
            let attemptVal = 0;
            let attemptReads = 0;
            context.AppState.geminiLiveApi.sendVoiceActivityMessage = () => true;

            if (mode === "throwingAttemptInTryAndFinally") {
                Object.defineProperty(context.AppState, "turnAttempt", {
                    configurable: true,
                    get() {
                        attemptReads++;
                        if (attemptReads >= 2) throw new Error("turnAttempt late get boom");
                        return attemptVal;
                    },
                    set(v) {
                        attemptVal = v;
                    },
                });
            } else if (mode === "throwingAttemptInFinally") {
                // Reads: 1 in nextAttempt, 2 before sendVoiceActivityMessage, 3 after sendVoiceActivityMessage, 4 in finally.
                Object.defineProperty(context.AppState, "turnAttempt", {
                    configurable: true,
                    get() {
                        attemptReads++;
                        if (attemptReads >= 4) throw new Error("turnAttempt finally get boom");
                        return attemptVal;
                    },
                    set(v) {
                        attemptVal = v;
                    },
                });
            } else {
                Object.defineProperty(context.AppState, "turnStarting", {
                    configurable: true,
                    get() {
                        return turnStartingVal;
                    },
                    set(v) {
                        if (v === false) throw new Error("turnStarting clear boom");
                        turnStartingVal = v;
                    },
                });
            }

            await assert.doesNotReject(() => context.turnBtnClick());
            if (mode === "throwingAttemptInTryAndFinally") {
                assert.equal(context.AppState.turnStarting, false, "turnStarting cleared after catch");
                assert.equal(dialogs.length, 1);
                assert.match(dialogs[0], /^Could not start speaking:/);
            } else if (mode === "throwingAttemptInFinally") {
                assert.equal(context.AppState.turnStarting, false, "turnStarting cleared when finally read throws");
                assert.deepEqual(dialogs, []);
            } else {
                assert.deepEqual(dialogs, []);
            }
        }

        // 4. turnBtnClick(): superseded sendVoiceActivityMessage throw suppresses stale modal and preserves newer turnStarting.
        {
            const { context } = loadSession();
            const dialogs = recordDialogs(context);
            context.showMicState(true);
            context.AppState.geminiLiveApi.isSetupComplete = true;
            context.AppState.geminiLiveApi.sendVoiceActivityMessage = () => {
                context.AppState.turnAttempt += 1;
                context.AppState.turnStarting = true;
                throw new Error("superseded send boom");
            };

            await assert.doesNotReject(() => context.turnBtnClick());
            assert.deepEqual(dialogs, []);
            assert.equal(context.AppState.turnStarting, true);
        }

        // 5. handleAvatarFileInputChange(): throwing avatarAttempt getter/setter, frozen AppState, and
        //    throwing avatarAttempt getter in catch all show the error modal without unhandled rejections.
        for (const mode of ["throwingGet", "throwingSet", "frozen", "throwingGetInCatch"]) {
            const { context } = loadApp();
            const dialogs = recordDialogs(context);
            let val = 0;
            let reads = 0;
            if (mode === "throwingGet") {
                Object.defineProperty(context.AppState, "avatarAttempt", {
                    configurable: true,
                    get() {
                        throw new Error("avatarAttempt get boom");
                    },
                    set() {},
                });
            } else if (mode === "throwingSet") {
                Object.defineProperty(context.AppState, "avatarAttempt", {
                    configurable: true,
                    get() {
                        return val;
                    },
                    set() {
                        throw new Error("avatarAttempt set boom");
                    },
                });
            } else if (mode === "frozen") {
                Object.freeze(context.AppState);
            } else {
                Object.defineProperty(context.AppState, "avatarAttempt", {
                    configurable: true,
                    get() {
                        reads++;
                        if (reads >= 2) throw new Error("avatarAttempt catch get boom");
                        return val;
                    },
                    set(v) {
                        val = v;
                    },
                });
            }

            const badAvatar = { name: "face.png", type: "text/plain", size: 10 };
            await assert.doesNotReject(() =>
                context.handleAvatarFileInputChange({ target: { value: "face.png", files: [badAvatar] } })
            );
            assert.equal(dialogs.length, 1, `avatar mode=${mode}: error modal shown`);
            assert.match(dialogs[0], /^Could not use "face\.png" as the avatar:/);
        }

        // 6. useSampleAvatar(): throwing avatarAttempt getter/setter, frozen AppState, and
        //    throwing avatarAttempt getter in catch all show the error modal without unhandled rejections.
        for (const mode of ["throwingGet", "throwingSet", "frozen", "throwingGetInCatch"]) {
            let fetchCalls = 0;
            const { context } = loadApp({
                fetch: async () => {
                    fetchCalls++;
                    return { ok: false, status: 500 };
                },
            });
            const dialogs = recordDialogs(context);
            let val = 0;
            let reads = 0;
            if (mode === "throwingGet") {
                Object.defineProperty(context.AppState, "avatarAttempt", {
                    configurable: true,
                    get() {
                        throw new Error("avatarAttempt get boom");
                    },
                    set() {},
                });
            } else if (mode === "throwingSet") {
                Object.defineProperty(context.AppState, "avatarAttempt", {
                    configurable: true,
                    get() {
                        return val;
                    },
                    set() {
                        throw new Error("avatarAttempt set boom");
                    },
                });
            } else if (mode === "frozen") {
                Object.freeze(context.AppState);
            } else {
                Object.defineProperty(context.AppState, "avatarAttempt", {
                    configurable: true,
                    get() {
                        reads++;
                        if (reads >= 2) throw new Error("avatarAttempt catch get boom");
                        return val;
                    },
                    set(v) {
                        val = v;
                    },
                });
            }

            await assert.doesNotReject(() => context.useSampleAvatar());
            if (mode !== "throwingGetInCatch") {
                assert.equal(fetchCalls, 0, `sample avatar mode=${mode}: fetch skipped when attempt failed`);
            }
            assert.equal(dialogs.length, 1, `sample avatar mode=${mode}: error modal shown`);
            assert.match(dialogs[0], /^Could not load the sample avatar image:/);
            if (mode === "throwingGetInCatch") {
                assert.match(dialogs[0], /HTTP 500/);
            }
        }

        // 7. handleAudioFileInputChange(): throwing voiceAttempt getter/setter, frozen AppState, and
        //    throwing voiceAttempt getter in catch all show the error modal without unhandled rejections.
        for (const mode of ["throwingGet", "throwingSet", "frozen", "throwingGetInCatch"]) {
            const { context } = loadApp();
            const dialogs = recordDialogs(context);
            let val = 0;
            let reads = 0;
            if (mode === "throwingGet") {
                Object.defineProperty(context.AppState, "voiceAttempt", {
                    configurable: true,
                    get() {
                        throw new Error("voiceAttempt get boom");
                    },
                    set() {},
                });
            } else if (mode === "throwingSet") {
                Object.defineProperty(context.AppState, "voiceAttempt", {
                    configurable: true,
                    get() {
                        return val;
                    },
                    set() {
                        throw new Error("voiceAttempt set boom");
                    },
                });
            } else if (mode === "frozen") {
                Object.freeze(context.AppState);
            } else {
                Object.defineProperty(context.AppState, "voiceAttempt", {
                    configurable: true,
                    get() {
                        reads++;
                        if (reads >= 2) throw new Error("voiceAttempt catch get boom");
                        return val;
                    },
                    set(v) {
                        val = v;
                    },
                });
            }

            const badVoice = {
                name: "voice.wav",
                size: 16,
                async arrayBuffer() {
                    throw new Error("read failed");
                },
            };
            await assert.doesNotReject(() =>
                context.handleAudioFileInputChange({ target: { value: "voice.wav", files: [badVoice] } })
            );
            assert.equal(dialogs.length, 1, `audio mode=${mode}: error modal shown`);
            assert.match(dialogs[0], /^Could not use "voice\.wav" as a voice sample:/);
        }

        // 8. handleFcFileInputChange(): throwing fcAttempt getter/setter, frozen AppState, and
        //    throwing fcAttempt getter in catch all show the error modal without unhandled rejections.
        for (const mode of ["throwingGet", "throwingSet", "frozen", "throwingGetInCatch"]) {
            const { context } = loadApp();
            const dialogs = recordDialogs(context);
            let val = 0;
            let reads = 0;
            if (mode === "throwingGet") {
                Object.defineProperty(context.AppState, "fcAttempt", {
                    configurable: true,
                    get() {
                        throw new Error("fcAttempt get boom");
                    },
                    set() {},
                });
            } else if (mode === "throwingSet") {
                Object.defineProperty(context.AppState, "fcAttempt", {
                    configurable: true,
                    get() {
                        return val;
                    },
                    set() {
                        throw new Error("fcAttempt set boom");
                    },
                });
            } else if (mode === "frozen") {
                Object.freeze(context.AppState);
            } else {
                Object.defineProperty(context.AppState, "fcAttempt", {
                    configurable: true,
                    get() {
                        reads++;
                        if (reads >= 2) throw new Error("fcAttempt catch get boom");
                        return val;
                    },
                    set(v) {
                        val = v;
                    },
                });
            }

            const badFc = {
                name: "tools.json",
                size: 10,
                async text() {
                    return "{bad json";
                },
            };
            await assert.doesNotReject(() =>
                context.handleFcFileInputChange({ target: { value: "tools.json", files: [badFc] } })
            );
            assert.equal(dialogs.length, 1, `fc mode=${mode}: error modal shown`);
            assert.match(dialogs[0], /^Could not use "tools\.json":/);
        }

        assert.deepEqual(unhandled, []);
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
});

test("simulateFunctionResponse(), handleFunctionCallRequest(), and refreshDeviceLists() isolate throwing AppState getters and frozen AppState", async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
        // 1. simulateFunctionResponse(): throwing AppState.geminiLiveApi getter on entry returns null cleanly.
        {
            const { context } = loadFunctionCalls();
            Object.defineProperty(context.AppState, "geminiLiveApi", {
                configurable: true,
                get() {
                    throw new Error("geminiLiveApi entry boom");
                },
            });
            const call = { controller: new context.AbortController(), cancelled: false };
            const res = await context.simulateFunctionResponse({ id: "c1", name: "lookup", args: {} }, "s1", {}, call);
            assert.equal(res, null);
        }

        // 2. simulateFunctionResponse(): throwing AppState.geminiLiveApi getter inside catch still clears timer
        //    and returns { error } to unblock BLOCKING tools; throwing funcCall.name getter also returns { error }.
        {
            const { context, api, chat, timers } = loadFunctionCalls();
            api.sendPostRequest = async () => {
                throw new Error("sim boom");
            };
            let apiReads = 0;
            Object.defineProperty(context.AppState, "geminiLiveApi", {
                configurable: true,
                get() {
                    apiReads++;
                    if (apiReads >= 2) throw new Error("geminiLiveApi catch boom");
                    return api;
                },
            });
            const call = { controller: new context.AbortController(), cancelled: false };
            const res = await context.simulateFunctionResponse(
                { id: "c2", name: "lookup", args: {} },
                api.sessionId,
                api.webSocket,
                call
            );
            assert.deepEqual(JSON.parse(JSON.stringify(res)), { error: "sim boom" });
            assert.equal(chat.length, 0);
            assert.equal(timers.length, 1);
            assert.equal(timers[0].cleared, true);

            const { context: ctxName, api: apiName } = loadFunctionCalls();
            apiName.sendPostRequest = async () => ({ ok: true });
            const badFuncCall = {
                id: "c2b",
                get name() {
                    throw new Error("name getter boom");
                },
                args: {},
            };
            const resName = await ctxName.simulateFunctionResponse(
                badFuncCall,
                apiName.sessionId,
                apiName.webSocket,
                { controller: new ctxName.AbortController(), cancelled: false }
            );
            assert.deepEqual(JSON.parse(JSON.stringify(resName)), { error: "name getter boom" });
        }

        // 3. handleFunctionCallRequest(): throwing AppState.geminiLiveApi getter on entry resolves cleanly.
        {
            const { context, posts } = loadFunctionCalls();
            Object.defineProperty(context.AppState, "geminiLiveApi", {
                configurable: true,
                get() {
                    throw new Error("geminiLiveApi handle entry boom");
                },
            });
            await assert.doesNotReject(() =>
                context.handleFunctionCallRequest([{ id: "c3", name: "lookup", args: {} }])
            );
            assert.equal(posts.length, 0);
        }

        // 4. handleFunctionCallRequest(): throwing AppState.geminiLiveApi getter mid-loop before call 2
        //    (a) persisting into post-finally drops cleanly without rejecting;
        //    (b) one-shot throw breaks loop cleanly and delivers call 1's completed response.
        for (const oneShot of [false, true]) {
            const { context, element, api, posts, chat } = loadFunctionCalls();
            element("disconnected").hidden = true;
            let apiReads = 0;
            // Read 1: handle entry; Read 2: loop check for call 1; Read 3: simulateFunctionResponse entry for call 1;
            // Read 4: loop check for call 2 (throws); Read 5: post-finally check.
            Object.defineProperty(context.AppState, "geminiLiveApi", {
                configurable: true,
                get() {
                    apiReads++;
                    if (apiReads === 4 || (!oneShot && apiReads >= 4)) {
                        throw new Error("geminiLiveApi loop boom");
                    }
                    return api;
                },
            });
            const done = context.handleFunctionCallRequest([
                { id: "c4a", name: "first", args: {} },
                { id: "c4b", name: "second", args: {} },
            ]);
            assert.equal(posts.length, 1);
            posts[0].resolve({ ok: 1 });
            await assert.doesNotReject(() => done);
            assert.equal(posts.length, 1);
            if (oneShot) {
                assert.equal(api.sent.length, 1);
                assert.deepEqual(JSON.parse(JSON.stringify(api.sent[0])), {
                    toolResponse: {
                        functionResponses: [{ id: "c4a", name: "first", response: { result: { ok: 1 } } }],
                    },
                });
            } else {
                assert.equal(api.sent.length, 0);
                assert.ok(chat.some((line) => line.includes("connection was replaced while function calls were running")));
            }
        }

        // 5. handleFunctionCallRequest(): throwing AppState.geminiLiveApi getter post-finally resolves cleanly.
        {
            const { context, element, api, posts, chat } = loadFunctionCalls();
            element("disconnected").hidden = true;
            let apiReads = 0;
            // Read 1: entry; Read 2: loop check; Read 3: simulateFunctionResponse entry; Read 4: post-finally.
            Object.defineProperty(context.AppState, "geminiLiveApi", {
                configurable: true,
                get() {
                    apiReads++;
                    if (apiReads >= 4) throw new Error("geminiLiveApi post-finally boom");
                    return api;
                },
            });
            const done = context.handleFunctionCallRequest([{ id: "c5", name: "lookup", args: {} }]);
            assert.equal(posts.length, 1);
            posts[0].resolve({ ok: 5 });
            await assert.doesNotReject(() => done);
            assert.equal(api.sent.length, 0);
            assert.ok(chat.some((line) => line.includes("connection was replaced while function calls were running")));
        }

        // 6. handleFunctionCallRequest(): throwing AppState.geminiLiveApi only inside simulateFunctionResponse catch
        //    still returns { error } and delivers toolResponse to unblock BLOCKING tools.
        {
            const { context, api, posts } = loadFunctionCalls();
            let apiReads = 0;
            // Read 1: entry; Read 2: loop check; Read 3: simulateFunctionResponse entry;
            // Read 4: simulateFunctionResponse catch (throws); Read 5: post-finally (returns api).
            Object.defineProperty(context.AppState, "geminiLiveApi", {
                configurable: true,
                get() {
                    apiReads++;
                    if (apiReads === 4) throw new Error("geminiLiveApi sim catch boom");
                    return api;
                },
            });
            const done = context.handleFunctionCallRequest([{ id: "c6", name: "blockingFn", args: {} }]);
            assert.equal(posts.length, 1);
            posts[0].reject(new Error("sim down"));
            await assert.doesNotReject(() => done);
            assert.equal(api.sent.length, 1);
            assert.deepEqual(JSON.parse(JSON.stringify(api.sent[0])), {
                toolResponse: {
                    functionResponses: [{ id: "c6", name: "blockingFn", response: { error: "sim down" } }],
                },
            });
        }

        // 7. refreshDeviceLists(): frozen AppState, throwing deviceListAttempt getter/setter on entry,
        //    and throwing deviceListAttempt getter after enumeration all still populate #cameraSource and #audioSource.
        const trackSelect = (element, id) => {
            const select = element(id);
            select.children = [];
            select.replaceChildren = () => {
                select.children = [];
            };
            select.appendChild = (option) => select.children.push(option.value);
            return () => select.children;
        };
        for (const mode of ["frozen", "throwingGet", "throwingSet", "throwingPostGet"]) {
            const { context, element } = loadApp({
                navigator: {
                    mediaDevices: {
                        enumerateDevices: async () => [
                            { kind: "videoinput", deviceId: "cam-1", label: "Desk Cam" },
                            { kind: "audioinput", deviceId: "mic-1", label: "Desk Mic" },
                        ],
                    },
                },
                requestAnimationFrame: (cb) => {
                    cb();
                    return 1;
                },
            });
            const camValues = trackSelect(element, "cameraSource");
            const micValues = trackSelect(element, "audioSource");
            let attemptVal = 0;
            let reads = 0;
            if (mode === "frozen") {
                Object.freeze(context.AppState);
            } else if (mode === "throwingGet") {
                Object.defineProperty(context.AppState, "deviceListAttempt", {
                    configurable: true,
                    get() {
                        throw new Error("deviceListAttempt get boom");
                    },
                    set() {},
                });
            } else if (mode === "throwingSet") {
                Object.defineProperty(context.AppState, "deviceListAttempt", {
                    configurable: true,
                    get() {
                        return attemptVal;
                    },
                    set() {
                        throw new Error("deviceListAttempt set boom");
                    },
                });
            } else {
                Object.defineProperty(context.AppState, "deviceListAttempt", {
                    configurable: true,
                    get() {
                        reads++;
                        if (reads >= 2) throw new Error("deviceListAttempt post get boom");
                        return attemptVal;
                    },
                    set(v) {
                        attemptVal = v;
                    },
                });
            }

            await assert.doesNotReject(() => context.refreshDeviceLists());
            assert.deepEqual(camValues(), ["cam-1"], `refreshDeviceLists mode=${mode}: cameras populated`);
            assert.deepEqual(micValues(), ["mic-1"], `refreshDeviceLists mode=${mode}: mics populated`);
        }

        // 8. Overlapping normal refreshDeviceLists() calls still let the newer list win.
        {
            const firstEnum = Promise.withResolvers();
            const secondEnum = Promise.withResolvers();
            let callIndex = 0;
            const { context, element } = loadApp({
                navigator: {
                    mediaDevices: {
                        enumerateDevices: () => (callIndex++ < 2 ? firstEnum.promise : secondEnum.promise),
                    },
                },
                requestAnimationFrame: (cb) => {
                    cb();
                    return 1;
                },
            });
            const camValues = trackSelect(element, "cameraSource");
            const micValues = trackSelect(element, "audioSource");
            const p1 = context.refreshDeviceLists();
            const p2 = context.refreshDeviceLists();
            secondEnum.resolve([
                { kind: "videoinput", deviceId: "cam-new", label: "New Cam" },
                { kind: "audioinput", deviceId: "mic-new", label: "New Mic" },
            ]);
            await p2;
            firstEnum.resolve([
                { kind: "videoinput", deviceId: "cam-old", label: "Old Cam" },
                { kind: "audioinput", deviceId: "mic-old", label: "Old Mic" },
            ]);
            await p1;
            assert.deepEqual(camValues(), ["cam-new"]);
            assert.deepEqual(micValues(), ["mic-new"]);
        }

        assert.deepEqual(unhandled, []);
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
});

test("notePageActivity(), newUserMessage(), newCameraSelected(), and newMicSelected() isolate throwing AppState and property/method accessors", async () => {
    // 1. notePageActivity(): throwing AppState.geminiLiveApi, throwing noteActivity getter,
    //    and throwing noteActivity() call are isolated inside pointerdown/keydown/wheel listeners.
    {
        const docListeners = {};
        const { context } = loadApp({
            document: {
                addEventListener(type, fn) {
                    (docListeners[type] ||= []).push(fn);
                },
            },
        });
        const { AppState } = context;
        const api = AppState.geminiLiveApi;
        assert.equal(docListeners.pointerdown?.length, 1);
        assert.equal(docListeners.keydown?.length, 1);
        assert.equal(docListeners.wheel?.length, 1);

        // 1a. Throwing AppState.geminiLiveApi getter.
        Object.defineProperty(AppState, "geminiLiveApi", {
            configurable: true,
            get() {
                throw new Error("notePageActivity api boom");
            },
        });
        for (const type of ["pointerdown", "keydown", "wheel"]) {
            assert.doesNotThrow(() => docListeners[type][0]());
        }

        // 1b. Throwing currentApi.noteActivity getter.
        const throwingGetterApi = {};
        Object.defineProperty(throwingGetterApi, "noteActivity", {
            configurable: true,
            get() {
                throw new Error("noteActivity getter boom");
            },
        });
        Object.defineProperty(AppState, "geminiLiveApi", {
            configurable: true,
            writable: true,
            value: throwingGetterApi,
        });
        for (const type of ["pointerdown", "keydown", "wheel"]) {
            assert.doesNotThrow(() => docListeners[type][0]());
        }

        // 1c. Throwing currentApi.noteActivity() invocation.
        let noteCalls = 0;
        const throwingFnApi = {
            noteActivity() {
                noteCalls++;
                throw new Error("noteActivity call boom");
            },
        };
        AppState.geminiLiveApi = throwingFnApi;
        assert.doesNotThrow(() => docListeners.pointerdown[0]());
        assert.equal(noteCalls, 1);

        // 1d. Normal noteActivity() still runs with receiver bound to currentApi.
        let goodReceiver = null;
        api.noteActivity = function () {
            goodReceiver = this;
        };
        AppState.geminiLiveApi = api;
        assert.doesNotThrow(() => docListeners.keydown[0]());
        assert.equal(goodReceiver, api);
    }

    // 2. newUserMessage(): throwing AppState.geminiLiveApi getter shows not-ready modal and preserves text.
    {
        const { context, element } = loadApp();
        const { AppState } = context;
        element("disconnected").hidden = false;
        element("text-message").value = "hello world";
        Object.defineProperty(AppState, "geminiLiveApi", {
            configurable: true,
            get() {
                throw new Error("newUserMessage api boom");
            },
        });
        assert.doesNotThrow(() => context.newUserMessage());
        assert.equal(element("text-message").value, "hello world");
        assert.equal(element("dialogMessage").textContent, "Connect before sending a message.");

        // When connected (disconnected hidden), reports still-connecting dialog instead.
        element("disconnected").hidden = true;
        assert.doesNotThrow(() => context.newUserMessage());
        assert.equal(
            element("dialogMessage").textContent,
            "The session is still connecting. Try sending a message again once it's connected."
        );
    }

    // 3. newCameraSelected(): throwing AppState.liveVideoManager getter or throwing/frozen deviceId setter
    //    does not throw and still starts camera capture when camera is on.
    {
        // 3a. Throwing AppState.liveVideoManager getter (camera off -> no throw, camera on -> starts capture & shows modal).
        const { context, element } = loadApp();
        const { AppState } = context;
        element("cameraSource").value = "cam-2";
        element("cameraBtn").hidden = true;
        Object.defineProperty(AppState, "liveVideoManager", {
            configurable: true,
            get() {
                throw new Error("liveVideoManager boom");
            },
        });
        assert.doesNotThrow(() => context.newCameraSelected());
        assert.equal(element("dialogMessage").textContent || "", "");

        element("cameraBtn").hidden = false;
        assert.doesNotThrow(() => context.newCameraSelected());
        await new Promise((r) => setTimeout(r, 0));
        assert.match(element("dialogMessage").textContent, /Could not start the camera: liveVideoManager boom/);

        // 3b. Throwing deviceId setter on liveVideoManager: camera off -> silent; camera on -> reaches
        //     startCameraCapture() (cleaning up and showing error modal) instead of throwing synchronously.
        const { context: ctx2, element: el2 } = loadApp();
        const state2 = ctx2.AppState;
        el2("cameraSource").value = "cam-9";
        el2("cameraBtn").hidden = true;
        let stopWebcamCalls = 0;
        const badVideoManager = {
            set deviceId(_v) {
                throw new Error("camera deviceId set boom");
            },
            async startWebcam() {
                return false;
            },
            stopWebcam() {
                stopWebcamCalls++;
            },
        };
        state2.liveVideoManager = badVideoManager;
        assert.doesNotThrow(() => ctx2.newCameraSelected());
        assert.equal(stopWebcamCalls, 0);
        assert.equal(el2("dialogMessage").textContent || "", "");

        el2("cameraBtn").hidden = false;
        assert.doesNotThrow(() => ctx2.newCameraSelected());
        await new Promise((r) => setTimeout(r, 0));
        assert.equal(stopWebcamCalls >= 1, true);
        assert.match(el2("dialogMessage").textContent, /Could not start the camera: camera deviceId set boom/);

        // 3c. Frozen liveVideoManager (unwritable deviceId) does not throw and still starts camera capture.
        const { context: ctx3, element: el3 } = loadApp();
        const state3 = ctx3.AppState;
        el3("cameraSource").value = "cam-frozen";
        el3("cameraBtn").hidden = false;
        let frozenStarts = 0;
        state3.liveVideoManager = Object.freeze({
            deviceId: "cam-old",
            async startWebcam() {
                frozenStarts++;
                return false;
            },
            stopWebcam() {},
        });
        assert.doesNotThrow(() => ctx3.newCameraSelected());
        await new Promise((r) => setTimeout(r, 0));
        assert.equal(frozenStarts, 1);
    }

    // 4. newMicSelected(): throwing AppState.liveAudioInputManager getter or throwing deviceId setter
    //    does not throw and still cancels pending turn start and starts audio input when mic is on.
    {
        // 4a. Throwing AppState.liveAudioInputManager getter with mic on still cancels turn start and runs startAudioInput().
        const { context, element } = loadApp();
        const { AppState } = context;
        element("audioSource").value = "mic-2";
        element("micBtn").hidden = false;
        AppState.turnStarting = true;
        const beforeTurnAttempt = AppState.turnAttempt;
        let webRtcMicDevice = null;
        AppState.geminiLiveApi = {
            transportMode: "webrtc",
            webRtcManager: {
                async startMicrophone(devId) {
                    webRtcMicDevice = devId;
                },
                stopMicrophone() {},
            },
        };
        Object.defineProperty(AppState, "liveAudioInputManager", {
            configurable: true,
            get() {
                throw new Error("liveAudioInputManager boom");
            },
        });
        assert.doesNotThrow(() => context.newMicSelected());
        await new Promise((r) => setTimeout(r, 0));
        assert.equal(AppState.turnAttempt, beforeTurnAttempt + 1);
        assert.equal(AppState.turnStarting, false);
        assert.equal(webRtcMicDevice, "mic-2");

        // 4b. Throwing deviceId setter on liveAudioInputManager still cancels turn start and runs startAudioInput().
        const { context: ctx2, element: el2 } = loadApp();
        const state2 = ctx2.AppState;
        el2("audioSource").value = "mic-7";
        el2("micBtn").hidden = false;
        state2.turnStarting = true;
        const beforeTurnAttempt2 = state2.turnAttempt;
        let webRtcMicDevice2 = null;
        state2.geminiLiveApi = {
            transportMode: "webrtc",
            webRtcManager: {
                async startMicrophone(devId) {
                    webRtcMicDevice2 = devId;
                },
                stopMicrophone() {},
            },
        };
        state2.liveAudioInputManager = {
            set deviceId(_v) {
                throw new Error("mic deviceId set boom");
            },
        };
        assert.doesNotThrow(() => ctx2.newMicSelected());
        await new Promise((r) => setTimeout(r, 0));
        assert.equal(state2.turnAttempt, beforeTurnAttempt2 + 1);
        assert.equal(state2.turnStarting, false);
        assert.equal(webRtcMicDevice2, "mic-7");

        // 4c. Throwing deviceId setter on WebSocket liveAudioInputManager (mic off -> silent; mic on -> cancels turn
        //     and reaches startAudioInput error modal instead of uncaught throw).
        const { context: ctx3, element: el3 } = loadApp();
        const state3 = ctx3.AppState;
        el3("audioSource").value = "mic-ws";
        el3("micBtn").hidden = true;
        state3.geminiLiveApi = { transportMode: "websocket" };
        state3.liveAudioInputManager = {
            set deviceId(_v) {
                throw new Error("ws mic deviceId boom");
            },
            async updateAudioInterval() {},
            disconnectMicrophone() {},
        };
        assert.doesNotThrow(() => ctx3.newMicSelected());
        assert.equal(el3("dialogMessage").textContent || "", "");

        el3("micBtn").hidden = false;
        state3.turnStarting = true;
        const beforeTurnAttempt3 = state3.turnAttempt;
        assert.doesNotThrow(() => ctx3.newMicSelected());
        await new Promise((r) => setTimeout(r, 0));
        assert.equal(state3.turnAttempt >= beforeTurnAttempt3 + 1, true);
        assert.equal(state3.turnStarting, false);
        assert.match(el3("dialogMessage").textContent, /ws mic deviceId boom/);
    }
});

test("handleRecordClick(), useStockAvatar(), removeFunctionDeclarations(), and addBrandedVoice() isolate throwing AppState accessors and frozen AppState", async () => {
    // 1a. handleRecordClick(): throwing AppState.isRecording getter resolves cleanly instead of rejecting unhandled.
    {
        const devices = fakeRecordingDevices();
        const { context, element } = loadApp(devices.globals);
        context.openModal();
        element("newVoiceName").value = "IsRecThrowVoice";
        Object.defineProperty(context.AppState, "isRecording", {
            configurable: true,
            get() {
                throw new Error("isRecording get boom");
            },
            set() {},
        });
        const click = context.handleRecordClick();
        assert.equal(devices.prompts.length, 1);
        devices.prompts[0].grant();
        await assert.doesNotReject(() => click);
        assert.equal(devices.recorders.length, 1);
        assert.equal(devices.recorders[0].state, "recording");
    }

    // 1b. handleRecordClick(): throwing AppState.recordingStartTime getter while recording shows 10 s modal cleanly.
    {
        const devices = fakeRecordingDevices();
        const { context, element } = loadApp(devices.globals);
        context.AppState.isRecording = true;
        Object.defineProperty(context.AppState, "recordingStartTime", {
            configurable: true,
            get() {
                throw new Error("recordingStartTime get boom");
            },
        });
        await assert.doesNotReject(() => context.handleRecordClick());
        assert.match(element("dialogMessage").textContent, /at least 10 seconds/i);
    }

    // 1c. handleRecordClick(): throwing AppState.recordingAttempt getter/setter shows error modal without calling getUserMedia.
    for (const mode of ["get", "set"]) {
        const devices = fakeRecordingDevices();
        const { context, element } = loadApp(devices.globals);
        context.openModal();
        element("newVoiceName").value = `Attempt_${mode}`;
        let attemptVal = 2;
        Object.defineProperty(context.AppState, "recordingAttempt", {
            configurable: true,
            get() {
                if (mode === "get") throw new Error("recordingAttempt get boom");
                return attemptVal;
            },
            set(v) {
                if (mode === "set") throw new Error("recordingAttempt set boom");
                attemptVal = v;
            },
        });
        await assert.doesNotReject(() => context.handleRecordClick());
        assert.equal(devices.prompts.length, 0);
        assert.match(
            element("dialogMessage").textContent,
            mode === "get" ? /recordingAttempt get boom/ : /recordingAttempt set boom/
        );
    }

    // 1d. handleRecordClick(): frozen AppState (with non-zero recordingAttempt) fails strict nextAttempt() and shows modal.
    {
        const devices = fakeRecordingDevices();
        const { context, element } = loadApp(devices.globals);
        context.openModal();
        element("newVoiceName").value = "FrozenStateVoice";
        context.AppState.recordingAttempt = 3;
        Object.freeze(context.AppState);
        await assert.doesNotReject(() => context.handleRecordClick());
        assert.equal(devices.prompts.length, 0);
        assert.match(element("dialogMessage").textContent, /^Could not start recording:/);
    }

    // 1e. handleRecordClick(): throwing recordingAttempt getter right after getUserMedia stops stream AND shows modal.
    {
        const devices = fakeRecordingDevices();
        const { context, element } = loadApp(devices.globals);
        context.openModal();
        element("newVoiceName").value = "MidThrowVoice";
        const click = context.handleRecordClick();
        Object.defineProperty(context.AppState, "recordingAttempt", {
            configurable: true,
            get() {
                throw new Error("mid recordingAttempt boom");
            },
            set() {
                throw new Error("mid recordingAttempt set boom");
            },
        });
        devices.prompts[0].grant();
        await assert.doesNotReject(() => click);
        assert.equal(devices.prompts[0].track.stopped, true);
        assert.equal(context.AppState.isRecording, false);
        assert.match(element("dialogMessage").textContent, /mid recordingAttempt boom/);
    }

    // 2. useStockAvatar(): throwing avatarAttempt or customAvatar accessors and frozen AppState still reset UI.
    {
        // 2a. Throwing avatarAttempt getter/setter still clears customAvatar and resets DOM.
        const { context, element } = loadApp();
        context.AppState.customAvatar = { image: "QUJD", mimeType: "image/png" };
        element("avatarName").textContent = "Avatar: custom.png";
        element("avatarStockLink").hidden = false;
        Object.defineProperty(context.AppState, "avatarAttempt", {
            configurable: true,
            get() {
                throw new Error("avatarAttempt get boom");
            },
            set() {
                throw new Error("avatarAttempt set boom");
            },
        });
        assert.doesNotThrow(() => context.useStockAvatar());
        assert.deepEqual(JSON.parse(JSON.stringify(context.AppState.customAvatar)), {
            image: "",
            mimeType: "image/png",
        });
        assert.equal(element("avatarName").textContent, "Avatar: Piper (stock)");
        assert.equal(element("avatarStockLink").hidden, true);

        // 2b. Throwing customAvatar setter still bumps avatarAttempt and resets DOM.
        const { context: ctx2, element: el2 } = loadApp();
        const beforeAttempt = ctx2.AppState.avatarAttempt;
        el2("avatarName").textContent = "Avatar: custom2.png";
        el2("avatarStockLink").hidden = false;
        Object.defineProperty(ctx2.AppState, "customAvatar", {
            configurable: true,
            get() {
                return { image: "QUJD", mimeType: "image/png" };
            },
            set() {
                throw new Error("customAvatar set boom");
            },
        });
        assert.doesNotThrow(() => ctx2.useStockAvatar());
        assert.equal(ctx2.AppState.avatarAttempt, beforeAttempt + 1);
        assert.equal(el2("avatarName").textContent, "Avatar: Piper (stock)");
        assert.equal(el2("avatarStockLink").hidden, true);

        // 2c. Frozen AppState still resets DOM without throwing.
        const { context: ctx3, element: el3 } = loadApp();
        el3("avatarName").textContent = "Avatar: frozen.png";
        el3("avatarStockLink").hidden = false;
        Object.freeze(ctx3.AppState);
        assert.doesNotThrow(() => ctx3.useStockAvatar());
        assert.equal(el3("avatarName").textContent, "Avatar: Piper (stock)");
        assert.equal(el3("avatarStockLink").hidden, true);
    }

    // 3. removeFunctionDeclarations(): throwing fcAttempt or functionCallDefinition accessors and frozen AppState still reset UI.
    {
        // 3a. Throwing fcAttempt getter/setter still clears functionCallDefinition and resets DOM.
        const { context, element } = loadApp();
        context.AppState.functionCallDefinition = [{ name: "get_weather" }];
        element("fcFileName").textContent = "File: tools.json (get_weather)";
        element("fcRemove").hidden = false;
        Object.defineProperty(context.AppState, "fcAttempt", {
            configurable: true,
            get() {
                throw new Error("fcAttempt get boom");
            },
            set() {
                throw new Error("fcAttempt set boom");
            },
        });
        assert.doesNotThrow(() => context.removeFunctionDeclarations());
        assert.equal(context.AppState.functionCallDefinition, null);
        assert.equal(element("fcFileName").textContent, "");
        assert.equal(element("fcRemove").hidden, true);

        // 3b. Throwing functionCallDefinition setter still bumps fcAttempt and resets DOM.
        const { context: ctx2, element: el2 } = loadApp();
        const beforeAttempt = ctx2.AppState.fcAttempt;
        el2("fcFileName").textContent = "File: tools2.json (fn)";
        el2("fcRemove").hidden = false;
        Object.defineProperty(ctx2.AppState, "functionCallDefinition", {
            configurable: true,
            get() {
                return [{ name: "fn" }];
            },
            set() {
                throw new Error("functionCallDefinition set boom");
            },
        });
        assert.doesNotThrow(() => ctx2.removeFunctionDeclarations());
        assert.equal(ctx2.AppState.fcAttempt, beforeAttempt + 1);
        assert.equal(el2("fcFileName").textContent, "");
        assert.equal(el2("fcRemove").hidden, true);

        // 3c. Frozen AppState still resets DOM without throwing.
        const { context: ctx3, element: el3 } = loadApp();
        el3("fcFileName").textContent = "File: frozen.json (fn)";
        el3("fcRemove").hidden = false;
        Object.freeze(ctx3.AppState);
        assert.doesNotThrow(() => ctx3.removeFunctionDeclarations());
        assert.equal(el3("fcFileName").textContent, "");
        assert.equal(el3("fcRemove").hidden, true);
    }

    // 4. addBrandedVoice(): throwing AppState.voiceAttempt getter/setter still registers and selects the voice.
    for (const mode of ["get", "set"]) {
        const { context, element } = loadApp();
        let voiceAttemptVal = 1;
        Object.defineProperty(context.AppState, "voiceAttempt", {
            configurable: true,
            get() {
                if (mode === "get") throw new Error("voiceAttempt get boom");
                return voiceAttemptVal;
            },
            set(v) {
                if (mode === "set") throw new Error("voiceAttempt set boom");
                voiceAttemptVal = v;
            },
        });
        let ok = false;
        assert.doesNotThrow(() => {
            ok = context.addBrandedVoice(`Voice_${mode}`, "QUJD");
        });
        assert.equal(ok, true);
        const dropdown = element("voice-dropdown");
        assert.equal(dropdown.value, "custom-1");
        assert.equal(context.AppState.customVoiceBase64, "QUJD");
    }
});

test("#voice-dropdown/#transportMode change listeners, selectBrandedVoice(), and syncTransportForEnvironment() isolate throwing AppState accessors", () => {
    // 1. #voice-dropdown change listener: throwing voiceAttempt getter or setter still runs selectBrandedVoice().
    for (const mode of ["get", "set"]) {
        const errors = [];
        const { context, element } = loadApp({
            console: { error: (...args) => errors.push(args.join(" ")), warn() {}, log() {} },
        });
        context.initDOMEventListeners();
        const dropdown = element("voice-dropdown");
        context.BrandedVoices.set("custom-1", "QUJD");
        dropdown.value = "custom-1";
        let attemptVal = 2;
        Object.defineProperty(context.AppState, "voiceAttempt", {
            configurable: true,
            get() {
                if (mode === "get") throw new Error("voiceAttempt get boom");
                return attemptVal;
            },
            set(v) {
                if (mode === "set") throw new Error("voiceAttempt set boom");
                attemptVal = v;
            },
        });
        assert.doesNotThrow(() => dropdown.listeners.change[0]());
        assert.equal(context.AppState.customVoiceBase64, "QUJD");
        assert.ok(errors.some((line) => line.includes("bump voiceAttempt")));
    }

    // 2. selectBrandedVoice(): throwing customVoiceBase64 setter does not escape selectBrandedVoice(),
    //    #voice-dropdown change listener, or addBrandedVoice().
    {
        const errors = [];
        const { context, element } = loadApp({
            console: { error: (...args) => errors.push(args.join(" ")), warn() {}, log() {} },
        });
        context.initDOMEventListeners();
        const dropdown = element("voice-dropdown");
        context.BrandedVoices.set("custom-1", "QUJD");
        dropdown.value = "custom-1";
        Object.defineProperty(context.AppState, "customVoiceBase64", {
            configurable: true,
            get() {
                return "";
            },
            set() {
                throw new Error("customVoiceBase64 set boom");
            },
        });
        assert.doesNotThrow(() => context.selectBrandedVoice());

        const beforeAttempt = context.AppState.voiceAttempt;
        assert.doesNotThrow(() => dropdown.listeners.change[0]());
        assert.equal(context.AppState.voiceAttempt, beforeAttempt + 1);

        let added = false;
        assert.doesNotThrow(() => {
            added = context.addBrandedVoice("HostileVoice", "RVFG");
        });
        assert.equal(added, true);
        assert.equal(dropdown.value, "custom-2");
        assert.equal(context.BrandedVoices.get("custom-2"), "RVFG");
        assert.ok(errors.some((line) => line.includes("set customVoiceBase64")));
    }

    // 3. #transportMode change listener: throwing preferredTransport setter does not escape the DOM listener.
    {
        const errors = [];
        const { context, element } = loadApp({
            console: { error: (...args) => errors.push(args.join(" ")), warn() {}, log() {} },
        });
        context.initDOMEventListeners();
        const transport = element("transportMode");
        transport.value = "websocket";
        Object.defineProperty(context.AppState, "preferredTransport", {
            configurable: true,
            get() {
                return null;
            },
            set() {
                throw new Error("preferredTransport set boom");
            },
        });
        assert.doesNotThrow(() => transport.listeners.change[0]());
        assert.ok(errors.some((line) => line.includes("set preferredTransport")));
    }

    // 4a. syncTransportForEnvironment("prod"): throwing preferredTransport getter/setter still forces websocket.
    for (const mode of ["get", "set", "both"]) {
        const errors = [];
        const { context, element } = loadApp({
            console: { error: (...args) => errors.push(args.join(" ")), warn() {}, log() {} },
        });
        const transport = element("transportMode");
        transport.value = "webrtc";
        let stored = null;
        Object.defineProperty(context.AppState, "preferredTransport", {
            configurable: true,
            get() {
                if (mode === "get" || mode === "both") throw new Error("preferredTransport get boom");
                return stored;
            },
            set(v) {
                if (mode === "set" || mode === "both") throw new Error("preferredTransport set boom");
                stored = v;
            },
        });
        assert.doesNotThrow(() => context.syncTransportForEnvironment("prod"));
        assert.equal(transport.value, "websocket");
        if (mode === "get") {
            assert.equal(stored, "webrtc");
        } else {
            assert.ok(errors.some((line) => line.includes("set preferredTransport")));
        }
    }

    // 4b. syncTransportForEnvironment() reads preferredTransport once and tolerates throwing/non-string values on non-WS envs.
    {
        const { context, element } = loadApp();
        const transport = element("transportMode");
        transport.value = "websocket";

        // Throwing getter on non-WS-only env leaves transport unchanged without throwing.
        Object.defineProperty(context.AppState, "preferredTransport", {
            configurable: true,
            get() {
                throw new Error("preferredTransport get boom");
            },
        });
        assert.doesNotThrow(() => context.syncTransportForEnvironment("prod-us-rep"));
        assert.equal(transport.value, "websocket");

        // Non-string value on non-WS-only env leaves transport unchanged.
        Object.defineProperty(context.AppState, "preferredTransport", {
            configurable: true,
            value: { bad: true },
            writable: true,
        });
        assert.doesNotThrow(() => context.syncTransportForEnvironment("prod-us-rep"));
        assert.equal(transport.value, "websocket");

        // One-shot getter returning "webrtc" is read once and restores transport.
        let reads = 0;
        let writes = 0;
        Object.defineProperty(context.AppState, "preferredTransport", {
            configurable: true,
            get() {
                reads++;
                if (reads > 1) throw new Error("second read boom");
                return "webrtc";
            },
            set() {
                writes++;
            },
        });
        assert.doesNotThrow(() => context.syncTransportForEnvironment("prod-us-rep"));
        assert.equal(reads, 1);
        assert.equal(writes, 0);
        assert.equal(transport.value, "webrtc");

        // One-shot getter returning "webrtc" on "prod" is read once, does not overwrite, and switches to websocket.
        reads = 0;
        assert.doesNotThrow(() => context.syncTransportForEnvironment("prod"));
        assert.equal(reads, 1);
        assert.equal(writes, 0);
        assert.equal(transport.value, "websocket");
    }
});

test('initApplicationManagers() callbacks and setAppStatus("disconnected") isolate throwing AppState accessors and manager calls', () => {
    // 1a. api.onTransportFallback(): throwing liveVideoOutputManager getter / initMediaSource getter / initMediaSource()
    //     still updates transport UI, posts chat notice, starts mic if on, and starts camera & screen frame capture.
    for (const mode of ["manager-get", "method-get", "method-throw"]) {
        const errors = [];
        const { context, element } = loadSession({
            console: { error: (...args) => errors.push(args.join(" ")), warn() {}, log() {} },
        });
        const { AppState } = context;
        const api = AppState.geminiLiveApi;
        let videoStarted = 0;
        let screenStarted = 0;
        let micStarted = 0;
        element("micBtn").hidden = false;
        AppState.liveAudioInputManager.updateAudioInterval = async () => {
            micStarted++;
        };
        AppState.liveVideoManager.startSendingFrames = () => {
            videoStarted++;
        };
        AppState.liveScreenManager.startSendingFrames = () => {
            screenStarted++;
        };
        if (mode === "manager-get") {
            Object.defineProperty(AppState, "liveVideoOutputManager", {
                configurable: true,
                get() {
                    throw new Error("videoOutput get boom");
                },
            });
        } else if (mode === "method-get") {
            Object.defineProperty(AppState.liveVideoOutputManager, "initMediaSource", {
                configurable: true,
                get() {
                    throw new Error("initMediaSource get boom");
                },
            });
        } else {
            AppState.liveVideoOutputManager.initMediaSource = () => {
                throw new Error("initMediaSource call boom");
            };
        }
        assert.doesNotThrow(() => api.onTransportFallback());
        assert.equal(element("active-transport").textContent, "WebSocket");
        assert.equal(element("webrtc-state").textContent, "n/a");
        assert.equal(micStarted, 1);
        assert.equal(videoStarted, 1);
        assert.equal(screenStarted, 1);
        if (mode === "method-throw") {
            assert.ok(errors.some((line) => line.includes("initMediaSource on transport fallback")));
        }
    }

    // 1b. api.onTransportFallback(): throwing liveVideoManager getter/method still starts screen frames,
    //     and throwing liveScreenManager getter/method does not escape.
    for (const mode of ["manager-get", "method-get", "method-throw"]) {
        const errors = [];
        const { context } = loadSession({
            console: { error: (...args) => errors.push(args.join(" ")), warn() {}, log() {} },
        });
        const { AppState } = context;
        const api = AppState.geminiLiveApi;
        let screenStarted = 0;
        AppState.liveScreenManager.startSendingFrames = () => {
            screenStarted++;
        };
        if (mode === "manager-get") {
            Object.defineProperty(AppState, "liveVideoManager", {
                configurable: true,
                get() {
                    throw new Error("liveVideoManager get boom");
                },
            });
        } else if (mode === "method-get") {
            Object.defineProperty(AppState.liveVideoManager, "startSendingFrames", {
                configurable: true,
                get() {
                    throw new Error("video startSendingFrames get boom");
                },
            });
        } else {
            AppState.liveVideoManager.startSendingFrames = () => {
                throw new Error("video startSendingFrames call boom");
            };
        }
        assert.doesNotThrow(() => api.onTransportFallback());
        assert.equal(screenStarted, 1);
        if (mode === "method-throw") {
            assert.ok(errors.some((line) => line.includes("startSendingFrames(camera) on transport fallback")));
        }
    }

    for (const mode of ["manager-get", "method-get", "method-throw"]) {
        const errors = [];
        const { context } = loadSession({
            console: { error: (...args) => errors.push(args.join(" ")), warn() {}, log() {} },
        });
        const { AppState } = context;
        const api = AppState.geminiLiveApi;
        let videoStarted = 0;
        AppState.liveVideoManager.startSendingFrames = () => {
            videoStarted++;
        };
        if (mode === "manager-get") {
            Object.defineProperty(AppState, "liveScreenManager", {
                configurable: true,
                get() {
                    throw new Error("liveScreenManager get boom");
                },
            });
        } else if (mode === "method-get") {
            Object.defineProperty(AppState.liveScreenManager, "startSendingFrames", {
                configurable: true,
                get() {
                    throw new Error("screen startSendingFrames get boom");
                },
            });
        } else {
            AppState.liveScreenManager.startSendingFrames = () => {
                throw new Error("screen startSendingFrames call boom");
            };
        }
        assert.doesNotThrow(() => api.onTransportFallback());
        assert.equal(videoStarted, 1);
        if (mode === "method-throw") {
            assert.ok(errors.some((line) => line.includes("startSendingFrames(screen) on transport fallback")));
        }
    }

    // 1c. api.onTransportFallback(): reads each AppState manager property once.
    {
        const { context } = loadSession();
        const { AppState } = context;
        const api = AppState.geminiLiveApi;
        const origOut = AppState.liveVideoOutputManager;
        const origCam = AppState.liveVideoManager;
        const origScr = AppState.liveScreenManager;
        let outReads = 0;
        let camReads = 0;
        let scrReads = 0;
        let outCalls = 0;
        let camCalls = 0;
        let scrCalls = 0;
        origOut.initMediaSource = () => outCalls++;
        origCam.startSendingFrames = () => camCalls++;
        origScr.startSendingFrames = () => scrCalls++;
        Object.defineProperty(AppState, "liveVideoOutputManager", {
            configurable: true,
            get() {
                outReads++;
                if (outReads > 1) throw new Error("second read");
                return origOut;
            },
        });
        Object.defineProperty(AppState, "liveVideoManager", {
            configurable: true,
            get() {
                camReads++;
                if (camReads > 1) throw new Error("second read");
                return origCam;
            },
        });
        Object.defineProperty(AppState, "liveScreenManager", {
            configurable: true,
            get() {
                scrReads++;
                if (scrReads > 1) throw new Error("second read");
                return origScr;
            },
        });
        assert.doesNotThrow(() => api.onTransportFallback());
        assert.equal(outReads, 1);
        assert.equal(camReads, 1);
        assert.equal(scrReads, 1);
        assert.equal(outCalls, 1);
        assert.equal(camCalls, 1);
        assert.equal(scrCalls, 1);
    }

    // 2. liveAudioInputManager.onNewAudioRecordingChunk(): isolates throwing AppState.geminiLiveApi,
    //    sendAudioMessage getter/call, and throwing AppState.wsAudioStreamActive setter.
    for (const mode of ["api-get", "method-get", "method-throw", "flag-set"]) {
        const errors = [];
        const { context } = loadSession({
            console: { error: (...args) => errors.push(args.join(" ")), warn() {}, log() {} },
        });
        const { AppState } = context;
        const api = AppState.geminiLiveApi;
        api.isSetupComplete = true;
        api.transportMode = "websocket";
        AppState.wsAudioStreamActive = false;
        let sentCount = 0;
        if (mode === "api-get") {
            Object.defineProperty(AppState, "geminiLiveApi", {
                configurable: true,
                get() {
                    throw new Error("geminiLiveApi get boom");
                },
            });
        } else if (mode === "method-get") {
            Object.defineProperty(api, "sendAudioMessage", {
                configurable: true,
                get() {
                    throw new Error("sendAudioMessage get boom");
                },
            });
        } else if (mode === "method-throw") {
            api.sendAudioMessage = () => {
                throw new Error("sendAudioMessage call boom");
            };
        } else {
            api.sendAudioMessage = () => {
                sentCount++;
                return true;
            };
            Object.defineProperty(AppState, "wsAudioStreamActive", {
                configurable: true,
                get() {
                    return false;
                },
                set() {
                    throw new Error("wsAudioStreamActive set boom");
                },
            });
        }
        assert.doesNotThrow(() => AppState.liveAudioInputManager.onNewAudioRecordingChunk("QUJD"));
        if (mode === "flag-set") {
            assert.equal(sentCount, 1);
            assert.ok(errors.some((line) => line.includes("set wsAudioStreamActive")));
        } else {
            assert.equal(AppState.wsAudioStreamActive, false);
            if (mode === "method-throw") {
                assert.ok(errors.some((line) => line.includes("send audio chunk")));
            }
        }
    }

    // 3. liveVideoManager.onNewFrame() & liveScreenManager.onNewFrame(): isolate throwing AppState.geminiLiveApi,
    //    sendImageMessage getter/call, and read AppState.geminiLiveApi once.
    for (const [managerKey, label] of [
        ["liveVideoManager", "send camera frame"],
        ["liveScreenManager", "send screen frame"],
    ]) {
        for (const mode of ["api-get", "method-get", "method-throw", "one-shot"]) {
            const errors = [];
            const { context } = loadSession({
                console: { error: (...args) => errors.push(args.join(" ")), warn() {}, log() {} },
            });
            const { AppState } = context;
            const api = AppState.geminiLiveApi;
            const manager = AppState[managerKey];
            const sentFrames = [];
            let apiReads = 0;
            if (mode === "api-get") {
                Object.defineProperty(AppState, "geminiLiveApi", {
                    configurable: true,
                    get() {
                        throw new Error("geminiLiveApi get boom");
                    },
                });
            } else if (mode === "method-get") {
                Object.defineProperty(api, "sendImageMessage", {
                    configurable: true,
                    get() {
                        throw new Error("sendImageMessage get boom");
                    },
                });
            } else if (mode === "method-throw") {
                api.sendImageMessage = () => {
                    throw new Error("sendImageMessage call boom");
                };
            } else {
                api.sendImageMessage = (img) => sentFrames.push(img);
                Object.defineProperty(AppState, "geminiLiveApi", {
                    configurable: true,
                    get() {
                        apiReads++;
                        if (apiReads > 1) throw new Error("second read");
                        return api;
                    },
                });
            }
            assert.doesNotThrow(() => manager.onNewFrame("IMG_B64"));
            if (mode === "method-throw") {
                assert.ok(errors.some((line) => line.includes(label)));
            } else if (mode === "one-shot") {
                assert.equal(apiReads, 1);
                assert.deepEqual(sentFrames, ["IMG_B64"]);
            }
        }
    }

    // 4. setAppStatus("disconnected"): throwing AppState.liveVideoOutputManager getter does not escape
    //    and one-shot getter is read once.
    {
        const { context, element } = loadSession();
        const { AppState } = context;
        Object.defineProperty(AppState, "liveVideoOutputManager", {
            configurable: true,
            get() {
                throw new Error("videoOutput get boom");
            },
        });
        assert.doesNotThrow(() => context.setAppStatus("disconnected"));
        assert.equal(element("disconnected").hidden, false);
        assert.equal(element("connectBtn").disabled, false);
        assert.equal(element("disconnectBtn").disabled, true);
    }
    {
        const { context } = loadSession();
        const { AppState } = context;
        const origOut = AppState.liveVideoOutputManager;
        let reads = 0;
        let cleared = 0;
        origOut.getRecordings = () => [];
        origOut.clearRecordedChunks = () => {
            cleared++;
        };
        Object.defineProperty(AppState, "liveVideoOutputManager", {
            configurable: true,
            get() {
                reads++;
                if (reads > 1) throw new Error("second read");
                return origOut;
            },
        });
        assert.doesNotThrow(() => context.setAppStatus("disconnected"));
        assert.equal(reads, 1);
        assert.equal(cleared, 1);
    }
});

test("setModalOpen() isolates throwing AppState.modalOpener accessors across open, close, Escape, and backdrop click", () => {
    // 1. setModalOpen(true) / openModal(): throwing modalOpener setter (with readable or throwing activeElement)
    //    still sets inert = true on background elements, clears/focuses #newVoiceName, and resets recordButton.
    for (const activeElementThrows of [false, true]) {
        const errors = [];
        const { context, element } = loadApp({
            console: { error: (...args) => errors.push(args.join(" ")), warn() {}, log() {} },
        });
        const modal = element("brandedVoiceModal");
        const header = element("appHeader");
        const container = element("appContainer");
        const nameInput = element("newVoiceName");
        nameInput.value = "stale name";
        let nameFocused = 0;
        nameInput.focus = () => {
            nameFocused++;
        };
        const recordBtn = element("recordButton");
        recordBtn.disabled = true;
        element("recordStatus").textContent = "old status";
        element("processingSpinner").hidden = false;

        if (activeElementThrows) {
            Object.defineProperty(context.globalThis.document, "activeElement", {
                configurable: true,
                get() {
                    throw new Error("activeElement get boom");
                },
            });
        } else {
            context.globalThis.document.activeElement = element("createVoiceBtn");
        }

        let setCalls = 0;
        Object.defineProperty(context.AppState, "modalOpener", {
            configurable: true,
            get() {
                return null;
            },
            set() {
                setCalls++;
                throw new Error("modalOpener set boom");
            },
        });

        assert.doesNotThrow(() => context.openModal());
        assert.equal(setCalls, 1);
        assert.equal(modal.style.display, "flex");
        assert.equal(header.inert, true);
        assert.equal(container.inert, true);
        assert.equal(nameInput.value, "");
        assert.equal(nameFocused, 1);
        assert.equal(recordBtn.disabled, false);
        assert.equal(element("recordStatus").textContent, "");
        assert.equal(element("processingSpinner").hidden, true);
        assert.ok(errors.some((line) => line.includes("save modalOpener")));
    }

    // 2. setModalOpen(false) / closeModal(): throwing modalOpener getter still hides modal,
    //    clears inert, and cancels any active recording.
    {
        const { context, element } = loadApp();
        const modal = element("brandedVoiceModal");
        const header = element("appHeader");
        const container = element("appContainer");
        context.openModal();
        let cancelled = 0;
        context.AppState.isRecording = true;
        context.AppState.cancelRecording = () => {
            cancelled++;
        };
        Object.defineProperty(context.AppState, "modalOpener", {
            configurable: true,
            get() {
                throw new Error("modalOpener get boom");
            },
        });

        assert.doesNotThrow(() => context.closeModal());
        assert.equal(modal.style.display, "none");
        assert.equal(header.inert, false);
        assert.equal(container.inert, false);
        assert.equal(context.AppState.isRecording, false);
        assert.equal(cancelled, 1);
    }

    // 3. setModalOpen(false) / closeModal(): throwing modalOpener setter still focuses opener
    //    and cancels any active recording without escaping.
    {
        const errors = [];
        const { context, element } = loadApp({
            console: { error: (...args) => errors.push(args.join(" ")), warn() {}, log() {} },
        });
        const modal = element("brandedVoiceModal");
        const header = element("appHeader");
        const container = element("appContainer");
        let focused = 0;
        const opener = {
            focus() {
                focused++;
            },
        };
        context.openModal();
        let cancelled = 0;
        context.AppState.isRecording = true;
        context.AppState.cancelRecording = () => {
            cancelled++;
        };
        Object.defineProperty(context.AppState, "modalOpener", {
            configurable: true,
            get() {
                return opener;
            },
            set() {
                throw new Error("modalOpener clear boom");
            },
        });

        assert.doesNotThrow(() => context.closeModal());
        assert.equal(modal.style.display, "none");
        assert.equal(header.inert, false);
        assert.equal(container.inert, false);
        assert.equal(focused, 1);
        assert.equal(context.AppState.isRecording, false);
        assert.equal(cancelled, 1);
        assert.ok(errors.some((line) => line.includes("clear modalOpener")));
    }

    // 4. setModalOpen(false): one-shot modalOpener getter is read once, cleared, and focused.
    {
        const { context } = loadApp();
        context.openModal();
        let focused = 0;
        const opener = {
            focus() {
                focused++;
            },
        };
        let reads = 0;
        let stored = opener;
        Object.defineProperty(context.AppState, "modalOpener", {
            configurable: true,
            get() {
                reads++;
                if (reads > 1) throw new Error("second read");
                return stored;
            },
            set(value) {
                stored = value;
            },
        });

        assert.doesNotThrow(() => context.setModalOpen(false));
        assert.equal(reads, 1);
        assert.equal(stored, null);
        assert.equal(focused, 1);
    }

    // 5. Escape keydown and backdrop click listeners survive throwing modalOpener getter/setter.
    for (const mode of ["getter", "setter"]) {
        for (const trigger of ["escape", "backdrop"]) {
            const { context, element } = loadApp();
            context.initDOMEventListeners();
            const modal = element("brandedVoiceModal");
            const header = element("appHeader");
            const container = element("appContainer");
            let focused = 0;
            const opener = {
                focus() {
                    focused++;
                },
            };
            context.openModal();
            let cancelled = 0;
            context.AppState.isRecording = true;
            context.AppState.cancelRecording = () => {
                cancelled++;
            };
            if (mode === "getter") {
                Object.defineProperty(context.AppState, "modalOpener", {
                    configurable: true,
                    get() {
                        throw new Error("modalOpener get boom");
                    },
                });
            } else {
                Object.defineProperty(context.AppState, "modalOpener", {
                    configurable: true,
                    get() {
                        return opener;
                    },
                    set() {
                        throw new Error("modalOpener set boom");
                    },
                });
            }

            if (trigger === "escape") {
                assert.doesNotThrow(() => modal.listeners.keydown[0]({ key: "Escape", preventDefault() {} }));
            } else {
                modal.listeners.pointerdown[0]({ target: modal });
                modal.listeners.pointerup[0]({ target: modal });
                assert.doesNotThrow(() => modal.listeners.click[0]({ target: modal }));
            }
            assert.equal(modal.style.display, "none");
            assert.equal(header.inert, false);
            assert.equal(container.inert, false);
            assert.equal(cancelled, 1);
            assert.equal(focused, mode === "setter" ? 1 : 0);
        }
    }
});

test("latency helpers isolate throwing LatencyState accessors, frozen LatencyState, and performance.now() errors", async () => {
    // 1. Throwing getters and setters on every LatencyState field never escape any latency helper.
    for (const key of ["responding", "speechOverModel", "turnEndedAt", "source"]) {
        for (const mode of ["getter", "setter"]) {
            const errors = [];
            const { context, element } = loadApp({
                performance: { now: () => 2500 },
                console: { error: (...args) => errors.push(args.join(" ")) },
            });
            context.LatencyState.turnEndedAt = 2000;
            context.LatencyState.source = "text";
            context.LatencyState.responding = false;
            context.LatencyState.speechOverModel = false;
            if (mode === "getter") {
                Object.defineProperty(context.LatencyState, key, {
                    configurable: true,
                    get() {
                        throw new Error(`${key} get boom`);
                    },
                    set() {},
                });
            } else {
                const initial = context.LatencyState[key];
                Object.defineProperty(context.LatencyState, key, {
                    configurable: true,
                    get() {
                        return initial;
                    },
                    set() {
                        throw new Error(`${key} set boom`);
                    },
                });
            }

            assert.doesNotThrow(() => context.markUserTurnEnd("end of speech"));
            assert.doesNotThrow(() => context.markUserTurnEnd("text", { force: true }));
            assert.doesNotThrow(() => context.markUserSpeechStart());
            assert.doesNotThrow(() => context.markModelResponse("audio"));
            assert.doesNotThrow(() => context.endModelResponse());
            assert.doesNotThrow(() => context.resetLatencyTurn());
            // When LatencyState.responding/turnEndedAt/source fail, other fields or UI still progress.
            if (mode === "setter" && key === "turnEndedAt") {
                assert.equal(context.LatencyState.source, "text");
                assert.equal(context.LatencyState.responding, false);
                assert.equal(context.LatencyState.speechOverModel, false);
                assert.ok(element("response-latency").textContent.includes("500 ms"));
            }
            if (mode === "setter") {
                assert.ok(errors.some((line) => line.includes(`LatencyState.${key}`)));
            }
        }
    }

    // 2. Frozen LatencyState does not abort handleReceiveResponse() audio, chat, transcripts, or badges.
    {
        const played = [];
        const session = loadSession({
            performance: { now: () => 3000 },
            setInterval: () => 1,
            clearInterval() {},
        });
        const { context, element } = session;
        context.AppState.liveAudioOutputManager = {
            playAudioChunk: (chunk) => played.push(chunk),
            clear() {},
        };
        element("micBtn").hidden = false;
        element("micOffBtn").hidden = true;
        element("hearing").hidden = true;
        context.setAppStatus("connected");
        Object.freeze(context.LatencyState);

        assert.doesNotThrow(() =>
            context.handleReceiveResponse({ type: "VOICE_ACTIVITY", data: "ACTIVITY_START" })
        );
        assert.equal(element("hearing").hidden, false);
        assert.doesNotThrow(() =>
            context.handleReceiveResponse({ type: "VOICE_ACTIVITY", data: "ACTIVITY_END" })
        );
        assert.equal(element("hearing").hidden, true);
        assert.doesNotThrow(() =>
            context.handleReceiveResponse({ type: "INPUT_TRANSCRIPTION", data: { text: "hello", finished: true } })
        );
        assert.doesNotThrow(() => context.handleReceiveResponse({ type: "GENERATION_STARTED" }));
        assert.equal(element("speaking").hidden, false);
        assert.doesNotThrow(() => context.handleReceiveResponse({ type: "AUDIO", data: "AAAA" }));
        assert.deepEqual(played, ["AAAA"]);
        assert.doesNotThrow(() => context.handleReceiveResponse({ type: "TEXT", data: "hi there" }));
        assert.doesNotThrow(() =>
            context.handleReceiveResponse({ type: "OUTPUT_TRANSCRIPTION", data: { text: "hi", finished: true } })
        );
        assert.doesNotThrow(() => context.handleReceiveResponse({ type: "END_OF_TURN" }));
        assert.equal(element("speaking").hidden, true);
        assert.doesNotThrow(() => context.handleReceiveResponse({ type: "INTERRUPT" }));

        // newUserMessage() still sends the text message when LatencyState is frozen or throwing.
        const sent = [];
        context.AppState.geminiLiveApi.isSetupComplete = true;
        context.AppState.geminiLiveApi.sendTextMessage = (msg) => {
            sent.push(msg);
            return true;
        };
        element("text-message").value = "ping";
        assert.doesNotThrow(() => context.newUserMessage());
        assert.deepEqual(sent, ["ping"]);
    }

    // 3. Throwing performance getter, throwing performance.now(), or missing performance.now never escapes
    //    and clears stale turnEndedAt in markUserTurnEnd() instead of keeping an old timestamp.
    for (const clockMode of ["throwing-perf-getter", "throwing-now-getter", "throwing-now-call", "missing-now"]) {
        const { context, element } = loadApp({ performance: { now: () => 1000 } });
        context.markUserTurnEnd("text", { force: true });
        assert.equal(context.LatencyState.turnEndedAt, 1000);

        if (clockMode === "throwing-perf-getter") {
            Object.defineProperty(context.globalThis, "performance", {
                configurable: true,
                get() {
                    throw new Error("performance getter boom");
                },
            });
        } else if (clockMode === "throwing-now-getter") {
            context.globalThis.performance = {
                get now() {
                    throw new Error("now getter boom");
                },
            };
        } else if (clockMode === "throwing-now-call") {
            context.globalThis.performance = {
                now() {
                    throw new Error("now call boom");
                },
            };
        } else {
            context.globalThis.performance = {};
        }

        // markUserTurnEnd() clears stale turnEndedAt when the clock cannot be read.
        assert.doesNotThrow(() => context.markUserTurnEnd("text", { force: true }));
        assert.equal(context.LatencyState.turnEndedAt, null);

        // markModelResponse() with an existing timestamp clamps to 0 ms instead of throwing.
        context.LatencyState.responding = false;
        context.LatencyState.turnEndedAt = 500;
        context.LatencyState.source = "end of speech";
        assert.doesNotThrow(() => context.markModelResponse());
        assert.equal(element("response-latency").textContent, "0 ms after end of speech");
        assert.equal(context.LatencyState.turnEndedAt, null);
    }

    // 4. markUserSpeechStart() and endModelResponse() isolate each field write independently.
    {
        const { context } = loadApp();
        context.LatencyState.responding = true;
        context.LatencyState.speechOverModel = false;
        Object.defineProperty(context.LatencyState, "turnEndedAt", {
            configurable: true,
            get() {
                return 100;
            },
            set() {
                throw new Error("turnEndedAt set boom");
            },
        });
        assert.doesNotThrow(() => context.markUserSpeechStart());
        assert.equal(context.LatencyState.speechOverModel, true);

        // In endModelResponse(), a throwing speechOverModel getter falls back to clearing turnEndedAt,
        // responding, and speechOverModel without aborting on turnEndedAt's throwing setter.
        let clearedSpeechOver = false;
        Object.defineProperty(context.LatencyState, "speechOverModel", {
            configurable: true,
            get() {
                throw new Error("speechOverModel get boom");
            },
            set(v) {
                clearedSpeechOver = v === false;
            },
        });
        assert.doesNotThrow(() => context.endModelResponse());
        assert.equal(context.LatencyState.responding, false);
        assert.equal(clearedSpeechOver, true);
    }
});

test("startConnectionTimer() isolates throwing performance.now() and setInterval() errors", () => {
    // 1. Throwing performance.now() on entry and during ticks clamps to 0:00 and recovers once finite.
    {
        let mode = "throw";
        const ticks = [];
        const { context, element } = loadApp({
            performance: {
                now() {
                    if (mode === "throw") throw new Error("clock boom");
                    return mode;
                },
            },
            setInterval(fn) {
                ticks.push(fn);
                return ticks.length;
            },
            clearInterval() {},
        });

        assert.doesNotThrow(() => context.startConnectionTimer());
        assert.equal(element("connection-age").textContent, "0:00");
        assert.equal(ticks.length, 1);

        // Still throwing on a tick stays 0:00 without throwing.
        assert.doesNotThrow(() => ticks[0]());
        assert.equal(element("connection-age").textContent, "0:00");

        // Once the clock recovers, startedAt anchors on the first finite tick and counts forward.
        mode = 10000;
        assert.doesNotThrow(() => ticks[0]());
        assert.equal(element("connection-age").textContent, "0:00");

        mode = 75000;
        assert.doesNotThrow(() => ticks[0]());
        assert.equal(element("connection-age").textContent, "1:05");

        // A later throw clamps that tick to 0:00 without losing startedAt.
        mode = "throw";
        assert.doesNotThrow(() => ticks[0]());
        assert.equal(element("connection-age").textContent, "0:00");

        mode = 135000;
        assert.doesNotThrow(() => ticks[0]());
        assert.equal(element("connection-age").textContent, "2:05");
    }

    // 2. Throwing performance getter and throwing/missing setInterval never abort SETUP COMPLETE.
    for (const timerMode of ["throwing-setInterval-call", "throwing-setInterval-getter", "missing-setInterval"]) {
        const errors = [];
        const session = loadSession({
            console: { error: (...args) => errors.push(args.join(" ")) },
            clearInterval() {},
        });
        const { context, element } = session;
        Object.defineProperty(context.globalThis, "performance", {
            configurable: true,
            get() {
                throw new Error("perf getter boom");
            },
        });
        if (timerMode === "throwing-setInterval-call") {
            context.globalThis.setInterval = () => {
                throw new Error("setInterval boom");
            };
        } else if (timerMode === "throwing-setInterval-getter") {
            Object.defineProperty(context.globalThis, "setInterval", {
                configurable: true,
                get() {
                    throw new Error("setInterval getter boom");
                },
            });
        } else {
            delete context.globalThis.setInterval;
        }

        assert.doesNotThrow(() => context.handleReceiveResponse({ type: "SETUP COMPLETE", sessionId: "sess-1" }));
        assert.equal(element("connection-age").textContent, "0:00");
        assert.equal(element("server-session-id").textContent, "sess-1");
        assert.ok(errors.some((line) => line.includes("Failed to start connection timer")));
    }
});

test("simulateFunctionResponse() guards throwing/missing setTimeout so handleFunctionCallRequest() preserves the batch", async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
        // 1. Throwing setTimeout on call 2 of a batch preserves call 1's result, reports call 2's
        //    { error } to unblock BLOCKING tools, skips clearTimeout for call 2, and cleans maps.
        {
            const cleared = [];
            let timeoutCalls = 0;
            const { context, api, posts, chat } = loadFunctionCalls();
            context.globalThis.setTimeout = () => {
                timeoutCalls++;
                if (timeoutCalls >= 2) {
                    throw new Error("setTimeout boom");
                }
                return timeoutCalls;
            };
            context.globalThis.clearTimeout = (id) => {
                cleared.push(id);
            };

            const batch = context.handleFunctionCallRequest([
                { id: "c1", name: "first_fn", args: { x: 1 } },
                { id: "c2", name: "second_fn", args: { y: 2 } },
            ]);
            assert.equal(posts.length, 1);
            posts[0].resolve({ ok: 1 });
            await assert.doesNotReject(() => batch);

            assert.equal(posts.length, 1, "throwing setTimeout must not issue sendPostRequest for call 2");
            assert.deepEqual(cleared, [1], "only call 1's scheduled timer should be cleared");
            assert.equal(context.pendingFunctionCalls.size, 0);
            assert.equal(context.activeFunctionCalls.size, 0);
            assert.deepEqual(JSON.parse(JSON.stringify(api.sent)), [
                {
                    toolResponse: {
                        functionResponses: [
                            { id: "c1", name: "first_fn", response: { result: { ok: 1 } } },
                            { id: "c2", name: "second_fn", response: { error: "setTimeout boom" } },
                        ],
                    },
                },
            ]);
            assert.ok(
                chat.some((line) => line.includes("Function second_fn failed: setTimeout boom")),
                `expected error in chat, got ${JSON.stringify(chat)}`
            );
        }

        // 2. One-shot setTimeout throw on call 1 still lets call 2 run and preserves NON_BLOCKING scheduling.
        {
            const cleared = [];
            let timeoutCalls = 0;
            const { context, api, posts } = loadFunctionCalls();
            api.toolBehavior = "NON_BLOCKING";
            api.fcScheduling = "INTERRUPT";
            context.globalThis.setTimeout = () => {
                timeoutCalls++;
                if (timeoutCalls === 1) {
                    throw new Error("first timer boom");
                }
                return 0; // Falsy timer ID 0 must still be cleared.
            };
            context.globalThis.clearTimeout = (id) => {
                cleared.push(id);
            };

            const batch = context.handleFunctionCallRequest([
                { id: "n1", name: "first_nb", args: {} },
                { id: "n2", name: "second_nb", args: {} },
            ]);
            await settle();
            assert.equal(posts.length, 1);
            posts[0].resolve({ ok: 2 });
            await assert.doesNotReject(() => batch);

            assert.deepEqual(cleared, [0]);
            assert.deepEqual(JSON.parse(JSON.stringify(api.sent)), [
                {
                    toolResponse: {
                        functionResponses: [
                            {
                                id: "n1",
                                name: "first_nb",
                                response: { error: "first timer boom", scheduling: "INTERRUPT" },
                            },
                            {
                                id: "n2",
                                name: "second_nb",
                                response: { result: { ok: 2 }, scheduling: "INTERRUPT" },
                            },
                        ],
                    },
                },
            ]);
        }

        // 3. Direct simulateFunctionResponse(): missing, non-function, and throwing-getter setTimeout
        //    all return { error } without rejecting or calling clearTimeout.
        for (const mode of ["missing", "non-function", "throwing-getter"]) {
            const cleared = [];
            const { context, api, chat } = loadFunctionCalls();
            context.globalThis.clearTimeout = (id) => cleared.push(id);
            if (mode === "missing") {
                delete context.globalThis.setTimeout;
            } else if (mode === "non-function") {
                context.globalThis.setTimeout = null;
            } else {
                Object.defineProperty(context.globalThis, "setTimeout", {
                    configurable: true,
                    get() {
                        throw new Error("setTimeout getter boom");
                    },
                });
            }

            const res = await context.simulateFunctionResponse(
                { id: `d-${mode}`, name: "direct_fn", args: {} },
                api.sessionId,
                api.webSocket,
                { controller: new context.AbortController(), cancelled: false }
            );
            assert.equal(typeof res?.error, "string", `${mode} should return { error }`);
            assert.ok(res.error.length > 0, `${mode} error should be non-empty`);
            if (mode === "throwing-getter") {
                assert.equal(res.error, "setTimeout getter boom");
            }
            assert.deepEqual(cleared, [], `${mode} should not call clearTimeout`);
            assert.ok(chat.some((line) => line.includes("Function direct_fn failed:")));
        }

        // 4. Already-cancelled or disconnected call returns null without posting a chat error when setTimeout throws.
        for (const cancelMode of ["cancelled-flag", "disconnected-reason"]) {
            const cleared = [];
            const { context, api, chat } = loadFunctionCalls();
            context.globalThis.setTimeout = () => {
                throw new Error("late timer boom");
            };
            context.globalThis.clearTimeout = (id) => cleared.push(id);
            const controller = new context.AbortController();
            if (cancelMode === "disconnected-reason") {
                controller.abort("disconnected");
            }
            const res = await context.simulateFunctionResponse(
                { id: `x-${cancelMode}`, name: "cancelled_fn", args: {} },
                api.sessionId,
                api.webSocket,
                { controller, cancelled: cancelMode === "cancelled-flag" }
            );
            assert.equal(res, null, `${cancelMode} must return null`);
            assert.deepEqual(cleared, []);
            assert.deepEqual(chat, []);
        }
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
    assert.deepEqual(unhandled, []);
});

test("handleRecordClick() uses isAttemptSuperseded() in limitTimer/onstop and readPerformanceNow() for recording timestamps", async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
        // 1. limitTimer and recorder.onstop treat a throwing AppState.recordingAttempt getter as current,
        //    so the 5-minute cap still stops the take and onstop still saves the branded voice.
        {
            const devices = fakeRecordingDevices({ deferStop: true });
            const { context, element } = loadApp({
                ...devices.globals,
                Blob,
                FileReader: FakeFileReader,
                OfflineAudioContext: fakeOfflineAudioContext(12),
            });
            context.openModal();
            element("newVoiceName").value = "LimitAndSaveThrowVoice";

            const click = context.handleRecordClick();
            devices.prompts[0].grant();
            await click;

            devices.recorders[0].ondataavailable({
                data: new Blob([new Uint8Array([1, 2, 3, 4])], { type: "audio/webm" }),
            });
            Object.defineProperty(context.AppState, "recordingAttempt", {
                configurable: true,
                get() {
                    throw new Error("recordingAttempt get boom");
                },
                set() {},
            });

            // 5-minute limitTimer fires: must still call stopRecording() and mark reachedLimit.
            assert.doesNotThrow(() => devices.timers[0].callback());
            assert.equal(devices.recorders[0].state, "inactive");
            assert.equal(context.AppState.isRecording, false);

            // recorder.onstop finishes: must still decode, save, close modal, and report limit message.
            await assert.doesNotReject(() => devices.recorders[0].finishStop());
            assert.equal(context.BrandedVoices.size, 1);
            assert.ok(context.AppState.customVoiceBase64.length > 0);
            assert.match(element("dialogMessage").textContent, /limit\./i);
            assert.match(
                element("dialogMessage").textContent,
                /New branded voice "LimitAndSaveThrowVoice" has been created and selected\./
            );
        }

        // 2. recorder.onstop decode error with a throwing AppState.recordingAttempt getter still resets UI
        //    and surfaces the error modal instead of silently abandoning the take.
        {
            const devices = fakeRecordingDevices({ deferStop: true });
            const { context, element } = loadApp({
                ...devices.globals,
                Blob,
                FileReader: FakeFileReader,
                OfflineAudioContext: class {
                    async decodeAudioData() {
                        throw new Error("corrupt audio");
                    }
                },
            });
            context.openModal();
            element("newVoiceName").value = "DecodeErrThrowAttempt";

            const click = context.handleRecordClick();
            devices.prompts[0].grant();
            await click;

            devices.recorders[0].ondataavailable({
                data: new Blob([new Uint8Array([9, 8, 7])], { type: "audio/webm" }),
            });
            context.AppState.isRecording = false;
            element("recordButton").disabled = true;
            element("processingSpinner").hidden = false;
            Object.defineProperty(context.AppState, "recordingAttempt", {
                configurable: true,
                get() {
                    throw new Error("recordingAttempt catch boom");
                },
                set() {},
            });

            await assert.doesNotReject(() => devices.recorders[0].finishStop());
            assert.equal(element("recordButton").disabled, false);
            assert.equal(element("processingSpinner").hidden, true);
            assert.equal(element("dialogMessage").textContent, "Could not process the recording: corrupt audio");
        }

        // 3. Cancelled take suppresses limitTimer even when recordingAttempt getter and isRecording setter throw.
        {
            const devices = fakeRecordingDevices({ deferStop: true });
            const { context, element } = loadApp({
                ...devices.globals,
                Blob,
            });
            context.openModal();
            element("newVoiceName").value = "CancelledLimitVoice";

            const click = context.handleRecordClick();
            devices.prompts[0].grant();
            await click;

            let stopCalls = 0;
            devices.recorders[0].stop = () => {
                stopCalls++;
            };
            Object.defineProperty(context.AppState, "recordingAttempt", {
                configurable: true,
                get() {
                    throw new Error("recordingAttempt cancelled boom");
                },
                set() {
                    throw new Error("recordingAttempt set boom");
                },
            });
            Object.defineProperty(context.AppState, "isRecording", {
                configurable: true,
                get() {
                    return true;
                },
                set() {
                    throw new Error("isRecording set boom");
                },
            });

            context.closeModal();
            assert.equal(stopCalls, 1);
            // Even if the timer callback still ran after cancel(), cancelled guard prevents a second stopRecording().
            assert.doesNotThrow(() => devices.timers[0].callback());
            assert.equal(stopCalls, 1);
        }

        // 4. handleRecordClick() Stop path guards throwing, missing, non-function, and one-shot performance.now().
        for (const mode of ["throwing-now", "throwing-perf", "missing-perf", "non-function-now"]) {
            let stopCalls = 0;
            const { context, element } = loadApp();
            context.AppState.isRecording = true;
            context.AppState.recordingStartTime = 1000;
            context.AppState.mediaRecorder = {
                state: "recording",
                stop() {
                    stopCalls++;
                },
            };
            if (mode === "throwing-now") {
                context.globalThis.performance = {
                    now() {
                        throw new Error("performance.now boom");
                    },
                };
            } else if (mode === "throwing-perf") {
                Object.defineProperty(context.globalThis, "performance", {
                    configurable: true,
                    get() {
                        throw new Error("performance getter boom");
                    },
                });
            } else if (mode === "missing-perf") {
                delete context.globalThis.performance;
            } else {
                context.globalThis.performance = { now: null };
            }

            await assert.doesNotReject(() => context.handleRecordClick(), `${mode} Stop must not reject`);
            assert.equal(stopCalls, 0, `${mode} Stop must refuse unknown duration`);
            assert.match(element("dialogMessage").textContent, /at least 10 seconds/i);
        }

        // 4b. Stop path uses single bound lookups for performance and performance.now.
        {
            let perfReads = 0;
            let nowReads = 0;
            let stopCalls = 0;
            const { context, element } = loadApp();
            context.AppState.isRecording = true;
            context.AppState.recordingStartTime = 1000;
            context.AppState.mediaRecorder = {
                state: "recording",
                stop() {
                    stopCalls++;
                },
            };
            const perfObj = {};
            Object.defineProperty(perfObj, "now", {
                configurable: true,
                get() {
                    nowReads++;
                    if (nowReads > 1) throw new Error("now read twice");
                    return function () {
                        assert.equal(this, perfObj);
                        return 12_500;
                    };
                },
            });
            Object.defineProperty(context.globalThis, "performance", {
                configurable: true,
                get() {
                    perfReads++;
                    if (perfReads > 1) throw new Error("performance read twice");
                    return perfObj;
                },
            });

            element("dialogMessage").textContent = "";
            await assert.doesNotReject(() => context.handleRecordClick());
            assert.equal(perfReads, 1);
            assert.equal(nowReads, 1);
            assert.equal(stopCalls, 1);
            assert.equal(element("dialogMessage").textContent, "");
        }

        // 5. handleRecordClick() Start path uses readPerformanceNow() (single bound lookup; throwing/missing
        //    clock stores NaN without aborting an already-started MediaRecorder, and Stop still refuses cleanly).
        {
            const devices = fakeRecordingDevices();
            const { context, element } = loadApp({
                ...devices.globals,
                performance: {
                    now() {
                        throw new Error("start performance.now boom");
                    },
                },
            });
            context.openModal();
            element("newVoiceName").value = "StartClockThrowVoice";

            const click = context.handleRecordClick();
            devices.prompts[0].grant();
            await assert.doesNotReject(() => click);
            assert.equal(context.AppState.isRecording, true);
            assert.equal(Number.isNaN(context.AppState.recordingStartTime), true);
            assert.equal(devices.recorders[0].state, "recording");

            await assert.doesNotReject(() => context.handleRecordClick());
            assert.equal(context.AppState.isRecording, true);
            assert.match(element("dialogMessage").textContent, /at least 10 seconds/i);
        }
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
    assert.deepEqual(unhandled, []);
});
