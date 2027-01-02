// Loads script.js with stand-ins for the page and the classes it uses, and the
// fakes shared by the script-*.test.js files.
const { loadScript } = require("./load-script");

// script.js uses these live-media-manager.js helpers as they are.
const intervalHelpers = (({ parseIntervalMs, AUDIO_INTERVAL_MS, VIDEO_INTERVAL_MS }) => ({
    parseIntervalMs,
    AUDIO_INTERVAL_MS,
    VIDEO_INTERVAL_MS,
}))(loadScript("live-media-manager.js", ["parseIntervalMs", "AUDIO_INTERVAL_MS", "VIDEO_INTERVAL_MS"]));
const { errorReason } = loadScript("gemini-live-api.js", ["errorReason"]);

// Stand-ins for the classes gemini-live-api.js and live-media-manager.js
// define; they record what script.js does with them.
class FakeGeminiLiveAPI {
    constructor(...args) {
        this.args = args;
        this.webRtcManager = { micStream: null, videoTrack: null, stopMicrophone() {} };
        this.sent = [];
        this.responseModalities = ["VIDEO"];
    }
    sendAudioMessage(data) {
        this.sent.push(["audio", data]);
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
    updateSystemInstructions(text) {
        if (!this.isSetupComplete) return false;
        this.sent.push(["instructions", text]);
        return true;
    }
    updateFunctionCall(declarations) {
        if (!this.isSetupComplete) return false;
        this.sent.push(["functions", declarations]);
        return true;
    }
    noteActivity() {}
}

class FakeManager {
    sinkId = "";
    setMuted(muted) {
        this.muted = muted;
    }
    async setSpeaker(sinkId) {
        this.sinkId = sinkId;
    }
    interrupt() {}
}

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

/** A MediaStream stand-in holding `track`; its device ID is unknown. */
function fakeStream(track, id = "") {
    const micTrack = { muted: false, addEventListener() {} };
    return {
        id,
        getAudioTracks: () => [micTrack],
        getVideoTracks: () => [track],
        getTracks: () => [{ getSettings: () => ({}) }],
    };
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
            toggle(name, on) {
                this[on ? "add" : "remove"](name);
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
        children: [],
        get firstElementChild() {
            return this.children[0] ?? null;
        },
        replaceChildren() {
            this.children = [];
        },
        appendChild(child) {
            this.insertBefore(child, null);
        },
        insertBefore(child, next) {
            child.remove?.();
            this.children.splice(next ? this.children.indexOf(next) : this.children.length, 0, child);
            child.parent = this;
        },
        remove() {
            if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this);
        },
        links: [],
        append(...nodes) {
            for (const node of nodes) {
                this.textContent += node.textContent ?? node;
                if (node.href) this.links.push(node);
            }
        },
        focus() {},
        scrollIntoView() {},
        contains(other) {
            return other === this;
        },
        querySelector: () => null,
    };
}

/** Records the lines added to the chat, with the text fragments `added` to each one's <bdi>. */
function recordChat(element) {
    const lines = [];
    element("text-chat").appendChild = (line) => {
        line.added = [];
        line.matches = (selectors) => selectors.split(", ").some((s) => ` ${line.className}`.includes(s.replace(".", " ")));
        line.append = (words) => {
            words.isConnected = true;
            words.textContent = "";
            words.parentElement = line;
            line.words = words;
            words.append = (text) => {
                line.added.push(text);
                words.textContent += text;
            };
        };
        lines.push(line);
        element("text-chat").lastElementChild = line;
    };
    return { lines, text: () => lines.map((line) => line.textContent + line.added.join("")) };
}

/** Lets script.js read back the lines that `chat` (from recordChat) recorded. */
function showChat(document, chat) {
    document.querySelectorAll = (selector) => {
        if (!selector.startsWith("#text-chat > .chat-line")) return [];
        return chat.lines
            .filter((line) => !selector.includes(":not([data-passing])") || !("passing" in line.dataset))
            .map((line) => ({
                className: line.className,
                textContent: line.textContent + line.added.join(""),
                querySelector: () => line.words ?? null,
                querySelectorAll: () => line.links,
            }));
    };
}

/**
 * A localStorage or sessionStorage stand-in; `items` survives a reload of the
 * app. `quota` is how many characters all values together may have.
 */
function fakeStorage(items = new Map(), quota = Infinity) {
    return {
        items,
        getItem: (key) => items.get(key) ?? null,
        setItem: (key, value) => {
            const others = [...items].filter(([other]) => other !== key);
            const used = others.reduce((sum, [, kept]) => sum + kept.length, 0);
            if (used + String(value).length > quota) throw new Error("QuotaExceededError");
            items.set(key, String(value));
        },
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
        visibilityState: "visible",
        listeners: {},
        addEventListener(type, listener) {
            (this.listeners[type] ||= []).push(listener);
        },
        querySelector: () => null,
        querySelectorAll: (selector) => (selector.includes("responseModality") ? radios : []),
        createElement: () => fakeElement(""),
        createTextNode: () => ({}),
        cookie: "",
        /** @type {object | null} */
        activeElement: null,
    };
    const exportNames = [
        "AppState",
        "handleReceiveResponse",
        "bufferToWave",
        "handleRecordClick",
        "openModal",
        "closeModal",
        "loadSavedSettings",
        "restoreSettings",
        "settingsReplaced",
        "PERSISTED_FIELDS",
        "PERSISTED_CHECKBOXES",
        "DEVICE_MENUS",
        "handleEnvironmentChange",
        "syncWithModel",
        "newUserMessage",
        "addMessageToChat",
        "saveChat",
        "turnBtnClick",
        "micBtnClick",
        "micOffBtnClick",
        "handleFunctionCallRequest",
        "handleSessionResumptionReconnect",
        "initDOMEventListeners",
        "startCameraCapture",
        "startScreenCapture",
        "stopScreenBtnClick",
        "setAppStatus",
        "connectBtnClick",
        "handleAudioFileInputChange",
        "handleAvatarFileInputChange",
        "handleFcFileInputChange",
        "useSampleAvatar",
        "useStockAvatar",
        "removeFunctionDeclarations",
        "AppUI",
        "toggleSchedulingDisable",
        "endSession",
        "refreshDeviceLists",
    ];
    const context = loadScript("script.js", exportNames, {
        window: Object.assign(new EventTarget(), { location: { protocol: "http:", host: "localhost:1234", search: "" } }),
        URLSearchParams,
        document,
        localStorage: fakeStorage(),
        sessionStorage: fakeStorage(),
        navigator: {}, // No devices; Connect lists them.
        requestAnimationFrame: () => 0,
        setTimeout: () => 0,
        clearTimeout() {},
        setInterval: () => 0,
        clearInterval() {},
        customElements: { get: () => class {}, whenDefined: () => Promise.resolve() },
        ResizeObserver: class {
            observe() {}
        },
        RTCPeerConnection: class {},
        GeminiLiveAPI: FakeGeminiLiveAPI,
        LiveAudioOutputManager: FakeManager,
        getAvatarVideoElement: () => getElementById("video_player"),
        LiveVideoOutputManager: FakeManager,
        LiveAudioInputManager: FakeManager,
        MicLevelMeter: FakeMicLevelMeter,
        LiveVideoManager: class extends FakeFrameSource {},
        LiveScreenManager: class extends FakeFrameSource {},
        ...intervalHelpers,
        errorReason,
        TRANSLATION_MODEL: "gemini-4-live-translate",
        NATIVE_AUDIO_MODEL: "gemini-live-2.5-flash-native-audio",
        ...globals,
    });
    return { context, element: getElementById, document };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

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

/**
 * A connected session whose function-response simulator answers when the test
 * says; `timers` holds the callbacks script.js scheduled for the calls' time limits.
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
        // announce() has a timer too.
        setTimeout: (callback, ms) => (ms === 30000 ? timers.push({ callback, ms }) - 1 : undefined),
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

/** Objects from the VM context have another realm's prototypes. */
function plainJson(value) {
    return JSON.parse(JSON.stringify(value));
}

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

module.exports = {
    FakeGeminiLiveAPI,
    FakeFrameSource,
    fakeElement,
    fakeStorage,
    fakeStream,
    loadApp,
    flush,
    loadSession,
    reconnect,
    sessionWithBufferedAudio,
    loadFunctionCalls,
    plainJson,
    recordDialogs,
    recordChat,
    showChat,
};
