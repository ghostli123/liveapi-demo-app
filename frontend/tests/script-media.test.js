// script.js: Microphone, camera, screen share, players and saved avatar video.
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadScript } = require("./load-script");
const {
    FakeGeminiLiveAPI,
    FakeFrameSource,
    fakeElement,
    fakeStorage,
    fakeStream,
    loadApp,
    flush,
    loadSession,
    sessionWithBufferedAudio,
    plainJson,
    recordChat,
} = require("./script-helpers");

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

test("the chat says so for as long as the system mutes the microphone", async () => {
    for (const transport of ["websocket", "webrtc"]) {
        const { context, element, document, api } = loadSession();
        /** @type {string[]} */
        const chat = [];
        document.createElement = () => {
            return { ...fakeElement("p"), textContent: "" };
        };
        element("text-chat").appendChild = (line) => {
            chat.push(line.textContent);
            line.remove = () => chat.splice(chat.indexOf(line.textContent), 1);
        };
        const { AppState } = context;
        api.transportMode = transport;
        let track;
        const startWith = (muted) => {
            const listeners = {};
            track = {
                muted,
                getSettings: () => ({}),
                addEventListener: (type, listener) => (listeners[type] = listener),
                mute(on) {
                    this.muted = on;
                    listeners[on ? "mute" : "unmute"]?.();
                },
            };
            const stream = { getAudioTracks: () => [track], getTracks: () => [track] };
            AppState.liveAudioInputManager.stream = transport === "websocket" ? stream : null;
            AppState.liveAudioInputManager.updateAudioInterval = async () => {};
            api.webRtcManager = { micStream: transport === "webrtc" ? stream : null, startMicrophone: async () => {}, stopMicrophone() {} };
            context.micOffBtnClick();
            return flush();
        };
        const shown = () => chat.filter((text) => text.startsWith("The microphone is muted by the system")).length;

        await startWith(false);
        assert.equal(shown(), 0, transport);
        track.mute(true);
        assert.equal(shown(), 1, transport);
        track.mute(false);
        assert.equal(shown(), 0, transport);
        track.mute(true);
        context.micBtnClick();
        assert.equal(shown(), 0, `${transport}, mic off`);

        await startWith(true); // Muted before the mic was turned on.
        assert.equal(shown(), 1, transport);
        await startWith(false); // Another microphone.
        assert.equal(shown(), 0, `${transport}, switched`);
    }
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
    mic.fails[1](namedError("AbortError"));
    await flush();
    assert.equal(dialogText(), "Could not start the microphone: AbortError");
});

test("a blocked, missing or busy microphone or camera says what to do, whatever the browser's message", async () => {
    let cameraError;
    const { context, mic, dialogText } = loadSession({
        LiveVideoManager: class extends FakeFrameSource {
            stopWebcam() {}
            async startWebcam() {
                throw cameraError;
            }
        },
        LiveScreenManager: class extends FakeFrameSource {
            stopCapture() {}
        },
    });
    // Firefox's messages.
    const blocked = namedError("NotAllowedError", "The request is not allowed by the user agent or the platform.");
    const missing = namedError("NotFoundError", "The object can not be found here.");
    const allow =
        "Allow it in the browser's settings for this site (beside the page's address) " +
        "and in the system's privacy settings, then try again.";

    context.micOffBtnClick();
    mic.fails[0](blocked);
    await flush();
    assert.equal(dialogText(), `Could not start the microphone: access to the microphone is blocked. ${allow}`);
    context.micOffBtnClick();
    mic.fails[1](missing);
    await flush();
    assert.equal(dialogText(), "Could not start the microphone: no microphone was found. Connect one and try again.");
    context.micOffBtnClick();
    mic.fails[2](namedError("NotReadableError", "Could not start audio source")); // Chrome's message.
    await flush();
    assert.equal(
        dialogText(),
        "Could not start the microphone: another app or tab may be using the microphone. Turn it off there, or pick another one, then try again."
    );

    cameraError = blocked;
    await context.startCameraCapture();
    assert.equal(dialogText(), `Could not start the camera: access to the camera is blocked. ${allow}`);
    cameraError = missing;
    await context.startCameraCapture();
    assert.equal(dialogText(), "Could not start the camera: no camera was found. Connect one and try again.");
    cameraError = namedError("NotReadableError", "Starting videoinput failed");
    await context.startCameraCapture();
    assert.equal(
        dialogText(),
        "Could not start the camera: another app or tab may be using the camera. Turn it off there, or pick another one, then try again."
    );
});

test("the screen button is hidden where the browser can't share a screen", () => {
    const loadPage = (mediaDevices) => {
        let load = () => {};
        const { element } = loadApp({
            window: {
                location: { protocol: "https:", host: "localhost" },
                isSecureContext: true,
                addEventListener: (type, handler) => {
                    if (type === "DOMContentLoaded") load = handler;
                },
            },
            navigator: { mediaDevices: { addEventListener() {}, enumerateDevices: async () => [], ...mediaDevices } },
            requestAnimationFrame: () => 0,
        });
        load();
        return element("screenBtn").hidden;
    };
    assert.equal(loadPage({}), true); // E.g. Chrome on Android
    assert.equal(loadPage({ getDisplayMedia() {} }), false);
});

test("an insecure page says why at load, and why the camera can't start", async () => {
    // Plain http from another machine: browsers hide navigator.mediaDevices,
    // so getUserMedia fails with a TypeError about undefined.
    const loadHandlers = [];
    const window = {
        location: { protocol: "http:", host: "192.168.1.5:8080" },
        isSecureContext: false,
        addEventListener: (type, handler) => type === "DOMContentLoaded" && loadHandlers.push(handler),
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
    cameraError = namedError("AbortError");
    await context.startCameraCapture();
    assert.equal(dialogText(), "Could not start the camera: AbortError");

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
    const stream = fakeStream(null, "mic");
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

test("switching to a microphone whose level meter fails hides the old one's meter", async () => {
    const { context, element } = loadApp({
        navigator: {},
        requestAnimationFrame: () => 0,
        LiveAudioInputManager: class {
            async updateAudioInterval() {
                this.stream = fakeStream(null, this.deviceId?.exact);
            }
            recordChunk() {}
        },
        MicLevelMeter: class {
            start(stream) {
                if (stream.id === "broken") throw new Error("no audio device");
            }
        },
    });
    context.AppState.geminiLiveApi.transportMode = "websocket";
    element("micLevel").hidden = true;
    const settle = () => new Promise((resolve) => setImmediate(resolve));

    context.micOffBtnClick();
    await settle();
    assert.equal(element("micLevel").hidden, false);

    element("audioSource").value = "broken";
    context.newMicSelected();
    await settle();
    assert.equal(element("micLevel").hidden, true);
    assert.equal(element("micBtn").hidden, false); // The mic itself stays on.
});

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
        prompts[0].resolve(fakeStream(null, "first")); // The superseded prompt is granted.
        await settle();
        assert.equal(element("micLevel").hidden, true);
        assert.deepEqual(meterStreams, []);

        prompts[1].resolve(fakeStream(null, "second"));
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
        clearTimeout() {},
    });
    const mic = { starts: 0, stops: 0 };
    const frames = { camera: 0, screen: 0 };
    const meterStreams = [];
    const { context, element } = loadApp({
        navigator: {},
        clearInterval,
        clearTimeout,
        requestAnimationFrame: () => 0,
        GeminiLiveAPI,
        LiveAudioInputManager: class {
            stream = fakeStream(null, "websocket mic");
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

    // WebRTC that can't connect needs a new connection for it, with or without a handle.
    element("micBtn").hidden = false;
    element("micOffBtn").hidden = true;
    const resumed = [];
    api.resume = async (handle) => resumed.push(handle);
    for (const handle of ["h1", ""]) {
        api.transportMode = "webrtc";
        api.fallBackToWebSocketMedia(handle);
        await new Promise((resolve) => setImmediate(resolve));
    }
    assert.deepEqual(resumed, ["h1", ""]);
    assert.equal(mic.starts, 3);
    assert.equal(element("active-transport").textContent, "WebSocket");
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

test("a microphone and a camera that stop together are both named, unless the first message was closed", () => {
    for (const first of ["microphone", "camera"]) {
        for (const open of [true, false]) {
            const { context, element, webRtc, dialogText } = loadWithWebRtcManager();
            const end = {
                microphone: () => webRtc.onMicrophoneEnded(),
                camera: () => context.AppState.liveVideoManager.onEnded({ kind: "video" }),
            };
            const second = first === "camera" ? "microphone" : "camera";
            element("micBtn").hidden = false;
            element("cameraBtn").hidden = false;
            end[first]();
            assert.match(dialogText(), new RegExp(`^The ${first} stopped`));
            element("dialog").open = open;
            end[second]();
            assert.match(dialogText(), open ? /^The microphone and the camera stopped/ : new RegExp(`^The ${second} stopped`));
        }
    }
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
    element("screenBtn").hidden = true;
    element("stopScreenBtn").hidden = false;
    context.AppState.liveScreenManager.onEnded(screen);
    assert.deepEqual(webRtc.detached, [camera, screen]);
    assert.equal(element("screenBtn").hidden, false);
    assert.equal(element("stopScreenBtn").hidden, true);
    assert.equal(dialogText(), undefined); // The user ended the share themselves.
});

test("picking another camera switches to it at once if the camera is on", async () => {
    const calls = [];
    const { context, element } = loadSession({
        LiveVideoManager: class extends FakeFrameSource {
            stopWebcam() {
                calls.push("stop");
            }
            async startWebcam() {
                calls.push(`start ${this.deviceId?.exact}`);
            }
        },
        LiveScreenManager: class extends FakeFrameSource {
            stopCapture() {}
        },
    });
    element("cameraBtn").hidden = true;
    element("cameraSource").value = "front";
    context.newCameraSelected();
    await flush();
    assert.deepEqual(calls, []);

    context.cameraOffBtnClick();
    element("cameraSource").value = "back";
    context.newCameraSelected();
    await flush();
    assert.deepEqual(calls, ["stop", "start front", "stop", "start back"]);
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
                this.stream = fakeStream(tracks.camera);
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
                this.stream = fakeStream({ kind: "video" });
                if (sendFrames) this.startSendingFrames();
            }
        },
        LiveScreenManager: class extends FakeFrameSource {
            stopCapture() {
                this.stream = null;
            }
            async startCapture({ sendFrames }) {
                await prompt();
                this.stream = fakeStream({ kind: "video" });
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
                this.stream = fakeStream(tracks.screen);
                return true;
            }
        },
    });
    context.AppState.geminiLiveApi.transportMode = "webrtc";
    context.AppState.liveVideoManager.stream = fakeStream(tracks.camera);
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
    assert.equal(element("screenBtn").hidden, false);
    assert.equal(element("stopScreenBtn").hidden, true);
    assert.equal(dialogText(), "Could not share the screen: sender rejected track");
});

test("Stop sharing replaces Share screen while a share is on, and stops the WebRTC video", async () => {
    let attached = Promise.resolve();
    const { context, element, webRtc, dialogText } = loadWithWebRtcManager({
        navigator: {},
        requestAnimationFrame: () => 0,
        LiveVideoManager: class extends FakeFrameSource {
            stopWebcam() {}
            async startWebcam() {
                this.stream = fakeStream({ kind: "video" });
            }
        },
        LiveScreenManager: class extends FakeFrameSource {
            stopCapture() {
                this.stream = null;
            }
            async startCapture() {
                this.stream = fakeStream({ kind: "video" });
                return true;
            }
        },
    });
    context.AppState.geminiLiveApi.transportMode = "webrtc";
    webRtc.attachVideoStream = (stream) => {
        webRtc.videoTrack = stream.getVideoTracks()[0];
        return attached;
    };
    const screen = context.AppState.liveScreenManager;
    const shown = () => ["screenBtn", "stopScreenBtn"].filter((id) => !element(id).hidden).join();
    element("stopScreenBtn").hidden = true;

    await context.startScreenCapture();
    assert.equal(shown(), "stopScreenBtn");
    const track = webRtc.videoTrack;
    context.stopScreenBtnClick();
    assert.equal(shown(), "screenBtn");
    assert.equal(screen.stream, null);
    assert.deepEqual(webRtc.detached, [track]);

    // Stopped while the track is still being attached: the attach's late failure says nothing.
    let failAttach;
    attached = new Promise((resolve, reject) => (failAttach = reject));
    const start = context.startScreenCapture();
    await flush();
    context.stopScreenBtnClick();
    failAttach(new Error("InvalidStateError: track stopped"));
    await start;
    assert.equal(shown(), "screenBtn");
    assert.equal(webRtc.videoTrack, null);
    assert.equal(dialogText(), undefined);

    // The camera takes over from a share.
    attached = Promise.resolve();
    await context.startScreenCapture();
    assert.equal(shown(), "stopScreenBtn");
    await context.startCameraCapture();
    assert.equal(shown(), "screenBtn");

    // A phone that can't share: starting the camera doesn't bring the button back.
    element("screenBtn").hidden = true;
    await context.startCameraCapture();
    assert.equal(shown(), "");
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
                this.stream = fakeStream(track);
            }
        },
        LiveScreenManager: class extends FakeFrameSource {
            stopCapture() {
                this.stream = null;
            }
            async startCapture() {
                this.stream = fakeStream(scrTrack);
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
                this.stream = fakeStream(camTracks[prompts.findIndex((p) => p.gen === gen)]);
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
        const stream = fakeStream(null, `mic-${starts.length + 1}`);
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
                this.stream = fakeStream(null, `ws-mic-${gen}`);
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
    // parseInt read "-5" as -5 and "2e3" as 2: a 1024 px JPEG every few ms.
    for (const typed of ["-5", "2e3", "3", ""]) {
        element("videoInterval").value = typed;
        await context.startCameraCapture();
        await context.startScreenCapture();
    }
    assert.deepEqual(plainJson(started), [
        ["camera", 1000],
        ["screen", 1000],
        ["camera", 2000],
        ["screen", 2000],
        ["camera", 100],
        ["screen", 100],
        ["camera", 1000],
        ["screen", 1000],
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
    document.createElement = () => fakeElement("");
    // An md-select-option holds its label in a headline <div>.
    const options = (id) => () => element(id).children.map((option) => option.firstElementChild.textContent);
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

test("a refresh keeps the options of the devices that are still there, so an open menu stays usable", async () => {
    let mics = [];
    const { context, element, document } = loadApp({
        navigator: {
            mediaDevices: {
                enumerateDevices: async () =>
                    mics.map(([deviceId, label]) => ({ kind: "audioinput", deviceId, label })),
            },
        },
        requestAnimationFrame: () => 0,
    });
    document.createElement = () => fakeElement("");
    const refresh = async (...list) => {
        mics = list;
        await context.refreshDeviceLists();
        const options = [...element("audioSource").children];
        assert.deepEqual(options.map((o) => [o.value, o.firstElementChild.textContent]), list);
        return options;
    };
    const [builtIn, usb] = await refresh(["built-in", "Built-in mic"], ["usb", "USB mic"]);
    const moved = [];
    for (const option of [builtIn, usb]) option.remove = () => moved.push(option.value);

    assert.deepEqual(await refresh(["built-in", "Built-in mic"], ["usb", "USB mic"]), [builtIn, usb]);
    const [headset, ...others] = await refresh(["headset", "Headset"], ["built-in", "Built-in"], ["usb", "USB mic"]);
    assert.deepEqual(others, [builtIn, usb]);
    assert.deepEqual(moved, []); // Moving an option closes the menu too.
    usb.remove = fakeElement("").remove;
    assert.deepEqual(await refresh(["headset", "Headset"], ["built-in", "Built-in"]), [headset, builtIn]);
});

test("the device menus show the camera and microphone in use, not the first in the list", async () => {
    const device = (kind, deviceId) => ({ kind, deviceId, label: deviceId });
    const { context, element, document } = loadApp({
        navigator: {
            mediaDevices: {
                enumerateDevices: async () => [
                    device("videoinput", "cam-1"),
                    device("videoinput", "cam-2"),
                    device("audioinput", "mic-1"),
                    device("audioinput", "mic-2"),
                    device("audioinput", "mic-3"),
                ],
            },
        },
        requestAnimationFrame: () => 0,
    });
    document.createElement = () => fakeElement("");
    const shown = async () => {
        await context.refreshDeviceLists();
        return [element("cameraSource").value, element("audioSource").value];
    };
    const { AppState } = context;
    assert.deepEqual(await shown(), ["cam-1", "mic-1"]);
    // Picked in the browser's prompt, which the first start leaves open.
    const capture = (deviceId) => ({ getTracks: () => [{ getSettings: () => ({ deviceId }) }] });
    AppState.liveVideoManager.stream = capture("cam-2");
    AppState.liveAudioInputManager.stream = capture("mic-2");
    assert.deepEqual(await shown(), ["cam-2", "mic-2"]);
    AppState.liveVideoManager.stream = null; // Turned off: the next start uses the same one.
    AppState.liveAudioInputManager.stream = null;
    assert.deepEqual(await shown(), ["cam-2", "mic-2"]);
    AppState.geminiLiveApi.transportMode = "webrtc";
    AppState.geminiLiveApi.webRtcManager = { micStream: capture("mic-3") };
    assert.deepEqual(await shown(), ["cam-2", "mic-3"]);
});

const DEVICE_MENUS = ["audioSource", "cameraSource", "speaker"];

/** A microphone, camera and speaker for each name; "" is what a browser lists before it allows access. */
function listedDevices(...names) {
    return ["audioinput", "videoinput", "audiooutput"].flatMap((kind) =>
        names.map((name) => ({ kind, deviceId: name && `${kind}-${name}`, label: name }))
    );
}

/** What the DEVICE_MENUS hold when each shows the device of that name. */
function deviceIds(name) {
    return listedDevices(name).map(({ deviceId }) => deviceId);
}

/** Loads the page with `browser.devices` plugged in, and returns what its device menus show and ask for. */
async function loadDevicePage(browser) {
    const { context, element, document } = loadApp({
        localStorage: browser.storage,
        window: {
            location: { protocol: "http:", host: "localhost:1234" },
            addEventListener() {},
            AudioContext: class {
                setSinkId() {}
            },
        },
        navigator: { mediaDevices: { enumerateDevices: async () => browser.devices } },
    });
    element("video_player").setSinkId = async () => {};
    document.createElement = () => fakeElement("");
    for (const id of DEVICE_MENUS) element(id).value = "";
    const restored = context.restoreSettings();
    await context.refreshDeviceLists();
    await restored;
    const { AppState } = context;
    AppState.geminiLiveApi.transportMode = "webrtc";
    AppState.micLevelMeter = { start() {}, stop() {} };
    AppState.liveAudioInputManager.disconnectMicrophone = () => {};
    const asked = [];
    // Opens the device of that name, whatever the page asks for.
    const use = (name) => {
        const [mic, camera] = deviceIds(name).map((deviceId) => ({
            getTracks: () => [{ getSettings: () => ({ deviceId }) }],
            getAudioTracks: () => [],
        }));
        AppState.geminiLiveApi.webRtcManager.micStream = name ? mic : null;
        AppState.liveVideoManager.stream = name ? camera : null;
    };
    Object.assign(AppState.geminiLiveApi.webRtcManager, {
        startMicrophone: async (deviceId) => asked.push(deviceId),
        attachVideoStream: async () => {},
        detachVideoStream() {},
        stopMicrophone() {},
    });
    AppState.liveVideoManager.stopWebcam = () => {};
    AppState.liveScreenManager.stopCapture = () => {};
    AppState.liveVideoManager.startWebcam = async () => asked.push(AppState.liveVideoManager.deviceId);
    return {
        context,
        element,
        use,
        shown: () => DEVICE_MENUS.map((id) => element(id).value),
        pick(name) {
            deviceIds(name).forEach((deviceId, i) => {
                const menu = element(DEVICE_MENUS[i]);
                menu.value = deviceId;
                for (const listener of menu.listeners.change) listener();
            });
        },
        async plugIn(...names) {
            browser.devices = listedDevices(...names);
            await context.refreshDeviceLists();
            await flush();
        },
        async start() {
            asked.length = 0;
            context.micOffBtnClick();
            context.cameraOffBtnClick();
            await flush();
            return plainJson(asked);
        },
        async stop() {
            use("");
            context.micBtnClick();
            context.cameraBtnClick();
            await flush();
        },
    };
}

test("the picked microphone, camera and speaker come back after a reload, if they are still there", async () => {
    const browser = { storage: fakeStorage(), devices: listedDevices("first", "second") };
    let page = await loadDevicePage(browser);
    assert.deepEqual(page.shown(), deviceIds("first"));
    page.pick("second");

    page = await loadDevicePage(browser);
    assert.deepEqual(page.shown(), deviceIds("second"));
    assert.equal(page.context.AppState.liveAudioOutputManager.sinkId, "audiooutput-second");
    assert.deepEqual(await page.start(), [{ exact: "audioinput-second" }, { exact: "videoinput-second" }]);

    browser.devices = listedDevices(""); // Firefox lists no IDs until the page has used a device.
    page = await loadDevicePage(browser);
    assert.deepEqual(await page.start(), [{ ideal: "audioinput-second" }, { ideal: "videoinput-second" }]);
    await page.plugIn("first", "second");
    assert.deepEqual(page.shown(), deviceIds("second"));

    browser.devices = listedDevices("first"); // Unplugged since.
    page = await loadDevicePage(browser);
    assert.deepEqual(page.shown(), deviceIds("first"));
    assert.notEqual(page.context.AppState.liveAudioOutputManager.sinkId, "audiooutput-second");
    browser.devices = listedDevices("first", "second"); // And back on the next visit.
    assert.deepEqual((await loadDevicePage(browser)).shown(), deviceIds("second"));
});

test("the picked microphone, camera and speaker come back when they are plugged in again", async () => {
    const browser = { storage: fakeStorage(), devices: listedDevices("first", "second") };
    let page = await loadDevicePage(browser);
    page.pick("second");
    await page.plugIn("first");
    assert.deepEqual(page.shown(), deviceIds("first"));
    await page.plugIn("first", "second");
    assert.deepEqual(page.shown(), deviceIds("second"));
    assert.equal(page.context.AppState.liveAudioOutputManager.sinkId, "audiooutput-second");

    // A microphone and camera in use stay until they are turned off.
    await page.plugIn("first");
    page.use("first");
    await page.start();
    await page.plugIn("first", "second");
    assert.deepEqual(page.shown(), ["audioinput-first", "videoinput-first", "audiooutput-second"]);
    await page.stop();
    assert.deepEqual(page.shown(), deviceIds("second"));
});

test("another microphone and camera chosen in the browser's prompt replace the picked ones", async () => {
    const browser = { storage: fakeStorage(), devices: listedDevices("first", "second") };
    (await loadDevicePage(browser)).pick("second");

    browser.devices = listedDevices("");
    let page = await loadDevicePage(browser);
    page.use("first");
    browser.devices = listedDevices("first", "second");
    await page.start();
    await page.stop();
    assert.deepEqual(page.shown(), ["audioinput-first", "videoinput-first", "audiooutput-second"]);
    page = await loadDevicePage(browser);
    assert.deepEqual(page.shown(), ["audioinput-first", "videoinput-first", "audiooutput-second"]);

    // With the picked ones unplugged, the prompt couldn't offer them: they still come back.
    page.pick("second");
    browser.devices = listedDevices("");
    page = await loadDevicePage(browser);
    page.use("first");
    browser.devices = listedDevices("first");
    await page.start();
    await page.stop();
    assert.deepEqual(page.shown(), deviceIds("first"));
    await page.plugIn("first", "second");
    assert.deepEqual(page.shown(), deviceIds("second"));
});

test("the Speaker menu switches the audio player and the video element, and follows a speaker that goes away", async () => {
    const speaker = (deviceId) => ({ kind: "audiooutput", deviceId, label: deviceId });
    let speakers = [speaker("")]; // Before the user allows the microphone.
    class AudioContext {
        setSinkId() {}
    }
    const app = (window) =>
        loadApp({
            window: { location: { protocol: "http:", host: "localhost:1234" }, addEventListener() {}, ...window },
            navigator: { mediaDevices: { enumerateDevices: async () => speakers } },
            requestAnimationFrame: () => 0,
            console: { log() {}, error() {} },
        });
    const { context, element, document } = app({ AudioContext });
    document.querySelector = (selector) => element(selector.slice(1));
    const menu = element("speaker");
    const switches = [];
    element("video_player").setSinkId = async (id) => {
        if (id === "busy") throw new Error("device in use");
        switches.push(id);
    };
    context.initDOMEventListeners();
    const pick = async (id) => {
        menu.value = id;
        menu.listeners.change[0]();
        await flush();
    };
    const player = context.AppState.liveAudioOutputManager;

    await context.refreshDeviceLists();
    assert.equal(menu.hidden, true);

    speakers = ["default", "headset", "busy"].map(speaker);
    await context.refreshDeviceLists();
    assert.deepEqual([menu.hidden, menu.value], [false, "default"]);
    assert.deepEqual(switches, []); // Already on the default.

    await pick("headset");
    assert.deepEqual([player.sinkId, switches], ["headset", ["headset"]]);
    await context.refreshDeviceLists();
    assert.deepEqual([menu.value, switches.length], ["headset", 1]);

    speakers = [speaker("default"), speaker("busy")];
    await context.refreshDeviceLists();
    assert.deepEqual([menu.value, player.sinkId, switches], ["default", "", ["headset", ""]]);

    await pick("busy");
    assert.equal(element("dialogMessage").textContent, "Could not switch the speaker: device in use");

    // Firefox and Safari: the video element can switch, the audio player can't.
    const other = app({ AudioContext: class {} });
    other.element("video_player").setSinkId = async () => {};
    await other.context.refreshDeviceLists();
    assert.equal(other.element("speaker").hidden, true);
});

test("Connect says that the avatar video can't be saved over WebRTC, if there is one", () => {
    const LIVE = "gemini-3.8-live";
    for (const [transport, saved, answers, model, notes] of [
        ["webrtc", true, "VIDEO", LIVE, 1],
        ["webrtc", false, "VIDEO", LIVE, 0],
        ["websocket", true, "VIDEO", LIVE, 0],
        ["webrtc", true, "AUDIO", LIVE, 0],
        ["webrtc", true, "TEXT", LIVE, 0],
        ["webrtc", true, "VIDEO", "gemini-live-2.5-flash-native-audio", 0],
    ]) {
        const { context, element } = loadApp({
            getAvatarVideoElement: () => null, // From live-media-manager.js.
            // connectBtnClick configures the session through many setters.
            GeminiLiveAPI: class extends FakeGeminiLiveAPI {
                constructor(...args) {
                    super(...args);
                    return new Proxy(this, { get: (target, name) => (name in target ? target[name] : () => {}) });
                }
            },
        }, { radios: [{ ...fakeElement("radio"), value: answers, checked: true }] });
        context.AppState.liveAudioOutputManager.resume = () => {};
        context.AppState.liveVideoOutputManager.initMediaSource = () => {};
        element("liveApiModel").value = model;
        element("location").value = "us";
        element("envApiHost").value = "autopush";
        element("transportMode").value = transport;
        element("saveAvatarVideo").checked = saved;
        const chat = recordChat(element);
        context.connectBtnClick();
        const found = chat.text().filter((text) => /can't be saved over WebRTC/.test(text));
        assert.equal(found.length, notes, `${transport}, box ticked: ${saved}, ${answers} from ${model}`);
    }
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
    const lines = [];
    // addMessageToChat() fills the line before it adds it to the chat, to scroll all of it into view.
    document.createElement = () => {
        const node = fakeElement("");
        node.children = [];
        node.append = (...nodes) => node.children.push(...nodes.filter((child) => typeof child !== "string"));
        node.removeAttribute = (name) => {
            delete node[name];
        };
        return node;
    };
    element("text-chat").appendChild = (line) => lines.push({ ...line, children: [...line.children] });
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
    assert.equal(lines[0].dataset.passing, ""); // A reload would restore the line without its links.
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
    assert.match(lines[0].textContent, /^Download the avatar video before you connect again/);
    assert.deepEqual(lines[1].children.map((link) => link.href), ["blob:3", "blob:4"]);
    context.connectBtnClick();
    assert.deepEqual(urls.revoked, ["blob:1", "blob:2", "blob:3", "blob:4"]);
});
