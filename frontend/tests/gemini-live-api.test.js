const test = require("node:test");
const assert = require("node:assert/strict");
const { loadScript } = require("./load-script");

class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 3;
    constructor() {
        this.readyState = FakeWebSocket.OPEN;
        this.sent = [];
    }
    send(data) {
        this.sent.push(JSON.parse(data));
    }
}

// Timeouts are recorded rather than run, so tests can fire them on demand.
const timers = [];
// Recorded, not run: the bandwidth meter's interval would keep the test alive.
const intervals = [];
// The page's elements, created on first lookup with the HTML's initial text.
const elements = new Map();
const element = (id) => {
    if (!elements.has(id)) elements.set(id, { textContent: "0.00" });
    return elements.get(id);
};
const { GeminiLiveAPI, GeminiLiveResponseMessage } = loadScript(
    "gemini-live-api.js",
    ["GeminiLiveAPI", "GeminiLiveResponseMessage"],
    {
        WebSocket: FakeWebSocket,
        document: { getElementById: element },
        setInterval: (fn) => intervals.push(fn),
        clearInterval: () => {},
        setTimeout: (fn, ms) => timers.push({ fn, ms, cleared: false }),
        clearTimeout: (id) => {
            if (timers[id - 1]) timers[id - 1].cleared = true;
        },
    }
);

// Values created inside the VM context have that context's prototypes, which
// strict deep equality rejects; copy them into this realm first.
const plain = (value) => JSON.parse(JSON.stringify(value));
const types = (events) => plain(events.map((e) => e.type));

test("session IDs are UUIDs even where crypto.randomUUID is missing", () => {
    // Plain http from another machine isn't a secure context, so browsers
    // leave out crypto.randomUUID; getRandomValues is always there. Calling
    // randomUUID at construction used to stop the whole page from loading.
    const insecure = loadScript("gemini-live-api.js", ["GeminiLiveAPI", "randomId"], {
        crypto: { getRandomValues: (array) => globalThis.crypto.getRandomValues(array) },
    });
    const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    const api = new insecure.GeminiLiveAPI("ws://host/ws", "/api/control", "/api/post_endpoint");
    assert.match(api.sessionId, uuidV4);
    const ids = new Set(Array.from({ length: 100 }, () => insecure.randomId()));
    assert.equal(ids.size, 100);
    for (const id of ids) assert.match(id, uuidV4);

    // Where randomUUID exists, it's used as is.
    const secure = loadScript("gemini-live-api.js", ["randomId"], { crypto: { randomUUID: () => "from-randomUUID" } });
    assert.equal(secure.randomId(), "from-randomUUID");
});

test("parseAll returns every event in a message, in order", () => {
    const events = GeminiLiveResponseMessage.parseAll({
        serverContent: {
            outputTranscription: { text: "five." },
            turnComplete: true,
        },
        usageMetadata: { totalTokenCount: 42 },
    });
    assert.deepEqual(types(events), ["OUTPUT_TRANSCRIPTION", "END_OF_TURN", "USAGE"]);
    assert.equal(events[0].data, "five.");
    assert.equal(events[2].data.totalTokenCount, 42);
});

test("parseAll emits one event per model turn part", () => {
    const events = GeminiLiveResponseMessage.parseAll({
        serverContent: {
            modelTurn: {
                parts: [
                    { inlineData: { mimeType: "audio/pcm;rate=24000", data: "AAA=" } },
                    { inlineData: { mimeType: "video/mp4", data: "BBB=" } },
                    { text: "hi" },
                ],
            },
        },
    });
    assert.deepEqual(types(events), ["AUDIO", "VIDEO", "TEXT"]);
    assert.equal(events[1].mimeType, "video/mp4");
});

test("parseAll classifies inline media MIME types case-insensitively with parameters", () => {
    const events = GeminiLiveResponseMessage.parseAll({
        serverContent: {
            modelTurn: {
                parts: [
                    { inlineData: { mimeType: "Image/JPEG; charset=binary", data: "AAA=" } },
                    { inlineData: { mimeType: " Video/MP4 ; codecs=avc1", data: "BBB=" } },
                    { inlineData: { mime_type: "VIDEO/JPEG2000; rate=30", data: "CCC=" } },
                    { inlineData: { mimeType: "AUDIO/PCM; rate=24000", data: "DDD=" } },
                ],
            },
        },
    });
    assert.deepEqual(types(events), ["VIDEO", "VIDEO", "VIDEO", "AUDIO"]);
    assert.equal(events[0].mimeType, "Image/JPEG; charset=binary");
    assert.equal(events[1].mimeType, "Video/MP4 ; codecs=avc1");
    assert.equal(events[2].mimeType, "VIDEO/JPEG2000; rate=30");
    assert.equal(events[3].mimeType, "AUDIO/PCM; rate=24000");
});

test("parseAll ignores empty or whitespace-only inline media data and trims padded base64", () => {
    const events = GeminiLiveResponseMessage.parseAll({
        serverContent: {
            modelTurn: {
                parts: [
                    { inlineData: { mimeType: "audio/pcm;rate=24000", data: "" } },
                    { inlineData: { mimeType: "audio/pcm;rate=24000", data: "   \t\r\n" } },
                    { inline_data: { mime_type: "video/mp4", data: "   " } },
                    { video: { mimeType: "image/jpeg", data: "\u00a0" } },
                    { inlineData: { mimeType: "audio/pcm;rate=24000", data: "  AAA=\n" } },
                    { inline_data: { mime_type: "image/png", data: "\tBBB= " } },
                    { text: "  keep spaces  " },
                ],
            },
        },
    });
    assert.deepEqual(types(events), ["AUDIO", "VIDEO", "TEXT"]);
    assert.equal(events[0].data, "AAA=");
    assert.equal(events[0].mimeType, "audio/pcm;rate=24000");
    assert.equal(events[1].data, "BBB=");
    assert.equal(events[1].mimeType, "image/png");
    assert.equal(events[2].data, "  keep spaces  ");
});

test("parseAll accepts snake_case and reads the WebRTC answer", () => {
    const events = GeminiLiveResponseMessage.parseAll({
        setup_complete: { session_id: "s-1", rtc_setup_complete: { answer_sdp: "v=0" } },
    });
    assert.deepEqual(types(events), ["SETUP COMPLETE"]);
    assert.equal(events[0].answerSdp, "v=0");
    assert.equal(events[0].sessionId, "s-1");
});

test("parseAll handles the remaining server message types", () => {
    const events = GeminiLiveResponseMessage.parseAll({
        serverContent: {
            generationStarted: { generationId: "1" },
            inputTranscription: { finished: true },
            interrupted: true,
        },
        toolCall: { functionCalls: [{ id: "c1", name: "f", args: {} }] },
        toolCallCancellation: { ids: ["c0"] },
        goAway: { timeLeft: "10s" },
        sessionResumptionUpdate: { newHandle: "h1", resumable: true },
    });
    assert.deepEqual(types(events), [
        "FUNCTION_CALL",
        "FUNCTION_CALL_CANCELLATION",
        "GENERATION_STARTED",
        "INPUT_TRANSCRIPTION",
        "INTERRUPT",
        "RESUMPTION",
        "GO_AWAY",
    ]);
    assert.equal(events[3].finished, true);
    assert.equal(events[5].data, "h1");
});

test("parseAll reads the server's voice activity frames", () => {
    // As the real endpoint sends them (cycle 107 probe), in either case.
    const start = GeminiLiveResponseMessage.parseAll({
        voiceActivity: { type: "ACTIVITY_START", audioOffset: "0.200s" },
    });
    assert.deepEqual(types(start), ["VOICE_ACTIVITY"]);
    assert.equal(start[0].data, "ACTIVITY_START");
    assert.equal(start[0].audioOffset, "0.200s");

    const end = GeminiLiveResponseMessage.parseAll({ voice_activity: { type: "ACTIVITY_END", audio_offset: "20.640s" } });
    assert.deepEqual(types(end), ["VOICE_ACTIVITY"]);
    assert.equal(end[0].data, "ACTIVITY_END");
    assert.equal(end[0].audioOffset, "20.640s");

    // A frame without a type, or with a malformed one, is skipped.
    for (const voiceActivity of [{}, { type: 3 }, null, "ACTIVITY_END"]) {
        assert.deepEqual(types(GeminiLiveResponseMessage.parseAll({ voiceActivity })), []);
    }
});

test("parseAll ignores resumption updates without a handle", () => {
    const events = GeminiLiveResponseMessage.parseAll({
        sessionResumptionUpdate: { resumable: false },
        serverContent: { generationComplete: true },
    });
    assert.equal(events.length, 0);
});

test("parseAll skips malformed parts and keeps the rest of the message", () => {
    const events = GeminiLiveResponseMessage.parseAll({
        setupComplete: { sessionId: 7 },
        serverContent: {
            modelTurn: {
                parts: [
                    null,
                    "text",
                    { inlineData: { mimeType: 5, data: "AAA=" } },
                    { inlineData: { mimeType: "video/mp4", data: { bad: 1 } } },
                    { text: ["not", "a", "string"] },
                    { text: "hi" },
                ],
            },
            outputTranscription: { text: 3 },
            turnComplete: true,
        },
    });
    assert.deepEqual(types(events), [
        "SETUP COMPLETE",
        "AUDIO",
        "TEXT",
        "OUTPUT_TRANSCRIPTION",
        "END_OF_TURN",
    ]);
    assert.equal(events[0].sessionId, "");
    assert.equal(events[1].mimeType, "");
    assert.equal(events[2].data, "hi");
    assert.equal(events[3].data, "");
});

test("parseAll ignores parts, calls and ids that aren't lists", () => {
    const events = GeminiLiveResponseMessage.parseAll({
        serverContent: { modelTurn: { parts: { text: "x" } } },
        toolCall: { functionCalls: { id: "c1" } },
        toolCallCancellation: { ids: "c0" },
        goAway: { timeLeft: 10 },
    });
    assert.deepEqual(types(events), ["FUNCTION_CALL_CANCELLATION", "GO_AWAY"]);
    assert.deepEqual(plain(events[0].data), []);
    assert.equal(events[1].data, "");
});

test("parseAll drops function calls that aren't plain objects and keeps the rest", () => {
    const events = GeminiLiveResponseMessage.parseAll({
        toolCall: { functionCalls: [null, "f", 3, [], ["not-an-object"], { id: "c1", name: "f" }] },
    });
    assert.deepEqual(types(events), ["FUNCTION_CALL"]);
    assert.deepEqual(plain(events[0].data), [{ id: "c1", name: "f" }]);

    assert.deepEqual(
        types(GeminiLiveResponseMessage.parseAll({ toolCall: { functionCalls: [null, [], ["x"]] } })),
        []
    );
});

test("parseAll drops function calls without a non-empty string name", () => {
    const bad = [
        { id: "c0" },
        { id: "c1", name: "" },
        { id: "c2", name: "   " },
        { id: "c3", name: 42 },
        { id: "c4", name: { toString: null }, args: {} },
        { id: "c5", name: ["fn"] },
    ];
    const events = GeminiLiveResponseMessage.parseAll({
        toolCall: { functionCalls: [...bad, { id: "c6", name: "ok", args: { a: 1 } }] },
    });
    assert.deepEqual(types(events), ["FUNCTION_CALL"]);
    assert.deepEqual(plain(events[0].data), [{ id: "c6", name: "ok", args: { a: 1 } }]);

    assert.deepEqual(types(GeminiLiveResponseMessage.parseAll({ toolCall: { functionCalls: bad } })), []);
    assert.deepEqual(types(GeminiLiveResponseMessage.parseAll({ tool_call: { function_calls: bad } })), []);
});

test("a non-string resumption handle is ignored, not offered for a resume", () => {
    // A stored non-string handle made the resume's setup throw on .trim().
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    api.webSocket = new FakeWebSocket();
    api.enableSessionResumption = true;
    const received = [];
    api.onReceiveResponse = (message) => received.push(message.type);
    api.onConnectionStarted = () => {};
    api.onReceiveMessage({
        data: JSON.stringify({
            setupComplete: {},
            sessionResumptionUpdate: { newHandle: { id: "h1" } },
        }),
    });
    assert.deepEqual(received, ["SETUP COMPLETE"]);
    assert.equal(api.canResume(), false);

    api.onReceiveMessage({
        data: JSON.stringify({ sessionResumptionUpdate: { newHandle: "h2" } }),
    });
    assert.equal(api.latestResumptionHandle, "h2");
    assert.equal(api.canResume(), true);
});

test("tools put behavior on each function declaration, only for NON_BLOCKING", () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    api.setFunctionCall([{ name: "f" }, { name: "g" }]);
    api.toolBehavior = "BLOCKING";
    assert.deepEqual(plain(api._buildToolsConfig()), [
        { function_declarations: [{ name: "f" }, { name: "g" }] },
    ]);

    api.toolBehavior = "NON_BLOCKING";
    api.googleSearchEnabled = true;
    const tools = plain(api._buildToolsConfig());
    assert.deepEqual(Object.keys(tools[0]), ["googleSearch"]);
    assert.deepEqual(
        tools[1].function_declarations.map((d) => d.behavior),
        ["NON_BLOCKING", "NON_BLOCKING"]
    );
    assert.equal(tools[1].behavior, undefined);
});

test("empty functionCallDefinition omits function_declarations and skips fc_definition POST", async () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    api.setFunctionCall([]);
    assert.equal(api._buildToolsConfig(), null);

    api.googleSearchEnabled = true;
    assert.deepEqual(plain(api._buildToolsConfig()), [{ googleSearch: {} }]);

    let posted = 0;
    api.sendPostRequest = async () => {
        posted++;
        return {};
    };
    await api.setupFuncDeclarationToService("s1");
    assert.equal(posted, 0);
});

test("malformed entries in functionCallDefinition are filtered from tools config and fc_definition POST", async () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    const namedArray = Object.assign([], { name: "arr" });
    const nullProto = Object.assign(Object.create(null), { name: "null_proto" });
    const namedFn = function named() {};
    const valid = { name: "ok", description: "runs ok" };
    const invalidEntries = [
        null,
        undefined,
        123,
        "str",
        true,
        [],
        namedArray,
        namedFn,
        {},
        { name: "" },
        { name: "   " },
        { name: 123 },
        { name: null },
        { name: { toString: () => "coerced" } },
    ];

    api.setFunctionCall([valid, ...invalidEntries, nullProto]);
    api.toolBehavior = "BLOCKING";
    assert.deepEqual(plain(api._buildToolsConfig()), [
        { function_declarations: [{ name: "ok", description: "runs ok" }, { name: "null_proto" }] },
    ]);

    api.toolBehavior = "NON_BLOCKING";
    assert.deepEqual(plain(api._buildToolsConfig()), [
        {
            function_declarations: [
                { name: "ok", description: "runs ok", behavior: "NON_BLOCKING" },
                { name: "null_proto", behavior: "NON_BLOCKING" },
            ],
        },
    ]);

    const posted = [];
    api.sendPostRequest = async (_url, body) => {
        posted.push(body);
        return {};
    };
    await api.setupFuncDeclarationToService("s1");
    assert.deepEqual(plain(posted), [
        {
            objective: "fc_definition",
            session_id: "s1",
            functionDefinition: [{ name: "ok", description: "runs ok" }, { name: "null_proto" }],
        },
    ]);

    // A single valid declaration object is normalized into a one-element list.
    posted.length = 0;
    api.setFunctionCall({ name: "solo" });
    api.toolBehavior = "BLOCKING";
    assert.deepEqual(plain(api._buildToolsConfig()), [{ function_declarations: [{ name: "solo" }] }]);
    await api.setupFuncDeclarationToService("s1");
    assert.deepEqual(plain(posted), [
        { objective: "fc_definition", session_id: "s1", functionDefinition: [{ name: "solo" }] },
    ]);

    // When no valid declarations remain, omit tools (or keep only googleSearch) and skip POST.
    posted.length = 0;
    for (const bad of [invalidEntries, 123, "foo", true, {}, { name: "   " }, namedArray, namedFn]) {
        api.setFunctionCall(bad);
        api.googleSearchEnabled = false;
        api.toolBehavior = "BLOCKING";
        assert.equal(api._buildToolsConfig(), null);
        api.toolBehavior = "NON_BLOCKING";
        assert.equal(api._buildToolsConfig(), null);

        api.googleSearchEnabled = true;
        assert.deepEqual(plain(api._buildToolsConfig()), [{ googleSearch: {} }]);

        await api.setupFuncDeclarationToService("s1");
    }
    assert.equal(posted.length, 0);
});

test("realtime input is dropped until the server confirms setup", () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    api.webSocket = new FakeWebSocket();
    api.sendAudioMessage("AAA=");
    assert.equal(api.webSocket.sent.length, 0);

    api.onReceiveResponse = () => {};
    api.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) });
    api.sendAudioMessage("AAA=");
    api.sendTextMessage("hello");
    assert.equal(api.webSocket.sent.length, 2);
    assert.equal(api.webSocket.sent[0].realtime_input.media_chunks[0].data, "AAA=");
});

test("text and push-to-talk aren't sent until the server confirms setup", () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    api.webSocket = new FakeWebSocket();
    api.lastActivityAt = 0;
    assert.equal(api.sendTextMessage("hello"), false);
    assert.equal(api.sendVoiceActivityMessage(true), false);
    assert.equal(api.webSocket.sent.length, 0);
    assert.equal(api.lastActivityAt, 0); // Dropped input isn't activity.

    api.onReceiveResponse = () => {};
    api.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) });
    assert.equal(api.sendTextMessage("hello"), true);
    assert.equal(api.sendVoiceActivityMessage(true), true);
    assert.deepEqual(plain(api.webSocket.sent.map((m) => Object.keys(m.realtime_input || m))), [
        ["client_content"],
        ["activity_start"],
    ]);

    // During a resume there is no connection until the new one is set up.
    api.webSocket = null;
    assert.equal(api.sendVoiceActivityMessage(false), false);
});

test("audio_stream_end is sent as realtime input once set up", () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    api.webSocket = new FakeWebSocket();
    assert.equal(api.sendAudioStreamEnd(), false);
    assert.equal(api.webSocket.sent.length, 0);

    api.onReceiveResponse = () => {};
    api.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) });
    assert.equal(api.sendAudioStreamEnd(), true);
    assert.deepEqual(plain(api.webSocket.sent), [{ realtime_input: { audio_stream_end: true } }]);
});

test("onConnectionStarted runs on setupComplete", () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    let started = 0;
    api.onConnectionStarted = () => started++;
    api.onReceiveResponse = () => {};
    api.onReceiveMessage({ data: JSON.stringify({ serverContent: { turnComplete: true } }) });
    assert.equal(started, 0);
    api.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) });
    assert.equal(started, 1);
});

test("onConnectionStarted runs even if the setupComplete handler throws", () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    let started = 0;
    api.onConnectionStarted = () => started++;
    api.onReceiveResponse = () => {
        throw new Error("UI handler failed");
    };
    api.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) });
    assert.equal(started, 1);
});

test("a failing onConnectionStarted is reported, not left 'connecting'", () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    const errors = [];
    const handled = [];
    api.onErrorMessage = (message) => errors.push(message);
    api.onReceiveResponse = (message) => handled.push(message.type);
    api.onConnectionStarted = () => {
        throw new Error("no buttons");
    };
    api.onReceiveMessage({
        data: JSON.stringify({ setupComplete: {}, sessionResumptionUpdate: { newHandle: "h" } }),
    });
    assert.deepEqual(plain(errors), ["Could not start the session: no buttons"]);
    assert.deepEqual(plain(handled), ["SETUP COMPLETE"]); // Nothing after the session ended.
});

test("a failing onTransportFallback is reported, not left 'connecting'", () => {
    // WebRTC was offered but setupComplete had no SDP answer, so media falls
    // back to the WebSocket; the page's fallback handler throws.
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    let closed = 0;
    api.transportMode = "webrtc";
    api.webRtcManager = { close: () => closed++ };
    const errors = [];
    const handled = [];
    let started = 0;
    api.onErrorMessage = (message) => errors.push(message);
    api.onReceiveResponse = (message) => handled.push(message.type);
    api.onConnectionStarted = () => started++;
    api.onTransportFallback = () => {
        throw new Error("no media source");
    };
    api.onReceiveMessage({
        data: JSON.stringify({ setupComplete: {}, sessionResumptionUpdate: { newHandle: "h" } }),
    });
    assert.deepEqual(plain(errors), ["Could not switch media to the WebSocket: no media source"]);
    assert.equal(api.transportMode, "websocket");
    assert.equal(closed, 1);
    assert.deepEqual(plain(handled), []); // Nothing after the session ended.
    assert.equal(started, 0);
});

test("onConnectionStarted runs after a WebSocket fallback", () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    api.transportMode = "webrtc";
    api.webRtcManager = { close: () => {} };
    const order = [];
    api.onErrorMessage = (message) => order.push(`error: ${message}`);
    api.onReceiveResponse = (message) => order.push(message.type);
    api.onConnectionStarted = () => order.push("started");
    api.onTransportFallback = () => order.push("fallback");
    api.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) });
    assert.deepEqual(plain(order), ["fallback", "SETUP COMPLETE", "started"]);
});

// A session whose WebSocket is still in its handshake. `api.posts` records
// control requests as [command, session_id].
function connectingApi() {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    api.transportMode = "websocket";
    api.webRtcManager = null;
    api.onReceiveResponse = () => {};
    api.errors = [];
    api.reconnects = 0;
    api.posts = [];
    api.onErrorMessage = (message) => api.errors.push(message);
    api.onReconnectNeeded = () => api.reconnects++;
    api.sendPostRequest = async (url, body) => {
        api.posts.push([body.command, body.session_id]);
        return {};
    };
    api.sessionId = "s-1";
    api.setupWebSocketToService();
    api.webSocket.readyState = FakeWebSocket.CONNECTING;
    return api;
}

// A session whose WebSocket has opened (setup not yet sent or confirmed).
function connectedApi() {
    const api = connectingApi();
    api.webSocket.readyState = FakeWebSocket.OPEN;
    api.sendInitialSetupMessages = async () => {};
    api.webSocket.onopen();
    delete api.sendInitialSetupMessages;
    return api;
}

test("disconnect() inside onTransportFallback stops setupComplete and trailing events", () => {
    const api = connectedApi();
    api.webSocket.close = () => {};
    api.transportMode = "webrtc";
    api.webRtcManager = { close: () => {} };
    const seen = [];
    let started = 0;
    api.onTransportFallback = () => {
        seen.push("fallback");
        api.disconnect();
    };
    api.onReceiveResponse = (message) => seen.push(message.type);
    api.onConnectionStarted = () => started++;

    api.webSocket.onmessage({
        data: JSON.stringify({
            setupComplete: {},
            sessionResumptionUpdate: { newHandle: "h1" },
            usageMetadata: { totalTokenCount: 10 },
        }),
    });

    assert.deepEqual(plain(seen), ["fallback"]);
    assert.equal(started, 0);
    assert.equal(api.latestResumptionHandle, "");
    assert.equal(api.isSetupComplete, false);
});

test("disconnect() inside onReceiveResponse stops onConnectionStarted and trailing events", () => {
    const api = connectedApi();
    api.webSocket.close = () => {};
    const seen = [];
    let started = 0;
    api.onReceiveResponse = (message) => {
        seen.push(message.type);
        if (message.type === "SETUP COMPLETE") api.disconnect();
    };
    api.onConnectionStarted = () => started++;

    api.webSocket.onmessage({
        data: JSON.stringify({
            setupComplete: {},
            serverContent: { modelTurn: { parts: [{ text: "hi" }] } },
            sessionResumptionUpdate: { newHandle: "h1" },
        }),
    });

    assert.deepEqual(plain(seen), ["SETUP COMPLETE"]);
    assert.equal(started, 0);
    assert.equal(api.latestResumptionHandle, "");
});

test("resume() inside GO_AWAY stops trailing events in the same frame", async () => {
    const api = connectedApi();
    const oldSocket = api.webSocket;
    oldSocket.close = () => oldSocket.onclose?.();
    api.setResumption(true, "");
    const seen = [];
    let resumePromise;
    // Keep prepare() pending so resume() stays mid-flight while the frame unwinds.
    const pendingPost = Promise.withResolvers();
    api.sendPostRequest = () => pendingPost.promise;
    api.onReceiveResponse = (message) => {
        seen.push(message.type);
        if (message.type === "GO_AWAY") {
            resumePromise = api.resume(api.latestResumptionHandle);
        }
    };
    api.onConnectionStarted = () => {};

    oldSocket.onmessage({
        data: JSON.stringify({
            setupComplete: {},
            sessionResumptionUpdate: { newHandle: "h1" },
            goAway: { timeLeft: "5s" },
            usageMetadata: { totalTokenCount: 99 },
        }),
    });

    assert.deepEqual(plain(seen), ["SETUP COMPLETE", "RESUMPTION", "GO_AWAY"]);
    api.disconnect();
    pendingPost.resolve({});
    await resumePromise;
});

test("disconnect() inside onConnectionStarted stops trailing events in the same frame", () => {
    const api = connectedApi();
    api.webSocket.close = () => {};
    const seen = [];
    api.onReceiveResponse = (message) => seen.push(message.type);
    api.onConnectionStarted = () => {
        seen.push("started");
        api.disconnect();
    };

    api.webSocket.onmessage({
        data: JSON.stringify({
            setupComplete: {},
            serverContent: { modelTurn: { parts: [{ text: "hi" }] } },
            sessionResumptionUpdate: { newHandle: "h1" },
        }),
    });

    assert.deepEqual(plain(seen), ["SETUP COMPLETE", "started"]);
    assert.equal(api.latestResumptionHandle, "");
});

test("a late completeSession() rejection after disconnect() does not report an error", async () => {
    const api = connectedApi();
    api.webSocket.close = () => {};
    api.transportMode = "webrtc";
    let rejectComplete;
    api.webRtcManager = {
        close: () => {},
        completeSession: () =>
            new Promise((_, reject) => {
                rejectComplete = reject;
            }),
    };
    api.onConnectionStarted = () => {};

    api.webSocket.onmessage({
        data: JSON.stringify({ setupComplete: { rtcSetupComplete: { answerSdp: "v=0" } } }),
    });
    api.disconnect();
    rejectComplete(new Error("late SDP failure"));
    await Promise.resolve();
    await Promise.resolve();

    assert.deepEqual(plain(api.errors), []);
});

test("onmessage on a superseded WebSocket is ignored", () => {
    const api = connectedApi();
    const oldSocket = api.webSocket;
    const seen = [];
    api.onReceiveResponse = (message) => seen.push(message.type);
    api.onConnectionStarted = () => {};

    // Replace the socket without going through disconnect() (e.g. a second connect).
    api.setupWebSocketToService();
    const bytesBefore = api.bytesIn;
    oldSocket.onmessage({
        data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: "stale" }] } } }),
    });

    assert.deepEqual(plain(seen), []);
    assert.equal(api.bytesIn, bytesBefore);
});

test("a server restart (1001) resumes when the session has a handle", () => {
    const api = connectedApi();
    api.setResumption(true, "");
    api.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) });
    api.onReceiveMessage({ data: JSON.stringify({ sessionResumptionUpdate: { newHandle: "h1" } }) });
    api.webSocket.onclose({ code: 1001, reason: "Server restarting" });
    assert.equal(api.reconnects, 1);
    assert.equal(api.errors.length, 0);
    assert.equal(api.latestResumptionHandle, "h1");
});

test("a server restart without a handle is reported as an error", () => {
    const api = connectedApi();
    api.setResumption(true, "");
    api.webSocket.onclose({ code: 1001, reason: "Server restarting" });
    assert.equal(api.reconnects, 0);
    assert.deepEqual(plain(api.errors), ["Connection closed (code 1001): Server restarting"]);
});

test("disconnect() closes quietly and stops realtime input", () => {
    const api = connectedApi();
    const webSocket = api.webSocket;
    webSocket.close = () => {};
    api.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) });
    api.disconnect();
    assert.equal(api.webSocket, null);
    assert.equal(api.isSetupComplete, false);
    assert.equal(webSocket.onclose, null);
    assert.equal(api.errors.length, 0);
});

test("a WebSocket that closes before it opens releases its session", () => {
    // E.g. a proxy that drops upgrades: the server never saw the /ws, so its
    // record would hold a --max_sessions slot until it expires.
    const api = connectingApi();
    api.webSocket.onclose({ code: 1006, reason: "" });
    assert.deepEqual(plain(api.posts), [["disconnect", "s-1"]]);
    assert.deepEqual(plain(api.errors), ["Lost the connection to the server."]);
});

test("disconnect() while the WebSocket is connecting releases its session", () => {
    const api = connectingApi();
    let closed = 0;
    api.webSocket.close = () => closed++;
    api.disconnect();
    assert.equal(closed, 1);
    assert.deepEqual(plain(api.posts), [["disconnect", "s-1"]]);
    assert.equal(api.errors.length, 0);
});

test("a setup timeout before the WebSocket opens releases its session", () => {
    const api = connectingApi();
    api.webSocket.close = () => {};
    // As the app does: an error ends the session.
    api.onErrorMessage = (message) => {
        api.errors.push(message);
        api.disconnect();
    };
    timers[timers.length - 1].fn();
    assert.deepEqual(plain(api.errors), ["Timed out waiting for the server to set up the session."]);
    assert.deepEqual(plain(api.posts), [["disconnect", "s-1"]]);
});

test("an opened WebSocket releases nothing when it closes or is disconnected", () => {
    // The server ends the session itself when an attached WebSocket closes.
    const closedByServer = connectedApi();
    closedByServer.webSocket.onclose({ code: 1011, reason: "boom" });
    assert.deepEqual(plain(closedByServer.posts), []);
    const disconnected = connectedApi();
    disconnected.webSocket.close = () => {};
    disconnected.disconnect();
    assert.deepEqual(plain(disconnected.posts), []);
});

test("setup times out if the server never confirms it", () => {
    const api = connectedApi();
    const timer = timers[timers.length - 1];
    assert.equal(timer.ms, 30000);
    timer.fn();
    assert.deepEqual(plain(api.errors), ["Timed out waiting for the server to set up the session."]);
});

test("setupComplete cancels the setup timeout", () => {
    const api = connectedApi();
    const timer = timers[timers.length - 1];
    api.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) });
    assert.equal(timer.cleared, true);
    assert.equal(api.setupTimer, null);
});

test("disconnect(), resume(), and webSocket.onclose clear the pending setup timeout", async () => {
    const onDisconnect = connectedApi();
    const disconnectTimer = timers[timers.length - 1];
    onDisconnect.webSocket.close = () => {};
    onDisconnect.disconnect();
    assert.equal(disconnectTimer.cleared, true);
    assert.equal(onDisconnect.setupTimer, null);

    const onClose = connectedApi();
    const closeTimer = timers[timers.length - 1];
    onClose.webSocket.onclose({ code: 1011, reason: "boom" });
    assert.equal(closeTimer.cleared, true);
    assert.equal(onClose.setupTimer, null);

    const onResume = connectedApi();
    const resumeTimer = timers[timers.length - 1];
    onResume.webSocket.readyState = FakeWebSocket.CLOSED;
    onResume.sendPostRequest = () => new Promise(() => {}); // Hang in prepare() so no new timer is armed.
    onResume.resume("h");
    assert.equal(resumeTimer.cleared, true);
    assert.equal(onResume.setupTimer, null);
});

test("disconnect() during connect() stops it from opening a WebSocket", async () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    const bodies = [];
    let release;
    api.sendPostRequest = (url, body) => {
        bodies.push(body);
        return bodies.length === 1 ? new Promise((resolve) => (release = resolve)) : Promise.resolve({});
    };
    let opened = 0;
    api.setupWebSocketToService = () => opened++;
    const connecting = api.connect();
    await Promise.resolve();
    api.disconnect();
    release({ project_id: "p" });
    await connecting;
    assert.equal(opened, 0);
    // The backend set the session up, so it is told to drop it; otherwise it
    // holds a --max_sessions slot until it expires.
    assert.deepEqual(plain(bodies.map((b) => [b.command, b.session_id])), [
        ["connect", bodies[0].session_id],
        ["disconnect", bodies[0].session_id],
    ]);
});

test("a failed function declaration releases the session it set up", async () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    const errors = [];
    api.onErrorMessage = (message) => errors.push(message);
    api.setFunctionCall([{ name: "f" }]);
    const posts = [];
    api.sendPostRequest = (url, body) => {
        posts.push([url, body.command || body.objective]);
        return body.objective === "fc_definition"
            ? Promise.reject(Object.assign(new Error("HTTP 400: bad"), { status: 400 }))
            : Promise.resolve({ project_id: "p" });
    };
    let opened = 0;
    api.setupWebSocketToService = () => opened++;
    await api.connect();
    assert.equal(opened, 0);
    assert.deepEqual(errors, ["Could not set up function declarations: HTTP 400: bad"]);
    assert.deepEqual(plain(posts), [
        ["/api/control", "connect"],
        ["/api/post_endpoint", "fc_definition"],
        ["/api/control", "disconnect"],
    ]);
});

test("a control request that fails releases nothing", async () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    api.onErrorMessage = () => {};
    const commands = [];
    api.sendPostRequest = (url, body) => {
        commands.push(body.command);
        return Promise.reject(Object.assign(new Error("HTTP 400: bad"), { status: 400 }));
    };
    await api.connect();
    assert.deepEqual(commands, ["connect"]);
});

// GeminiLiveAPI whose fetch() answers every POST with `reply(body)`:
// {status, type, text}, never if it returns "hang" (until the request is
// aborted, like a real fetch), or a TypeError (unreachable server) for
// "network". `posts` records the parsed request bodies;
// `timers` records timeouts, which run only when a test fires them.
function apiWithFetch(reply) {
    const posts = [];
    const timers = [];
    const fetch = async (url, init) => {
        const body = JSON.parse(init.body);
        posts.push(body);
        const answer = reply(body);
        if (answer === "hang") {
            return new Promise((_, reject) => {
                const abort = () => reject(init.signal.reason);
                if (init.signal?.aborted) abort();
                init.signal?.addEventListener("abort", abort);
            });
        }
        if (answer === "network") {
            throw new TypeError("Failed to fetch");
        }
        const { status = 200, statusText = "", type = null, text = "" } = answer;
        return {
            ok: status >= 200 && status < 300,
            status,
            statusText,
            headers: { get: (name) => (name.toLowerCase() === "content-type" ? type : null) },
            json: async () => JSON.parse(text),
        };
    };
    const context = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
        WebSocket: FakeWebSocket,
        fetch,
        AbortController,
        TypeError, // So the script's instanceof check sees the fetch's errors.
        document: { getElementById: () => null },
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: (fn, ms) => timers.push({ fn, ms, cleared: false, fired: false }),
        clearTimeout: (id) => {
            if (timers[id - 1]) timers[id - 1].cleared = true;
        },
    });
    const api = new context.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    return { api, posts, timers };
}

// Lets pending promise callbacks run, then fires the oldest live timer.
async function fireNextTimer(timers) {
    await new Promise((resolve) => setImmediate(resolve));
    const timer = timers.find((t) => !t.cleared && !t.fired);
    assert.ok(timer, "no pending timer");
    timer.fired = true;
    timer.fn();
    return timer.ms;
}

test("session setup errors keep the request's error as their cause", async () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    const original = Object.assign(new Error("HTTP 503: full"), { status: 503 });
    api.postWithRetry = () => Promise.reject(original);
    api.sendPostRequest = () => Promise.reject(original);
    api.setFunctionCall([{ name: "f" }]);
    for (const setup of [() => api.initBackendService("s1"), () => api.setupFuncDeclarationToService("s1")]) {
        await assert.rejects(setup(), (error) => error.cause === original && error.message.endsWith("HTTP 503: full"));
    }
});

test("a connect the server never answers times out, is retried once, and is reported", async () => {
    // E.g. a wedged backend, or a dead pooled connection: before, "Connecting"
    // stayed until the user clicked Disconnect.
    const { api, posts, timers } = apiWithFetch((body) => (body.command === "connect" ? "hang" : { text: "{}" }));
    const errors = [];
    api.onErrorMessage = (message) => errors.push(message);
    let opened = 0;
    api.setupWebSocketToService = () => opened++;
    const connecting = api.connect();
    const fired = [];
    for (let i = 0; i < 3; i++) fired.push(await fireNextTimer(timers));
    await connecting;
    // 15 s attempt, 1 s backoff, 15 s attempt.
    assert.deepEqual(fired, [15000, 1000, 15000]);
    assert.equal(opened, 0);
    assert.deepEqual(errors, ["Could not start the session: the server didn't answer within 15 s"]);
    // The server may have created the record after all; release it.
    assert.deepEqual(plain(posts.map((b) => b.command)), ["connect", "connect", "disconnect"]);
    await new Promise((resolve) => setImmediate(resolve)); // The release's reply.
    assert.ok(timers.every((t) => t.cleared || t.fired));
});

test("a connect that times out once succeeds on the retry", async () => {
    let connects = 0;
    const { api, posts, timers } = apiWithFetch(() =>
        ++connects === 1 ? "hang" : { type: "application/json", text: '{"project_id": "p"}' }
    );
    const errors = [];
    api.onErrorMessage = (message) => errors.push(message);
    let opened = 0;
    api.setupWebSocketToService = () => opened++;
    const connecting = api.connect();
    await fireNextTimer(timers); // The first attempt's timeout.
    await fireNextTimer(timers); // The backoff.
    await connecting;
    assert.equal(opened, 1);
    assert.deepEqual(errors, []);
    assert.deepEqual(plain(posts.map((b) => b.command)), ["connect", "connect"]);
    // The answered attempt's timeout was cleared.
    assert.ok(timers.every((t) => t.cleared || t.fired));
});

test("disconnect() during a connect retry's backoff stops the retries and clears the timer", async () => {
    for (const [first, expected] of [
        // A timed-out attempt may still create the record, so it's released.
        ["hang", ["connect", "disconnect"]],
        ["network", ["connect"]],
    ]) {
        let connects = 0;
        const { api, posts, timers } = apiWithFetch((body) =>
            body.command === "disconnect" ? { type: "application/json", text: "{}" } : ++connects === 1 ? first : "hang"
        );
        const errors = [];
        api.onErrorMessage = (message) => errors.push(message);
        let opened = 0;
        api.setupWebSocketToService = () => opened++;
        const connecting = api.connect();
        if (first === "hang") await fireNextTimer(timers); // The first attempt's timeout.
        await new Promise((resolve) => setImmediate(resolve)); // Into the backoff.
        assert.ok(timers.some((t) => !t.cleared && !t.fired), first);
        api.disconnect();
        // The backoff timer is cleared immediately instead of waiting 1-3 s.
        assert.ok(timers.every((t) => t.cleared || t.fired), first);
        await connecting;
        assert.equal(opened, 0);
        assert.deepEqual(errors, []);
        assert.deepEqual(plain(posts.map((b) => b.command)), expected, first);
        await new Promise((resolve) => setImmediate(resolve)); // The release's reply.
        assert.ok(timers.every((t) => t.cleared || t.fired), first);
    }
});

test("disconnect() during a hung prepare() POST aborts it and releases the session immediately", async () => {
    for (const [hung, expected] of [
        ["connect", ["connect", "disconnect"]],
        ["fc_definition", ["connect", "fc_definition", "disconnect"]],
    ]) {
        const { api, posts, timers } = apiWithFetch((body) =>
            (body.command ?? body.objective) === hung ? "hang" : { type: "application/json", text: '{"project_id":"p"}' }
        );
        api.functionCallDefinition = [{ name: "f" }];
        const errors = [];
        api.onErrorMessage = (message) => errors.push(message);
        let opened = 0;
        api.setupWebSocketToService = () => opened++;
        const connecting = api.connect();
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(posts.length, expected.length - 1, hung);
        api.disconnect();
        // Resolves without waiting for the 15 s request timeout.
        await connecting;
        assert.equal(opened, 0, hung);
        assert.deepEqual(errors, [], hung);
        assert.deepEqual(plain(posts.map((b) => b.command ?? b.objective)), expected, hung);
        assert.equal(posts.at(-1).session_id, posts[0].session_id, hung);
        await new Promise((resolve) => setImmediate(resolve)); // The release's reply.
        assert.ok(timers.every((t) => t.cleared), hung);
    }
});

test("disconnect() during a resume's hung prepare() aborts it, releases the new session, and resolves cleanly", async () => {
    let connects = 0;
    const { api, posts, timers } = apiWithFetch((body) => {
        if (body.command === "connect") {
            return ++connects === 1 ? { type: "application/json", text: '{"project_id":"p1"}' } : "hang";
        }
        return { type: "application/json", text: "{}" };
    });
    const errors = [];
    api.onErrorMessage = (message) => errors.push(message);
    api.setupWebSocketToService = () => {
        api.webSocket = new FakeWebSocket();
        api.webSocket.close = () => api.webSocket.onclose?.();
    };
    await api.connect();
    const firstId = api.sessionId;
    const oldWs = api.webSocket;
    oldWs.close = () => oldWs.onclose?.();

    const resuming = api.resume("h1");
    await new Promise((resolve) => setImmediate(resolve));
    const resumedId = api.sessionId;
    assert.notEqual(resumedId, firstId);
    api.disconnect();
    await resuming;
    assert.deepEqual(errors, []);
    assert.deepEqual(plain(posts.map((b) => b.command)), ["connect", "connect", "disconnect"]);
    assert.equal(posts[2].session_id, resumedId);
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(timers.every((t) => t.cleared));
});

test("a new connect() aborts an earlier hung prepare() without cancelling itself", async () => {
    let connects = 0;
    const { api, posts, timers } = apiWithFetch((body) => {
        if (body.command === "connect") {
            return ++connects === 1 ? "hang" : { type: "application/json", text: '{"project_id":"p2"}' };
        }
        return { type: "application/json", text: "{}" };
    });
    const errors = [];
    api.onErrorMessage = (message) => errors.push(message);
    let opened = 0;
    api.setupWebSocketToService = () => opened++;

    const first = api.connect();
    const firstId = api.sessionId;
    await new Promise((resolve) => setImmediate(resolve));
    const second = api.connect();
    const secondId = api.sessionId;
    await Promise.all([first, second]);

    assert.deepEqual(errors, []);
    assert.equal(opened, 1);
    assert.equal(api.projectId, "p2");
    assert.notEqual(firstId, secondId);
    const disconnect = posts.find((b) => b.command === "disconnect");
    assert.ok(disconnect);
    assert.equal(disconnect.session_id, firstId);
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(timers.every((t) => t.cleared));
});

test("a connect that timed out once and then failed otherwise is still released", async () => {
    // The server may create the record for the timed-out attempt late.
    let connects = 0;
    const { api, posts, timers } = apiWithFetch((body) =>
        body.command === "disconnect" ? { type: "application/json", text: "{}" } : ++connects === 1 ? "hang" : "network"
    );
    const errors = [];
    api.onErrorMessage = (message) => errors.push(message);
    const connecting = api.connect();
    const fired = [];
    for (let i = 0; i < 4; i++) fired.push(await fireNextTimer(timers));
    await connecting;
    // 15 s attempt, then backoffs around three network errors.
    assert.deepEqual(fired, [15000, 1000, 2000, 3000]);
    assert.deepEqual(errors, ["Could not start the session: Failed to fetch"]);
    assert.deepEqual(plain(posts.map((b) => b.command)), ["connect", "connect", "connect", "connect", "disconnect"]);
});

test("a connect that fails without a timeout isn't released", async () => {
    const { api, posts, timers } = apiWithFetch(() => "network");
    const connecting = api.connect();
    for (let i = 0; i < 3; i++) await fireNextTimer(timers);
    await connecting;
    assert.deepEqual(plain(posts.map((b) => b.command)), ["connect", "connect", "connect", "connect"]);
});

test("function declarations the server never takes fail the connect after the timeout", async () => {
    const { api, posts, timers } = apiWithFetch((body) =>
        body.objective === "fc_definition" ? "hang" : { type: "application/json", text: "{}" }
    );
    api.functionCallDefinition = [{ name: "f" }];
    const errors = [];
    api.onErrorMessage = (message) => errors.push(message);
    const connecting = api.connect();
    assert.equal(await fireNextTimer(timers), 15000);
    await connecting;
    assert.deepEqual(errors, ["Could not set up function declarations: the server didn't answer within 15 s"]);
    // The connect succeeded, so its record is released.
    assert.deepEqual(plain(posts.map((b) => b.command ?? b.objective)), ["connect", "fc_definition", "disconnect"]);
});

test("sendPostRequest() with a timeout still honors the caller's signal", async () => {
    const { api, timers } = apiWithFetch(() => "hang");
    const controller = new AbortController();
    const request = api.sendPostRequest("/api/post_endpoint", {}, { signal: controller.signal, timeoutMs: 15000 });
    controller.abort("cancelled");
    await assert.rejects(request, (reason) => reason === "cancelled");
    assert.ok(timers[0].cleared);
    // Without a timeout, no timer is set (the simulator has its own).
    const plainRequest = api.sendPostRequest("/api/post_endpoint", {}, { signal: AbortSignal.abort("timeout") });
    await assert.rejects(plainRequest, (reason) => reason === "timeout");
    assert.equal(timers.length, 1);
});

test("sendPostRequest() propagates abort during response.json() instead of reporting non-JSON", async () => {
    const timers = [];
    const fetch = async (url, init) => ({
        ok: true,
        status: 200,
        statusText: "OK",
        headers: { get: () => "application/json" },
        json: () =>
            new Promise((_, reject) => {
                const abort = () => reject(init.signal.reason);
                if (init.signal?.aborted) abort();
                init.signal?.addEventListener("abort", abort);
            }),
    });
    const context = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
        WebSocket: FakeWebSocket,
        fetch,
        document: { getElementById: () => null },
        setTimeout: (fn, ms) => timers.push({ fn, ms, cleared: false, fired: false }),
        clearTimeout: (id) => {
            if (timers[id - 1]) timers[id - 1].cleared = true;
        },
    });
    const api = new context.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");

    const controller = new AbortController();
    const aborted = api.sendPostRequest("/api/control", {}, { signal: controller.signal, timeoutMs: 15000 });
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort("cancelled");
    await assert.rejects(aborted, (reason) => reason === "cancelled");

    const timedOut = api.sendPostRequest("/api/control", {}, { timeoutMs: 15000 });
    await fireNextTimer(timers);
    await assert.rejects(timedOut, { timeout: true, message: "the server didn't answer within 15 s" });
});

test("a 200 control reply that isn't JSON fails the connect instead of opening a WebSocket", async () => {
    // E.g. a captive portal or a misconfigured proxy answering for the server.
    const { api, posts } = apiWithFetch(() => ({ type: "text/html", text: "<html>Sign in</html>" }));
    const errors = [];
    api.onErrorMessage = (message) => errors.push(message);
    let opened = 0;
    api.setupWebSocketToService = () => opened++;
    await api.connect();
    assert.equal(opened, 0);
    assert.deepEqual(errors, [
        "Could not start the session: the server's reply wasn't JSON (HTTP 200, text/html); " +
            "a proxy or captive portal may be in the way",
    ]);
    // Not retried: the same page would come back.
    assert.deepEqual(plain(posts.map((b) => b.command)), ["connect"]);
});

test("sendPostRequest() returns a JSON object and rejects any other 2xx reply", async () => {
    const replies = {
        object: { type: "application/json", text: '{"removed": true}' },
        string: { type: "application/json", text: '"ok"' },
        null: { type: "application/json", text: "null" },
        array: { type: "application/json", text: "[]" },
        empty: { status: 204 },
    };
    const { api } = apiWithFetch((body) => replies[body.reply]);
    assert.deepEqual(plain(await api.sendPostRequest("/api/control", { reply: "object" })), { removed: true });
    for (const reply of ["string", "null", "array"]) {
        await assert.rejects(api.sendPostRequest("/api/control", { reply }), {
            message: /^the server's reply wasn't JSON \(HTTP 200, application\/json\)/,
        });
    }
    await assert.rejects(api.sendPostRequest("/api/control", { reply: "empty" }), {
        message: /^the server's reply wasn't JSON \(HTTP 204, no content type\)/,
    });
});

test("an HTTP error still reports the server's error text", async () => {
    const { api } = apiWithFetch(() => ({ status: 503, type: "application/json", text: '{"error": "Too many sessions"}' }));
    await assert.rejects(api.sendPostRequest("/api/control", {}), { message: "HTTP 503: Too many sessions", status: 503 });
});

test("fetchJson() normalizes nested, non-string, and blank HTTP error fields", async () => {
    const cases = {
        nestedMessage: {
            reply: {
                status: 500,
                statusText: "Internal Server Error",
                type: "application/json",
                text: '{"error": {"message": "  Backend failed  ", "status": "INTERNAL"}}',
            },
            message: "HTTP 500: Backend failed",
        },
        nestedStatus: {
            reply: {
                status: 429,
                statusText: "Too Many Requests",
                type: "application/json",
                text: '{"error": {"message": "   ", "status": " RESOURCE_EXHAUSTED "}}',
            },
            message: "HTTP 429: RESOURCE_EXHAUSTED",
        },
        nestedNonString: {
            reply: {
                status: 500,
                statusText: "Internal Server Error",
                type: "application/json",
                text: '{"error": {"code": 500, "message": null, "status": 42}}',
            },
            message: "HTTP 500: Internal Server Error",
        },
        trimmedError: {
            reply: {
                status: 400,
                statusText: "Bad Request",
                type: "application/json",
                text: '{"error": "  bad field  "}',
            },
            message: "HTTP 400: bad field",
        },
        whitespaceError: {
            reply: {
                status: 502,
                statusText: "  Bad Gateway  ",
                type: "application/json",
                text: '{"error": "   "}',
            },
            message: "HTTP 502: Bad Gateway",
        },
        whitespaceBoth: {
            reply: {
                status: 502,
                statusText: "   ",
                type: "application/json",
                text: '{"error": "   "}',
            },
            message: "HTTP 502",
        },
        numericError: {
            reply: {
                status: 500,
                statusText: "Internal Server Error",
                type: "application/json",
                text: '{"error": 123}',
            },
            message: "HTTP 500: Internal Server Error",
        },
        arrayError: {
            reply: {
                status: 500,
                statusText: "Internal Server Error",
                type: "application/json",
                text: '{"error": ["a", "b"]}',
            },
            message: "HTTP 500: Internal Server Error",
        },
        nonObjectBody: {
            reply: {
                status: 502,
                statusText: "Bad Gateway",
                type: "application/json",
                text: '["raw"]',
            },
            message: "HTTP 502: Bad Gateway",
        },
        nonJsonBlankStatus: {
            reply: {
                status: 504,
                statusText: "  ",
                type: "text/plain",
                text: "not json",
            },
            message: "HTTP 504",
        },
    };
    const { api } = apiWithFetch((body) => cases[body.kind].reply);
    for (const [kind, expected] of Object.entries(cases)) {
        await assert.rejects(api.sendPostRequest("/api/control", { kind }), {
            message: expected.message,
            status: expected.reply.status,
        });
    }
});

test("disconnect() while a resume waits for the old WebSocket releases the new session", async () => {
    const api = connectedApi();
    const oldWebSocket = api.webSocket;
    oldWebSocket.close = () => {}; // Its close event arrives later.
    const bodies = [];
    api.sendPostRequest = (url, body) => {
        bodies.push(body);
        return Promise.resolve({ project_id: "p" });
    };
    let opened = 0;
    api.setupWebSocketToService = () => opened++;
    const resuming = api.resume("h");
    await new Promise((resolve) => setImmediate(resolve)); // prepare() finishes.
    api.disconnect();
    oldWebSocket.onclose({ code: 1000, reason: "" });
    await resuming;
    assert.equal(opened, 0);
    assert.deepEqual(plain(bodies.map((b) => b.command)), ["connect", "disconnect"]);
    assert.equal(bodies[1].session_id, bodies[0].session_id);
});

test("a cancelled connect's failure doesn't end the next connection", async () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    const errors = [];
    api.onErrorMessage = (message) => errors.push(message);
    const bodies = [];
    let failFirst;
    api.sendPostRequest = (url, body) => {
        bodies.push(body);
        return bodies.length === 1
            ? new Promise((_, reject) => (failFirst = reject))
            : Promise.resolve({ project_id: "p2" });
    };
    let opened = 0;
    api.setupWebSocketToService = () => opened++;

    const first = api.connect();
    await Promise.resolve();
    api.disconnect();
    const second = api.connect();
    failFirst(Object.assign(new Error("HTTP 500"), { status: 500 }));
    await Promise.all([first, second]);

    assert.deepEqual(errors, []);
    assert.equal(opened, 1);
    assert.equal(api.projectId, "p2");
    assert.notEqual(bodies[0].session_id, bodies[1].session_id);
});

test("automatic resumes after 1001 are limited", () => {
    const api = connectedApi();
    api.setResumption(true, "");
    api.onReconnectNeeded = () => {
        api.reconnects++;
        api.setupWebSocketToService(); // Stand-in for resume().
    };
    // Three resumes are allowed; the fourth close within a minute is reported.
    for (let i = 0; i < 4; i++) {
        api.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) });
        api.onReceiveMessage({ data: JSON.stringify({ sessionResumptionUpdate: { newHandle: "h" } }) });
        api.webSocket.onclose({ code: 1001, reason: "" });
    }
    assert.equal(api.reconnects, 3);
    assert.equal(api.errors.length, 1);
});

test("a throwing onReconnectNeeded in 1001 onclose is reported and releases WebRTC media", () => {
    const api = connectedApi();
    api.transportMode = "webrtc";
    const closeOpts = [];
    api.webRtcManager = {
        close: (opts) => closeOpts.push(opts),
        completeSession: async () => {},
    };
    api.setResumption(true, "");
    api.onReceiveMessage({
        data: JSON.stringify({ setupComplete: { rtcSetupComplete: { answerSdp: "v=0" } } }),
    });
    api.onReceiveMessage({ data: JSON.stringify({ sessionResumptionUpdate: { newHandle: "h" } }) });
    api.onReconnectNeeded = () => {
        throw new Error("resume setup broke");
    };
    assert.doesNotThrow(() => api.webSocket.onclose({ code: 1001, reason: "" }));
    assert.deepEqual(plain(api.errors), ["Could not resume the session: resume setup broke"]);
    assert.deepEqual(plain(closeOpts), [
        { keepLocalMedia: true, markClosed: true },
        { markClosed: true },
    ]);
});

test("GoAway resumes are limited, sharing the budget with 1001 resumes", () => {
    const api = connectedApi();
    assert.equal(api.goAwayAction(), "unavailable"); // Resumption is off.
    api.setResumption(true, "");
    assert.equal(api.goAwayAction(), "unavailable"); // No handle yet.
    api.latestResumptionHandle = "h";
    assert.equal(api.goAwayAction(), "resume");
    assert.equal(api.goAwayAction(), "resume");
    // A server restart takes the third resume of the minute...
    api.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) });
    api.webSocket.onclose({ code: 1001, reason: "" });
    assert.equal(api.reconnects, 1);
    // ...so the next GoAway doesn't resume, and neither does the next restart.
    assert.equal(api.goAwayAction(), "limited");
    api.setupWebSocketToService();
    api.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) });
    api.webSocket.onclose({ code: 1001, reason: "" });
    assert.equal(api.reconnects, 1);
    assert.equal(api.errors.length, 1);
});

test("connect() restores the automatic resume budget", async () => {
    const api = connectedApi();
    api.setResumption(true, "");
    api.latestResumptionHandle = "h";
    for (let i = 0; i < 3; i++) assert.equal(api.goAwayAction(), "resume");
    assert.equal(api.goAwayAction(), "limited");
    api.postWithRetry = async () => ({});
    api.setupWebSocketToService = () => {};
    await api.connect();
    api.latestResumptionHandle = "h2";
    assert.equal(api.goAwayAction(), "resume");
});

test("1001 before setup completed is an error, not a resume", () => {
    const api = connectedApi();
    api.setResumption(true, "");
    api.latestResumptionHandle = "h";
    api.webSocket.onclose({ code: 1001, reason: "" });
    assert.equal(api.reconnects, 0);
    assert.equal(api.errors.length, 1);
});

test("a session's end marks WebRTC closed only when its media used WebRTC", () => {
    const closes = [];
    const end = (transportMode, how) => {
        const api = connectedApi();
        api.transportMode = transportMode; // "websocket" also after a fallback.
        api.webRtcManager = { close: (options) => closes.push([transportMode, how, options.markClosed]) };
        api.webSocket.close = () => {};
        if (how === "disconnect") api.disconnect();
        else api.webSocket.onclose({ code: 1011, reason: "Internal error" });
    };
    for (const transportMode of ["webrtc", "websocket"]) {
        for (const how of ["disconnect", "server close"]) end(transportMode, how);
    }
    assert.deepEqual(plain(closes), [
        ["webrtc", "disconnect", true],
        ["webrtc", "server close", true],
        ["websocket", "disconnect", false],
        ["websocket", "server close", false],
    ]);
});

test("resume() closes the old WebRTC connection before prepare(), keeping local media", async () => {
    for (const transportMode of ["webrtc", "websocket"]) {
        const closes = [];
        let finishPrepare;
        const api = connectedApi();
        api.transportMode = transportMode;
        api.webRtcManager = { close: (options) => closes.push(options) };
        const oldWebSocket = api.webSocket;
        oldWebSocket.close = () => oldWebSocket.onclose?.();
        api.prepare = () => new Promise((resolve) => (finishPrepare = resolve));
        const resuming = api.resume("h1");
        // Closed synchronously before prepare() finishes so the old peer
        // connection's stats polling and failure events stop immediately.
        assert.deepEqual(plain(closes), [
            { keepLocalMedia: true, markClosed: transportMode === "webrtc" },
        ]);
        finishPrepare(false);
        await resuming;
    }
});

test("a session's end resets the speed readouts and counters for the next session", () => {
    const send = (api) => api.webSocket.send(JSON.stringify({ realtimeInput: { text: "x".repeat(4096) } }));
    const receive = (api) => api.onReceiveMessage({ data: JSON.stringify({ serverContent: { turnComplete: true } }) });
    const ends = {
        disconnect: (api) => api.disconnect(),
        "server close": (api) => api.webSocket.onclose({ code: 1011, reason: "Internal error" }),
        resume: (api) => {
            api.resume("h1").catch(() => {});
        },
    };
    for (const [how, end] of Object.entries(ends)) {
        const api = connectedApi();
        api.webSocket.close = () => {};
        api.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) });
        send(api);
        receive(api);
        intervals[intervals.length - 1]();
        assert.notEqual(element("upload-speed").textContent, "0.00", how);
        assert.notEqual(element("download-speed").textContent, "0.00", how);
        send(api); // Counted, but the session ends before the next reading.
        receive(api);
        end(api);
        assert.equal(element("upload-speed").textContent, "0.00", how);
        assert.equal(element("download-speed").textContent, "0.00", how);
        assert.equal(api.bytesOut, 0, how);
        assert.equal(api.bytesIn, 0, how);
        assert.equal(api.history.length, 0, how);
    }
});

test("Disconnect during WebRTC ICE gathering neither sends setup nor reports an error", async () => {
    const api = connectedApi();
    api.transportMode = "webrtc";
    let finishGathering;
    api.webRtcManager = {
        initiateSession: () => new Promise((resolve) => (finishGathering = resolve)),
        close() {},
    };
    const webSocket = api.webSocket;
    webSocket.close = () => {};
    const opening = webSocket.onopen();
    api.disconnect();
    finishGathering("v=0");
    await opening;
    assert.equal(webSocket.sent.length, 0);
    assert.equal(api.errors.length, 0);
    assert.equal(webSocket.onopen, null);
});

test("toFunctionDeclarations accepts Gemini and OpenAI-style tool files", () => {
    const decl = { name: "f", description: "d", parameters: { type: "object" } };
    const decl2 = { name: "g", description: "d2", parameters: { type: "object" } };
    const cases = [
        [[decl], [decl]],
        [decl, [decl]],
        [{ type: "function", function: decl }, [decl]],
        [[{ type: "function", function: decl }], [decl]],
        [{ tools: [{ type: "function", function: decl }] }, [decl]],
        [{ functionDeclarations: [decl, decl2] }, [decl, decl2]],
        [{ function_declarations: [decl, decl2] }, [decl, decl2]],
        [[{ functionDeclarations: [decl] }, { function_declarations: [decl2] }], [decl, decl2]],
        [{ tools: [{ functionDeclarations: [decl] }, { function_declarations: [decl2] }] }, [decl, decl2]],
        [{ tools: [{ functionDeclarations: [decl] }, decl2] }, [decl, decl2]],
        [{ functionDeclarations: [decl], function_declarations: [decl2] }, [decl, decl2]],
        [{ functionDeclarations: [{ type: "function", function: decl }] }, [decl]],
        [{ functionDeclarations: [] }, []],
        [{ function_declarations: [] }, []],
        [{ tools: [{ functionDeclarations: [] }] }, []],
        [{ functionDeclarations: "not-an-array" }, [{ functionDeclarations: "not-an-array" }]],
        [{ function_declarations: null }, [{ function_declarations: null }]],
        [null, [null]],
    ];
    for (const [input, expected] of cases) {
        assert.deepEqual(plain(GeminiLiveAPI.toFunctionDeclarations(input)), expected);
    }
});

test("realtime input config sends only what the user chose", () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    api.setVad(false, false, "", "");
    assert.equal(api._buildRealtimeInputConfig(), null);

    api.setVad(false, false, "high", "");
    assert.deepEqual(plain(api._buildRealtimeInputConfig()), {
        automatic_activity_detection: { start_of_speech_sensitivity: "START_SENSITIVITY_HIGH" },
    });

    api.setVad(true, true, "", "low");
    assert.deepEqual(plain(api._buildRealtimeInputConfig()), {
        automatic_activity_detection: { end_of_speech_sensitivity: "END_SENSITIVITY_LOW", disabled: true },
        activity_handling: "NO_INTERRUPTION",
    });

    api.setVad(false, false, undefined, undefined);
    assert.equal(api._buildRealtimeInputConfig(), null);

    api.startSensitivity = undefined;
    api.endSensitivity = null;
    assert.equal(api._buildRealtimeInputConfig(), null);
});

test("describeClose explains how the server ended the session", () => {
    assert.equal(
        GeminiLiveAPI.describeClose({ code: 1008, reason: "Quota exceeded" }),
        "Connection closed (code 1008): Quota exceeded"
    );
    assert.equal(
        GeminiLiveAPI.describeClose({ code: 1000, reason: "" }),
        "The session was closed by the server."
    );
    assert.equal(
        GeminiLiveAPI.describeClose({ code: 1006, reason: "" }),
        "Lost the connection to the server."
    );
    assert.equal(
        GeminiLiveAPI.describeClose({ code: 1009, reason: "" }),
        "Connection closed (code 1009): a message was larger than the server accepts (64 MB)."
    );
});

test("setApiHost maps environments to hosts", () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    const cases = {
        prod: "aiplatform.googleapis.com",
        staging: "staging-aiplatform.sandbox.googleapis.com",
        "prod-us-rep": "aiplatform.us.rep.googleapis.com",
        "autopush-us-rep": "autopush-aiplatform.us.rep.sandbox.googleapis.com",
        "autopush-common": "autopush-common",
    };
    for (const [environment, host] of Object.entries(cases)) {
        api.setApiHost(environment);
        assert.equal(api.endPoint, host, environment);
    }
});

test("setup message carries the configured fields", async () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    api.webSocket = new FakeWebSocket();
    api.transportMode = "websocket";
    api.projectId = "p";
    api.location = "us-central1";
    api.setApiHost("prod");
    api.setModel("gemini-live-2.5-flash-native-audio");
    api.responseModalities = ["AUDIO"];
    api.setVoice("puck", "en-US");
    api.setBitrates("", "");
    api.systemInstructions = "Be brief.";
    await api.sendInitialSetupMessages();
    const { setup } = api.webSocket.sent[0];
    assert.equal(
        setup.model,
        "projects/p/locations/us-central1/publishers/google/models/gemini-live-2.5-flash-native-audio"
    );
    assert.equal(setup.avatar_config, undefined);
    assert.deepEqual(plain(setup.system_instruction), { parts: [{ text: "Be brief." }] });
    assert.equal(setup.generation_config.speech_config.voice_config.prebuilt_voice_config.voice_name, "puck");
});

test("setLocation and setup/control requests normalize whitespace, case, and non-string locations", async () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    api.webSocket = new FakeWebSocket();
    api.transportMode = "websocket";
    api.projectId = "p";
    api.setApiHost("prod");
    api.setModel("gemini-live-2.5-flash-native-audio");
    api.responseModalities = ["AUDIO"];
    const posted = [];
    api.postWithRetry = async (_url, body) => {
        posted.push(plain(body));
        return { project_id: "p", idle_timeout_s: 0 };
    };

    api.setLocation("  US-CENTRAL1  ");
    assert.equal(api.location, "us-central1");
    await api.initBackendService("s1");
    await api.sendInitialSetupMessages();
    assert.equal(posted[0].location, "us-central1");
    assert.equal(
        api.webSocket.sent[0].setup.model,
        "projects/p/locations/us-central1/publishers/google/models/gemini-live-2.5-flash-native-audio"
    );

    api.setLocation("\tEU\n");
    assert.equal(api.location, "eu");

    for (const bad of [null, undefined, 123, {}, ["us-central1"]]) {
        api.setLocation(bad);
        assert.equal(api.location, "");
    }

    // Direct property mutation is also normalized when building control and setup messages.
    api.location = "  US-EAST1\t";
    await api.initBackendService("s2");
    await api.sendInitialSetupMessages();
    assert.equal(posted[1].location, "us-east1");
    assert.equal(
        api.webSocket.sent[1].setup.model,
        "projects/p/locations/us-east1/publishers/google/models/gemini-live-2.5-flash-native-audio"
    );

    api.location = null;
    await api.initBackendService("s3");
    await api.sendInitialSetupMessages();
    assert.equal(posted[2].location, "");
    assert.equal(
        api.webSocket.sent[2].setup.model,
        "projects/p/locations//publishers/google/models/gemini-live-2.5-flash-native-audio"
    );
});

test("a pasted resumption handle is sent without surrounding whitespace", async () => {
    const sentResumption = async (handle) => {
        const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.webSocket = new FakeWebSocket();
        api.transportMode = "websocket";
        api.setBitrates("", "");
        api.setResumption(true, handle);
        await api.sendInitialSetupMessages();
        return plain(api.webSocket.sent[0].setup.session_resumption);
    };
    assert.deepEqual(await sentResumption("  abc123\n"), { handle: "abc123" });
    // Blank means "start a resumable session", not a resume of handle " ".
    assert.deepEqual(await sentResumption(" \t\n"), {});
    assert.deepEqual(await sentResumption(""), {});
});

test("typed bitrates are sent as positive integers or not at all", async () => {
    const sentBitrates = async (audio, video) => {
        const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.webSocket = new FakeWebSocket();
        api.transportMode = "websocket";
        api.responseModalities = ["AUDIO", "VIDEO"];
        api.setBitrates(audio, video);
        await api.sendInitialSetupMessages();
        // Parsed from the wire string, so a float or Infinity shows up as 64000.5 or null.
        const { audio_bitrate_bps, video_bitrate_bps } = api.webSocket.sent[0].setup.avatar_config;
        return [audio_bitrate_bps, video_bitrate_bps];
    };
    assert.deepEqual(await sentBitrates("64000.5", "1e5"), [64001, 100000]);
    assert.deepEqual(await sentBitrates(" 32000 ", 500000), [32000, 500000]);
    assert.deepEqual(await sentBitrates("-64000", "Infinity"), [undefined, undefined]);
    assert.deepEqual(await sentBitrates("0.4", "abc"), [undefined, undefined]);
    assert.deepEqual(await sentBitrates("", ""), [undefined, undefined]);
    assert.deepEqual(await sentBitrates("   ", "\t\n"), [undefined, undefined]);
    assert.deepEqual(await sentBitrates("2147483647", 2147483647.4), [2147483647, 2147483647]);
    assert.deepEqual(await sentBitrates("2147483648", 2147483647.5), [undefined, undefined]);
    assert.deepEqual(await sentBitrates("1e30", 1e30), [undefined, undefined]);
});

test("setBitrates and avatar config reject non-numeric coercion and int32 overflow", async () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    api.webSocket = new FakeWebSocket();
    api.transportMode = "websocket";
    api.responseModalities = ["AUDIO", "VIDEO"];

    for (const bad of [
        true,
        false,
        null,
        undefined,
        [64000],
        { valueOf: () => 64000 },
        Symbol("bps"),
        Object.create(null),
        64000n,
        "1e30",
        2147483648,
        "2147483648",
    ]) {
        api.setBitrates(bad, bad);
        assert.equal(api.audioBitrate, 0);
        assert.equal(api.videoBitrate, 0);
    }

    // Even direct property mutation outside int32 range or non-numeric is omitted.
    api.audioBitrate = 1e30;
    api.videoBitrate = true;
    await api.sendInitialSetupMessages();
    const { audio_bitrate_bps, video_bitrate_bps } = api.webSocket.sent[0].setup.avatar_config;
    assert.equal(audio_bitrate_bps, undefined);
    assert.equal(video_bitrate_bps, undefined);
});

// A connected session whose server set --idle_timeout_s=idleS.
async function idleApi(idleS = 120) {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    api.setTransportMode("websocket");
    api.idleMessages = [];
    api.onIdleTimeout = (message) => api.idleMessages.push(message);
    api.sendPostRequest = async () => ({ project_id: "p", idle_timeout_s: idleS });
    api.setupWebSocketToService = () => {
        api.webSocket = new FakeWebSocket();
    };
    await api.connect();
    return api;
}

// Fires the pending idle timer as if no activity happened since `idleAgoMs`.
function fireIdleTimer(api, idleAgoMs) {
    const timer = timers[api.idleTimer - 1];
    assert.equal(timer.cleared, false);
    api.lastActivityAt = performance.now() - idleAgoMs;
    timer.fn();
}

test("a session ends after the server's idle timeout without activity", async () => {
    const api = await idleApi(120);
    assert.equal(api.idleTimeoutMs, 120000);
    assert.equal(timers[api.idleTimer - 1].ms, 120000);
    fireIdleTimer(api, 120000);
    assert.deepEqual(plain(api.idleMessages), ["Disconnected after 2 minutes without activity."]);
    assert.equal(api.idleTimer, null);
});

test("conversation events and user input postpone the idle timeout", async () => {
    const api = await idleApi(60);
    api.isSetupComplete = true; // Input is only sent once set up.
    const activities = {
        "input transcript": { serverContent: { inputTranscription: { text: "hi" } } },
        "output transcript": { serverContent: { outputTranscription: { text: "hello" } } },
        "model text": { serverContent: { modelTurn: { parts: [{ text: "hello" }] } } },
        "turn end": { serverContent: { turnComplete: true } },
        // Speech the server detects counts even with input transcription off.
        "voice activity start": { voiceActivity: { type: "ACTIVITY_START", audioOffset: "0.200s" } },
        "voice activity end": { voice_activity: { type: "ACTIVITY_END", audio_offset: "1.000s" } },
        interruption: { serverContent: { interrupted: true } },
        "function call": { toolCall: { functionCalls: [{ id: "1", name: "f", args: {} }] } },
    };
    const userInput = {
        "text message": () => api.sendTextMessage("hi"),
        "push-to-talk": () => api.sendVoiceActivityMessage(true),
        "page input": () => api.noteActivity(),
    };
    for (const [name, act] of [
        ...Object.entries(activities).map(([name, raw]) => [
            name,
            () => api.onReceiveMessage({ data: JSON.stringify(raw) }),
        ]),
        ...Object.entries(userInput),
    ]) {
        api.lastActivityAt = 0;
        act();
        assert.ok(performance.now() - api.lastActivityAt < 1000, name);
    }
    // With the last activity 30 s ago, the timer waits out the other 30 s.
    fireIdleTimer(api, 30000);
    assert.deepEqual(plain(api.idleMessages), []);
    assert.ok(Math.abs(timers[api.idleTimer - 1].ms - 30000) < 1000);
});

test("audio, avatar video and usage reports don't postpone the idle timeout", async () => {
    const api = await idleApi(60);
    const longAgo = performance.now() - 60000;
    api.lastActivityAt = longAgo;
    for (const raw of [
        { serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm", data: "AA==" } }] } } },
        { serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "video/mp4", data: "AA==" } }] } } },
        { usageMetadata: { totalTokenCount: 1 } },
        { sessionResumptionUpdate: { newHandle: "h" } },
    ]) {
        api.onReceiveMessage({ data: JSON.stringify(raw) });
    }
    assert.equal(api.lastActivityAt, longAgo);
    timers[api.idleTimer - 1].fn();
    assert.equal(api.idleMessages.length, 1);
});

test("unknown voiceActivity types don't postpone the idle timeout", async () => {
    const api = await idleApi(60);
    const received = [];
    api.onReceiveResponse = (message) => received.push([message.type, message.data]);
    const longAgo = performance.now() - 60000;
    api.lastActivityAt = longAgo;
    for (const raw of [
        { voiceActivity: { type: "ACTIVITY_TYPE_UNSPECIFIED" } },
        { voice_activity: { type: "FUTURE_SIGNAL" } },
    ]) {
        api.onReceiveMessage({ data: JSON.stringify(raw) });
    }
    assert.deepEqual(received, [
        ["VOICE_ACTIVITY", "ACTIVITY_TYPE_UNSPECIFIED"],
        ["VOICE_ACTIVITY", "FUTURE_SIGNAL"],
    ]);
    assert.equal(api.lastActivityAt, longAgo);
    timers[api.idleTimer - 1].fn();
    assert.equal(api.idleMessages.length, 1);
});

test("empty transcription frames don't postpone the idle timeout", async () => {
    const api = await idleApi(60);
    const received = [];
    api.onReceiveResponse = (message) =>
        received.push([message.type, message.data, Boolean(message.finished)]);
    const longAgo = performance.now() - 60000;
    api.lastActivityAt = longAgo;
    for (const raw of [
        { serverContent: { inputTranscription: { text: "" } } },
        { serverContent: { inputTranscription: { text: "", finished: true } } },
        { server_content: { input_transcription: { finished: true } } },
        { serverContent: { inputTranscription: { text: null } } },
        { serverContent: { outputTranscription: { text: "" } } },
        { serverContent: { outputTranscription: { text: "", finished: true } } },
        { server_content: { output_transcription: { finished: true } } },
        { serverContent: { outputTranscription: {} } },
    ]) {
        api.onReceiveMessage({ data: JSON.stringify(raw) });
    }
    assert.deepEqual(received, [
        ["INPUT_TRANSCRIPTION", "", false],
        ["INPUT_TRANSCRIPTION", "", true],
        ["INPUT_TRANSCRIPTION", "", true],
        ["INPUT_TRANSCRIPTION", "", false],
        ["OUTPUT_TRANSCRIPTION", "", false],
        ["OUTPUT_TRANSCRIPTION", "", true],
        ["OUTPUT_TRANSCRIPTION", "", true],
        ["OUTPUT_TRANSCRIPTION", "", false],
    ]);
    assert.equal(api.lastActivityAt, longAgo);
    timers[api.idleTimer - 1].fn();
    assert.equal(api.idleMessages.length, 1);
});

test("an idle timeout beyond setTimeout's limit waits in steps instead of spinning", async () => {
    // Browsers run a delay above 2^31-1 ms at once, so check() would re-arm
    // itself in a tight loop for the whole session.
    const api = await idleApi(30 * 86400); // 30 days.
    const limit = 2 ** 31 - 1;
    assert.equal(timers[api.idleTimer - 1].ms, limit);
    fireIdleTimer(api, 1000); // Recent activity: the re-armed wait is capped too.
    assert.deepEqual(plain(api.idleMessages), []);
    assert.equal(timers[api.idleTimer - 1].ms, limit);
    fireIdleTimer(api, 30 * 86400 * 1000);
    assert.deepEqual(plain(api.idleMessages), ["Disconnected after 43200 minutes without activity."]);
});

test("idle and resume-limit times follow the monotonic clock, not the wall clock", () => {
    const clock = { now: 0, wallNow: 0 };
    const recorded = [];
    const { GeminiLiveAPI } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
        WebSocket: FakeWebSocket,
        setTimeout: (fn, ms) => recorded.push({ fn, ms }),
        clearTimeout: () => {},
        performance: { now: () => clock.now },
        Date: { now: () => clock.wallNow },
    });
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    const messages = [];
    api.onIdleTimeout = (message) => messages.push(message);
    api.idleTimeoutMs = 60000;
    api.startIdleTimer();

    // A wall clock set an hour ahead doesn't end the session...
    clock.wallNow = 3600000;
    clock.now = 1000;
    recorded.at(-1).fn();
    assert.deepEqual(messages, []);
    assert.equal(recorded.at(-1).ms, 59000);
    // ...and one set back doesn't postpone the end.
    clock.wallNow = -3600000;
    clock.now = 60000;
    recorded.at(-1).fn();
    assert.equal(messages.length, 1);

    // Nor does a forward step make room for more automatic resumes.
    for (let i = 0; i < 3; i++) assert.equal(api.takeAutoResume(), true);
    clock.wallNow += 120000;
    assert.equal(api.takeAutoResume(), false);
    clock.now += 60000;
    assert.equal(api.takeAutoResume(), true);
});

test("disconnect() stops the idle timer, and idle_timeout_s 0 disables it", async () => {
    const api = await idleApi(120);
    const timer = timers[api.idleTimer - 1];
    api.webSocket.close = () => {};
    api.disconnect();
    assert.equal(timer.cleared, true);
    assert.equal(api.idleTimer, null);

    const off = await idleApi(0);
    assert.equal(off.idleTimeoutMs, 0);
    assert.equal(off.idleTimer, null);
});

test("webSocket.onclose clears the idle timer when ending the session, but keeps it for a 1001 resume", async () => {
    // Non-resumable close: idle timer is cleared even if onErrorMessage does not call disconnect().
    const ended = await idleApi(120);
    ended.setupWebSocketToService = GeminiLiveAPI.prototype.setupWebSocketToService;
    ended.setupWebSocketToService();
    const endedTimer = timers[ended.idleTimer - 1];
    ended.onErrorMessage = (message) => ended.errors.push(message);
    ended.errors = [];
    ended.webSocket.onclose({ code: 1011, reason: "boom" });
    assert.equal(endedTimer.cleared, true);
    assert.equal(ended.idleTimer, null);

    // Resumable 1001 close: idle timer stays armed while onReconnectNeeded resumes;
    // if onReconnectNeeded throws, it is cleared.
    const resuming = await idleApi(120);
    resuming.setupWebSocketToService = GeminiLiveAPI.prototype.setupWebSocketToService;
    resuming.setupWebSocketToService();
    resuming.setResumption(true, "");
    resuming.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) });
    resuming.onReceiveMessage({ data: JSON.stringify({ sessionResumptionUpdate: { newHandle: "h" } }) });
    const resumingTimer = timers[resuming.idleTimer - 1];
    let reconnected = 0;
    resuming.onReconnectNeeded = () => reconnected++;
    resuming.webSocket.onclose({ code: 1001, reason: "" });
    assert.equal(reconnected, 1);
    assert.equal(resumingTimer.cleared, false);
    assert.ok(resuming.idleTimer !== null);

    const brokenResume = await idleApi(120);
    brokenResume.setupWebSocketToService = GeminiLiveAPI.prototype.setupWebSocketToService;
    brokenResume.setupWebSocketToService();
    brokenResume.setResumption(true, "");
    brokenResume.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) });
    brokenResume.onReceiveMessage({ data: JSON.stringify({ sessionResumptionUpdate: { newHandle: "h" } }) });
    const brokenTimer = timers[brokenResume.idleTimer - 1];
    brokenResume.onErrorMessage = () => {};
    brokenResume.onReconnectNeeded = () => {
        throw new Error("resume setup broke");
    };
    brokenResume.webSocket.onclose({ code: 1001, reason: "" });
    assert.equal(brokenTimer.cleared, true);
    assert.equal(brokenResume.idleTimer, null);
});

// Resumes `api` from a server that now sets --idle_timeout_s=idleS.
async function resumeWithIdle(api, idleS) {
    api.sendPostRequest = async () => ({ project_id: "p", idle_timeout_s: idleS });
    if (api.webSocket) {
        api.webSocket.close = () => {};
        api.webSocket.readyState = FakeWebSocket.CLOSED;
    }
    await api.resume("h"); // setupWebSocketToService is a no-op: no new socket.
}

test("a resume keeps the conversation's last activity", async () => {
    const api = await idleApi(120);
    const lastActivityAt = performance.now() - 30000;
    api.lastActivityAt = lastActivityAt;
    await resumeWithIdle(api, 120);
    assert.equal(api.lastActivityAt, lastActivityAt);
    // The deadline stays 120 s after the last activity, not after the resume.
    assert.ok(Math.abs(timers[api.idleTimer - 1].ms - 90000) < 1000);
    fireIdleTimer(api, 120000);
    assert.deepEqual(plain(api.idleMessages), ["Disconnected after 2 minutes without activity."]);
});

test("a resume that turns the idle timeout off stops the timer", async () => {
    const api = await idleApi(120);
    const old = timers[api.idleTimer - 1];
    await resumeWithIdle(api, 0);
    assert.equal(old.cleared, true);
    assert.equal(api.idleTimer, null);
    // Had it fired while the resume was still preparing, it ends nothing.
    old.fn();
    assert.deepEqual(plain(api.idleMessages), []);
});

test("a resume that turns the idle timeout on or changes it re-arms the timer", async () => {
    const api = await idleApi(0);
    assert.equal(api.idleTimer, null);
    api.lastActivityAt = performance.now() - 10000;
    await resumeWithIdle(api, 60);
    assert.ok(Math.abs(timers[api.idleTimer - 1].ms - 50000) < 1000);

    const old = timers[api.idleTimer - 1];
    await resumeWithIdle(api, 20);
    assert.equal(old.cleared, true);
    assert.ok(Math.abs(timers[api.idleTimer - 1].ms - 10000) < 1000);
    // Already idle longer than the new timeout: it fires on the next tick.
    api.lastActivityAt = performance.now() - 30000;
    await resumeWithIdle(api, 20);
    assert.equal(timers[api.idleTimer - 1].ms, 0);
    timers[api.idleTimer - 1].fn();
    assert.deepEqual(plain(api.idleMessages), ["Disconnected after 20 seconds without activity."]);
});

test("a sync throw in setupWebSocketToService() during connect() releases the session and reports an error", async () => {
    // 1. Relative proxyUrl throws TypeError in new URL().
    const api = new GeminiLiveAPI("/ws", "/api/control", "/api/post_endpoint");
    const bodies = [];
    const errors = [];
    api.sendPostRequest = (url, body) => {
        bodies.push(body);
        return Promise.resolve({ project_id: "p", idle_timeout_s: 120 });
    };
    api.onErrorMessage = (message) => {
        errors.push(message);
        api.disconnect();
    };
    await api.connect();
    assert.deepEqual(
        plain(bodies.map((b) => [b.command, b.session_id])),
        [
            ["connect", bodies[0].session_id],
            ["disconnect", bodies[0].session_id],
        ]
    );
    assert.equal(errors.length, 1);
    assert.match(errors[0], /^Could not open the WebSocket connection:/);
    assert.equal(api.webSocket, null);
    assert.equal(api.idleTimer, null);

    // 2. new WebSocket() throwing SecurityError after prepare().
    function ThrowingWebSocket() {
        throw new DOMException("Insecure WebSocket blocked", "SecurityError");
    }
    ThrowingWebSocket.CONNECTING = 0;
    ThrowingWebSocket.OPEN = 1;
    ThrowingWebSocket.CLOSING = 2;
    ThrowingWebSocket.CLOSED = 3;
    const { GeminiLiveAPI: SecureAPI } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
        WebSocket: ThrowingWebSocket,
        setTimeout: () => 1,
        clearTimeout: () => {},
        document: { getElementById: () => null },
    });
    const secApi = new SecureAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    const secBodies = [];
    const secErrors = [];
    secApi.sendPostRequest = (url, body) => {
        secBodies.push(body);
        return Promise.resolve({ project_id: "p", idle_timeout_s: 120 });
    };
    secApi.onErrorMessage = (message) => {
        secErrors.push(message);
        secApi.disconnect();
    };
    await secApi.connect();
    assert.deepEqual(
        plain(secBodies.map((b) => [b.command, b.session_id])),
        [
            ["connect", secBodies[0].session_id],
            ["disconnect", secBodies[0].session_id],
        ]
    );
    assert.deepEqual(secErrors, ["Could not open the WebSocket connection: Insecure WebSocket blocked"]);
    assert.equal(secApi.webSocket, null);
    assert.equal(secApi.idleTimer, null);
});

test("a sync throw in setupWebSocketToService() during resume() releases the session, clears timers/WebRTC, and reports an error", async () => {
    const api = await idleApi(120);
    const oldTimer = timers[api.idleTimer - 1];
    api.webSocket.close = () => {};
    api.webSocket.readyState = FakeWebSocket.CLOSED;
    api.setupWebSocketToService = GeminiLiveAPI.prototype.setupWebSocketToService;
    api.proxyUrl = "/ws"; // Throws TypeError in new URL() after prepare().
    api.transportMode = "webrtc";
    const rtcCloses = [];
    api.webRtcManager = { close: (opts) => rtcCloses.push(opts) };
    const bodies = [];
    const errors = [];
    api.sendPostRequest = (url, body) => {
        bodies.push(body);
        return Promise.resolve({ project_id: "p", idle_timeout_s: 120 });
    };
    api.onErrorMessage = (message) => errors.push(message);

    await assert.rejects(() => api.resume("h"), /Invalid URL/i);
    assert.deepEqual(
        plain(bodies.map((b) => [b.command, b.session_id])),
        [
            ["connect", bodies[0].session_id],
            ["disconnect", bodies[0].session_id],
        ]
    );
    assert.equal(errors.length, 1);
    assert.match(errors[0], /^Could not open the WebSocket connection:/);
    assert.equal(oldTimer.cleared, true);
    assert.equal(api.idleTimer, null);
    assert.equal(api.webSocket, null);
    assert.deepEqual(plain(rtcCloses), [
        { keepLocalMedia: true, markClosed: true },
        { markClosed: true },
    ]);
});

test("a throw after WebSocket construction in setupWebSocketToService() closes the partial socket without double-abandoning", async () => {
    const localTimers = [];
    const createdSockets = [];
    class HalfBrokenWebSocket {
        constructor(url) {
            this.url = url;
            this.readyState = HalfBrokenWebSocket.CONNECTING;
            this.closedWith = null;
            // Omit `send` so webSocket.send.bind(webSocket) throws after this.webSocket and setupTimer are set.
            createdSockets.push(this);
        }
        close(code) {
            this.closedWith = code;
        }
    }
    HalfBrokenWebSocket.CONNECTING = 0;
    HalfBrokenWebSocket.OPEN = 1;
    HalfBrokenWebSocket.CLOSING = 2;
    HalfBrokenWebSocket.CLOSED = 3;

    const { GeminiLiveAPI: BrokenAPI } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
        WebSocket: HalfBrokenWebSocket,
        setTimeout: (fn, ms) => {
            const entry = { fn, ms, cleared: false };
            localTimers.push(entry);
            return localTimers.length;
        },
        clearTimeout: (id) => {
            if (localTimers[id - 1]) localTimers[id - 1].cleared = true;
        },
        document: { getElementById: () => null },
    });
    const api = new BrokenAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    const bodies = [];
    const errors = [];
    api.sendPostRequest = (url, body) => {
        bodies.push(body);
        return Promise.resolve({ project_id: "p", idle_timeout_s: 0 });
    };
    api.onErrorMessage = (message) => {
        errors.push(message);
        api.disconnect();
    };

    await api.connect();
    assert.equal(createdSockets.length, 1);
    assert.equal(createdSockets[0].closedWith, 1000);
    assert.equal(createdSockets[0].onclose, null);
    assert.equal(api.webSocket, null);
    assert.equal(api.setupTimer, null);
    assert.equal(localTimers[0].cleared, true);
    assert.deepEqual(
        plain(bodies.map((b) => [b.command, b.session_id])),
        [
            ["connect", bodies[0].session_id],
            ["disconnect", bodies[0].session_id],
        ]
    );
    assert.equal(errors.length, 1);
    assert.match(errors[0], /^Could not open the WebSocket connection:/);
});

test("disconnect() while a resume waits on a stalled old WebSocket releases the new session immediately", async () => {
    const api = connectedApi();
    const oldWebSocket = api.webSocket;
    oldWebSocket.close = () => {}; // Never emits onclose (e.g. half-open TCP).
    const bodies = [];
    api.sendPostRequest = (url, body) => {
        bodies.push(body);
        return Promise.resolve({ project_id: "p" });
    };
    let opened = 0;
    api.setupWebSocketToService = () => opened++;

    const resuming = api.resume("h");
    await new Promise((resolve) => setImmediate(resolve)); // prepare() finishes while oldWebSocket is still closing.
    api.disconnect();
    await resuming; // Resolves without waiting for oldWebSocket.onclose.

    assert.equal(opened, 0);
    assert.deepEqual(plain(bodies.map((b) => b.command)), ["connect", "disconnect"]);
    assert.equal(bodies[1].session_id, bodies[0].session_id);
});

test("resume() finishes cleanly if oldWebSocket.close() throws synchronously", async () => {
    const api = connectedApi();
    const oldWebSocket = api.webSocket;
    oldWebSocket.close = () => {
        throw new Error("close failed");
    };
    const bodies = [];
    let resolveConnect;
    api.sendPostRequest = (url, body) => {
        bodies.push(body);
        if (body.command === "connect") {
            return new Promise((resolve) => (resolveConnect = resolve));
        }
        return Promise.resolve({});
    };
    let opened = 0;
    api.setupWebSocketToService = () => opened++;

    const resuming = api.resume("h");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(bodies.length, 1);
    assert.equal(bodies[0].command, "connect");
    resolveConnect({ project_id: "p", idle_timeout_s: 0 });
    await resuming;

    assert.equal(opened, 1);
    assert.equal(bodies.length, 1);
});

test("prepare() failure during resume() clears idleTimer even if onErrorMessage does not call disconnect()", async () => {
    const api = await idleApi(120);
    const oldTimer = timers[api.idleTimer - 1];
    api.webSocket.close = () => {};
    api.webSocket.readyState = FakeWebSocket.CLOSED;
    api.sendPostRequest = () => Promise.reject(Object.assign(new Error("HTTP 400: bad"), { status: 400 }));
    const errors = [];
    api.onErrorMessage = (message) => errors.push(message); // Standalone caller: no disconnect().

    await assert.rejects(() => api.resume("h"), /Could not start the session/);
    assert.equal(errors.length, 1);
    assert.equal(oldTimer.cleared, true);
    assert.equal(api.idleTimer, null);
});

test("setupTimer timeout, onopen setup failure, and setup-callback errors tear down resources without caller disconnect()", async () => {
    // 1. setupTimer timeout
    const onTimeout = await idleApi(120);
    onTimeout.setupWebSocketToService = GeminiLiveAPI.prototype.setupWebSocketToService;
    onTimeout.setupWebSocketToService();
    const timeoutIdle = timers[onTimeout.idleTimer - 1];
    const timeoutSetup = timers[onTimeout.setupTimer - 1];
    let closedCount = 0;
    onTimeout.webSocket.close = () => closedCount++;
    onTimeout.errors = [];
    onTimeout.onErrorMessage = (message) => onTimeout.errors.push(message);
    timeoutSetup.fn();
    assert.equal(onTimeout.errors.length, 1);
    assert.equal(onTimeout.webSocket, null);
    assert.equal(closedCount, 1);
    assert.equal(timeoutIdle.cleared, true);
    assert.equal(onTimeout.idleTimer, null);
    assert.equal(onTimeout.intervalId, null);

    // 2. webSocket.onopen setup failure
    const onOpenFail = await idleApi(120);
    onOpenFail.setupWebSocketToService = GeminiLiveAPI.prototype.setupWebSocketToService;
    onOpenFail.setupWebSocketToService();
    const openIdle = timers[onOpenFail.idleTimer - 1];
    const openSetup = timers[onOpenFail.setupTimer - 1];
    let openClosed = 0;
    onOpenFail.webSocket.close = () => openClosed++;
    onOpenFail.sendInitialSetupMessages = async () => {
        throw new Error("ICE failed");
    };
    onOpenFail.errors = [];
    onOpenFail.onErrorMessage = (message) => onOpenFail.errors.push(message);
    await onOpenFail.webSocket.onopen();
    assert.deepEqual(plain(onOpenFail.errors), ["Setup failed: ICE failed"]);
    assert.equal(onOpenFail.webSocket, null);
    assert.equal(openClosed, 1);
    assert.equal(openSetup.cleared, true);
    assert.equal(onOpenFail.setupTimer, null);
    assert.equal(openIdle.cleared, true);
    assert.equal(onOpenFail.idleTimer, null);

    // 3. completeSession rejection after setupComplete
    const onRtcFail = await idleApi(120);
    onRtcFail.transportMode = "webrtc";
    onRtcFail.setupWebSocketToService = GeminiLiveAPI.prototype.setupWebSocketToService;
    onRtcFail.setupWebSocketToService();
    const rtcIdle = timers[onRtcFail.idleTimer - 1];
    let rtcWsClosed = 0;
    let rtcClosed = 0;
    onRtcFail.webSocket.close = () => rtcWsClosed++;
    onRtcFail.webRtcManager = {
        close: () => rtcClosed++,
        completeSession: () => Promise.reject(new Error("bad SDP")),
    };
    onRtcFail.onConnectionStarted = () => {};
    onRtcFail.errors = [];
    onRtcFail.onErrorMessage = (message) => onRtcFail.errors.push(message);
    onRtcFail.webSocket.onmessage({
        data: JSON.stringify({ setupComplete: { rtcSetupComplete: { answerSdp: "v=0" } } }),
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(plain(onRtcFail.errors), ["WebRTC answer negotiation failed: bad SDP"]);
    assert.equal(onRtcFail.webSocket, null);
    assert.equal(rtcWsClosed, 1);
    assert.equal(rtcClosed, 1);
    assert.equal(rtcIdle.cleared, true);
    assert.equal(onRtcFail.idleTimer, null);

    // 4. onConnectionStarted throw
    const onStartFail = await idleApi(120);
    onStartFail.setupWebSocketToService = GeminiLiveAPI.prototype.setupWebSocketToService;
    onStartFail.setupWebSocketToService();
    const startIdle = timers[onStartFail.idleTimer - 1];
    let startWsClosed = 0;
    onStartFail.webSocket.close = () => startWsClosed++;
    onStartFail.onConnectionStarted = () => {
        throw new Error("UI crashed");
    };
    onStartFail.errors = [];
    onStartFail.onErrorMessage = (message) => onStartFail.errors.push(message);
    onStartFail.webSocket.onmessage({ data: JSON.stringify({ setupComplete: {} }) });
    assert.deepEqual(plain(onStartFail.errors), ["Could not start the session: UI crashed"]);
    assert.equal(onStartFail.webSocket, null);
    assert.equal(startWsClosed, 1);
    assert.equal(startIdle.cleared, true);
    assert.equal(onStartFail.idleTimer, null);

    // 5. onTransportFallback throw
    const onFallbackFail = await idleApi(120);
    onFallbackFail.transportMode = "webrtc";
    onFallbackFail.setupWebSocketToService = GeminiLiveAPI.prototype.setupWebSocketToService;
    onFallbackFail.setupWebSocketToService();
    const fbIdle = timers[onFallbackFail.idleTimer - 1];
    let fbWsClosed = 0;
    let fbRtcClosed = 0;
    onFallbackFail.webSocket.close = () => fbWsClosed++;
    onFallbackFail.webRtcManager = { close: () => fbRtcClosed++ };
    onFallbackFail.onTransportFallback = () => {
        throw new Error("fallback crashed");
    };
    onFallbackFail.errors = [];
    onFallbackFail.onErrorMessage = (message) => onFallbackFail.errors.push(message);
    onFallbackFail.webSocket.onmessage({ data: JSON.stringify({ setupComplete: {} }) });
    assert.deepEqual(plain(onFallbackFail.errors), ["Could not switch media to the WebSocket: fallback crashed"]);
    assert.equal(onFallbackFail.webSocket, null);
    assert.equal(fbWsClosed, 1);
    assert.equal(fbRtcClosed, 1);
    assert.equal(fbIdle.cleared, true);
    assert.equal(onFallbackFail.idleTimer, null);
    assert.equal(onFallbackFail.intervalId, null);
});

test("idle timeout tears down session resources and cancels an in-flight resume() without caller disconnect()", async () => {
    // 1. Active session with open WebSocket, bandwidth interval, setupTimer, and WebRTC.
    const api = await idleApi(10);
    api.setupWebSocketToService = GeminiLiveAPI.prototype.setupWebSocketToService;
    api.setupWebSocketToService();
    const ws = api.webSocket;
    const setupTimer = timers[api.setupTimer - 1];
    let wsClosed = 0;
    let rtcClosed = 0;
    ws.close = () => wsClosed++;
    api.webRtcManager = { close: () => rtcClosed++ };
    assert.notEqual(api.intervalId, null);

    fireIdleTimer(api, 10000);
    assert.deepEqual(plain(api.idleMessages), ["Disconnected after 10 seconds without activity."]);
    assert.equal(api.webSocket, null);
    assert.equal(wsClosed, 1);
    assert.equal(setupTimer.cleared, true);
    assert.equal(api.setupTimer, null);
    assert.equal(api.intervalId, null);
    assert.equal(rtcClosed, 1);
    assert.equal(api.idleTimer, null);

    // 2. Idle timer fires mid-resume() while prepare() is pending.
    const resuming = await idleApi(10);
    resuming.webSocket.close = () => {};
    resuming.webSocket.readyState = FakeWebSocket.CLOSED;
    let resolveConnect;
    const abandoned = [];
    let opened = 0;
    resuming.setupWebSocketToService = () => opened++;
    resuming.sendPostRequest = (url, body) => {
        if (body.command === "disconnect") {
            abandoned.push(body.session_id);
            return Promise.resolve({});
        }
        return new Promise((resolve) => {
            resolveConnect = () => resolve({ project_id: "p", idle_timeout_s: 10 });
        });
    };
    const resumePromise = resuming.resume("h1");
    await new Promise((resolve) => setImmediate(resolve));
    const resumedId = resuming.sessionId;

    fireIdleTimer(resuming, 10000);
    resolveConnect();
    await resumePromise;

    assert.equal(resuming.idleMessages.length, 1);
    assert.equal(opened, 0);
    assert.equal(resuming.webSocket, null);
    assert.deepEqual(plain(abandoned), [resumedId]);
});

test("overlapping connect() tears down the previous session before starting a new one", async () => {
    const api = await idleApi(60);
    api.setupWebSocketToService = GeminiLiveAPI.prototype.setupWebSocketToService;
    api.setupWebSocketToService();
    const ws1 = api.webSocket;
    const firstId = api.sessionId;
    const firstSetup = timers[api.setupTimer - 1];
    const firstIdle = timers[api.idleTimer - 1];
    let ws1Closed = 0;
    let rtcClosed = 0;
    ws1.readyState = FakeWebSocket.CONNECTING;
    ws1.close = () => ws1Closed++;
    api.webRtcManager = { close: () => rtcClosed++ };
    const abandoned = [];
    api.sendPostRequest = (url, body) => {
        if (body.command === "disconnect") abandoned.push(body.session_id);
        return Promise.resolve({ project_id: "p", idle_timeout_s: 60 });
    };

    await api.connect();
    assert.notEqual(api.webSocket, ws1);
    assert.equal(ws1Closed, 1);
    assert.equal(ws1.onmessage, null);
    assert.equal(ws1.onclose, null);
    assert.equal(firstSetup.cleared, true);
    assert.equal(firstIdle.cleared, true);
    assert.equal(rtcClosed, 1);
    assert.deepEqual(plain(abandoned), [firstId]);
    api.disconnect();
});

test("resume() while the old WebSocket is still CONNECTING abandons the old pending session", async () => {
    const api = await idleApi(60);
    const oldId = api.sessionId;
    const ws1 = api.webSocket;
    ws1.readyState = FakeWebSocket.CONNECTING;
    ws1.close = () => {
        ws1.readyState = FakeWebSocket.CLOSED;
        ws1.onclose?.();
    };
    const commands = [];
    api.sendPostRequest = (url, body) => {
        commands.push([body.command, body.session_id]);
        return Promise.resolve({ project_id: "p", idle_timeout_s: 60 });
    };

    await api.resume("h1");
    assert.deepEqual(
        plain(commands),
        [
            ["disconnect", oldId],
            ["connect", api.sessionId],
        ]
    );
    api.disconnect();
});

test("describeDuration formats sub-second positive durations as seconds, not 0 minutes", async () => {
    const api = await idleApi(0.4);
    fireIdleTimer(api, 1000);
    assert.deepEqual(plain(api.idleMessages), ["Disconnected after 0 seconds without activity."]);

    const oneSec = await idleApi(1);
    fireIdleTimer(oneSec, 1000);
    assert.deepEqual(plain(oneSec.idleMessages), ["Disconnected after 1 second without activity."]);

    const oneMin = await idleApi(60);
    fireIdleTimer(oneMin, 60000);
    assert.deepEqual(plain(oneMin.idleMessages), ["Disconnected after 1 minute without activity."]);
});

test("catch blocks in GeminiLiveAPI format null and non-Error throws without crashing", async () => {
    const nullProto = Object.create(null);

    // 1. prepare() catch when initBackendService rejects with null / string / null-proto / named blank error.
    for (const [thrown, expected] of [
        [null, "unknown error"],
        ["  plain failure  ", "plain failure"],
        [nullProto, "unknown error"],
        [{ name: "CustomError", message: "   " }, "CustomError"],
    ]) {
        const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        const errors = [];
        api.onErrorMessage = (message) => errors.push(message);
        api.initBackendService = () => Promise.reject(thrown);
        await assert.rejects(() => api.prepare(api.connectAttempt), (err) => err === thrown);
        assert.deepEqual(plain(errors), [expected]);
    }

    // 2. openPreparedWebSocket() catch with null and null-prototype throws.
    for (const thrown of [null, nullProto]) {
        const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        const errors = [];
        const abandoned = [];
        api.onErrorMessage = (message) => errors.push(message);
        api.abandonSession = (id) => abandoned.push(id);
        api.setupWebSocketToService = () => {
            throw thrown;
        };
        assert.throws(() => api.openPreparedWebSocket("s-open"), (err) => err === thrown);
        assert.deepEqual(plain(errors), ["Could not open the WebSocket connection: unknown error"]);
        assert.deepEqual(plain(abandoned), ["s-open"]);
    }

    // 3. initBackendService() and setupFuncDeclarationToService() with null and string rejections.
    {
        const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.setFunctionCall([{ name: "f" }]);
        api.postWithRetry = () => Promise.reject(null);
        await assert.rejects(
            () => api.initBackendService("s-init"),
            (err) => err?.name === "Error" && err.message === "Could not start the session: unknown error" && err.cause === null
        );
        api.sendPostRequest = () => Promise.reject(null);
        await assert.rejects(
            () => api.setupFuncDeclarationToService("s-init"),
            (err) =>
                err?.name === "Error" &&
                err.message === "Could not set up function declarations: unknown error" &&
                err.cause === null
        );
        api.sendPostRequest = () => Promise.reject("quota exceeded");
        await assert.rejects(
            () => api.setupFuncDeclarationToService("s-init"),
            (err) =>
                err?.name === "Error" &&
                err.message === "Could not set up function declarations: quota exceeded" &&
                err.cause === "quota exceeded"
        );
    }

    // 4. onTransportFallback() throws null during setupComplete fallback.
    {
        const api = await idleApi(120);
        api.transportMode = "webrtc";
        api.setupWebSocketToService = GeminiLiveAPI.prototype.setupWebSocketToService;
        api.setupWebSocketToService();
        api.webRtcManager = { close: () => {} };
        api.onTransportFallback = () => {
            throw null;
        };
        const errors = [];
        api.onErrorMessage = (message) => errors.push(message);
        api.webSocket.onmessage({ data: JSON.stringify({ setupComplete: {} }) });
        assert.deepEqual(plain(errors), ["Could not switch media to the WebSocket: unknown error"]);
        assert.equal(api.webSocket, null);
    }

    // 5. completeSession() rejects with null after setupComplete.
    {
        const api = await idleApi(120);
        api.transportMode = "webrtc";
        api.setupWebSocketToService = GeminiLiveAPI.prototype.setupWebSocketToService;
        api.setupWebSocketToService();
        api.webRtcManager = {
            close: () => {},
            completeSession: () => Promise.reject(null),
        };
        api.onConnectionStarted = () => {};
        const errors = [];
        api.onErrorMessage = (message) => errors.push(message);
        api.webSocket.onmessage({
            data: JSON.stringify({ setupComplete: { rtcSetupComplete: { answerSdp: "v=0" } } }),
        });
        await new Promise((resolve) => setImmediate(resolve));
        assert.deepEqual(plain(errors), ["WebRTC answer negotiation failed: unknown error"]);
        assert.equal(api.webSocket, null);
    }

    // 6. onConnectionStarted() throws null during setupComplete.
    {
        const api = await idleApi(120);
        api.setupWebSocketToService = GeminiLiveAPI.prototype.setupWebSocketToService;
        api.setupWebSocketToService();
        api.onConnectionStarted = () => {
            throw null;
        };
        const errors = [];
        api.onErrorMessage = (message) => errors.push(message);
        api.webSocket.onmessage({ data: JSON.stringify({ setupComplete: {} }) });
        assert.deepEqual(plain(errors), ["Could not start the session: unknown error"]);
        assert.equal(api.webSocket, null);
    }

    // 7. onReconnectNeeded() throws null / null-prototype on close 1001.
    for (const thrown of [null, nullProto]) {
        const api = await idleApi(120);
        api.setResumption(true, "h1");
        api.setupWebSocketToService = GeminiLiveAPI.prototype.setupWebSocketToService;
        api.setupWebSocketToService();
        api.isSetupComplete = true;
        api.latestResumptionHandle = "h1";
        api.onReconnectNeeded = () => {
            throw thrown;
        };
        const errors = [];
        api.onErrorMessage = (message) => errors.push(message);
        api.webSocket.onclose({ code: 1001, reason: "restart" });
        assert.deepEqual(plain(errors), ["Could not resume the session: unknown error"]);
        assert.equal(api.idleTimer, null);
    }

    // 8. sendInitialSetupMessages() rejects with null in webSocket.onopen.
    {
        const api = await idleApi(120);
        api.setupWebSocketToService = GeminiLiveAPI.prototype.setupWebSocketToService;
        api.setupWebSocketToService();
        api.sendInitialSetupMessages = () => Promise.reject(null);
        const errors = [];
        api.onErrorMessage = (message) => errors.push(message);
        await api.webSocket.onopen();
        assert.deepEqual(plain(errors), ["Setup failed: unknown error"]);
        assert.equal(api.webSocket, null);
    }
});

test("postWithRetry() guards null, non-Error, and frozen rejections and formats retry warnings", async () => {
    const warnings = [];
    const retryTimers = [];
    const context = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
        WebSocket: FakeWebSocket,
        AbortController,
        TypeError,
        console: { log: () => {}, warn: (...args) => warnings.push(args.join(" ")), error: () => {} },
        document: { getElementById: () => null },
        setTimeout: (fn, ms) => retryTimers.push({ fn, ms, cleared: false, fired: false }),
        clearTimeout: (id) => {
            if (retryTimers[id - 1]) retryTimers[id - 1].cleared = true;
        },
    });

    // 1. Timeout followed by a null rejection preserves timeouts count so initBackendService still abandons.
    {
        const api = new context.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        const abandoned = [];
        api.abandonSession = (id) => abandoned.push(id);
        let calls = 0;
        api.sendPostRequest = () =>
            ++calls === 1
                ? Promise.reject(Object.assign(new Error("timed out"), { timeout: true }))
                : Promise.reject(null);
        const p = api.initBackendService("s-null-after-timeout");
        await fireNextTimer(retryTimers);
        await assert.rejects(
            () => p,
            (err) => err.message === "Could not start the session: unknown error" && err.cause?.timeouts === 1
        );
        assert.deepEqual(plain(abandoned), ["s-null-after-timeout"]);
    }

    // 2. Frozen transient object retries with a clean warning and wraps cleanly on exhaustion.
    {
        warnings.length = 0;
        const api = new context.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        const frozen503 = Object.freeze({ status: 503 });
        api.sendPostRequest = () => Promise.reject(frozen503);
        const p = api.postWithRetry("/api/control", {}, { attempts: 2 });
        await fireNextTimer(retryTimers);
        await assert.rejects(
            () => p,
            (err) => err.message === "unknown error" && err.status === 503 && err.timeouts === 0 && err.cause === frozen503
        );
        assert.deepEqual(plain(warnings), ["POST /api/control failed (unknown error); retrying..."]);
    }

    // 3. Empty-message TypeError logs its name instead of empty parens.
    {
        warnings.length = 0;
        const api = new context.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        let calls = 0;
        api.sendPostRequest = () => (++calls === 1 ? Promise.reject(new TypeError("")) : Promise.resolve({ ok: true }));
        const p = api.postWithRetry("/api/control", {}, { attempts: 2 });
        await fireNextTimer(retryTimers);
        assert.deepEqual(plain(await p), { ok: true });
        assert.deepEqual(plain(warnings), ["POST /api/control failed (TypeError); retrying..."]);
    }
});

test("prepare() trims valid control.project_id and ignores blank, non-string, or non-object values", async () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    api.setProjectId("existing-project");

    for (const control of [
        null,
        undefined,
        "my-project",
        123,
        ["my-project"],
        {},
        { project_id: "" },
        { project_id: "   \t\n  " },
        { project_id: 123 },
        { project_id: true },
        { project_id: {} },
        { project_id: ["p"] },
        { project_id: null },
    ]) {
        api.sendPostRequest = async () => control;
        assert.equal(await api.prepare(), true);
        assert.equal(api.projectId, "existing-project", `control=${JSON.stringify(control)}`);
    }

    api.sendPostRequest = async () => ({ project_id: "  trimmed-project \t " });
    assert.equal(await api.prepare(), true);
    assert.equal(api.projectId, "trimmed-project");
});

test("prepare() validates control.idle_timeout_s and rejects booleans, non-numbers, non-finite, and overflowing values", async () => {
    for (const [label, control] of [
        ["null control", null],
        ["array control", [60]],
        ["string control", "60"],
        ["missing", { project_id: "p" }],
        ["true", { project_id: "p", idle_timeout_s: true }],
        ["false", { project_id: "p", idle_timeout_s: false }],
        ["numeric string", { project_id: "p", idle_timeout_s: "60" }],
        ["blank string", { project_id: "p", idle_timeout_s: "   " }],
        ["array", { project_id: "p", idle_timeout_s: [60] }],
        ["object", { project_id: "p", idle_timeout_s: { valueOf: () => 60 } }],
        ["null", { project_id: "p", idle_timeout_s: null }],
        ["zero", { project_id: "p", idle_timeout_s: 0 }],
        ["negative", { project_id: "p", idle_timeout_s: -10 }],
        ["NaN", { project_id: "p", idle_timeout_s: NaN }],
        ["Infinity", { project_id: "p", idle_timeout_s: Infinity }],
        ["-Infinity", { project_id: "p", idle_timeout_s: -Infinity }],
        ["1e308 overflow", { project_id: "p", idle_timeout_s: 1e308 }],
        ["MAX_VALUE overflow", { project_id: "p", idle_timeout_s: Number.MAX_VALUE }],
    ]) {
        const api = await idleApi(120);
        assert.equal(api.idleTimeoutMs, 120000, label);
        const prevTimer = timers[api.idleTimer - 1];
        api.sendPostRequest = async () => control;
        api.webSocket.close = () => {};
        api.webSocket.readyState = FakeWebSocket.CLOSED;
        await api.resume("h");
        assert.equal(api.idleTimeoutMs, 0, label);
        assert.equal(prevTimer.cleared, true, label);
        assert.equal(api.idleTimer, null, label);
    }

    // Valid finite positive numbers (including fractional seconds) still work.
    const fractional = await idleApi(0.5);
    assert.equal(fractional.idleTimeoutMs, 500);
    assert.equal(timers[fractional.idleTimer - 1].ms, 500);
});

test("startIdleTimer() ignores direct non-finite or non-positive idleTimeoutMs", () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    for (const bad of [0, -100, NaN, Infinity, -Infinity]) {
        api.idleTimeoutMs = bad;
        api.startIdleTimer();
        assert.equal(api.idleTimer, null, `idleTimeoutMs=${bad}`);
    }
});

test("setVad and _buildRealtimeInputConfig normalize padded sensitivities and omit blank, unknown, or non-string values", () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");

    // Whitespace-only and unknown sensitivities must not emit *_UNSPECIFIED.
    for (const [start, end] of [
        ["   ", "\t\n"],
        ["medium", "auto"],
        ["START_SENSITIVITY_LOW", "END_SENSITIVITY_HIGH"],
        [123, true],
        [{}, []],
    ]) {
        api.setVad(false, false, start, end);
        assert.equal(api.startSensitivity, "");
        assert.equal(api.endSensitivity, "");
        assert.equal(api._buildRealtimeInputConfig(), null);
    }

    // With disableInterruption or disableDetection set, invalid sensitivities are still omitted.
    api.setVad(true, false, "   ", "medium");
    assert.deepEqual(plain(api._buildRealtimeInputConfig()), {
        activity_handling: "NO_INTERRUPTION",
    });
    api.setVad(false, true, "  ", "unknown");
    assert.deepEqual(plain(api._buildRealtimeInputConfig()), {
        automatic_activity_detection: { disabled: true },
    });

    // Padded and mixed-case valid sensitivities are trimmed and lowercased.
    api.setVad(false, false, "  high\t", "\nLOW ");
    assert.equal(api.startSensitivity, "high");
    assert.equal(api.endSensitivity, "low");
    assert.deepEqual(plain(api._buildRealtimeInputConfig()), {
        automatic_activity_detection: {
            start_of_speech_sensitivity: "START_SENSITIVITY_HIGH",
            end_of_speech_sensitivity: "END_SENSITIVITY_LOW",
        },
    });

    // Direct property mutations bypass setVad() and must still normalize safely.
    api.startSensitivity = 123;
    api.endSensitivity = "   ";
    assert.equal(api._buildRealtimeInputConfig(), null);

    api.startSensitivity = " LoW ";
    api.endSensitivity = "unknown";
    assert.deepEqual(plain(api._buildRealtimeInputConfig()), {
        automatic_activity_detection: {
            start_of_speech_sensitivity: "START_SENSITIVITY_LOW",
        },
    });
});

test("_buildSystemInstructionConfig ignores blank and non-string systemInstructions without throwing", () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    for (const bad of ["", "   ", "\t\n ", null, undefined, 123, true, {}, []]) {
        api.systemInstructions = bad;
        assert.equal(api._buildSystemInstructionConfig(), null);
    }

    api.systemInstructions = "  Keep indentation.  ";
    assert.deepEqual(plain(api._buildSystemInstructionConfig()), {
        parts: [{ text: "  Keep indentation.  " }],
    });
});

test("parseAll, canResume, and setResumption normalize whitespace and non-string resumption handles", () => {
    // Whitespace-only server handles emit no RESUMPTION event and do not enable resume.
    assert.deepEqual(
        plain(GeminiLiveResponseMessage.parseAll({ sessionResumptionUpdate: { newHandle: "   " } })),
        []
    );
    assert.deepEqual(
        plain(GeminiLiveResponseMessage.parseAll({ session_resumption_update: { new_handle: "\t\n " } })),
        []
    );

    // Padded server handles are trimmed consistently with _buildSessionResumptionConfig().
    const trimmedEvents = GeminiLiveResponseMessage.parseAll({
        sessionResumptionUpdate: { newHandle: "  h-trimmed\n" },
    });
    assert.equal(trimmedEvents.length, 1);
    assert.equal(trimmedEvents[0].type, "RESUMPTION");
    assert.equal(trimmedEvents[0].data, "h-trimmed");

    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    api.webSocket = new FakeWebSocket();
    api.setResumption(true, "  pasted-handle \n");
    assert.equal(api.resumptionHandle, "pasted-handle");
    assert.deepEqual(plain(api._buildSessionResumptionConfig()), { handle: "pasted-handle" });

    api.setResumption(true, "   ");
    assert.equal(api.resumptionHandle, "");
    assert.deepEqual(plain(api._buildSessionResumptionConfig()), {});

    api.setResumption(true, 123);
    assert.equal(api.resumptionHandle, "");
    assert.deepEqual(plain(api._buildSessionResumptionConfig()), {});

    const received = [];
    api.onReceiveResponse = (message) => received.push(message.type);
    api.onReceiveMessage({
        data: JSON.stringify({ sessionResumptionUpdate: { newHandle: "   " } }),
    });
    assert.deepEqual(received, []);
    assert.equal(api.latestResumptionHandle, "");
    assert.equal(api.canResume(), false);

    // Direct property mutation with blank or non-string handles must not mark canResume() true.
    for (const bad of ["", "   ", "\t\n", 123, null, undefined, {}]) {
        api.latestResumptionHandle = bad;
        assert.equal(api.canResume(), false);
    }

    api.onReceiveMessage({
        data: JSON.stringify({ sessionResumptionUpdate: { newHandle: " h-valid " } }),
    });
    assert.deepEqual(received, ["RESUMPTION"]);
    assert.equal(api.latestResumptionHandle, "h-valid");
    assert.equal(api.canResume(), true);
});

test("updateBandwidthUsage() runs safely without a global document", () => {
    const intervals = [];
    const { GeminiLiveAPI: DomlessApi } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
        document: undefined,
        WebSocket: FakeWebSocket,
        setTimeout: () => 1,
        clearTimeout: () => {},
        setInterval: (fn, ms) => {
            intervals.push({ fn, ms, cleared: false });
            return intervals.length;
        },
        clearInterval: (id) => {
            if (intervals[id - 1]) intervals[id - 1].cleared = true;
        },
    });
    const api = new DomlessApi("ws://x/ws", "/api/control", "/api/post_endpoint");
    api.bytesIn = 2048;
    api.bytesOut = 1024;
    api.updateBandwidthUsage();
    assert.equal(intervals.length, 1);
    assert.doesNotThrow(() => intervals[0].fn());
    assert.equal(api.history.length, 1);
    assert.equal(api.bytesIn, 0);
    assert.equal(api.bytesOut, 0);
    assert.doesNotThrow(() => api.stopUpdateBandwidthUsage());
    assert.equal(intervals[0].cleared, true);
    assert.equal(api.history.length, 0);
});

test("direct resume(handle) on a fresh or disconnected instance starts a fresh idle deadline", async () => {
    const clock = { now: 100000 };
    const recorded = [];
    const { GeminiLiveAPI: ClockedApi } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
        WebSocket: FakeWebSocket,
        setTimeout: (fn, ms) => {
            const entry = { fn, ms, cleared: false };
            recorded.push(entry);
            return recorded.length;
        },
        clearTimeout: (id) => {
            if (recorded[id - 1]) recorded[id - 1].cleared = true;
        },
        setInterval: () => 1,
        clearInterval: () => {},
        performance: { now: () => clock.now },
    });

    // Fresh instance: lastActivityAt is null, so resume() seeds it instead of timing out at 0.
    const api = new ClockedApi("ws://x/ws", "/api/control", "/api/post_endpoint");
    const idleMessages = [];
    api.onIdleTimeout = (message) => idleMessages.push(message);
    api.sendPostRequest = async () => ({ project_id: "p", idle_timeout_s: 30 });
    api.setupWebSocketToService = () => {};
    await api.resume("saved-handle");
    assert.equal(api.lastActivityAt, 100000);
    assert.equal(recorded[api.idleTimer - 1].ms, 30000);
    clock.now += 1000;
    recorded[api.idleTimer - 1].fn();
    assert.deepEqual(idleMessages, []);
    assert.equal(recorded[api.idleTimer - 1].ms, 29000);

    // After disconnect(), a later direct resume() also gets a fresh idle deadline.
    api.disconnect();
    assert.equal(api.lastActivityAt, null);
    clock.now += 60000;
    await api.resume("saved-handle-2");
    assert.equal(api.lastActivityAt, 161000);
    assert.equal(recorded[api.idleTimer - 1].ms, 30000);
    clock.now += 30000;
    recorded[api.idleTimer - 1].fn();
    assert.deepEqual(idleMessages, ["Disconnected after 30 seconds without activity."]);
});

test("re-entrant connect() or disconnect() before throwing in setup/reconnect callbacks does not tear down replacement session", async () => {
    // 1. onConnectionStarted calls connect() then throws.
    const api1 = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    const errors1 = [];
    api1.onErrorMessage = (message) => errors1.push(message);
    api1.sendPostRequest = async () => ({ project_id: "p", idle_timeout_s: 0 });
    let replaced = false;
    let nextConnect = null;
    api1.onConnectionStarted = () => {
        if (!replaced) {
            replaced = true;
            nextConnect = api1.connect();
            throw new Error("boom after connect");
        }
    };
    await api1.connect();
    const ws1 = api1.webSocket;
    api1.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) });
    await nextConnect;
    assert.deepEqual(errors1, []);
    assert.ok(api1.webSocket && api1.webSocket !== ws1);
    api1.disconnect();

    // 2. onTransportFallback calls disconnect() then throws.
    const api2 = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    const errors2 = [];
    api2.onErrorMessage = (message) => errors2.push(message);
    api2.sendPostRequest = async () => ({ project_id: "p", idle_timeout_s: 0 });
    api2.transportMode = "webrtc";
    api2.webRtcManager = { close() {} };
    api2.onTransportFallback = () => {
        api2.disconnect();
        throw new Error("boom after disconnect");
    };
    await api2.connect();
    api2.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) });
    assert.deepEqual(errors2, []);

    // 3. onReconnectNeeded (1001 onclose) calls connect() then throws.
    const api3 = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    const errors3 = [];
    api3.onErrorMessage = (message) => errors3.push(message);
    api3.sendPostRequest = async () => ({ project_id: "p", idle_timeout_s: 60 });
    api3.setResumption(true, "");
    let reconnectPromise = null;
    api3.onReconnectNeeded = () => {
        reconnectPromise = api3.connect();
        throw new Error("boom after reconnect");
    };
    await api3.connect();
    const ws3 = api3.webSocket;
    api3.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) });
    api3.onReceiveMessage({ data: JSON.stringify({ sessionResumptionUpdate: { newHandle: "h3" } }) });
    ws3.onclose({ code: 1001, reason: "" });
    await reconnectPromise;
    assert.deepEqual(errors3, []);
    assert.ok(api3.webSocket && api3.webSocket !== ws3);
    assert.ok(api3.idleTimer !== null);
    api3.disconnect();
});

test("formatErrorReason() handles throwing .message and .name getters without escaping catch blocks", async () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    const errors = [];
    api.onErrorMessage = (message) => errors.push(message);
    api.sendPostRequest = async () => ({ project_id: "p", idle_timeout_s: 0 });

    // Throwing .message falls back to readable .name.
    const throwingMsgWithName = { name: "CustomName" };
    Object.defineProperty(throwingMsgWithName, "message", {
        get() {
            throw new Error("getter exploded");
        },
    });
    api.onConnectionStarted = () => {
        throw throwingMsgWithName;
    };
    await api.connect();
    assert.doesNotThrow(() => api.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) }));
    assert.deepEqual(errors.splice(0), ["Could not start the session: CustomName"]);

    // Both .message and .name throwing fall back to "unknown error" (or String(error)).
    const bothThrow = Object.create(null);
    Object.defineProperty(bothThrow, "message", {
        get() {
            throw new Error("msg exploded");
        },
    });
    Object.defineProperty(bothThrow, "name", {
        get() {
            throw new Error("name exploded");
        },
    });
    api.onConnectionStarted = () => {
        throw bothThrow;
    };
    await api.connect();
    assert.doesNotThrow(() => api.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) }));
    assert.deepEqual(errors.splice(0), ["Could not start the session: unknown error"]);
});

test("sendInitialSetupMessages() and _buildAvatarConfig() handle non-array responseModalities without throwing", async () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    api.model = "gemini-3.8-live";
    api.environment = "autopush-common";
    api.transportMode = "webrtc";
    const offerArgs = [];
    api.webRtcManager = {
        async initiateSession(opts) {
            offerArgs.push(opts);
            return "v=0\r\n";
        },
        close() {},
    };
    const ws = new FakeWebSocket();
    ws.readyState = FakeWebSocket.OPEN;
    api.webSocket = ws;

    for (const bad of [null, undefined, "VIDEO", 123, {}]) {
        api.responseModalities = bad;
        assert.equal(api._buildAvatarConfig(), null);
        assert.deepEqual(plain(api._buildGenerationConfig().response_modalities), []);
        await api.sendInitialSetupMessages(ws);
        assert.deepEqual(plain(offerArgs.at(-1)), { wantsVideo: false });
        const sent = ws.sent.at(-1);
        assert.deepEqual(sent.setup.generation_config.response_modalities, []);
        assert.equal("avatar_config" in sent.setup, false);
    }
});

test("sendTextMessage() and sendVoiceActivityMessage() only note activity when sendMessage() succeeds", async () => {
    const api = await idleApi(60);
    api.isSetupComplete = true;
    const longAgo = performance.now() - 60000;

    // Socket missing or not OPEN: sends fail and must not postpone lastActivityAt.
    for (const socket of [
        null,
        Object.assign(new FakeWebSocket(), { readyState: FakeWebSocket.CONNECTING }),
        Object.assign(new FakeWebSocket(), { readyState: 2 }), // CLOSING
        Object.assign(new FakeWebSocket(), { readyState: FakeWebSocket.CLOSED }),
    ]) {
        api.webSocket = socket;
        api.lastActivityAt = longAgo;
        assert.equal(api.sendTextMessage("hi"), false);
        assert.equal(api.lastActivityAt, longAgo);
        assert.equal(api.sendVoiceActivityMessage(true), false);
        assert.equal(api.lastActivityAt, longAgo);
        assert.equal(api.sendVoiceActivityMessage(false), false);
        assert.equal(api.lastActivityAt, longAgo);
    }

    // Throwing webSocket.send() returns false and must not postpone lastActivityAt either.
    const throwingWs = new FakeWebSocket();
    throwingWs.send = () => {
        throw new Error("send failed");
    };
    api.webSocket = throwingWs;
    api.lastActivityAt = longAgo;
    assert.equal(api.sendTextMessage("hi"), false);
    assert.equal(api.lastActivityAt, longAgo);
    assert.equal(api.sendVoiceActivityMessage(true), false);
    assert.equal(api.lastActivityAt, longAgo);

    // The idle timer still expires on schedule.
    timers[api.idleTimer - 1].fn();
    assert.equal(api.idleMessages.length, 1);

    // An open socket sends both frames and updates lastActivityAt.
    const openApi = await idleApi(60);
    openApi.isSetupComplete = true;
    openApi.lastActivityAt = 0;
    assert.equal(openApi.sendTextMessage("hello"), true);
    assert.ok(performance.now() - openApi.lastActivityAt < 1000);
    openApi.lastActivityAt = 0;
    assert.equal(openApi.sendVoiceActivityMessage(true), true);
    assert.ok(performance.now() - openApi.lastActivityAt < 1000);
    assert.equal(openApi.webSocket.sent.length, 2);
});

test("sendPostRequest() ignores non-finite/non-numeric timeoutMs and caps values above MAX_TIMEOUT_MS", async () => {
    const limit = 2 ** 31 - 1;
    const { api: okApi, timers: okTimers } = apiWithFetch(() => ({
        type: "application/json",
        text: '{"ok": true}',
    }));
    for (const timeoutMs of [0, -100, NaN, -Infinity, Infinity, "1000", true, null, { valueOf: () => 500 }]) {
        const res = await okApi.sendPostRequest("/api/control", {}, { timeoutMs });
        assert.deepEqual(plain(res), { ok: true });
    }
    assert.equal(okTimers.length, 0);

    // Infinity arms no timer and still respects the caller's AbortSignal.
    const { api: hangApi, timers: hangTimers } = apiWithFetch(() => "hang");
    const controller = new AbortController();
    const infiniteReq = hangApi.sendPostRequest("/api/control", {}, { signal: controller.signal, timeoutMs: Infinity });
    assert.equal(hangTimers.length, 0);
    controller.abort("cancelled");
    await assert.rejects(infiniteReq, (reason) => reason === "cancelled");

    // Finite values above MAX_TIMEOUT_MS are capped at MAX_TIMEOUT_MS so setTimeout never overflows.
    for (const timeoutMs of [2 ** 31, 1e12]) {
        const req = hangApi.sendPostRequest("/api/control", {}, { timeoutMs });
        const firedMs = await fireNextTimer(hangTimers);
        assert.equal(firedMs, limit);
        await assert.rejects(req, {
            timeout: true,
            message: `the server didn't answer within ${limit / 1000} s`,
        });
    }

    // Normal finite timeouts keep their exact duration.
    const normalReq = hangApi.sendPostRequest("/api/control", {}, { timeoutMs: 5000 });
    assert.equal(await fireNextTimer(hangTimers), 5000);
    await assert.rejects(normalReq, {
        timeout: true,
        message: "the server didn't answer within 5 s",
    });
});

test("setApiHost() normalizes whitespace, case, and non-string environments without throwing", () => {
    const errors = [];
    const { GeminiLiveAPI: TrackedAPI } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
        console: { log() {}, warn() {}, error: (...args) => errors.push(args.join(" ")) },
    });
    const api = new TrackedAPI("ws://x/ws", "/api/control", "/api/post_endpoint");

    const validCases = [
        ["  PROD  ", "prod", "aiplatform.googleapis.com"],
        ["\tStaging\n", "staging", "staging-aiplatform.sandbox.googleapis.com"],
        ["  AUTOPUSH ", "autopush", "autopush-aiplatform.sandbox.googleapis.com"],
        ["  prod-us-rep  ", "prod-us-rep", "aiplatform.us.rep.googleapis.com"],
        ["PROD-US-REP", "prod-us-rep", "aiplatform.us.rep.googleapis.com"],
        [
            "  AIPLATFORM.US.REP.GOOGLEAPIS.COM\t",
            "aiplatform.us.rep.googleapis.com",
            "aiplatform.us.rep.googleapis.com",
        ],
        ["  AUTOPUSH-US-REP  ", "autopush-us-rep", "autopush-aiplatform.us.rep.sandbox.googleapis.com"],
        [
            "  AUTOPUSH-AIPLATFORM.US.REP.SANDBOX.GOOGLEAPIS.COM ",
            "autopush-aiplatform.us.rep.sandbox.googleapis.com",
            "autopush-aiplatform.us.rep.sandbox.googleapis.com",
        ],
        ["  STAGING-US-REP  ", "staging-us-rep", "staging-aiplatform.us.rep.sandbox.googleapis.com"],
        [
            "\nSTAGING-AIPLATFORM.US.REP.SANDBOX.GOOGLEAPIS.COM\t",
            "staging-aiplatform.us.rep.sandbox.googleapis.com",
            "staging-aiplatform.us.rep.sandbox.googleapis.com",
        ],
        ["  autopush-common  ", "autopush-common", "autopush-common"],
        ["STAGING-COMMON", "staging-common", "staging-common"],
        ["  Autopush-Vertex-Bidi ", "autopush-vertex-bidi", "autopush-vertex-bidi"],
        ["AUTOPUSH-VERTEX-US-BIDI", "autopush-vertex-us-bidi", "autopush-vertex-us-bidi"],
    ];
    for (const [input, expectedEnv, expectedHost] of validCases) {
        api.setApiHost(input);
        assert.equal(api.environment, expectedEnv, `env for ${JSON.stringify(input)}`);
        assert.equal(api.endPoint, expectedHost, `host for ${JSON.stringify(input)}`);
    }
    assert.deepEqual(errors, []);

    const invalidCases = [
        [null, ""],
        [undefined, ""],
        [123, ""],
        [{}, ""],
        [Symbol("env"), ""],
        [{ toString: null }, ""],
        ["", ""],
        ["   \t\n ", ""],
        ["  UNKNOWN-ENV  ", "unknown-env"],
    ];
    for (const [input, expectedEnv] of invalidCases) {
        const before = errors.length;
        assert.doesNotThrow(() => api.setApiHost(input));
        assert.equal(api.environment, expectedEnv);
        assert.equal(api.endPoint, "aiplatform.googleapis.com");
        assert.equal(errors.length, before + 1);
        assert.match(errors.at(-1), /^Unknown environment: /);
    }
});

test("sendInitialSetupMessages() and initBackendService() resolve prod-us-rep aliases and normalized environments", async () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    api.webSocket = new FakeWebSocket();
    api.transportMode = "websocket";
    api.projectId = "p";
    api.location = "us-central1";
    api.responseModalities = ["AUDIO"];

    // Prod mREP host alias and normalized prod-us-rep map common-only models to gemini-3.8-live.
    for (const env of [
        "aiplatform.us.rep.googleapis.com",
        "  AIPLATFORM.US.REP.GOOGLEAPIS.COM  ",
        "  PROD-US-REP  ",
    ]) {
        api.setApiHost(env);
        for (const model of [
            "live_avatar_rev23_rc4",
            "live_avatar_v2_rev25_rc2",
            "gemini_api_beyond_live_rev23_rc3",
            "gemini_live_rev25",
        ]) {
            api.setModel(model);
            await api.sendInitialSetupMessages();
            assert.equal(api.resolvedModel, "gemini-3.8-live", `${env} / ${model}`);
            assert.equal(
                api.webSocket.sent.at(-1).setup.model,
                "projects/p/locations/us-central1/publishers/google/models/gemini-3.8-live",
                `${env} / ${model}`
            );
        }
    }

    // Other Vertex hosts still map common-only models to gemini-3.1-flash-live-preview-04-2026.
    for (const env of ["prod", "staging", "autopush-us-rep", "staging-aiplatform.us.rep.sandbox.googleapis.com"]) {
        api.setApiHost(env);
        api.setModel("live_avatar_v2_rev25_rc2");
        await api.sendInitialSetupMessages();
        assert.equal(api.resolvedModel, "gemini-3.1-flash-live-preview-04-2026", env);
        assert.equal(
            api.webSocket.sent.at(-1).setup.model,
            "projects/p/locations/us-central1/publishers/google/models/gemini-3.1-flash-live-preview-04-2026",
            env
        );
    }

    // Normalized common-bag environments emit models/... without remapping.
    for (const env of ["  autopush-common  ", "STAGING-COMMON"]) {
        api.setApiHost(env);
        api.setModel("live_avatar_v2_rev25_rc2");
        await api.sendInitialSetupMessages();
        assert.equal(api.resolvedModel, "live_avatar_v2_rev25_rc2", env);
        assert.equal(api.webSocket.sent.at(-1).setup.model, "models/live_avatar_v2_rev25_rc2", env);
    }

    // gemini-3.5-live-early-exp downgrades mREP host aliases and normalized common envs in initBackendService().
    const posted = [];
    api.postWithRetry = async (_url, body) => {
        posted.push(plain(body));
        return { project_id: "p", idle_timeout_s: 0 };
    };
    api.setModel("gemini-3.5-live-early-exp");
    for (const [input, expectedEndpoint] of [
        ["aiplatform.us.rep.googleapis.com", "aiplatform.googleapis.com"],
        ["  staging-aiplatform.us.rep.sandbox.googleapis.com ", "staging-aiplatform.sandbox.googleapis.com"],
        ["AUTOPUSH-AIPLATFORM.US.REP.SANDBOX.GOOGLEAPIS.COM", "autopush-aiplatform.sandbox.googleapis.com"],
        ["  AUTOPUSH-COMMON  ", "autopush-aiplatform.sandbox.googleapis.com"],
    ]) {
        api.setApiHost(input);
        await api.initBackendService("s");
        assert.equal(posted.at(-1).endpoint, expectedEndpoint, input);
    }
});

test("setCustomVoice() and _buildGenerationConfig() normalize whitespace and non-string voice samples", async () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    api.webSocket = new FakeWebSocket();
    api.transportMode = "websocket";
    api.projectId = "p";
    api.location = "us-central1";
    api.responseModalities = ["AUDIO"];
    api.voiceName = "Aoede";

    api.setCustomVoice("  AAAA== \t\n");
    assert.equal(api.customVoiceSample, "AAAA==");
    assert.deepEqual(plain(api._buildGenerationConfig().speech_config.voice_config), {
        replicated_voice_config: {
            voice_sample_audio: "AAAA==",
            mime_type: "audio/pcm;rate=24000",
        },
    });
    await api.sendInitialSetupMessages();
    assert.deepEqual(plain(api.webSocket.sent.at(-1).setup.generation_config.speech_config.voice_config), {
        replicated_voice_config: {
            voice_sample_audio: "AAAA==",
            mime_type: "audio/pcm;rate=24000",
        },
    });

    const emptyInputs = ["", "   \t\n  ", null, undefined, 12345, true, {}, [], Symbol("v"), { toString: null }];
    for (const input of emptyInputs) {
        api.setCustomVoice(input);
        assert.equal(api.customVoiceSample, "");
        assert.deepEqual(plain(api._buildGenerationConfig().speech_config.voice_config), {
            prebuilt_voice_config: { voice_name: "Aoede" },
        });
    }

    // Direct property mutation is also normalized when building generation_config.
    api.customVoiceSample = "\t BBBB== \n";
    assert.deepEqual(plain(api._buildGenerationConfig().speech_config.voice_config), {
        replicated_voice_config: {
            voice_sample_audio: "BBBB==",
            mime_type: "audio/pcm;rate=24000",
        },
    });
    for (const input of ["   \t\n  ", 12345, { toString: null }]) {
        api.customVoiceSample = input;
        assert.deepEqual(plain(api._buildGenerationConfig().speech_config.voice_config), {
            prebuilt_voice_config: { voice_name: "Aoede" },
        });
    }
});

test("setCustomizedAvatar() and _buildAvatarConfig() normalize image data and MIME types", async () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    api.webSocket = new FakeWebSocket();
    api.transportMode = "websocket";
    api.projectId = "p";
    api.location = "us-central1";
    api.responseModalities = ["AUDIO", "VIDEO"];

    api.setCustomizedAvatar("  AAAA== \n", "  IMAGE/PNG; charset=utf-8  ");
    assert.equal(api.customizedAvatarData, "AAAA==");
    assert.equal(api.customizedAvatarMimeType, "image/png");
    assert.deepEqual(plain(api._buildAvatarConfig()), {
        customized_avatar: {
            image_mime_type: "image/png",
            image_data: "AAAA==",
        },
    });
    await api.sendInitialSetupMessages();
    assert.deepEqual(plain(api.webSocket.sent.at(-1).setup.avatar_config), {
        customized_avatar: {
            image_mime_type: "image/png",
            image_data: "AAAA==",
        },
    });

    api.setCustomizedAvatar("\tBBBB==", "Image/WebP; quality=90");
    assert.equal(api.customizedAvatarData, "BBBB==");
    assert.equal(api.customizedAvatarMimeType, "image/webp");
    assert.deepEqual(plain(api._buildAvatarConfig()), {
        customized_avatar: {
            image_mime_type: "image/webp",
            image_data: "BBBB==",
        },
    });

    // Omitted, blank, parameter-only, or non-string MIME types fall back to image/png.
    api.setCustomizedAvatar("CCCC");
    assert.equal(api.customizedAvatarMimeType, "image/png");
    for (const badMime of ["", "   \t\n ", "; charset=utf-8", "  ;foo=bar", null, undefined, 123, {}, Symbol("m"), { toString: null }]) {
        api.setCustomizedAvatar("CCCC", badMime);
        assert.equal(api.customizedAvatarData, "CCCC");
        assert.equal(api.customizedAvatarMimeType, "image/png");
        assert.deepEqual(plain(api._buildAvatarConfig()), {
            customized_avatar: {
                image_mime_type: "image/png",
                image_data: "CCCC",
            },
        });
    }

    // Blank or non-string image data falls back to the stock avatar.
    for (const emptyData of ["", "  \n\t ", null, undefined, 12345, true, {}, [], Symbol("a"), { toString: null }]) {
        api.setCustomizedAvatar(emptyData, "  IMAGE/JPEG; charset=binary ");
        assert.equal(api.customizedAvatarData, "");
        assert.equal(api.customizedAvatarMimeType, "image/jpeg");
        assert.deepEqual(plain(api._buildAvatarConfig()), { avatar_name: "Piper" });
    }

    // Direct property mutation is also normalized when building avatar_config.
    api.customizedAvatarData = "  DDDD==  ";
    api.customizedAvatarMimeType = "  IMAGE/JPEG; charset=binary ";
    assert.deepEqual(plain(api._buildAvatarConfig()), {
        customized_avatar: {
            image_mime_type: "image/jpeg",
            image_data: "DDDD==",
        },
    });
    for (const badMime of ["  ", "; charset=utf-8", 123, null, { toString: null }]) {
        api.customizedAvatarMimeType = badMime;
        assert.deepEqual(plain(api._buildAvatarConfig()), {
            customized_avatar: {
                image_mime_type: "image/png",
                image_data: "DDDD==",
            },
        });
    }
    for (const emptyData of ["  \n ", 12345, { toString: null }]) {
        api.customizedAvatarData = emptyData;
        assert.deepEqual(plain(api._buildAvatarConfig()), { avatar_name: "Piper" });
    }
});

test("parseRetryAttempts() and retryBackoffMs() normalize attempts and cap backoff at MAX_TIMEOUT_MS", () => {
    const limit = 2 ** 31 - 1;
    const { parseRetryAttempts, retryBackoffMs } = loadScript("gemini-live-api.js", [
        "parseRetryAttempts",
        "retryBackoffMs",
    ]);

    assert.equal(parseRetryAttempts(1), 1);
    assert.equal(parseRetryAttempts(4), 4);
    assert.equal(parseRetryAttempts(2.9), 2);
    assert.equal(parseRetryAttempts(1.1), 1);
    assert.equal(parseRetryAttempts(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER);
    assert.equal(parseRetryAttempts(1e20), Number.MAX_SAFE_INTEGER);
    assert.equal(parseRetryAttempts(Number.MAX_VALUE), Number.MAX_SAFE_INTEGER);

    for (const bad of [0, 0.5, -1, -Infinity, Infinity, NaN, undefined, null, "abc", "3", true, {}, Symbol("3")]) {
        assert.equal(parseRetryAttempts(bad), 1, `expected parseRetryAttempts(${String(bad)}) === 1`);
    }

    assert.equal(retryBackoffMs(1), 1000);
    assert.equal(retryBackoffMs(2), 2000);
    assert.equal(retryBackoffMs(3), 3000);
    assert.equal(retryBackoffMs(2147483), 2147483000);
    for (const overflow of [2147484, 1e9, Number.MAX_SAFE_INTEGER, 1e308, Infinity]) {
        assert.equal(retryBackoffMs(overflow), limit, `expected retryBackoffMs(${String(overflow)}) === ${limit}`);
    }
    for (const nonPos of [0, -1, -Infinity, NaN, undefined, null, "2", {}]) {
        assert.equal(retryBackoffMs(nonPos), 0, `expected retryBackoffMs(${String(nonPos)}) === 0`);
    }
});

test("postWithRetry() normalizes invalid attempts without looping and schedules bounded backoff", async () => {
    const retryTimers = [];
    const context = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
        WebSocket: FakeWebSocket,
        AbortController,
        TypeError,
        document: { getElementById: () => null },
        setTimeout: (fn, ms) => retryTimers.push({ fn, ms, cleared: false, fired: false }),
        clearTimeout: (id) => {
            if (retryTimers[id - 1]) retryTimers[id - 1].cleared = true;
        },
    });
    const api = new context.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");

    // Non-finite, non-positive, and non-numeric attempts fall back to 1 try without looping.
    const invalidAttempts = [NaN, Infinity, -Infinity, 0, -3, 0.5, "abc", "3", null, true, {}];
    for (const attempts of invalidAttempts) {
        for (const makeErr of [
            () => new TypeError("Failed to fetch"),
            () => Object.assign(new Error("HTTP 503"), { status: 503 }),
            () => Object.assign(new Error("timed out"), { timeout: true }),
        ]) {
            retryTimers.length = 0;
            let calls = 0;
            api.sendPostRequest = () => {
                calls++;
                if (calls > 5) {
                    return Promise.reject(Object.assign(new Error("loop guard"), { status: 400 }));
                }
                return Promise.reject(makeErr());
            };
            const p = api.postWithRetry("/api/control", {}, { attempts });
            await assert.rejects(p, (err) => err.message !== "loop guard");
            assert.equal(calls, 1, `attempts=${String(attempts)} should make exactly 1 request`);
            assert.equal(retryTimers.length, 0, `attempts=${String(attempts)} should not schedule a retry timer`);
        }
    }

    // Fractional attempts floor to a positive integer.
    {
        retryTimers.length = 0;
        let calls = 0;
        api.sendPostRequest = () => {
            calls++;
            return Promise.reject(Object.assign(new Error("HTTP 503"), { status: 503 }));
        };
        const p = api.postWithRetry("/api/control", {}, { attempts: 2.9 });
        const delay = await fireNextTimer(retryTimers);
        assert.equal(delay, 1000);
        await assert.rejects(p, { status: 503, timeouts: 0 });
        assert.equal(calls, 2);
        assert.equal(retryTimers.length, 1);
    }

    // Default attempts (omitted / undefined) keeps 4 tries with 1s, 2s, 3s backoff.
    {
        retryTimers.length = 0;
        let calls = 0;
        api.sendPostRequest = () => {
            calls++;
            return Promise.reject(Object.assign(new Error("HTTP 502"), { status: 502 }));
        };
        const p = api.postWithRetry("/api/control", {});
        const delays = [
            await fireNextTimer(retryTimers),
            await fireNextTimer(retryTimers),
            await fireNextTimer(retryTimers),
        ];
        await assert.rejects(p, { status: 502, timeouts: 0 });
        assert.equal(calls, 4);
        assert.deepEqual(delays, [1000, 2000, 3000]);
    }
});

test("parseBandwidthIntervalMs() normalizes valid, sub-millisecond, overflowing, and invalid intervals", () => {
    const limit = 2 ** 31 - 1;
    const { parseBandwidthIntervalMs } = loadScript("gemini-live-api.js", ["parseBandwidthIntervalMs"]);

    assert.equal(parseBandwidthIntervalMs(2000), 2000);
    assert.equal(parseBandwidthIntervalMs(500), 500);
    assert.equal(parseBandwidthIntervalMs(1), 1);
    assert.equal(parseBandwidthIntervalMs(1500.5), 1500.5);
    assert.equal(parseBandwidthIntervalMs(limit), limit);

    for (const subMs of [0.5, 1e-9, Number.MIN_VALUE]) {
        assert.equal(parseBandwidthIntervalMs(subMs), 1, `expected parseBandwidthIntervalMs(${String(subMs)}) === 1`);
    }
    for (const overflow of [2 ** 31, 1e20, Number.MAX_VALUE]) {
        assert.equal(
            parseBandwidthIntervalMs(overflow),
            limit,
            `expected parseBandwidthIntervalMs(${String(overflow)}) === ${limit}`
        );
    }
    for (const bad of [
        0,
        -0,
        -1,
        -100,
        NaN,
        Infinity,
        -Infinity,
        undefined,
        null,
        "abc",
        "2000",
        true,
        {},
        [],
        Symbol("2000"),
    ]) {
        assert.equal(
            parseBandwidthIntervalMs(bad),
            2000,
            `expected parseBandwidthIntervalMs(${String(bad)}) === 2000`
        );
    }
});

test("updateBandwidthUsage() validates and clamps intervalMs and freezes the scheduled period", () => {
    const limit = 2 ** 31 - 1;
    const scheduled = [];
    const dom = {
        "upload-speed": { textContent: "0.00" },
        "download-speed": { textContent: "0.00" },
    };
    const { GeminiLiveAPI: MeterApi } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
        WebSocket: FakeWebSocket,
        document: { getElementById: (id) => dom[id] ?? null },
        setTimeout: () => 1,
        clearTimeout: () => {},
        setInterval: (fn, ms) => {
            scheduled.push({ fn, ms, cleared: false });
            return scheduled.length;
        },
        clearInterval: (id) => {
            if (scheduled[id - 1]) scheduled[id - 1].cleared = true;
        },
    });
    const api = new MeterApi("ws://x/ws", "/api/control", "/api/post_endpoint");

    // Non-positive, non-finite, and non-numeric values fall back to 2000 ms.
    for (const bad of [0, -100, NaN, Infinity, -Infinity, "abc", null, {}]) {
        api.stopUpdateBandwidthUsage();
        api.intervalMs = bad;
        api.bytesOut = 2048;
        api.bytesIn = 1024;
        api.updateBandwidthUsage();
        const timer = scheduled.at(-1);
        assert.equal(timer.ms, 2000, `intervalMs=${String(bad)} should schedule 2000 ms`);
        timer.fn();
        assert.equal(dom["upload-speed"].textContent, "1.00", `intervalMs=${String(bad)} upload`);
        assert.equal(dom["download-speed"].textContent, "0.50", `intervalMs=${String(bad)} download`);
        assert.deepEqual(plain(api.history), [{ uploadKbps: 1, downloadKbps: 0.5, totalKbps: 1.5 }]);
    }

    // Overflowing positive values clamp to MAX_TIMEOUT_MS without producing NaN/Infinity.
    for (const overflow of [2 ** 31, 1e20]) {
        api.stopUpdateBandwidthUsage();
        api.intervalMs = overflow;
        api.bytesOut = 2048;
        api.bytesIn = 1024;
        api.updateBandwidthUsage();
        const timer = scheduled.at(-1);
        assert.equal(timer.ms, limit, `intervalMs=${String(overflow)} should clamp to MAX_TIMEOUT_MS`);
        timer.fn();
        assert.equal(dom["upload-speed"].textContent, "0.00");
        assert.equal(dom["download-speed"].textContent, "0.00");
        assert.equal(Number.isFinite(api.history[0].uploadKbps), true);
        assert.equal(Number.isFinite(api.history[0].downloadKbps), true);
        assert.equal(api.history[0].uploadKbps > 0, true);
        assert.equal(api.history[0].downloadKbps > 0, true);
    }

    // Sub-millisecond positive values clamp to 1 ms so timeSec never underflows to 0.
    for (const subMs of [0.25, Number.MIN_VALUE]) {
        api.stopUpdateBandwidthUsage();
        api.intervalMs = subMs;
        api.bytesOut = 1024;
        api.bytesIn = 512;
        api.updateBandwidthUsage();
        const timer = scheduled.at(-1);
        assert.equal(timer.ms, 1, `intervalMs=${String(subMs)} should clamp to 1 ms`);
        timer.fn();
        assert.equal(dom["upload-speed"].textContent, "1000.00");
        assert.equal(dom["download-speed"].textContent, "500.00");
        assert.deepEqual(plain(api.history), [{ uploadKbps: 1000, downloadKbps: 500, totalKbps: 1500 }]);
    }

    // Valid custom interval is honored, and mutating intervalMs mid-interval does not poison timeSec.
    api.stopUpdateBandwidthUsage();
    api.intervalMs = 500;
    api.bytesOut = 2048;
    api.bytesIn = 1024;
    api.updateBandwidthUsage();
    const customTimer = scheduled.at(-1);
    assert.equal(customTimer.ms, 500);
    api.intervalMs = 0;
    customTimer.fn();
    assert.equal(dom["upload-speed"].textContent, "4.00");
    assert.equal(dom["download-speed"].textContent, "2.00");
    assert.deepEqual(plain(api.history), [{ uploadKbps: 4, downloadKbps: 2, totalKbps: 6 }]);
    api.stopUpdateBandwidthUsage();
});

test("setS2ST() and _buildGenerationConfig() normalize enable and target language without throwing", async () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    api.webSocket = new FakeWebSocket();
    api.transportMode = "websocket";
    api.projectId = "p";
    api.location = "us-central1";
    api.model = "gemini-3.8-live";
    api.responseModalities = ["AUDIO"];
    api.voiceLocale = "en-US";

    api.setS2ST(1, "  ja-JP \t\n");
    assert.equal(api.enableS2ST, true);
    assert.equal(api.s2stTargetLanguage, "ja-JP");
    assert.equal(api._buildGenerationConfig().speech_config.language_code, "ja-JP");
    await api.sendInitialSetupMessages();
    let setup = api.webSocket.sent.at(-1).setup;
    assert.equal(setup.enable_speech_to_speech_translation, true);
    assert.equal(setup.generation_config.speech_config.language_code, "ja-JP");

    api.setS2ST(0, "  es-ES  ");
    assert.equal(api.enableS2ST, false);
    assert.equal(api.s2stTargetLanguage, "es-ES");
    assert.equal(api._buildGenerationConfig().speech_config.language_code, "en-US");
    await api.sendInitialSetupMessages();
    setup = api.webSocket.sent.at(-1).setup;
    assert.equal(setup.enable_speech_to_speech_translation, undefined);
    assert.equal(setup.generation_config.speech_config.language_code, "en-US");

    const weirdValues = [
        Symbol("ja"),
        Object.create(null),
        { toString: null },
        {
            toString() {
                throw new Error("boom");
            },
        },
        null,
        undefined,
        123,
        true,
        {},
        [],
        "",
        "   \t\n  ",
    ];
    for (const weird of weirdValues) {
        assert.doesNotThrow(() => api.setS2ST(weird, weird));
        assert.equal(api.enableS2ST, Boolean(weird));
        assert.equal(api.s2stTargetLanguage, "");
    }

    // Direct property mutation is also normalized when building generation_config.
    api.enableS2ST = true;
    api.s2stTargetLanguage = "\t fr-FR \n";
    assert.equal(api._buildGenerationConfig().speech_config.language_code, "fr-FR");
    for (const bad of ["   \t\n  ", null, 123, Symbol("fr"), Object.create(null), { toString: null }]) {
        api.s2stTargetLanguage = bad;
        assert.equal(api._buildGenerationConfig().speech_config.language_code, "");
    }
    await api.sendInitialSetupMessages();
    setup = api.webSocket.sent.at(-1).setup;
    assert.equal(setup.enable_speech_to_speech_translation, true);
    assert.equal(setup.generation_config.speech_config.language_code, "");
});

test("setModel() and setProjectId() trim whitespace and guard non-string values across setup and control", async () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    api.webSocket = new FakeWebSocket();
    api.transportMode = "websocket";
    api.responseModalities = ["AUDIO"];
    const posted = [];
    api.postWithRetry = async (_url, body) => {
        posted.push(plain(body));
        return { project_id: "p", idle_timeout_s: 0 };
    };

    // Padded gemini-3.5-live-early-exp triggers the mREP downgrade in initBackendService().
    api.setLocation("eu");
    api.setApiHost("prod-us-rep");
    api.setModel("  gemini-3.5-live-early-exp \t\n");
    assert.equal(api.model, "gemini-3.5-live-early-exp");
    await api.initBackendService("s1");
    assert.equal(posted.at(-1).endpoint, "aiplatform.googleapis.com");
    assert.equal(posted.at(-1).location, "us-central1");

    // Direct padded mutation on this.model also triggers the mREP downgrade.
    api.setLocation("eu");
    api.setApiHost("staging-us-rep");
    api.model = "  gemini-3.5-live-early-exp  ";
    await api.initBackendService("s2");
    assert.equal(posted.at(-1).endpoint, "staging-aiplatform.sandbox.googleapis.com");
    assert.equal(posted.at(-1).location, "us-central1");

    // Padded projectId and common-only model are trimmed and remapped in sendInitialSetupMessages().
    api.setProjectId("  my-project \t\n");
    assert.equal(api.projectId, "my-project");
    api.setLocation("us-central1");
    api.setApiHost("prod-us-rep");
    api.setModel("  live_avatar_v2_rev25_rc2  ");
    assert.equal(api.model, "live_avatar_v2_rev25_rc2");
    await api.sendInitialSetupMessages();
    assert.equal(api.resolvedModel, "gemini-3.8-live");
    assert.equal(
        api.webSocket.sent.at(-1).setup.model,
        "projects/my-project/locations/us-central1/publishers/google/models/gemini-3.8-live"
    );

    // Direct padded mutations on this.model and this.projectId are normalized in sendInitialSetupMessages().
    api.projectId = "\t direct-proj \n";
    api.model = "  live_avatar_v2_rev25_rc2  ";
    api.setApiHost("prod");
    await api.sendInitialSetupMessages();
    assert.equal(api.resolvedModel, "gemini-3.1-flash-live-preview-04-2026");
    assert.equal(
        api.webSocket.sent.at(-1).setup.model,
        "projects/direct-proj/locations/us-central1/publishers/google/models/gemini-3.1-flash-live-preview-04-2026"
    );

    // Non-string and weird values normalize to "" and never throw in setters, control, or setup.
    const badInputs = [
        null,
        undefined,
        "",
        "   \t\n  ",
        123,
        true,
        {},
        [],
        Symbol("id"),
        Object.create(null),
        { toString: null },
        {
            toString() {
                throw new Error("boom");
            },
        },
    ];
    for (const bad of badInputs) {
        assert.doesNotThrow(() => api.setProjectId(bad));
        assert.doesNotThrow(() => api.setModel(bad));
        assert.equal(api.projectId, "");
        assert.equal(api.model, "");
    }
    await assert.doesNotReject(() => api.initBackendService("s3"));
    await assert.doesNotReject(() => api.sendInitialSetupMessages());
    assert.equal(api.resolvedModel, "");
    assert.equal(
        api.webSocket.sent.at(-1).setup.model,
        "projects//locations/us-central1/publishers/google/models/"
    );

    // Direct weird-value mutations on this.projectId and this.model do not throw in sendInitialSetupMessages().
    for (const weird of [
        Symbol("x"),
        Object.create(null),
        { toString: null },
        {
            toString() {
                throw new Error("boom");
            },
        },
    ]) {
        api.projectId = weird;
        api.model = weird;
        api.setApiHost("prod");
        await assert.doesNotReject(() => api.sendInitialSetupMessages());
        assert.equal(api.resolvedModel, "");
        assert.equal(
            api.webSocket.sent.at(-1).setup.model,
            "projects//locations/us-central1/publishers/google/models/"
        );

        api.setApiHost("autopush-common");
        await assert.doesNotReject(() => api.sendInitialSetupMessages());
        assert.equal(api.resolvedModel, "");
        assert.equal(api.webSocket.sent.at(-1).setup.model, "models/");
    }
});

test("lifecycle and POST methods tolerate null options and null/malformed events", async () => {
    const timers = [];
    const context = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
        WebSocket: FakeWebSocket,
        AbortController,
        Blob,
        URL,
        document: { getElementById: () => null },
        fetch: async () => ({
            ok: true,
            status: 200,
            statusText: "OK",
            headers: { get: () => "application/json" },
            json: async () => ({ project_id: "p", idle_timeout_s: 0 }),
        }),
        setTimeout: (fn, ms) => {
            timers.push({ fn, ms, cleared: false });
            return timers.length;
        },
        clearTimeout: (id) => {
            if (timers[id - 1]) timers[id - 1].cleared = true;
        },
        setInterval: () => 1,
        clearInterval: () => {},
    });
    const api = new context.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");

    // _teardownSession(null) defaults to abandoning CONNECTING sockets and closing WebRTC.
    const abandoned = [];
    api.abandonSession = (id) => abandoned.push(id);
    api.sessionId = "s-null-opt";
    const ws = new FakeWebSocket("ws://x/ws?session_id=s-null-opt");
    ws.readyState = FakeWebSocket.CONNECTING;
    api.webSocket = ws;
    let rtcClosed = 0;
    api.webRtcManager = { close: () => rtcClosed++ };
    assert.doesNotThrow(() => api._teardownSession(null));
    assert.deepEqual(abandoned, ["s-null-opt"]);
    assert.equal(rtcClosed, 1);
    assert.equal(api.webSocket, null);

    // startIdleTimer(null) defaults to keepActivity=false and arms the timer.
    api.idleTimeoutMs = 5000;
    assert.doesNotThrow(() => api.startIdleTimer(null));
    assert.ok(api.idleTimer !== null);
    api.clearIdleTimer();

    // sendPostRequest() and postWithRetry() tolerate null options.
    assert.deepEqual(
        plain(await api.sendPostRequest("/api/control", { command: "connect" }, null)),
        { project_id: "p", idle_timeout_s: 0 }
    );
    assert.deepEqual(
        plain(await api.postWithRetry("/api/control", { command: "connect" }, null)),
        { project_id: "p", idle_timeout_s: 0 }
    );

    // onReceiveMessage() ignores null/undefined/primitive/missing-data events without throwing.
    api.bytesIn = 0;
    for (const badEvent of [null, undefined, "raw", 42, {}, { data: null }, { data: 123 }]) {
        assert.doesNotThrow(() => api.onReceiveMessage(badEvent));
    }
    assert.equal(api.bytesIn, 0);

    // describeClose() handles null, undefined, primitives, missing/non-finite codes, and non-string reasons.
    assert.equal(context.GeminiLiveAPI.describeClose(null), "The session was closed by the server.");
    assert.equal(context.GeminiLiveAPI.describeClose(undefined), "The session was closed by the server.");
    assert.equal(context.GeminiLiveAPI.describeClose("closed"), "The session was closed by the server.");
    assert.equal(context.GeminiLiveAPI.describeClose({}), "The session was closed by the server.");
    assert.equal(
        context.GeminiLiveAPI.describeClose({ reason: "Server shutting down" }),
        "The session was closed by the server: Server shutting down"
    );
    assert.equal(
        context.GeminiLiveAPI.describeClose({ code: NaN, reason: "oops" }),
        "The session was closed by the server: oops"
    );
    assert.equal(
        context.GeminiLiveAPI.describeClose({ code: Symbol("c"), reason: 42 }),
        "The session was closed by the server."
    );
    assert.equal(
        context.GeminiLiveAPI.describeClose({ code: 1008, reason: 42 }),
        "Connection closed (code 1008)."
    );

    // webSocket.onclose tolerates a null close event without throwing.
    const errors = [];
    api.onErrorMessage = (msg) => errors.push(msg);
    api.sessionId = "s-null-close";
    api.setupWebSocketToService();
    const activeWs = api.webSocket;
    assert.doesNotThrow(() => activeWs.onclose(null));
    assert.deepEqual(errors, ["The session was closed by the server."]);
});

test("postWithRetry() and initBackendService() guard throwing error property getters", async () => {
    const context = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
        WebSocket: FakeWebSocket,
        AbortController,
        Error,
        TypeError,
        document: { getElementById: () => null },
        setTimeout: () => 1,
        clearTimeout: () => {},
    });
    const makeExploding = (keys, freeze = false) => {
        const obj = { message: "bad response" };
        for (const key of keys) {
            Object.defineProperty(obj, key, {
                enumerable: true,
                get() {
                    throw new Error(`${key} getter exploded`);
                },
            });
        }
        return freeze ? Object.freeze(obj) : obj;
    };

    const api = new context.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");

    // Extensible error with throwing timeout/cancelled/status getters: preserved and tagged with timeouts.
    const mutableErr = makeExploding(["timeout", "cancelled", "status"], false);
    api.sendPostRequest = async () => {
        throw mutableErr;
    };
    await assert.rejects(
        () => api.postWithRetry("/api/control", {}, { attempts: 1 }),
        (err) => err === mutableErr && err.timeouts === 0
    );

    // Frozen error with throwing getters: wrapped cleanly without throwing inside withTimeouts().
    const frozenErr = makeExploding(["timeout", "cancelled", "status", "timeouts", "abortedInFlight"], true);
    api.sendPostRequest = async () => {
        throw frozenErr;
    };
    await assert.rejects(
        () => api.postWithRetry("/api/control", {}, { attempts: 1 }),
        (err) => err instanceof Error && err.message === "bad response" && err.cause === frozenErr && err.timeouts === 0
    );

    // Aborted signal while error getters throw: reports cancelled + abortedInFlight cleanly.
    const controller = new AbortController();
    api.sendPostRequest = async () => {
        controller.abort();
        throw makeExploding(["timeout", "cancelled", "status"], true);
    };
    await assert.rejects(
        () => api.postWithRetry("/api/control", {}, { attempts: 2, signal: controller.signal }),
        (err) => err instanceof Error && err.cancelled === true && err.abortedInFlight === true && err.timeouts === 0
    );

    // initBackendService() also guards throwing getters on rejected errors.
    const abandoned = [];
    api.abandonSession = (id) => abandoned.push(id);
    api.postWithRetry = async () => {
        throw makeExploding(["cancelled", "timeouts", "abortedInFlight"], true);
    };
    await assert.rejects(
        () => api.initBackendService("s-throw-getter"),
        (err) => err instanceof Error && err.message === "Could not start the session: bad response"
    );
    assert.deepEqual(abandoned, []);
});

test("setVoice() and _buildGenerationConfig() trim whitespace and guard non-string voiceName/voiceLocale", async () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    api.webSocket = new FakeWebSocket();
    api.transportMode = "websocket";
    api.projectId = "p";
    api.location = "us-central1";
    api.model = "gemini-3.8-live";
    api.responseModalities = ["AUDIO"];

    // Padded strings are trimmed in setVoice(), _buildGenerationConfig(), and the setup payload.
    api.setVoice("  Aoede \t\n", "\t en-US \n");
    assert.equal(api.voiceName, "Aoede");
    assert.equal(api.voiceLocale, "en-US");
    let speech = api._buildGenerationConfig().speech_config;
    assert.deepEqual(plain(speech), {
        voice_config: { prebuilt_voice_config: { voice_name: "Aoede" } },
        language_code: "en-US",
    });
    await api.sendInitialSetupMessages();
    let setupSpeech = api.webSocket.sent.at(-1).setup.generation_config.speech_config;
    assert.deepEqual(plain(setupSpeech), {
        voice_config: { prebuilt_voice_config: { voice_name: "Aoede" } },
        language_code: "en-US",
    });

    // Non-string and blank inputs normalize to "" without throwing or leaking non-strings into JSON.
    const weirdValues = [
        null,
        undefined,
        123,
        true,
        false,
        Symbol("voice"),
        Object.create(null),
        { toString: null },
        {
            toString() {
                throw new Error("boom");
            },
        },
        {},
        [],
        "",
        "   \t\n  ",
    ];
    for (const weird of weirdValues) {
        assert.doesNotThrow(() => api.setVoice(weird, weird));
        assert.equal(api.voiceName, "");
        assert.equal(api.voiceLocale, "");
        assert.deepEqual(plain(api._buildGenerationConfig().speech_config), {
            voice_config: { prebuilt_voice_config: { voice_name: "" } },
            language_code: "",
        });
    }

    // Direct property mutations are also normalized when building generation_config and setup.
    api.voiceName = "  puck  ";
    api.voiceLocale = "\t de-DE \n";
    assert.deepEqual(plain(api._buildGenerationConfig().speech_config), {
        voice_config: { prebuilt_voice_config: { voice_name: "puck" } },
        language_code: "de-DE",
    });
    for (const bad of ["   \t\n  ", null, undefined, 123, Symbol("v"), Object.create(null), { toString: null }]) {
        api.voiceName = bad;
        api.voiceLocale = bad;
        assert.deepEqual(plain(api._buildGenerationConfig().speech_config), {
            voice_config: { prebuilt_voice_config: { voice_name: "" } },
            language_code: "",
        });
    }
    await api.sendInitialSetupMessages();
    setupSpeech = api.webSocket.sent.at(-1).setup.generation_config.speech_config;
    assert.deepEqual(plain(setupSpeech), {
        voice_config: { prebuilt_voice_config: { voice_name: "" } },
        language_code: "",
    });
});

test("GeminiLiveAPI constructor initializes endPoint and initBackendService() resolves unset or unnormalized endPoint", async () => {
    const { api, posts } = apiWithFetch(() => ({
        status: 200,
        type: "application/json",
        text: JSON.stringify({ project_id: "p", idle_timeout_s: 0 }),
    }));

    // Fresh instance has a valid default endpoint matching environment "prod".
    assert.equal(api.environment, "prod");
    assert.equal(api.endPoint, "aiplatform.googleapis.com");
    await api.initBackendService("s-default");
    assert.equal(posts.at(-1).endpoint, "aiplatform.googleapis.com");

    // Unset, blank, and non-string endPoint values fall back to resolving this.environment.
    const unsetEndpoints = [null, undefined, "", "   \t\n ", 123, false, Symbol("ep"), Object.create(null)];
    for (const bad of unsetEndpoints) {
        api.environment = "  STAGING-US-REP  ";
        api.endPoint = bad;
        await api.initBackendService("s-fallback");
        assert.equal(api.environment, "staging-us-rep");
        assert.equal(api.endPoint, "staging-aiplatform.us.rep.sandbox.googleapis.com");
        assert.equal(posts.at(-1).endpoint, "staging-aiplatform.us.rep.sandbox.googleapis.com");
    }

    // When both endPoint and environment are unset/non-string, fallback still yields prod without throwing.
    api.environment = Symbol("env");
    api.endPoint = null;
    await api.initBackendService("s-both-unset");
    assert.equal(api.endPoint, "aiplatform.googleapis.com");
    assert.equal(posts.at(-1).endpoint, "aiplatform.googleapis.com");

    // Padded/uppercase endPoint is normalized and still triggers gemini-3.5-live-early-exp downgrade.
    api.environment = "prod";
    api.endPoint = "  AIPLATFORM.US.REP.GOOGLEAPIS.COM  ";
    api.model = "gemini-3.5-live-early-exp";
    await api.initBackendService("s-downgrade");
    assert.equal(api.endPoint, "aiplatform.googleapis.com");
    assert.equal(posts.at(-1).endpoint, "aiplatform.googleapis.com");

    // An explicit custom endPoint is normalized and preserved without being overwritten by environment.
    api.model = "gemini-3.8-live";
    api.environment = "prod";
    api.endPoint = "  Custom.Example.COM  ";
    await api.initBackendService("s-custom");
    assert.equal(api.endPoint, "custom.example.com");
    assert.equal(posts.at(-1).endpoint, "custom.example.com");

    // sendInitialSetupMessages() also matches padded/uppercase prod mREP endPoint.
    api.webSocket = new FakeWebSocket();
    api.transportMode = "websocket";
    api.projectId = "p";
    api.location = "us-central1";
    api.environment = "prod";
    api.endPoint = "  AIPLATFORM.US.REP.GOOGLEAPIS.COM  ";
    api.model = "gemini_live_rev25";
    await api.sendInitialSetupMessages();
    assert.equal(api.resolvedModel, "gemini-3.8-live");

    // Direct connect() on a fresh instance posts the default prod endpoint without calling setApiHost().
    const fresh = apiWithFetch(() => ({
        status: 200,
        type: "application/json",
        text: JSON.stringify({ project_id: "p", idle_timeout_s: 0 }),
    }));
    await fresh.api.connect();
    assert.equal(fresh.posts.at(-1).command, "connect");
    assert.equal(fresh.posts.at(-1).endpoint, "aiplatform.googleapis.com");
    fresh.api.disconnect();
});

test("setTransportMode() normalizes whitespace/case and sendMessage()/bytesOut guard send and serialization errors", () => {
    const errors = [];
    const warns = [];
    class ControllableWebSocket extends FakeWebSocket {
        constructor(url) {
            super(url);
            this.throwOnSend = null;
        }
        send(data) {
            if (this.throwOnSend) throw this.throwOnSend;
            super.send(data);
        }
    }
    const { GeminiLiveAPI: API } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
        WebSocket: ControllableWebSocket,
        console: {
            log() {},
            warn: (...args) => warns.push(args.map(String).join(" ")),
            error: (...args) => errors.push(args.map(String).join(" ")),
        },
        setTimeout: () => 1,
        clearTimeout() {},
        setInterval: () => 1,
        clearInterval() {},
    });

    const api = new API("ws://x/ws", "/api/control", "/api/post_endpoint");

    // 1. setTransportMode() trims whitespace and folds case for "websocket", defaulting everything else to "webrtc".
    for (const wsMode of ["websocket", "WEBSOCKET", "  WebSocket \t\n", "\twebsocket "]) {
        api.setTransportMode(wsMode);
        assert.equal(api.transportMode, "websocket", `expected websocket for ${JSON.stringify(wsMode)}`);
    }
    const rtcModes = [
        "webrtc",
        "  WEBRTC  ",
        "",
        "   ",
        "ws",
        null,
        undefined,
        123,
        true,
        Symbol("ws"),
        Object.create(null),
        {
            toString() {
                throw new Error("boom");
            },
        },
    ];
    for (const mode of rtcModes) {
        api.setTransportMode("websocket");
        assert.doesNotThrow(() => api.setTransportMode(mode));
        assert.equal(api.transportMode, "webrtc");
    }

    // 2. Successful sendMessage() increments bytesOut; throwing originalSend() returns false without inflating bytesOut.
    api.setTransportMode("websocket");
    api.setupWebSocketToService();
    const ws = api.webSocket;
    api.isSetupComplete = true;

    assert.equal(api.sendMessage({ ok: 1 }), true);
    assert.equal(ws.sent.length, 1);
    assert.equal(api.bytesOut, Buffer.byteLength(JSON.stringify({ ok: 1 })));
    const baselineBytesOut = api.bytesOut;

    ws.throwOnSend = new Error("socket send boom");
    assert.equal(api.sendMessage({ fail: true }), false);
    assert.equal(api.bytesOut, baselineBytesOut);
    assert.equal(ws.sent.length, 1);
    assert.ok(errors.some((line) => line.includes("Failed to send message")));

    // Callers depending on sendMessage()'s boolean (sendTextMessage / sendVoiceActivityMessage / sendAudioStreamEnd)
    // do not throw or advance lastActivityAt when send() throws.
    api.lastActivityAt = null;
    assert.equal(api.sendTextMessage("hello"), false);
    assert.equal(api.sendVoiceActivityMessage(true), false);
    assert.equal(api.sendAudioStreamEnd(), false);
    assert.equal(api.lastActivityAt, null);
    assert.equal(api.bytesOut, baselineBytesOut);

    // 3. Non-serializable payloads (circular object, BigInt, throwing toJSON, undefined, function, Symbol)
    //    return false without throwing, sending, or incrementing bytesOut.
    ws.throwOnSend = null;
    const circular = {};
    circular.self = circular;
    const throwingToJson = {
        toJSON() {
            throw new Error("toJSON boom");
        },
    };
    for (const bad of [circular, { n: 1n }, throwingToJson]) {
        assert.equal(api.sendMessage(bad), false);
        assert.equal(api.bytesOut, baselineBytesOut);
        assert.equal(ws.sent.length, 1);
    }
    assert.ok(errors.some((line) => line.includes("Failed to serialize message")));

    for (const nonJson of [undefined, () => {}, Symbol("x")]) {
        assert.equal(api.sendMessage(nonJson), false);
        assert.equal(api.bytesOut, baselineBytesOut);
        assert.equal(ws.sent.length, 1);
    }
    assert.ok(warns.some((line) => line.includes("not JSON-serializable")));

    // 4. A superseded socket's send() does not pollute the replacement connection's bytesOut.
    api.disconnect();
    api.bytesOut = 0;
    ws.send('{"stale":true}');
    assert.equal(api.bytesOut, 0);
});

test("sendRealtimeInputMessage() and sendTextMessage() reject invalid or blank inputs and return booleans", () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    api.webSocket = new FakeWebSocket();
    api.lastActivityAt = null;

    // Before setupComplete, all realtime helpers return false and send nothing.
    assert.equal(api.sendRealtimeInputMessage("AAAA", "audio/pcm;rate=16000"), false);
    assert.equal(api.sendAudioMessage("AAAA"), false);
    assert.equal(api.sendImageMessage("AAAA"), false);
    assert.equal(api.webSocket.sent.length, 0);

    api.onReceiveResponse = () => {};
    api.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) });

    const throwingStringify = {
        toString() {
            throw new Error("toString boom");
        },
    };
    const badValues = ["", "   ", "\t\n", null, undefined, 123, {}, [], Symbol("x"), throwingStringify];

    // Invalid/blank data or mimeType in sendRealtimeInputMessage / sendAudioMessage / sendImageMessage.
    for (const bad of badValues) {
        assert.equal(api.sendRealtimeInputMessage(bad, "audio/pcm;rate=16000"), false);
        assert.equal(api.sendRealtimeInputMessage(bad, "image/jpeg", true), false);
        assert.equal(api.sendRealtimeInputMessage("AAAA", bad), false);
        assert.equal(api.sendRealtimeInputMessage("AAAA", bad, true), false);
        assert.equal(api.sendAudioMessage(bad), false);
        assert.equal(api.sendImageMessage(bad), false);
        if (bad !== undefined) {
            assert.equal(api.sendImageMessage("AAAA", bad), false);
        }
    }
    for (const paramOnlyMime of [";rate=16000", " ; ", ";"]) {
        assert.equal(api.sendRealtimeInputMessage("AAAA", paramOnlyMime), false);
        assert.equal(api.sendImageMessage("AAAA", paramOnlyMime), false);
    }
    assert.equal(api.webSocket.sent.length, 0);

    // Invalid/blank text in sendTextMessage() returns false, sends nothing, and does not advance lastActivityAt.
    api.lastActivityAt = null;
    for (const bad of badValues) {
        assert.equal(api.sendTextMessage(bad), false);
    }
    assert.equal(api.webSocket.sent.length, 0);
    assert.equal(api.lastActivityAt, null);

    // Valid inputs trim base64 data / mimeType, preserve non-blank text whitespace, and return true.
    assert.equal(api.sendRealtimeInputMessage("  AAAA  ", "  audio/pcm;rate=16000  "), true);
    assert.equal(api.sendAudioMessage("  BBBB  "), true);
    assert.equal(api.sendImageMessage("  CCCC  "), true);
    assert.equal(api.sendImageMessage("  DDDD  ", "  image/png  "), true);
    assert.equal(api.sendTextMessage("  hello  "), true);
    assert.notEqual(api.lastActivityAt, null);

    assert.deepEqual(plain(api.webSocket.sent), [
        { realtime_input: { media_chunks: [{ mime_type: "audio/pcm;rate=16000", data: "AAAA" }] } },
        { realtime_input: { media_chunks: [{ mime_type: "audio/pcm;rate=16000", data: "BBBB" }] } },
        { realtime_input: { video: { mime_type: "image/jpeg", data: "CCCC" } } },
        { realtime_input: { video: { mime_type: "image/png", data: "DDDD" } } },
        {
            client_content: {
                turns: [{ role: "user", parts: [{ text: "  hello  " }] }],
                turn_complete: true,
            },
        },
    ]);

    // Closed socket makes realtime helpers return false.
    api.webSocket.readyState = FakeWebSocket.CLOSED;
    assert.equal(api.sendRealtimeInputMessage("AAAA", "audio/pcm;rate=16000"), false);
    assert.equal(api.sendAudioMessage("AAAA"), false);
    assert.equal(api.sendImageMessage("AAAA"), false);
});

test("sendInitialSetupMessages() fails fast when sendMessage() returns false and ignores superseded sockets", async () => {
    const errors = [];
    const warns = [];
    const timers = [];
    const intervals = [];
    class ControllableWebSocket extends FakeWebSocket {
        static CLOSING = 2;
        constructor(url) {
            super(url);
            this.throwOnSend = null;
            this.closedWith = null;
        }
        send(data) {
            if (this.throwOnSend) throw this.throwOnSend;
            super.send(data);
        }
        close(code) {
            this.closedWith = code;
            this.readyState = ControllableWebSocket.CLOSED;
        }
    }
    const { GeminiLiveAPI: API } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
        WebSocket: ControllableWebSocket,
        console: {
            log() {},
            warn: (...args) => warns.push(args.map(String).join(" ")),
            error: (...args) => errors.push(args.map(String).join(" ")),
        },
        setTimeout: (fn, ms) => timers.push({ fn, ms, cleared: false }),
        clearTimeout: (id) => {
            if (timers[id - 1]) timers[id - 1].cleared = true;
        },
        setInterval: (fn) => intervals.push({ fn, cleared: false }),
        clearInterval: (id) => {
            if (intervals[id - 1]) intervals[id - 1].cleared = true;
        },
    });

    // 1. Synchronous webSocket.send() throw during onopen tears down immediately (no 30 s setup timeout wait).
    const api = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
    const reported = [];
    api.onErrorMessage = (msg) => reported.push(msg);
    api.setTransportMode("websocket");
    api.setupWebSocketToService();
    const ws1 = api.webSocket;
    ws1.throwOnSend = new Error("socket send boom");
    const setupTimer1 = timers.at(-1);
    const interval1 = intervals.at(-1);
    assert.equal(setupTimer1.cleared, false);
    assert.equal(interval1.cleared, false);

    await ws1.onopen();
    assert.equal(api.webSocket, null);
    assert.equal(api.setupTimer, null);
    assert.equal(setupTimer1.cleared, true);
    assert.equal(interval1.cleared, true);
    assert.equal(ws1.closedWith, 1000);
    assert.equal(api.bytesOut, 0);
    assert.deepEqual(reported, ["Setup failed: Could not send the initial setup message."]);

    // 2. Socket becoming CLOSING while WebRTC ICE gathering runs fails fast and closes webRtcManager.
    const rtcClosed = [];
    const { promise: iceWait, resolve: resolveIce } = Promise.withResolvers();
    api.setTransportMode("webrtc");
    api.webRtcManager = {
        initiateSession: () => iceWait,
        close: (opts) => rtcClosed.push(plain(opts || {})),
    };
    api.setupWebSocketToService();
    const ws2 = api.webSocket;
    const setupTimer2 = timers.at(-1);
    const openDone = ws2.onopen();
    ws2.readyState = ControllableWebSocket.CLOSING;
    resolveIce("v=0\r\n");
    await openDone;
    assert.equal(api.webSocket, null);
    assert.equal(setupTimer2.cleared, true);
    assert.equal(ws2.closedWith, 1000);
    assert.deepEqual(rtcClosed, [{ markClosed: true }]);
    assert.equal(reported.at(-1), "Setup failed: Could not send the initial setup message.");

    // 3. Non-serializable setup payload (e.g. circular function declaration) warns on log and fails fast.
    const circular = { name: "bad_fn" };
    circular.self = circular;
    api.setTransportMode("websocket");
    api.webRtcManager = null;
    api.setFunctionCall([circular]);
    api.setupWebSocketToService();
    const ws3 = api.webSocket;
    const setupTimer3 = timers.at(-1);
    await ws3.onopen();
    assert.equal(api.webSocket, null);
    assert.equal(setupTimer3.cleared, true);
    assert.equal(ws3.closedWith, 1000);
    assert.equal(reported.at(-1), "Setup failed: Could not send the initial setup message.");
    assert.ok(warns.some((line) => line.includes("Could not log setup message")));
    assert.ok(errors.some((line) => line.includes("Failed to serialize message")));

    // 4. Superseded onopen does not start WebRTC, send on a replacement socket, or report errors.
    api.setFunctionCall(null);
    let initiateCalls = 0;
    api.setTransportMode("webrtc");
    api.webRtcManager = {
        initiateSession: async () => {
            initiateCalls++;
            return "v=0\r\n";
        },
        close() {},
    };
    api.setupWebSocketToService();
    const staleWs = api.webSocket;
    const staleOnOpen = staleWs.onopen;
    api.setupWebSocketToService();
    const freshWs = api.webSocket;
    const reportedBefore = reported.length;
    await staleOnOpen();
    assert.equal(initiateCalls, 0);
    assert.equal(freshWs.sent.length, 0);
    assert.equal(api.webSocket, freshWs);
    assert.equal(reported.length, reportedBefore);
    api.disconnect();

    // 5. Direct sendInitialSetupMessages() rejects when the socket is missing or not OPEN.
    api.setTransportMode("websocket");
    api.webSocket = null;
    await assert.rejects(() => api.sendInitialSetupMessages(), {
        message: "Could not send the initial setup message.",
    });
    const closedWs = new ControllableWebSocket("ws://x/ws");
    closedWs.readyState = ControllableWebSocket.CLOSED;
    api.webSocket = closedWs;
    await assert.rejects(() => api.sendInitialSetupMessages(), {
        message: "Could not send the initial setup message.",
    });
});

test("postWithRetry() does not retry JSON.stringify() failures and normalizes non-function isCurrent", async () => {
    const timers = [];
    let fetchCalls = 0;
    let fetchHandler = async () => ({
        ok: true,
        status: 200,
        statusText: "OK",
        headers: { get: () => "application/json" },
        json: async () => ({ ok: true }),
    });
    const context = loadScript("gemini-live-api.js", ["GeminiLiveAPI", "TypeError", "Error"], {
        WebSocket: FakeWebSocket,
        AbortController,
        fetch: async (url, init) => {
            fetchCalls++;
            return fetchHandler(url, init);
        },
        document: { getElementById: () => null },
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: (fn, ms) => {
            timers.push({ fn, ms, cleared: false, fired: false });
            return timers.length;
        },
        clearTimeout: (id) => {
            if (timers[id - 1]) timers[id - 1].cleared = true;
        },
    });
    const liveTimers = () => timers.filter((t) => !t.cleared && !t.fired);
    const api = new context.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");

    // 1. Circular object fails immediately without calling fetch() or scheduling a retry timer.
    const circular = {};
    circular.self = circular;
    await assert.rejects(
        () => api.postWithRetry("/api/control", circular, { attempts: 3 }),
        (err) => err instanceof context.TypeError && err.serializationError === true && err.timeouts === 0
    );
    assert.equal(fetchCalls, 0);
    assert.deepEqual(liveTimers(), []);

    // 2. BigInt payload also fails immediately without retries.
    await assert.rejects(
        () => api.postWithRetry("/api/control", { n: 1n }, { attempts: 3 }),
        (err) => err instanceof context.TypeError && err.serializationError === true && err.timeouts === 0
    );
    assert.equal(fetchCalls, 0);
    assert.deepEqual(liveTimers(), []);

    // 3. Frozen TypeError or primitive thrown by toJSON() is wrapped as non-transient serializationError.
    const frozenTypeError = Object.freeze(new context.TypeError("frozen toJSON error"));
    await assert.rejects(
        () =>
            api.postWithRetry(
                "/api/control",
                {
                    toJSON() {
                        throw frozenTypeError;
                    },
                },
                { attempts: 3 }
            ),
        (err) =>
            err instanceof context.Error &&
            err.serializationError === true &&
            err.cause === frozenTypeError &&
            err.timeouts === 0
    );
    await assert.rejects(
        () =>
            api.postWithRetry(
                "/api/control",
                {
                    toJSON() {
                        throw "primitive toJSON error";
                    },
                },
                { attempts: 3 }
            ),
        (err) =>
            err instanceof context.Error &&
            err.message === "primitive toJSON error" &&
            err.serializationError === true &&
            err.cause === "primitive toJSON error" &&
            err.timeouts === 0
    );
    assert.equal(fetchCalls, 0);
    assert.deepEqual(liveTimers(), []);

    // 4. Signal aborted inside toJSON() reports cancelled with abortedInFlight === false (fetch never ran).
    const controller = new AbortController();
    await assert.rejects(
        () =>
            api.postWithRetry(
                "/api/control",
                {
                    toJSON() {
                        controller.abort();
                        throw new context.Error("aborted during serialize");
                    },
                },
                { attempts: 3, signal: controller.signal }
            ),
        (err) => err.cancelled === true && err.abortedInFlight === false && err.timeouts === 0
    );
    assert.equal(fetchCalls, 0);
    assert.deepEqual(liveTimers(), []);

    // 5. Genuine fetch() network TypeError still retries with backoff and succeeds.
    let attempt = 0;
    fetchHandler = async () => {
        attempt++;
        if (attempt === 1) throw new context.TypeError("Failed to fetch");
        return {
            ok: true,
            status: 200,
            statusText: "OK",
            headers: { get: () => "application/json" },
            json: async () => ({ recovered: true }),
        };
    };
    const retryPromise = api.postWithRetry("/api/control", { ok: 1 }, { attempts: 3 });
    assert.equal(await fireNextTimer(timers), 1000);
    assert.deepEqual(plain(await retryPromise), { recovered: true });
    assert.equal(fetchCalls, 2);

    // 6. Non-function options.isCurrent defaults to () => true on success, retry, and error paths.
    for (const badIsCurrent of [null, false, 0, "yes", {}]) {
        fetchCalls = 0;
        fetchHandler = async () => ({
            ok: true,
            status: 200,
            statusText: "OK",
            headers: { get: () => "application/json" },
            json: async () => ({ ok: true }),
        });
        assert.deepEqual(
            plain(await api.postWithRetry("/api/control", { ok: 1 }, { isCurrent: badIsCurrent })),
            { ok: true }
        );
        assert.equal(fetchCalls, 1);

        fetchHandler = async () => ({
            ok: false,
            status: 400,
            statusText: "Bad Request",
            headers: { get: () => "application/json" },
            json: async () => ({ error: "bad payload" }),
        });
        await assert.rejects(
            () => api.postWithRetry("/api/control", { ok: 1 }, { attempts: 2, isCurrent: badIsCurrent }),
            (err) => err.status === 400 && err.timeouts === 0
        );
    }

    // 7. Non-function isCurrent still retries transient network errors and applies withTimeouts on exhaustion.
    fetchCalls = 0;
    fetchHandler = async () => {
        throw new context.TypeError("Failed to fetch");
    };
    const exhausted = api.postWithRetry("/api/control", { ok: 1 }, { attempts: 2, isCurrent: null });
    assert.equal(await fireNextTimer(timers), 1000);
    await assert.rejects(
        () => exhausted,
        (err) => err instanceof context.TypeError && err.timeouts === 0
    );
    assert.equal(fetchCalls, 2);

    // 8. initBackendService() tolerates a non-function isCurrent argument.
    fetchCalls = 0;
    fetchHandler = async () => ({
        ok: true,
        status: 200,
        statusText: "OK",
        headers: { get: () => "application/json" },
        json: async () => ({ project_id: "p1", idle_timeout_s: 0 }),
    });
    assert.deepEqual(plain(await api.initBackendService("s-null-current", null)), {
        project_id: "p1",
        idle_timeout_s: 0,
    });
    assert.equal(fetchCalls, 1);
});

test("onErrorMessage and onIdleTimeout guard throwing, rejecting, and non-function overrides across error paths", async () => {
    const timers = [];
    const intervals = [];
    const loggedErrors = [];
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
        let now = 1000;
        let lastRtc = null;
        class FakeWebRtc {
            constructor() {
                this.closed = 0;
                this.onConnectionFailed = () => {};
                this.completeImpl = async () => {};
                lastRtc = this;
            }
            async initiateSession() {
                return "v=0\r\n";
            }
            completeSession(sdp) {
                return this.completeImpl(sdp);
            }
            close() {
                this.closed++;
            }
        }
        class Socket extends FakeWebSocket {
            constructor(url) {
                super(url);
                this.closedWith = null;
            }
            close(code) {
                this.closedWith = code;
                this.readyState = Socket.CLOSED;
            }
        }
        const { GeminiLiveAPI: API } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: Socket,
            G3RtcWebRtcManager: FakeWebRtc,
            performance: { now: () => now },
            console: {
                log() {},
                warn() {},
                error: (...args) => loggedErrors.push(args.map((a) => String(a)).join(" ")),
            },
            setTimeout: (fn, ms) => timers.push({ fn, ms, cleared: false }),
            clearTimeout: (id) => {
                if (timers[id - 1]) timers[id - 1].cleared = true;
            },
            setInterval: (fn) => intervals.push({ fn, cleared: false }),
            clearInterval: (id) => {
                if (intervals[id - 1]) intervals[id - 1].cleared = true;
            },
        });

        const makeApi = () => {
            const api = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
            api.abandonSession = () => {};
            return api;
        };
        const modes = [
            {
                name: "sync-throw",
                fn: () => {
                    throw new Error("callback boom");
                },
                expectLog: true,
            },
            {
                name: "async-reject",
                fn: async () => {
                    throw new Error("callback async boom");
                },
                expectLog: true,
            },
            { name: "null", fn: null, expectLog: false },
            { name: "string", fn: "not-a-fn", expectLog: false },
        ];

        for (const mode of modes) {
            const beforeLogs = loggedErrors.length;

            // 1. prepare() still rethrows the original preparation error.
            const prepErr = new Error(`prepare fail ${mode.name}`);
            const apiPrep = makeApi();
            apiPrep.onErrorMessage = mode.fn;
            apiPrep.initBackendService = async () => {
                throw prepErr;
            };
            await assert.rejects(() => apiPrep.prepare(apiPrep.connectAttempt), (err) => err === prepErr);

            // 2. openPreparedWebSocket() still rethrows the original socket open error.
            const openErr = new Error(`open fail ${mode.name}`);
            const apiOpen = makeApi();
            apiOpen.onErrorMessage = mode.fn;
            apiOpen.setupWebSocketToService = () => {
                throw openErr;
            };
            assert.throws(() => apiOpen.openPreparedWebSocket("s-open"), (err) => err === openErr);

            // 3. webRtcManager.onConnectionFailed tears down without throwing.
            const apiRtcFail = makeApi();
            const rtc = lastRtc;
            apiRtcFail.onErrorMessage = mode.fn;
            apiRtcFail.setupWebSocketToService();
            rtc.onConnectionFailed();
            assert.equal(apiRtcFail.webSocket, null);

            // 4. setupTimer expiration tears down without throwing.
            const apiTimeout = makeApi();
            apiTimeout.onErrorMessage = mode.fn;
            apiTimeout.setupWebSocketToService();
            timers.at(-1).fn();
            assert.equal(apiTimeout.webSocket, null);

            // 5. webSocket.onopen setup failure tears down without unhandled rejection.
            const apiOnOpen = makeApi();
            apiOnOpen.onErrorMessage = mode.fn;
            apiOnOpen.setupWebSocketToService();
            apiOnOpen.sendInitialSetupMessages = async () => {
                throw new Error("setup boom");
            };
            await apiOnOpen.webSocket.onopen();
            assert.equal(apiOnOpen.webSocket, null);

            // 6. completeSession() rejection tears down without unhandled rejection.
            const apiComplete = makeApi();
            const completeRtc = lastRtc;
            completeRtc.completeImpl = async () => {
                throw new Error("sdp boom");
            };
            apiComplete.onErrorMessage = mode.fn;
            apiComplete.setTransportMode("webrtc");
            apiComplete.setupWebSocketToService();
            apiComplete.onReceiveMessage({
                data: JSON.stringify({
                    setupComplete: { rtcSetupComplete: { answerSdp: "v=0\r\n" } },
                }),
            });
            await new Promise((r) => setImmediate(r));
            assert.equal(apiComplete.webSocket, null);

            // 7. onTransportFallback throw tears down without throwing out of onReceiveMessage.
            const apiFallback = makeApi();
            apiFallback.onErrorMessage = mode.fn;
            apiFallback.setTransportMode("webrtc");
            apiFallback.onTransportFallback = () => {
                throw new Error("fallback boom");
            };
            apiFallback.setupWebSocketToService();
            apiFallback.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) });
            assert.equal(apiFallback.webSocket, null);

            // 8. onConnectionStarted throw tears down without throwing out of onReceiveMessage.
            const apiStart = makeApi();
            apiStart.onErrorMessage = mode.fn;
            apiStart.setTransportMode("websocket");
            apiStart.onConnectionStarted = () => {
                throw new Error("start boom");
            };
            apiStart.setupWebSocketToService();
            apiStart.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) });
            assert.equal(apiStart.webSocket, null);

            // 9. webSocket.onclose (non-resumable and throwing onReconnectNeeded).
            const apiClose = makeApi();
            apiClose.onErrorMessage = mode.fn;
            apiClose.setupWebSocketToService();
            apiClose.webSocket.onclose({ code: 1006, reason: "" });
            assert.equal(apiClose.webSocket, null);

            const apiResumeThrow = makeApi();
            apiResumeThrow.onErrorMessage = mode.fn;
            apiResumeThrow.setResumption(true);
            apiResumeThrow.onReconnectNeeded = () => {
                throw new Error("resume boom");
            };
            apiResumeThrow.setupWebSocketToService();
            apiResumeThrow.isSetupComplete = true;
            apiResumeThrow.latestResumptionHandle = "h-1";
            apiResumeThrow.webSocket.onclose({ code: 1001, reason: "restarting" });
            assert.equal(apiResumeThrow.webSocket, null);

            // 10. startIdleTimer() with overridden onIdleTimeout and with default delegating to onErrorMessage.
            const apiIdle = makeApi();
            apiIdle.onIdleTimeout = mode.fn;
            apiIdle.idleTimeoutMs = 5000;
            apiIdle.setupWebSocketToService();
            apiIdle.startIdleTimer();
            now += 6000;
            timers.at(-1).fn();
            assert.equal(apiIdle.webSocket, null);

            const apiIdleDefault = makeApi();
            apiIdleDefault.onErrorMessage = mode.fn;
            apiIdleDefault.idleTimeoutMs = 5000;
            apiIdleDefault.setupWebSocketToService();
            apiIdleDefault.startIdleTimer();
            now += 6000;
            timers.at(-1).fn();
            assert.equal(apiIdleDefault.webSocket, null);

            await new Promise((r) => setImmediate(r));
            if (mode.expectLog) {
                assert.ok(
                    loggedErrors.slice(beforeLogs).some((line) => line.includes("Error in onErrorMessage callback:")),
                    `expected onErrorMessage error log for ${mode.name}`
                );
                assert.ok(
                    loggedErrors.slice(beforeLogs).some((line) => line.includes("Error in onIdleTimeout callback:")),
                    `expected onIdleTimeout error log for ${mode.name}`
                );
            }
        }

        // Verify `this` binding is preserved for normal callbacks.
        const apiThis = makeApi();
        let errorReceiver = null;
        let idleReceiver = null;
        const received = [];
        apiThis.onErrorMessage = function (msg) {
            errorReceiver = this;
            received.push(`err:${msg}`);
        };
        apiThis.onIdleTimeout = function (msg) {
            idleReceiver = this;
            received.push(`idle:${msg}`);
        };
        apiThis.setupWebSocketToService();
        apiThis.webSocket.onclose({ code: 1006, reason: "" });
        apiThis.idleTimeoutMs = 5000;
        apiThis.startIdleTimer();
        now += 6000;
        timers.at(-1).fn();
        assert.equal(errorReceiver, apiThis);
        assert.equal(idleReceiver, apiThis);
        assert.deepEqual(received, [
            "err:Lost the connection to the server.",
            "idle:Disconnected after 5 seconds without activity.",
        ]);
        assert.deepEqual(unhandled, []);
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
});

test("parseAll ignores whitespace-only inline mimeType and falls back to trimmed mime_type", () => {
    const events = GeminiLiveResponseMessage.parseAll({
        serverContent: {
            modelTurn: {
                parts: [
                    { inlineData: { mimeType: "   \t\n", mime_type: " video/mp4 ", data: "AAA=" } },
                    { inlineData: { mimeType: "", mime_type: "\tImage/PNG; q=1 ", data: "BBB=" } },
                    { inline_data: { mimeType: "  ", mime_type: "   ", data: "CCC=" } },
                    { inlineData: { mimeType: "  audio/pcm;rate=24000  ", mime_type: "video/mp4", data: "DDD=" } },
                ],
            },
        },
    });
    assert.deepEqual(types(events), ["VIDEO", "VIDEO", "AUDIO", "AUDIO"]);
    assert.equal(events[0].mimeType, "video/mp4");
    assert.equal(events[1].mimeType, "Image/PNG; q=1");
    assert.equal(events[2].mimeType, "");
    assert.equal(events[3].mimeType, "audio/pcm;rate=24000");
});

test("fetchJson() guards missing, non-function, blank, or throwing response.headers without triggering retries", async () => {
    const cases = [
        { name: "missing headers", headers: undefined, expectedType: "no content type" },
        { name: "null headers", headers: null, expectedType: "no content type" },
        { name: "headers without get()", headers: {}, expectedType: "no content type" },
        { name: "headers with non-function get", headers: { get: "nope" }, expectedType: "no content type" },
        {
            name: "headers.get() throws",
            headers: {
                get() {
                    throw new Error("headers boom");
                },
            },
            expectedType: "no content type",
        },
        {
            name: "headers.get() returns whitespace",
            headers: { get: () => "   \t\n " },
            expectedType: "no content type",
        },
        {
            name: "headers.get() returns non-string",
            headers: { get: () => 42 },
            expectedType: "no content type",
        },
        {
            name: "headers.get() trims valid content type",
            headers: { get: () => "  text/html; charset=utf-8  " },
            expectedType: "text/html; charset=utf-8",
        },
    ];

    for (const c of cases) {
        let fetchCalls = 0;
        const timers = [];
        const { GeminiLiveAPI } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            fetch: async () => {
                fetchCalls++;
                return {
                    ok: true,
                    status: 200,
                    statusText: "OK",
                    headers: c.headers,
                    json: async () => "not-an-object",
                };
            },
            setTimeout: (fn, ms) => {
                const id = timers.length + 1;
                timers.push({ id, fn, ms, cleared: false });
                return id;
            },
            clearTimeout: (id) => {
                const entry = timers.find((t) => t.id === id);
                if (entry) entry.cleared = true;
            },
        });
        const api = new GeminiLiveAPI();
        let caught = null;
        try {
            await api.postWithRetry("/api/control", { command: "connect" }, { attempts: 4 });
        } catch (error) {
            caught = error;
        }
        assert.ok(caught && caught.name === "Error", `expected Error for ${c.name}, got ${caught?.name}`);
        assert.equal(
            caught.message,
            `the server's reply wasn't JSON (HTTP 200, ${c.expectedType}); a proxy or captive portal may be in the way`,
            `unexpected message for ${c.name}`
        );
        assert.equal(fetchCalls, 1, `must not retry non-JSON reply for ${c.name}`);
    }
});

test("calculateByteSize() prefers TextEncoder, falls back to Blob or length, and guards missing/broken Blob", () => {
    const sample = "héllo 🌍";
    const expectedUtf8Bytes = Buffer.byteLength(sample, "utf8");
    assert.equal(expectedUtf8Bytes, 11);

    // 1. Prefers TextEncoder when available even if Blob is absent or throws.
    let blobConstructs = 0;
    const withTextEncoder = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
        TextEncoder,
        Blob: function BrokenBlob() {
            blobConstructs++;
            throw new Error("should not call Blob when TextEncoder works");
        },
        WebSocket: FakeWebSocket,
        document: { getElementById: () => null },
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: () => 1,
        clearTimeout: () => {},
    });
    const apiEncoder = new withTextEncoder.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    assert.equal(apiEncoder.calculateByteSize(sample), expectedUtf8Bytes);
    assert.equal(apiEncoder.calculateByteSize(""), 0);
    assert.equal(blobConstructs, 0);

    // 2. Falls back to Blob when TextEncoder is absent or throws, and still measures Blob instances.
    const withBlobOnly = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
        TextEncoder: function FailingEncoder() {
            throw new Error("encoder broken");
        },
        Blob,
    });
    const apiBlob = new withBlobOnly.GeminiLiveAPI();
    assert.equal(apiBlob.calculateByteSize(sample), expectedUtf8Bytes);
    assert.equal(apiBlob.calculateByteSize(new Blob(["abc", "é"])), 5);
    assert.equal(apiBlob.calculateByteSize(new Uint8Array(7)), 7);
    assert.equal(apiBlob.calculateByteSize(new ArrayBuffer(9)), 9);

    // 3. When Blob and TextEncoder are undeclared, undefined, non-constructible, or plain objects,
    //    calculateByteSize(), onReceiveMessage(), and sendMessage() never throw.
    const brokenBlobCases = [
        { name: "undeclared", setup: (ctx) => { delete ctx.Blob; delete ctx.TextEncoder; } },
        { name: "undefined", globals: { Blob: undefined, TextEncoder: undefined } },
        { name: "arrow function", globals: { Blob: () => {}, TextEncoder: () => {} } },
        { name: "plain object", globals: { Blob: {}, TextEncoder: {} } },
        {
            name: "throwing constructors",
            globals: {
                Blob: class {
                    constructor() {
                        throw new Error("blob boom");
                    }
                    static [Symbol.hasInstance]() {
                        throw new Error("hasInstance boom");
                    }
                },
                TextEncoder: class {
                    encode() {
                        throw new Error("encode boom");
                    }
                },
            },
        },
    ];

    for (const c of brokenBlobCases) {
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI", "ArrayBuffer"], {
            WebSocket: FakeWebSocket,
            document: { getElementById: () => null },
            setInterval: () => 1,
            clearInterval: () => {},
            setTimeout: () => 1,
            clearTimeout: () => {},
            ...(c.globals || {}),
        });
        if (c.setup) c.setup(ctx);

        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.setTransportMode("websocket");
        assert.equal(api.calculateByteSize(sample), sample.length, `${c.name}: string fallback`);
        assert.equal(api.calculateByteSize(new Uint8Array(6)), 6, `${c.name}: ArrayBufferView`);
        assert.equal(api.calculateByteSize(new ctx.ArrayBuffer(12)), 12, `${c.name}: same-realm ArrayBuffer`);
        assert.equal(api.calculateByteSize(new ArrayBuffer(14)), 14, `${c.name}: cross-realm ArrayBuffer`);
        assert.equal(api.calculateByteSize({ a: 1 }), 0, `${c.name}: plain object`);
        assert.equal(api.calculateByteSize(null), 0, `${c.name}: null`);
        assert.equal(api.calculateByteSize(undefined), 0, `${c.name}: undefined`);
        assert.equal(api.calculateByteSize(42), 0, `${c.name}: number`);
        assert.equal(
            api.calculateByteSize({
                get [Symbol.toStringTag]() {
                    throw new Error("tag boom");
                },
            }),
            0,
            `${c.name}: throwing Symbol.toStringTag`
        );

        let started = 0;
        api.onConnectionStarted = () => {
            started++;
        };
        api.setupWebSocketToService();
        const setupJson = '{"setupComplete":{}}';
        api.onReceiveMessage({ data: setupJson });
        assert.equal(started, 1, `${c.name}: setupComplete dispatched`);
        assert.equal(api.bytesIn, setupJson.length, `${c.name}: bytesIn updated`);
        assert.equal(api.sendMessage({ ping: sample }), true, `${c.name}: sendMessage succeeds`);
        assert.equal(
            api.bytesOut,
            JSON.stringify({ ping: sample }).length,
            `${c.name}: bytesOut updated`
        );
        api.disconnect();
    }

    // 4. With TextEncoder present and Blob undeclared, onReceiveMessage() uses UTF-8 byte length.
    const ctxTextOnly = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
        TextEncoder,
        WebSocket: FakeWebSocket,
        document: { getElementById: () => null },
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: () => 1,
        clearTimeout: () => {},
    });
    delete ctxTextOnly.Blob;
    const apiTextOnly = new ctxTextOnly.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    apiTextOnly.setTransportMode("websocket");
    let receivedText = "";
    apiTextOnly.onReceiveResponse = (msg) => {
        if (msg.type === "TEXT") receivedText += msg.data;
    };
    apiTextOnly.setupWebSocketToService();
    const textPayload = JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: sample }] } } });
    apiTextOnly.onReceiveMessage({ data: textPayload });
    assert.equal(receivedText, sample);
    assert.equal(apiTextOnly.bytesIn, Buffer.byteLength(textPayload, "utf8"));
    apiTextOnly.disconnect();
});

test("onReceiveResponse, onConnectionStarted, onTransportFallback, and onReconnectNeeded guard non-function overrides and async rejections", async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
        const loggedErrors = [];
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: FakeWebSocket,
            document: { getElementById: () => null },
            console: {
                log: () => {},
                warn: () => {},
                error: (...args) => loggedErrors.push(args.map(String).join(" ")),
            },
            setInterval: () => 1,
            clearInterval: () => {},
            setTimeout: () => 1,
            clearTimeout: () => {},
            performance: { now: () => 1000 },
        });

        const makeApi = () => {
            const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
            api.errors = [];
            api.onErrorMessage = (msg) => api.errors.push(msg);
            api.sendPostRequest = async () => ({ project_id: "p", idle_timeout_s: 60 });
            return api;
        };

        // 1. Non-function overrides are treated as optional without tearing down the session.
        for (const bad of [null, undefined, 42, "not-a-fn"]) {
            const api = makeApi();
            let rtcCloses = 0;
            api.transportMode = "webrtc";
            api.webRtcManager = { close: () => rtcCloses++ };
            api.onTransportFallback = bad;
            api.onReceiveResponse = bad;
            api.onConnectionStarted = bad;
            api.setupWebSocketToService();
            api.onReceiveMessage({
                data: JSON.stringify({
                    setupComplete: {},
                    sessionResumptionUpdate: { newHandle: "h-opt" },
                }),
            });
            assert.equal(api.transportMode, "websocket", `non-function fallback (${String(bad)})`);
            assert.equal(rtcCloses, 1, `webRtcManager closed once (${String(bad)})`);
            assert.ok(api.webSocket !== null, `session stays open (${String(bad)})`);
            assert.equal(api.isSetupComplete, true);
            assert.equal(api.latestResumptionHandle, "h-opt");
            assert.deepEqual(plain(api.errors), []);

            // Direct fallBackToWebSocketMedia() with non-function callback also succeeds.
            assert.equal(api.fallBackToWebSocketMedia(), undefined);

            // 1001 resumable close with non-function onReconnectNeeded does not throw or report error.
            api.setResumption(true, "");
            api.onReconnectNeeded = bad;
            api.webSocket.onclose({ code: 1001, reason: "restarting" });
            assert.deepEqual(plain(api.errors), []);
        }

        // 2. Async rejecting onReceiveResponse logs without unhandledRejection or teardown.
        const apiResp = makeApi();
        let startedAfterAsyncResp = 0;
        apiResp.setTransportMode("websocket");
        apiResp.onReceiveResponse = async () => {
            throw new Error("async resp boom");
        };
        apiResp.onConnectionStarted = () => {
            startedAfterAsyncResp++;
        };
        apiResp.setupWebSocketToService();
        const beforeRespLogs = loggedErrors.length;
        apiResp.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) });
        await new Promise((r) => setImmediate(r));
        assert.equal(startedAfterAsyncResp, 1);
        assert.ok(apiResp.webSocket !== null);
        assert.deepEqual(plain(apiResp.errors), []);
        assert.ok(
            loggedErrors.slice(beforeRespLogs).some((l) => l.includes("Error handling SETUP COMPLETE event:")),
            "async onReceiveResponse rejection logged"
        );
        apiResp.disconnect();

        // 3. Async rejecting onConnectionStarted tears down & reports when still current.
        const apiStartAsync = makeApi();
        apiStartAsync.setTransportMode("websocket");
        apiStartAsync.onReceiveResponse = () => {};
        apiStartAsync.onConnectionStarted = async () => {
            throw new Error("async start boom");
        };
        apiStartAsync.setupWebSocketToService();
        apiStartAsync.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) });
        await new Promise((r) => setImmediate(r));
        assert.equal(apiStartAsync.webSocket, null);
        assert.equal(apiStartAsync.isSetupComplete, false);
        assert.deepEqual(plain(apiStartAsync.errors), ["Could not start the session: async start boom"]);

        // 4. Stale async onConnectionStarted rejection after disconnect/reconnect is ignored.
        const apiStartStale = makeApi();
        apiStartStale.setTransportMode("websocket");
        apiStartStale.onReceiveResponse = () => {};
        const startDeferred = Promise.withResolvers();
        apiStartStale.onConnectionStarted = () => startDeferred.promise;
        await apiStartStale.connect();
        const wsOldStart = apiStartStale.webSocket;
        apiStartStale.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) });
        await apiStartStale.connect();
        const wsNewStart = apiStartStale.webSocket;
        assert.notEqual(wsNewStart, wsOldStart);
        startDeferred.reject(new Error("late start boom"));
        await new Promise((r) => setImmediate(r));
        assert.equal(apiStartStale.webSocket, wsNewStart);
        assert.deepEqual(plain(apiStartStale.errors), []);
        apiStartStale.disconnect();

        // 5. Async rejecting onTransportFallback tears down (without double-closing WebRTC) & reports.
        const apiFallbackAsync = makeApi();
        let fallbackRtcCloses = 0;
        apiFallbackAsync.transportMode = "webrtc";
        apiFallbackAsync.webRtcManager = { close: () => fallbackRtcCloses++ };
        apiFallbackAsync.onReceiveResponse = () => {};
        apiFallbackAsync.onConnectionStarted = () => {};
        apiFallbackAsync.onTransportFallback = async () => {
            throw new Error("async fallback boom");
        };
        apiFallbackAsync.setupWebSocketToService();
        apiFallbackAsync.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) });
        await new Promise((r) => setImmediate(r));
        assert.equal(apiFallbackAsync.webSocket, null);
        assert.equal(fallbackRtcCloses, 1);
        assert.deepEqual(plain(apiFallbackAsync.errors), [
            "Could not switch media to the WebSocket: async fallback boom",
        ]);

        // 6. Stale async onTransportFallback rejection after disconnect/reconnect is ignored.
        const apiFallbackStale = makeApi();
        apiFallbackStale.transportMode = "webrtc";
        apiFallbackStale.webRtcManager = { close: () => {} };
        apiFallbackStale.onReceiveResponse = () => {};
        apiFallbackStale.onConnectionStarted = () => {};
        const fallbackDeferred = Promise.withResolvers();
        apiFallbackStale.onTransportFallback = () => fallbackDeferred.promise;
        await apiFallbackStale.connect();
        apiFallbackStale.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) });
        await apiFallbackStale.connect();
        const wsNewFallback = apiFallbackStale.webSocket;
        fallbackDeferred.reject(new Error("late fallback boom"));
        await new Promise((r) => setImmediate(r));
        assert.equal(apiFallbackStale.webSocket, wsNewFallback);
        assert.deepEqual(plain(apiFallbackStale.errors), []);
        apiFallbackStale.disconnect();

        // 7. Async rejecting onReconnectNeeded clears idle timer, releases WebRTC media, and reports.
        const apiResumeAsync = makeApi();
        const resumeCloseOpts = [];
        apiResumeAsync.transportMode = "webrtc";
        apiResumeAsync.webRtcManager = {
            close: (opts) => resumeCloseOpts.push(opts),
            completeSession: async () => {},
        };
        apiResumeAsync.setResumption(true, "");
        apiResumeAsync.onReceiveResponse = () => {};
        apiResumeAsync.onConnectionStarted = () => {};
        apiResumeAsync.onReconnectNeeded = async () => {
            throw new Error("async resume boom");
        };
        await apiResumeAsync.connect();
        apiResumeAsync.onReceiveMessage({
            data: JSON.stringify({ setupComplete: { rtcSetupComplete: { answerSdp: "v=0" } } }),
        });
        apiResumeAsync.onReceiveMessage({
            data: JSON.stringify({ sessionResumptionUpdate: { newHandle: "h-1" } }),
        });
        resumeCloseOpts.length = 0;
        apiResumeAsync.webSocket.onclose({ code: 1001, reason: "restarting" });
        await new Promise((r) => setImmediate(r));
        assert.equal(apiResumeAsync.idleTimer, null);
        assert.equal(apiResumeAsync.lastActivityAt, null);
        assert.deepEqual(plain(resumeCloseOpts), [
            { keepLocalMedia: true, markClosed: true },
            { markClosed: true },
        ]);
        assert.deepEqual(plain(apiResumeAsync.errors), ["Could not resume the session: async resume boom"]);

        // 8. Stale async onReconnectNeeded rejection after a new connect() is ignored.
        const apiResumeStale = makeApi();
        apiResumeStale.setTransportMode("websocket");
        apiResumeStale.setResumption(true, "");
        apiResumeStale.onReceiveResponse = () => {};
        apiResumeStale.onConnectionStarted = () => {};
        const resumeDeferred = Promise.withResolvers();
        apiResumeStale.onReconnectNeeded = () => resumeDeferred.promise;
        await apiResumeStale.connect();
        apiResumeStale.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) });
        apiResumeStale.onReceiveMessage({
            data: JSON.stringify({ sessionResumptionUpdate: { newHandle: "h-2" } }),
        });
        apiResumeStale.webSocket.onclose({ code: 1001, reason: "restarting" });
        await apiResumeStale.connect();
        const wsResumed = apiResumeStale.webSocket;
        resumeDeferred.reject(new Error("late resume boom"));
        await new Promise((r) => setImmediate(r));
        assert.equal(apiResumeStale.webSocket, wsResumed);
        assert.ok(apiResumeStale.idleTimer !== null);
        assert.deepEqual(plain(apiResumeStale.errors), []);
        apiResumeStale.disconnect();

        // 9. Throwing .then getter and double-rejecting custom thenable are handled once.
        const apiBadThen = makeApi();
        const trailingHandled = [];
        apiBadThen.setTransportMode("websocket");
        apiBadThen.onReceiveResponse = (m) => trailingHandled.push(m.type);
        apiBadThen.onConnectionStarted = () => ({
            get then() {
                throw new Error("then getter boom");
            },
        });
        apiBadThen.setupWebSocketToService();
        apiBadThen.onReceiveMessage({
            data: JSON.stringify({
                setupComplete: {},
                sessionResumptionUpdate: { newHandle: "dropped" },
            }),
        });
        assert.equal(apiBadThen.webSocket, null);
        assert.deepEqual(plain(trailingHandled), ["SETUP COMPLETE"]);
        assert.deepEqual(plain(apiBadThen.errors), ["Could not start the session: then getter boom"]);

        const apiDoubleReject = makeApi();
        apiDoubleReject.setTransportMode("websocket");
        apiDoubleReject.onReceiveResponse = () => {};
        apiDoubleReject.onConnectionStarted = () => ({
            then(_onFulfilled, onRejected) {
                onRejected(new Error("first boom"));
                onRejected(new Error("second boom"));
            },
        });
        apiDoubleReject.onReceiveMessage({
            data: JSON.stringify({ setupComplete: {} }),
        });
        assert.deepEqual(plain(apiDoubleReject.errors), ["Could not start the session: first boom"]);

        // 10. `this` binding is preserved on all four callbacks.
        const apiThis = makeApi();
        const receivers = {};
        apiThis.transportMode = "webrtc";
        apiThis.webRtcManager = { close: () => {} };
        apiThis.setResumption(true, "");
        apiThis.onTransportFallback = function () {
            receivers.fallback = this;
        };
        apiThis.onReceiveResponse = function () {
            receivers.response = this;
        };
        apiThis.onConnectionStarted = function () {
            receivers.started = this;
        };
        apiThis.onReconnectNeeded = function () {
            receivers.reconnect = this;
        };
        apiThis.setupWebSocketToService();
        apiThis.onReceiveMessage({
            data: JSON.stringify({
                setupComplete: {},
                sessionResumptionUpdate: { newHandle: "h-this" },
            }),
        });
        apiThis.webSocket.onclose({ code: 1001, reason: "" });
        assert.equal(receivers.fallback, apiThis);
        assert.equal(receivers.response, apiThis);
        assert.equal(receivers.started, apiThis);
        assert.equal(receivers.reconnect, apiThis);

        await new Promise((r) => setImmediate(r));
        assert.deepEqual(unhandled, []);
    } finally {
        process.removeListener("unhandledRejection", onUnhandled);
    }
});

test("parseAll ignores blank answerSdp and onReceiveMessage guards sync/non-Promise completeSession()", async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
        const { GeminiLiveAPI, GeminiLiveResponseMessage } = loadScript(
            "gemini-live-api.js",
            ["GeminiLiveAPI", "GeminiLiveResponseMessage"],
            {
                WebSocket: FakeWebSocket,
                setTimeout,
                clearTimeout,
                setInterval: () => 1,
                clearInterval: () => {},
                fetch: async () => ({
                    ok: true,
                    status: 200,
                    json: async () => ({ status: "ok", project_id: "p1", idle_timeout_s: 0 }),
                }),
                AbortController,
                performance,
            }
        );

        // 1. Blank or non-string answerSdp falls back to answer_sdp, preserving SDP line endings.
        const fallbackSdp = GeminiLiveResponseMessage.parseAll({
            setupComplete: {
                rtcSetupComplete: { answerSdp: "  \t\r\n ", answer_sdp: "v=0\r\nm=audio 9\r\n" },
            },
        });
        assert.equal(fallbackSdp[0].answerSdp, "v=0\r\nm=audio 9\r\n");

        const nonStringSdp = GeminiLiveResponseMessage.parseAll({
            setupComplete: {
                rtcSetupComplete: { answerSdp: 123, answer_sdp: "v=0\r\n" },
            },
        });
        assert.equal(nonStringSdp[0].answerSdp, "v=0\r\n");

        const blankOnly = GeminiLiveResponseMessage.parseAll({
            setupComplete: { rtcSetupComplete: { answerSdp: "   " } },
        });
        assert.equal(blankOnly[0].answerSdp, "");

        const blankBoth = GeminiLiveResponseMessage.parseAll({
            setup_complete: { rtc_setup_complete: { answerSdp: "\n", answer_sdp: " \t " } },
        });
        assert.equal(blankBoth[0].answerSdp, "");

        // 2. Blank answerSdp triggers WebSocket fallback instead of calling completeSession("   ").
        const makeApi = () => {
            const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
            api.errors = [];
            api.onErrorMessage = (msg) => api.errors.push(msg);
            api.setTransportMode("webrtc");
            return api;
        };

        const apiBlank = makeApi();
        let blankCompleteCalls = 0;
        let blankFallbacks = 0;
        let blankStarted = 0;
        apiBlank.webRtcManager = {
            close: () => {},
            completeSession: () => {
                blankCompleteCalls++;
                return Promise.resolve();
            },
        };
        apiBlank.onTransportFallback = () => blankFallbacks++;
        apiBlank.onReceiveResponse = () => {};
        apiBlank.onConnectionStarted = () => blankStarted++;
        apiBlank.setupWebSocketToService();
        apiBlank.onReceiveMessage({
            data: JSON.stringify({ setupComplete: { rtcSetupComplete: { answerSdp: "   " } } }),
        });
        assert.equal(blankCompleteCalls, 0);
        assert.equal(blankFallbacks, 1);
        assert.equal(blankStarted, 1);
        assert.equal(apiBlank.transportMode, "websocket");
        apiBlank.disconnect();

        // 3. Synchronous throw in completeSession() tears down, reports once, and skips callbacks/trailing events.
        const apiSyncThrow = makeApi();
        const syncEvents = [];
        let syncStarted = 0;
        let syncCloses = 0;
        apiSyncThrow.webRtcManager = {
            close: () => syncCloses++,
            completeSession: () => {
                throw new Error("sync complete boom");
            },
        };
        apiSyncThrow.onReceiveResponse = (m) => syncEvents.push(m.type);
        apiSyncThrow.onConnectionStarted = () => syncStarted++;
        apiSyncThrow.setupWebSocketToService();
        apiSyncThrow.onReceiveMessage({
            data: JSON.stringify({
                setupComplete: { rtcSetupComplete: { answerSdp: "v=0\r\n" } },
                sessionResumptionUpdate: { newHandle: "dropped" },
            }),
        });
        assert.equal(apiSyncThrow.webSocket, null);
        assert.equal(syncCloses, 1);
        assert.deepEqual(plain(syncEvents), []);
        assert.equal(syncStarted, 0);
        assert.equal(apiSyncThrow.latestResumptionHandle, "");
        assert.deepEqual(plain(apiSyncThrow.errors), [
            "WebRTC answer negotiation failed: sync complete boom",
        ]);

        // 4. Non-Promise return from completeSession() proceeds without throwing.
        const apiVoid = makeApi();
        const voidEvents = [];
        let voidStarted = 0;
        let receivedSdp = null;
        apiVoid.webRtcManager = {
            close: () => {},
            completeSession: (sdp) => {
                receivedSdp = sdp;
                return undefined;
            },
        };
        apiVoid.onReceiveResponse = (m) => voidEvents.push(m.type);
        apiVoid.onConnectionStarted = () => voidStarted++;
        apiVoid.setupWebSocketToService();
        apiVoid.onReceiveMessage({
            data: JSON.stringify({
                setupComplete: { rtcSetupComplete: { answerSdp: "v=0\r\n" } },
            }),
        });
        assert.equal(receivedSdp, "v=0\r\n");
        assert.deepEqual(plain(voidEvents), ["SETUP COMPLETE"]);
        assert.equal(voidStarted, 1);
        assert.deepEqual(plain(apiVoid.errors), []);
        apiVoid.disconnect();

        // 5. Faulty thenable: .then read once (second read would throw) and double-reject handled once.
        const apiOnceThen = makeApi();
        let thenReads = 0;
        let onceStarted = 0;
        apiOnceThen.webRtcManager = {
            close: () => {},
            completeSession: () => ({
                get then() {
                    thenReads++;
                    if (thenReads > 1) throw new Error("read then twice");
                    return (onFulfilled) => {
                        if (onFulfilled) onFulfilled();
                    };
                },
            }),
        };
        apiOnceThen.onReceiveResponse = () => {};
        apiOnceThen.onConnectionStarted = () => onceStarted++;
        apiOnceThen.setupWebSocketToService();
        apiOnceThen.onReceiveMessage({
            data: JSON.stringify({
                setupComplete: { rtcSetupComplete: { answerSdp: "v=0\r\n" } },
            }),
        });
        assert.equal(thenReads, 1);
        assert.equal(onceStarted, 1);
        assert.deepEqual(plain(apiOnceThen.errors), []);
        apiOnceThen.disconnect();

        const apiDoubleReject = makeApi();
        let doubleStarted = 0;
        apiDoubleReject.webRtcManager = {
            close: () => {},
            completeSession: () => ({
                then(_onFulfilled, onRejected) {
                    onRejected(new Error("first rtc boom"));
                    onRejected(new Error("second rtc boom"));
                },
            }),
        };
        apiDoubleReject.onReceiveResponse = () => {};
        apiDoubleReject.onConnectionStarted = () => doubleStarted++;
        apiDoubleReject.setupWebSocketToService();
        apiDoubleReject.onReceiveMessage({
            data: JSON.stringify({
                setupComplete: { rtcSetupComplete: { answerSdp: "v=0\r\n" } },
            }),
        });
        assert.equal(apiDoubleReject.webSocket, null);
        assert.equal(doubleStarted, 0);
        assert.deepEqual(plain(apiDoubleReject.errors), [
            "WebRTC answer negotiation failed: first rtc boom",
        ]);

        // 6. Re-entrant disconnect() inside synchronous completeSession() stops callbacks without error.
        const apiReentrant = makeApi();
        let reentrantStarted = 0;
        const reentrantEvents = [];
        apiReentrant.webRtcManager = {
            close: () => {},
            completeSession: () => {
                apiReentrant.disconnect();
            },
        };
        apiReentrant.onReceiveResponse = (m) => reentrantEvents.push(m.type);
        apiReentrant.onConnectionStarted = () => reentrantStarted++;
        apiReentrant.setupWebSocketToService();
        apiReentrant.onReceiveMessage({
            data: JSON.stringify({
                setupComplete: { rtcSetupComplete: { answerSdp: "v=0\r\n" } },
                sessionResumptionUpdate: { newHandle: "dropped" },
            }),
        });
        assert.equal(apiReentrant.webSocket, null);
        assert.deepEqual(plain(reentrantEvents), []);
        assert.equal(reentrantStarted, 0);
        assert.deepEqual(plain(apiReentrant.errors), []);

        // 7. Async rejection still tears down & reports when current, and is ignored when stale.
        const apiAsyncErr = makeApi();
        apiAsyncErr.webRtcManager = {
            close: () => {},
            completeSession: async () => {
                throw new Error("async sdp boom");
            },
        };
        apiAsyncErr.onReceiveResponse = () => {};
        apiAsyncErr.onConnectionStarted = () => {};
        apiAsyncErr.setupWebSocketToService();
        apiAsyncErr.onReceiveMessage({
            data: JSON.stringify({
                setupComplete: { rtcSetupComplete: { answerSdp: "v=0\r\n" } },
            }),
        });
        await new Promise((r) => setImmediate(r));
        assert.equal(apiAsyncErr.webSocket, null);
        assert.deepEqual(plain(apiAsyncErr.errors), [
            "WebRTC answer negotiation failed: async sdp boom",
        ]);

        await new Promise((r) => setImmediate(r));
        assert.deepEqual(unhandled, []);
    } finally {
        process.removeListener("unhandledRejection", onUnhandled);
    }
});

test("parseAll trims and falls back past blank or non-string camelCase sessionId, newHandle, audioOffset, and timeLeft", () => {
    const events = GeminiLiveResponseMessage.parseAll({
        setupComplete: { sessionId: "   \t\n ", session_id: "  srv-123 \n" },
        voiceActivity: { type: "ACTIVITY_START", audioOffset: "  ", audio_offset: " 0.200s " },
        sessionResumptionUpdate: { newHandle: "   \t\n ", new_handle: "  h-fallback " },
        goAway: { timeLeft: "  \n ", time_left: " 10s " },
    });
    assert.deepEqual(types(events), ["SETUP COMPLETE", "VOICE_ACTIVITY", "RESUMPTION", "GO_AWAY"]);
    assert.equal(events[0].sessionId, "srv-123");
    assert.equal(events[1].audioOffset, "0.200s");
    assert.equal(events[2].data, "h-fallback");
    assert.equal(events[3].data, "10s");

    // Non-string camelCase values also fall back to trimmed snake_case strings.
    const nonStringFallback = GeminiLiveResponseMessage.parseAll({
        setupComplete: { sessionId: 42, session_id: " srv-num " },
        voiceActivity: { type: "ACTIVITY_END", audioOffset: 7, audio_offset: " 1.5s " },
        sessionResumptionUpdate: { newHandle: { bad: 1 }, new_handle: " h-num " },
        goAway: { timeLeft: 10, time_left: " 5s " },
    });
    assert.deepEqual(types(nonStringFallback), ["SETUP COMPLETE", "VOICE_ACTIVITY", "RESUMPTION", "GO_AWAY"]);
    assert.equal(nonStringFallback[0].sessionId, "srv-num");
    assert.equal(nonStringFallback[1].audioOffset, "1.5s");
    assert.equal(nonStringFallback[2].data, "h-num");
    assert.equal(nonStringFallback[3].data, "5s");

    // Blank values with no valid fallback normalize to empty string (and skip RESUMPTION).
    const blankOnly = GeminiLiveResponseMessage.parseAll({
        setupComplete: { sessionId: "  \t " },
        voiceActivity: { type: "ACTIVITY_START", audioOffset: "  " },
        sessionResumptionUpdate: { newHandle: "   ", new_handle: "\t\n " },
        goAway: { timeLeft: "   " },
    });
    assert.deepEqual(types(blankOnly), ["SETUP COMPLETE", "VOICE_ACTIVITY", "GO_AWAY"]);
    assert.equal(blankOnly[0].sessionId, "");
    assert.equal(blankOnly[1].audioOffset, "");
    assert.equal(blankOnly[2].data, "");
});

test("updateBandwidthUsage() and stopUpdateBandwidthUsage() guard partial documents and DOM errors", () => {
    // 1. Missing document, null document, or partial document lacking getElementById().
    for (const docCase of [
        { name: "missing document", globals: {} },
        { name: "null document", globals: { document: null } },
        { name: "empty document object", globals: { document: {} } },
        { name: "non-function getElementById", globals: { document: { getElementById: "not-a-fn" } } },
    ]) {
        let tick = null;
        let cleared = 0;
        const warnings = [];
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: FakeWebSocket,
            console: { log: () => {}, warn: (...args) => warnings.push(args.join(" ")), error: () => {} },
            setInterval: (fn) => {
                tick = fn;
                return 7;
            },
            clearInterval: () => cleared++,
            setTimeout: () => 1,
            clearTimeout: () => {},
            ...docCase.globals,
        });
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.bytesIn = 2048;
        api.bytesOut = 1024;
        assert.doesNotThrow(() => api.updateBandwidthUsage(), docCase.name);
        assert.equal(typeof tick, "function", docCase.name);
        assert.doesNotThrow(() => tick(), docCase.name);
        assert.equal(api.history.length, 1, docCase.name);
        assert.equal(api.bytesIn, 0, docCase.name);
        assert.equal(api.bytesOut, 0, docCase.name);
        assert.doesNotThrow(() => api.stopUpdateBandwidthUsage(), docCase.name);
        assert.equal(cleared, 1, docCase.name);
        assert.equal(api.history.length, 0, docCase.name);
        assert.deepEqual(warnings, [], `${docCase.name}: no spurious warnings`);
    }

    // 2. Throwing getElementById or textContent setter on #upload-speed still updates #download-speed and resets counters.
    for (const mode of ["getElementById throws", "textContent setter throws"]) {
        let tick = null;
        const warnings = [];
        const downloadEl = { textContent: "" };
        const uploadEl = {
            set textContent(_v) {
                throw new Error("setter boom");
            },
        };
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: FakeWebSocket,
            document: {
                getElementById: (id) => {
                    if (id === "upload-speed") {
                        if (mode === "getElementById throws") throw new Error("lookup boom");
                        return uploadEl;
                    }
                    return id === "download-speed" ? downloadEl : null;
                },
            },
            console: { log: () => {}, warn: (...args) => warnings.push(args.join(" ")), error: () => {} },
            setInterval: (fn) => {
                tick = fn;
                return 9;
            },
            clearInterval: () => {},
            setTimeout: () => 1,
            clearTimeout: () => {},
        });
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.bytesIn = 4096;
        api.bytesOut = 2048;
        api.updateBandwidthUsage();
        assert.doesNotThrow(() => tick(), mode);
        assert.equal(downloadEl.textContent, "2.00", `${mode}: download updated on tick`);
        assert.equal(api.bytesIn, 0, `${mode}: bytesIn reset`);
        assert.equal(api.bytesOut, 0, `${mode}: bytesOut reset`);
        assert.ok(warnings.length >= 1, `${mode}: warning logged on tick`);

        assert.doesNotThrow(() => api.stopUpdateBandwidthUsage(), mode);
        assert.equal(downloadEl.textContent, "0.00", `${mode}: download reset on stop`);
    }
});

test("fetchJson() rejects values whose JSON.stringify() returns undefined with serializationError before fetch()", async () => {
    let fetchCalls = 0;
    const timers = [];
    const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
        WebSocket: FakeWebSocket,
        AbortController,
        document: { getElementById: () => null },
        fetch: async () => {
            fetchCalls++;
            return {
                ok: true,
                status: 200,
                headers: { get: () => "application/json" },
                json: async () => ({}),
            };
        },
        setTimeout: (fn, ms) => {
            const id = timers.length + 1;
            timers.push({ id, fn, ms });
            return id;
        },
        clearTimeout: () => {},
    });
    const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");

    const cases = [
        { name: "undefined", value: undefined },
        { name: "Symbol", value: Symbol("non-json") },
        { name: "function", value: () => {} },
        {
            name: "toJSON returning undefined",
            value: {
                toJSON() {
                    return undefined;
                },
            },
        },
    ];
    for (const c of cases) {
        await assert.rejects(
            () => api.fetchJson("/api/control", c.value),
            (err) => {
                assert.equal(err.serializationError, true, `${c.name}: fetchJson tagged`);
                assert.match(err.message, /not JSON-serializable/i, `${c.name}: message`);
                return true;
            }
        );
        await assert.rejects(
            () => api.postWithRetry("/api/control", c.value, { attempts: 3 }),
            (err) => {
                assert.equal(err.serializationError, true, `${c.name}: postWithRetry tagged`);
                assert.equal(err.timeouts, 0, `${c.name}: no timeouts`);
                return true;
            }
        );
    }
    assert.equal(fetchCalls, 0, "fetch must not be called for undefined JSON.stringify output");

    // If toJSON() aborts the caller's signal and returns undefined, postWithRetry() must report
    // cancelled with abortedInFlight: false because fetch() was never started.
    const controller = new AbortController();
    await assert.rejects(
        () =>
            api.postWithRetry(
                "/api/control",
                {
                    toJSON() {
                        controller.abort();
                        return undefined;
                    },
                },
                { attempts: 3, signal: controller.signal }
            ),
        (err) => {
            assert.equal(err.cancelled, true);
            assert.equal(err.abortedInFlight, false);
            return true;
        }
    );
    assert.equal(fetchCalls, 0);
});

test("describeClose() and webSocket.onclose trim blank reasons and guard throwing getters", () => {
    const clearedTimeoutIds = [];
    const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
        WebSocket: FakeWebSocket,
        document: { getElementById: () => null },
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: () => 42,
        clearTimeout: (id) => {
            clearedTimeoutIds.push(id);
        },
    });
    const { GeminiLiveAPI } = ctx;

    // Blank reasons fall back to default messages; surrounding whitespace is trimmed.
    assert.equal(GeminiLiveAPI.describeClose({ code: 1000, reason: "   " }), "The session was closed by the server.");
    assert.equal(GeminiLiveAPI.describeClose({ code: 1000, reason: "  Bye \n" }), "Connection closed (code 1000): Bye");
    assert.equal(
        GeminiLiveAPI.describeClose({ code: 1009, reason: "  \n\t " }),
        "Connection closed (code 1009): a message was larger than the server accepts (64 MB)."
    );
    assert.equal(
        GeminiLiveAPI.describeClose({ code: 1009, reason: "  Too big  " }),
        "Connection closed (code 1009): Too big"
    );
    assert.equal(GeminiLiveAPI.describeClose({ code: 1008, reason: "   " }), "Connection closed (code 1008).");
    assert.equal(
        GeminiLiveAPI.describeClose({ code: 1008, reason: "  Quota exceeded  " }),
        "Connection closed (code 1008): Quota exceeded"
    );
    assert.equal(GeminiLiveAPI.describeClose({ code: NaN, reason: "   " }), "The session was closed by the server.");
    assert.equal(
        GeminiLiveAPI.describeClose({ code: undefined, reason: "  Shutdown  " }),
        "The session was closed by the server: Shutdown"
    );

    // Throwing getters never escape describeClose().
    assert.equal(
        GeminiLiveAPI.describeClose({
            get code() {
                throw new Error("code boom");
            },
            reason: "  bye  ",
        }),
        "The session was closed by the server: bye"
    );
    assert.equal(
        GeminiLiveAPI.describeClose({
            code: 1008,
            get reason() {
                throw new Error("reason boom");
            },
        }),
        "Connection closed (code 1008)."
    );
    assert.equal(
        GeminiLiveAPI.describeClose({
            get code() {
                throw new Error("code boom");
            },
            get reason() {
                throw new Error("reason boom");
            },
        }),
        "The session was closed by the server."
    );

    // webSocket.onclose completes full teardown when close-event getters throw.
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    const errors = [];
    const abandoned = [];
    const rtcCloses = [];
    api.onErrorMessage = (msg) => errors.push(msg);
    api.abandonSession = (id) => abandoned.push(id);
    api.webRtcManager = { close: (opts) => rtcCloses.push(opts) };
    api.sessionId = "s-throw-close";
    api.setupWebSocketToService();
    const ws1 = api.webSocket;
    clearedTimeoutIds.length = 0;

    assert.doesNotThrow(() =>
        ws1.onclose({
            get code() {
                throw new Error("onclose code boom");
            },
            get reason() {
                throw new Error("onclose reason boom");
            },
        })
    );
    assert.equal(api.webSocket, null);
    assert.equal(api.setupTimer, null);
    assert.equal(clearedTimeoutIds.includes(42), true);
    assert.deepEqual(abandoned, ["s-throw-close"]);
    assert.equal(rtcCloses.length, 1);
    assert.deepEqual(errors, ["The session was closed by the server."]);

    // webSocket.onclose still auto-resumes on 1001 when reason getter throws.
    let reconnects = 0;
    api.onReconnectNeeded = () => reconnects++;
    api.setResumption(true);
    api.latestResumptionHandle = "resume-handle";
    api.sessionId = "s-1001-throw-reason";
    api.setupWebSocketToService();
    const ws2 = api.webSocket;
    ws2.onopen();
    api.isSetupComplete = true;
    assert.doesNotThrow(() =>
        ws2.onclose({
            code: 1001,
            get reason() {
                throw new Error("1001 reason boom");
            },
        })
    );
    assert.equal(reconnects, 1);
    assert.equal(errors.length, 1);

    // webSocket.onclose reads code/reason once and surfaces the 64 MB message for blank 1009 reasons.
    let codeReads = 0;
    let reasonReads = 0;
    api.sessionId = "s-1009-blank";
    api.setupWebSocketToService();
    const ws3 = api.webSocket;
    ws3.onopen();
    ws3.onclose({
        get code() {
            codeReads++;
            return 1009;
        },
        get reason() {
            reasonReads++;
            return "  \n ";
        },
    });
    assert.equal(codeReads, 1);
    assert.equal(reasonReads, 1);
    assert.equal(
        errors[1],
        "Connection closed (code 1009): a message was larger than the server accepts (64 MB)."
    );
});

test("calculateByteSize() guards throwing and invalid byteLength getters on ArrayBuffer/views", () => {
    class BinaryWebSocket {
        constructor() {
            this.sent = [];
        }
        send(data) {
            this.sent.push(data);
        }
        close() {}
    }
    const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI", "ArrayBuffer", "Uint8Array"], {
        WebSocket: BinaryWebSocket,
        document: { getElementById: () => null },
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: () => 1,
        clearTimeout: () => {},
    });
    const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");

    class SameRealmThrowingAB extends ctx.ArrayBuffer {
        get byteLength() {
            throw new Error("same-realm ab boom");
        }
    }
    class CrossRealmThrowingAB extends ArrayBuffer {
        get byteLength() {
            throw new Error("cross-realm ab boom");
        }
    }
    class SameRealmThrowingView extends ctx.Uint8Array {
        get byteLength() {
            throw new Error("same-realm view boom");
        }
    }
    class CrossRealmThrowingView extends Uint8Array {
        get byteLength() {
            throw new Error("cross-realm view boom");
        }
    }

    assert.equal(api.calculateByteSize(new SameRealmThrowingAB(8)), 0);
    assert.equal(api.calculateByteSize(new CrossRealmThrowingAB(8)), 0);
    assert.equal(api.calculateByteSize(new SameRealmThrowingView(8)), 0);
    assert.equal(api.calculateByteSize(new CrossRealmThrowingView(8)), 0);

    for (const badLength of [NaN, -5, Infinity, -Infinity, "10", null, undefined]) {
        class WeirdAB extends ctx.ArrayBuffer {
            get byteLength() {
                return badLength;
            }
        }
        class WeirdView extends ctx.Uint8Array {
            get byteLength() {
                return badLength;
            }
        }
        assert.equal(api.calculateByteSize(new WeirdAB(4)), 0, `WeirdAB(${String(badLength)})`);
        assert.equal(api.calculateByteSize(new WeirdView(4)), 0, `WeirdView(${String(badLength)})`);
    }

    const throwingProtoProxy = new Proxy(
        {},
        {
            getPrototypeOf() {
                throw new Error("proto boom");
            },
        }
    );
    assert.equal(api.calculateByteSize(throwingProtoProxy), 0);

    // Valid buffers/views keep exact byte lengths.
    assert.equal(api.calculateByteSize(new ctx.ArrayBuffer(11)), 11);
    assert.equal(api.calculateByteSize(new ArrayBuffer(13)), 13);
    assert.equal(api.calculateByteSize(new ctx.Uint8Array(15)), 15);
    assert.equal(api.calculateByteSize(new Uint8Array(17)), 17);

    // Inbound and outbound WebSocket paths survive throwing byteLength getters without poisoning counters.
    api.sessionId = "s-bad-bytes";
    api.setupWebSocketToService();
    const ws = api.webSocket;
    api.bytesIn = 0;
    api.bytesOut = 0;
    assert.doesNotThrow(() => api.onReceiveMessage({ data: new SameRealmThrowingView(6) }));
    assert.doesNotThrow(() => ws.send(new SameRealmThrowingAB(6)));
    assert.equal(api.bytesIn, 0);
    assert.equal(api.bytesOut, 0);
    api.disconnect();
});

test("randomId() falls back safely when crypto or getRandomValues is missing", () => {
    const fs = require("node:fs");
    const path = require("node:path");
    const vm = require("node:vm");
    const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

    // Minimal realm where `crypto` is not even declared on globalThis.
    const source = fs.readFileSync(path.join(__dirname, "..", "gemini-live-api.js"), "utf8");
    const minimalCtx = vm.createContext({
        console: { log() {}, warn() {}, error() {}, debug() {} },
        performance: globalThis.performance,
        URL,
        Blob,
        AbortController,
    });
    vm.runInContext(`${source}\n;globalThis.GeminiLiveAPI = GeminiLiveAPI; globalThis.randomId = randomId;`, minimalCtx);
    const minimalApi = new minimalCtx.GeminiLiveAPI("ws://host/ws", "/api/control", "/api/post_endpoint");
    assert.match(minimalApi.sessionId, uuidV4);

    for (const cryptoValue of [undefined, null, 123, {}, { randomUUID: null, getRandomValues: null }]) {
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI", "randomId"], { crypto: cryptoValue });
        const api = new ctx.GeminiLiveAPI("ws://host/ws", "/api/control", "/api/post_endpoint");
        assert.match(api.sessionId, uuidV4);
        const ids = new Set(Array.from({ length: 50 }, () => ctx.randomId()));
        assert.equal(ids.size, 50);
        for (const id of ids) assert.match(id, uuidV4);
    }

    // getRandomValues() mutating in place while returning undefined still works.
    const mutatingOnly = loadScript("gemini-live-api.js", ["randomId"], {
        crypto: {
            getRandomValues: (arr) => {
                globalThis.crypto.getRandomValues(arr);
                return undefined;
            },
        },
    });
    assert.match(mutatingOnly.randomId(), uuidV4);
});

test("sendPostRequest(), fetchJson(), and postWithRetry() guard non-AbortSignal and hostile signals", async () => {
    // 1. Plain object without addEventListener/removeEventListener succeeds without
    //    being misclassified as a transient network error or leaking timers.
    {
        const { api, posts, timers } = apiWithFetch(() => ({
            type: "application/json",
            text: '{"ok": true}',
        }));
        const direct = await api.sendPostRequest(
            "/api/control",
            { command: "connect" },
            { signal: { aborted: false }, timeoutMs: 15000 }
        );
        assert.deepEqual(plain(direct), { ok: true });
        assert.equal(posts.length, 1);
        assert.equal(timers.length, 1);
        assert.equal(timers[0].cleared, true);

        const retried = await api.postWithRetry(
            "/api/control",
            { command: "connect" },
            { attempts: 3, signal: { aborted: false } }
        );
        assert.deepEqual(plain(retried), { ok: true });
        assert.equal(posts.length, 2);
        assert.equal(timers.length, 2);
        assert.equal(timers[1].cleared, true);

        // Primitive signals with timeoutMs > 0 are also tolerated cleanly.
        const primitive = await api.postWithRetry("/api/control", { command: "connect" }, { attempts: 2, signal: 42 });
        assert.deepEqual(plain(primitive), { ok: true });
        assert.equal(posts.length, 3);
        assert.equal(timers[2].cleared, true);
    }

    // 2. Retry backoff with a non-AbortSignal object (and with throwing addEventListener /
    //    missing or throwing removeEventListener) completes without leaking backoff timers.
    for (const signal of [
        { aborted: false },
        {
            aborted: false,
            addEventListener() {
                throw new Error("add boom");
            },
        },
        {
            aborted: false,
            addEventListener() {},
        },
        {
            aborted: false,
            addEventListener() {},
            removeEventListener() {
                throw new Error("remove boom");
            },
        },
    ]) {
        let calls = 0;
        const { api, timers } = apiWithFetch(() => {
            calls++;
            return calls === 1 ? "network" : { type: "application/json", text: '{"ok": true}' };
        });
        const pending = api.postWithRetry("/api/control", { command: "connect" }, { attempts: 2, signal });
        await fireNextTimer(timers); // backoff timer after attempt 1's network failure
        const result = await pending;
        assert.deepEqual(plain(result), { ok: true });
        assert.equal(calls, 2);
        // Every scheduled timer was either cleared or fired; none leaked.
        assert.ok(timers.every((t) => t.cleared || t.fired));
    }

    // 3. Pre-aborted plain object (without removeEventListener) forwards reason in
    //    sendPostRequest() without arming a timeout timer, and cancels cleanly in
    //    postWithRetry() without throwing in finally.
    {
        const { api, posts, timers } = apiWithFetch(() => "hang");
        await assert.rejects(
            () =>
                api.sendPostRequest(
                    "/api/control",
                    { command: "connect" },
                    { signal: { aborted: true, reason: "manual-stop" }, timeoutMs: 15000 }
                ),
            (reason) => reason === "manual-stop"
        );
        assert.equal(timers.length, 0);

        await assert.rejects(
            () =>
                api.postWithRetry(
                    "/api/control",
                    { command: "connect" },
                    { attempts: 3, signal: { aborted: true } }
                ),
            { cancelled: true }
        );
        assert.equal(posts.length, 1); // Only sendPostRequest above hit fetch.
    }

    // 4. Signal whose addEventListener fires abort synchronously during backoff
    //    clears the backoff timer and detaches the listener immediately.
    {
        let calls = 0;
        let removed = 0;
        const syncAbortSignal = {
            aborted: false,
            addEventListener(_event, fn) {
                if (calls === 1) {
                    this.aborted = true;
                    fn();
                }
            },
            removeEventListener() {
                removed++;
            },
        };
        const { api, timers } = apiWithFetch(() => {
            calls++;
            return "network";
        });
        await assert.rejects(
            () => api.postWithRetry("/api/control", { command: "connect" }, { attempts: 3, signal: syncAbortSignal }),
            { cancelled: true }
        );
        assert.equal(calls, 1);
        assert.ok(removed >= 1);
        assert.ok(timers.every((t) => t.cleared));
    }

    // 5. Throwing aborted/reason getters don't crash sendPostRequest(), fetchJson(), or postWithRetry().
    {
        const hostileSignal = {
            get aborted() {
                throw new Error("aborted getter boom");
            },
            get reason() {
                throw new Error("reason getter boom");
            },
            addEventListener() {},
            removeEventListener() {},
        };
        const { api, timers } = apiWithFetch(() => ({ type: "text/html", text: "<html>not json</html>" }));
        await assert.rejects(
            () => api.sendPostRequest("/api/control", { command: "connect" }, { signal: hostileSignal, timeoutMs: 15000 }),
            /the server's reply wasn't JSON/
        );
        assert.equal(timers.length, 1);
        assert.equal(timers[0].cleared, true);

        await assert.rejects(
            () => api.fetchJson("/api/control", { command: "connect" }, hostileSignal),
            /the server's reply wasn't JSON/
        );
    }
});

test("setupFuncDeclarationToService() guards hostile signal.aborted getters and sendPostRequest() clears timeout on caller abort", async () => {
    // 1. setupFuncDeclarationToService() uses isSignalAborted() rather than signal?.aborted.
    {
        const errors = [];
        const timers = [];
        const { GeminiLiveAPI: API } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: FakeWebSocket,
            fetch: async () => {
                throw new Error("network down");
            },
            setTimeout: (fn, ms) => {
                timers.push({ fn, ms, cleared: false });
                return timers.length;
            },
            clearTimeout: (id) => {
                if (timers[id - 1]) timers[id - 1].cleared = true;
            },
            console: {
                log() {},
                warn() {},
                error: (...args) => errors.push(args.map(String).join(" ")),
            },
        });
        const api = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.setFunctionCall([{ name: "fn" }]);
        const badSignal = {
            get aborted() {
                throw new Error("aborted getter boom");
            },
        };
        await assert.rejects(
            () => api.setupFuncDeclarationToService("sid-hostile", badSignal),
            { message: "Could not set up function declarations: network down" }
        );
        assert.ok(errors.some((line) => line.includes("Error in setupFuncDeclarationToService:")));
    }

    // 2. Caller abort clears the timeout timer immediately so a slow-aborting fetch()
    //    cannot be misclassified as a timeout even if the timer would otherwise have elapsed.
    {
        const timers = [];
        let rejectFetch;
        const { GeminiLiveAPI: API } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: FakeWebSocket,
            fetch: () =>
                new Promise((_, reject) => {
                    rejectFetch = reject;
                }),
            setTimeout: (fn, ms) => {
                timers.push({ fn, ms, cleared: false, fired: false });
                return timers.length;
            },
            clearTimeout: (id) => {
                if (timers[id - 1]) timers[id - 1].cleared = true;
            },
        });
        const api = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
        const ac = new AbortController();
        const pending = api.sendPostRequest("/api/control", { a: 1 }, { signal: ac.signal, timeoutMs: 15000 });
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(timers.length, 1);
        assert.equal(timers[0].cleared, false);

        // Caller aborts before fetch() settles: timer must be cleared immediately.
        ac.abort(new Error("caller aborted"));
        assert.equal(timers[0].cleared, true);

        // Even if a stalled timer callback were somehow invoked later, caller abort wins.
        timers[0].fn();
        const abortErr = new Error("fetch rejected after abort");
        rejectFetch(abortErr);
        await assert.rejects(
            () => pending,
            (err) => err === abortErr && err.timeout !== true
        );

        // A pre-aborted signal with a slow-aborting fetch() arms no timeout timer at all.
        let rejectPreAborted;
        const preAbortedApi = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
        preAbortedApi.fetchJson = () =>
            new Promise((_, reject) => {
                rejectPreAborted = reject;
            });
        const prePending = preAbortedApi.sendPostRequest(
            "/api/control",
            { a: 1 },
            { signal: AbortSignal.abort("already-stopped"), timeoutMs: 15000 }
        );
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(timers.length, 1);
        const preErr = new Error("pre-aborted fetch settled");
        rejectPreAborted(preErr);
        await assert.rejects(
            () => prePending,
            (err) => err === preErr && err.timeout !== true
        );
    }
});

test("throwing webRtcManager.close() is isolated across teardown, resume, fallback, and close, and onReceiveMessage() guards throwing messageEvent.data", async () => {
    const errors = [];
    const warns = [];
    const timers = [];
    const intervals = [];
    class ClosingWebSocket extends FakeWebSocket {
        constructor(url) {
            super(url);
            this.closedWith = null;
        }
        close(code) {
            this.closedWith = code;
            this.readyState = ClosingWebSocket.CLOSED;
            this.onclose?.({ code, reason: "" });
        }
    }
    const { GeminiLiveAPI: API } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
        WebSocket: ClosingWebSocket,
        console: {
            log() {},
            warn: (...args) => warns.push(args.map(String).join(" ")),
            error: (...args) => errors.push(args.map(String).join(" ")),
        },
        setTimeout: (fn, ms) => {
            timers.push({ fn, ms, cleared: false });
            return timers.length;
        },
        clearTimeout: (id) => {
            if (timers[id - 1]) timers[id - 1].cleared = true;
        },
        setInterval: (fn) => {
            intervals.push({ fn, cleared: false });
            return intervals.length;
        },
        clearInterval: (id) => {
            if (intervals[id - 1]) intervals[id - 1].cleared = true;
        },
    });

    const throwingRtc = {
        close() {
            throw new Error("webrtc close boom");
        },
    };

    // 1. _teardownSession() / disconnect() still detaches and closes WebSocket and clears isSetupComplete.
    {
        const api = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.setTransportMode("webrtc");
        api.sessionId = "sid-teardown";
        api.setupWebSocketToService();
        const ws = api.webSocket;
        api.isSetupComplete = true;
        api.webRtcManager = throwingRtc;

        assert.doesNotThrow(() => api.disconnect());
        assert.equal(api.webSocket, null);
        assert.equal(api.isSetupComplete, false);
        assert.equal(ws.closedWith, 1000);
        assert.equal(ws.readyState, ClosingWebSocket.CLOSED);
    }

    // 2. resume() still closes oldWebSocket and proceeds to prepare() when webRtcManager.close() throws.
    {
        const api = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.setTransportMode("webrtc");
        api.sessionId = "sid-old";
        api.setupWebSocketToService();
        const oldWs = api.webSocket;
        api.isSetupComplete = true;
        api.webRtcManager = throwingRtc;
        let prepared = 0;
        api.prepare = async () => {
            prepared++;
            return false; // Stop before opening a replacement socket.
        };

        await api.resume("handle-1");
        assert.equal(oldWs.closedWith, 1000);
        assert.equal(prepared, 1);
    }

    // 3. fallBackToWebSocketMedia() still completes fallback callback when webRtcManager.close() throws.
    {
        const api = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.setTransportMode("webrtc");
        api.webRtcManager = throwingRtc;
        let fallbackCalled = 0;
        api.onTransportFallback = () => fallbackCalled++;
        assert.doesNotThrow(() => api.fallBackToWebSocketMedia());
        assert.equal(api.transportMode, "websocket");
        assert.equal(fallbackCalled, 1);
        api.stopUpdateBandwidthUsage();
    }

    // 4. webSocket.onclose still reports close errors (and 1001 reconnect failures) when webRtcManager.close() throws.
    {
        const api = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.setTransportMode("webrtc");
        api.webRtcManager = throwingRtc;
        const reported = [];
        api.onErrorMessage = (msg) => reported.push(msg);
        api.setupWebSocketToService();
        api.webSocket.onclose({ code: 1006, reason: "" });
        assert.deepEqual(reported, ["Lost the connection to the server."]);

        // 1001 resumable close whose onReconnectNeeded throws also runs the catch's close and reports error.
        api.setResumption(true, "");
        api.latestResumptionHandle = "h-1001";
        api.setupWebSocketToService();
        api.isSetupComplete = true;
        api.onReconnectNeeded = () => {
            throw new Error("reconnect failed");
        };
        api.webSocket.onclose({ code: 1001, reason: "restart" });
        assert.equal(reported.at(-1), "Could not resume the session: reconnect failed");
    }

    // 5. Non-function or throwing webRtcManager.close getter is ignored safely.
    {
        const api = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.webRtcManager = {
            get close() {
                throw new Error("close getter boom");
            },
        };
        assert.doesNotThrow(() => api.disconnect());
        api.webRtcManager = { close: "not-a-function" };
        assert.doesNotThrow(() => api.disconnect());
    }

    // 6. onReceiveMessage() catches a throwing messageEvent.data getter without mutating bytesIn.
    {
        const api = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
        const badEvent = {
            get data() {
                throw new Error("event.data boom");
            },
        };
        assert.doesNotThrow(() => api.onReceiveMessage(badEvent));
        assert.equal(api.bytesIn, 0);
        assert.ok(warns.some((line) => line.includes("Received unreadable WebSocket message event")));
        assert.ok(errors.some((line) => line.includes("Error closing WebRTC manager:")));
    }
});

test("sendInitialSetupMessages() routes Common BAG by endPoint and setLocation() preserves direct endPoint", async () => {
    const { api, posts } = apiWithFetch(() => ({
        status: 200,
        type: "application/json",
        text: JSON.stringify({ project_id: "p", idle_timeout_s: 0 }),
    }));
    api.webSocket = new FakeWebSocket();
    api.transportMode = "websocket";
    api.projectId = "p";
    api.location = "us-central1";
    api.responseModalities = ["AUDIO"];

    // 1. Direct endPoint set to a Common BAG environment routes as Common BAG even when environment is "prod".
    for (const rawEndPoint of [
        "  AUTOPUSH-COMMON  ",
        "staging-common",
        "autopush-vertex-bidi",
        "AUTOPUSH-VERTEX-US-BIDI",
    ]) {
        api.environment = "prod";
        api.endPoint = rawEndPoint;
        api.setModel("live_avatar_v2_rev25_rc2");
        await api.sendInitialSetupMessages();
        const setup = api.webSocket.sent.at(-1).setup;
        assert.equal(api.resolvedModel, "live_avatar_v2_rev25_rc2", rawEndPoint);
        assert.equal(setup.model, "models/live_avatar_v2_rev25_rc2", rawEndPoint);
    }

    // 2. Unset endPoint still falls back to this.environment for Common BAG routing.
    api.environment = "  AUTOPUSH-COMMON  ";
    api.endPoint = null;
    api.setModel("live_avatar_v2_rev25_rc2");
    await api.sendInitialSetupMessages();
    assert.equal(api.webSocket.sent.at(-1).setup.model, "models/live_avatar_v2_rev25_rc2");

    // 3. initBackendService() also downgrades direct Common BAG endPoints for gemini-3.5-live-early-exp.
    api.environment = "prod";
    api.endPoint = "  STAGING-COMMON  ";
    api.setModel("gemini-3.5-live-early-exp");
    await api.initBackendService("s-early-exp");
    assert.equal(api.endPoint, "staging-aiplatform.sandbox.googleapis.com");
    assert.equal(posts.at(-1).endpoint, "staging-aiplatform.sandbox.googleapis.com");

    // 4. setLocation() updates location without overwriting a directly assigned endPoint.
    api.environment = "prod";
    api.endPoint = "autopush-common";
    api.setLocation("  EU  ");
    assert.equal(api.location, "eu");
    assert.equal(api.endPoint, "autopush-common");

    api.endPoint = "custom.example.com";
    api.setLocation("us-central1");
    assert.equal(api.location, "us-central1");
    assert.equal(api.endPoint, "custom.example.com");
});

test("sendPostRequest() without a timeout still bridges non-AbortSignal, hostile, and aborting signals", async () => {
    const passedSignals = [];
    const reqTimers = [];
    let hangFetch = false;
    const { GeminiLiveAPI: StrictAPI } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
        AbortController,
        AbortSignal,
        setTimeout: (fn, ms) => {
            const entry = { fn, ms, cleared: false };
            reqTimers.push(entry);
            return entry;
        },
        clearTimeout: (entry) => {
            if (entry) entry.cleared = true;
        },
        fetch: (_url, init) => {
            passedSignals.push(init.signal);
            if (init.signal !== undefined && !(init.signal instanceof AbortSignal)) {
                return Promise.reject(
                    new TypeError("Failed to execute 'fetch': member signal is not of type AbortSignal.")
                );
            }
            if (init.signal?.aborted) {
                return Promise.reject(init.signal.reason ?? new Error("Aborted"));
            }
            if (hangFetch) {
                return new Promise((_resolve, reject) => {
                    init.signal.addEventListener("abort", () => reject(init.signal.reason ?? new Error("Aborted")), {
                        once: true,
                    });
                });
            }
            return Promise.resolve({
                ok: true,
                status: 200,
                statusText: "OK",
                headers: { get: () => "application/json" },
                json: async () => ({ ok: true }),
            });
        },
    });
    const api = new StrictAPI("ws://x/ws", "/api/control", "/api/post_endpoint");

    // 1. Omitted/null signal takes the fast path with signal === undefined and arms no timer.
    assert.deepEqual(plain(await api.sendPostRequest("/api/control", { a: 1 })), { ok: true });
    assert.equal(passedSignals.at(-1), undefined);
    assert.deepEqual(plain(await api.sendPostRequest("/api/control", { a: 2 }, { signal: null, timeoutMs: 0 })), {
        ok: true,
    });
    assert.equal(passedSignals.at(-1), undefined);

    // 2. Non-AbortSignal, primitive, and hostile signals are bridged to a real AbortSignal with no timer.
    const hostileSignal = {
        get aborted() {
            throw new Error("aborted boom");
        },
        get reason() {
            throw new Error("reason boom");
        },
        addEventListener() {
            throw new Error("add boom");
        },
        removeEventListener() {
            throw new Error("remove boom");
        },
    };
    const hostileOptions = {
        get signal() {
            throw new Error("options.signal boom");
        },
        get timeoutMs() {
            throw new Error("options.timeoutMs boom");
        },
    };
    for (const options of [
        { signal: {} },
        { signal: { aborted: false }, timeoutMs: 0 },
        { signal: 42, timeoutMs: -5 },
        { signal: hostileSignal, timeoutMs: NaN },
        hostileOptions,
    ]) {
        const res = await api.sendPostRequest("/api/control", { a: 3 }, options);
        assert.deepEqual(plain(res), { ok: true });
    }
    assert.ok(passedSignals[2] instanceof AbortSignal);
    assert.ok(passedSignals[3] instanceof AbortSignal);
    assert.ok(passedSignals[4] instanceof AbortSignal);
    assert.ok(passedSignals[5] instanceof AbortSignal);
    assert.equal(passedSignals[6], undefined);
    assert.equal(reqTimers.length, 0);

    // 3. Pre-aborted non-AbortSignal forwards its abort reason with no timer.
    await assert.rejects(
        () => api.sendPostRequest("/api/control", { a: 4 }, { signal: { aborted: true, reason: "manual-stop" } }),
        (reason) => reason === "manual-stop"
    );
    assert.equal(reqTimers.length, 0);

    // 4. Mid-flight abort on a custom AbortSignal-like target aborts fetch and cleans up listeners.
    hangFetch = true;
    let added = 0;
    let removed = 0;
    let abortHandler = null;
    const customSignal = {
        aborted: false,
        reason: undefined,
        addEventListener(type, fn) {
            if (type === "abort") {
                added++;
                abortHandler = fn;
            }
        },
        removeEventListener(type, fn) {
            if (type === "abort" && fn === abortHandler) {
                removed++;
                abortHandler = null;
            }
        },
    };
    const pending = api.sendPostRequest("/api/control", { a: 5 }, { signal: customSignal, timeoutMs: 0 });
    assert.equal(added, 1);
    assert.equal(reqTimers.length, 0);
    customSignal.aborted = true;
    customSignal.reason = "caller-cancelled";
    abortHandler();
    await assert.rejects(pending, (reason) => reason === "caller-cancelled");
    assert.equal(removed, 1);
});

test("setTranscript(), setVad(), and setProactiveVideo() coerce flag arguments to booleans", async () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    api.webSocket = new FakeWebSocket();
    api.transportMode = "websocket";
    api.projectId = "p";
    api.location = "us-central1";
    api.model = "gemini-3.8-live";
    api.responseModalities = ["AUDIO"];

    const samples = [
        false,
        true,
        0,
        1,
        "",
        "false",
        "0",
        null,
        undefined,
        {},
        Symbol("flag"),
    ];
    for (const value of samples) {
        const expected = Boolean(value);
        api.setTranscript(value, value);
        assert.strictEqual(api.enableInputTranscript, expected);
        assert.strictEqual(api.enableOutputTranscript, expected);

        api.setVad(value, value, "low", "high");
        assert.strictEqual(api.disableInterruption, expected);
        assert.strictEqual(api.disableDetection, expected);

        api.setProactiveVideo(value);
        assert.strictEqual(api.enableProactiveVideo, expected);
    }

    // Falsy values turn off transcription, VAD disable flags, and proactivity in setup messages.
    api.setTranscript(0, "");
    api.setVad(0, null, "", "");
    api.setProactiveVideo(undefined);
    await api.sendInitialSetupMessages();
    let setup = api.webSocket.sent.at(-1).setup;
    assert.equal(setup.input_audio_transcription, undefined);
    assert.equal(setup.output_audio_transcription, undefined);
    assert.equal(setup.realtime_input_config, undefined);
    assert.equal(setup.proactivity, undefined);

    // Truthy non-boolean values emit clean boolean/object setup fields.
    api.setTranscript(1, "yes");
    api.setVad(1, "yes", "low", "high");
    api.setProactiveVideo(1);
    await api.sendInitialSetupMessages();
    setup = api.webSocket.sent.at(-1).setup;
    assert.deepEqual(plain(setup.input_audio_transcription), {});
    assert.deepEqual(plain(setup.output_audio_transcription), {});
    assert.equal(setup.realtime_input_config.automatic_activity_detection.disabled, true);
    assert.equal(setup.realtime_input_config.activity_handling, "NO_INTERRUPTION");
    assert.deepEqual(plain(setup.proactivity), { proactive_video: true });
});

test("calculateByteSize() measures cross-realm Blob and File instances and guards throwing getters", () => {
    const vm = require("node:vm");
    const otherRealm = vm.createContext({});
    const foreignBlob = vm.runInContext(
        `class ForeignBlob { get size() { return 42; } get [Symbol.toStringTag]() { return "Blob"; } } new ForeignBlob();`,
        otherRealm
    );
    const foreignFile = vm.runInContext(
        `class ForeignFile { get size() { return 128; } get [Symbol.toStringTag]() { return "File"; } } new ForeignFile();`,
        otherRealm
    );
    const badSizeBlob = vm.runInContext(
        `class BadSizeBlob { get size() { throw new Error("size boom"); } get [Symbol.toStringTag]() { return "Blob"; } } new BadSizeBlob();`,
        otherRealm
    );
    const negSizeBlob = vm.runInContext(
        `class NegBlob { get size() { return -5; } get [Symbol.toStringTag]() { return "Blob"; } } new NegBlob();`,
        otherRealm
    );
    const nanSizeBlob = vm.runInContext(
        `class NanBlob { get size() { return NaN; } get [Symbol.toStringTag]() { return "Blob"; } } new NanBlob();`,
        otherRealm
    );

    // 1. Realm with real Blob global measures same-realm and cross-realm Blob/File instances.
    {
        const { GeminiLiveAPI: API } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            Blob,
            TextEncoder,
        });
        const api = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
        assert.equal(api.calculateByteSize(new Blob(["hello"])), 5);
        assert.equal(api.calculateByteSize(foreignBlob), 42);
        assert.equal(api.calculateByteSize(foreignFile), 128);
        assert.equal(api.calculateByteSize(badSizeBlob), 0);
        assert.equal(api.calculateByteSize(negSizeBlob), 0);
        assert.equal(api.calculateByteSize(nanSizeBlob), 0);
    }

    // 2. Realm with broken (arrow-function) or missing Blob global still measures cross-realm Blob/File safely.
    for (const blobGlobal of [undefined, () => {}]) {
        const { GeminiLiveAPI: API } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            Blob: blobGlobal,
            TextEncoder,
        });
        const api = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
        assert.equal(api.calculateByteSize(foreignBlob), 42);
        assert.equal(api.calculateByteSize(foreignFile), 128);
        assert.equal(api.calculateByteSize(badSizeBlob), 0);
    }
});

test("GeminiLiveResponseMessage.parseAll() tolerates throwing property and array-index getters", () => {
    // 1. Proxy whose get trap throws on every access returns [] without throwing.
    const hostileProxy = new Proxy(
        {},
        {
            get() {
                throw new Error("proxy boom");
            },
        }
    );
    assert.deepEqual(plain(GeminiLiveResponseMessage.parseAll(hostileProxy)), []);

    // 2. Throwing camelCase getters fall back to snake_case fields and preserve remaining events.
    const throwingCalls = [
        {
            get name() {
                throw new Error("call name boom");
            },
        },
        { name: "good_fn", id: "c1" },
    ];
    Object.defineProperty(throwingCalls, 2, {
        enumerable: true,
        get() {
            throw new Error("call index boom");
        },
    });
    const throwingParts = [
        {
            get text() {
                throw new Error("text boom");
            },
            inlineData: {
                data: "AAAA",
                get mimeType() {
                    throw new Error("mimeType boom");
                },
                mime_type: "image/png; charset=utf-8",
            },
        },
        { text: "hello" },
    ];
    Object.defineProperty(throwingParts, 2, {
        enumerable: true,
        get() {
            throw new Error("part index boom");
        },
    });
    const raw = {
        get setupComplete() {
            throw new Error("setupComplete boom");
        },
        setup_complete: {
            get sessionId() {
                throw new Error("sessionId boom");
            },
            session_id: "sess-1",
            rtc_setup_complete: {
                get answerSdp() {
                    throw new Error("answerSdp boom");
                },
                answer_sdp: "v=0\r\n",
            },
        },
        toolCall: {
            functionCalls: throwingCalls,
        },
        toolCallCancellation: {
            get ids() {
                throw new Error("ids boom");
            },
        },
        voiceActivity: {
            type: "ACTIVITY_END",
            get audioOffset() {
                throw new Error("offset boom");
            },
            audio_offset: "1.2s",
        },
        get serverContent() {
            throw new Error("serverContent boom");
        },
        server_content: {
            inputTranscription: {
                get text() {
                    throw new Error("input text boom");
                },
                finished: true,
            },
            modelTurn: {
                parts: throwingParts,
            },
            outputTranscription: {
                text: "world",
                get finished() {
                    throw new Error("finished boom");
                },
            },
            get interrupted() {
                throw new Error("interrupted boom");
            },
            turn_complete: true,
        },
        sessionResumptionUpdate: {
            get newHandle() {
                throw new Error("handle boom");
            },
            new_handle: "h-42",
        },
        goAway: {
            get timeLeft() {
                throw new Error("timeLeft boom");
            },
            time_left: "30s",
        },
        usageMetadata: { totalTokenCount: 7 },
    };

    const events = plain(GeminiLiveResponseMessage.parseAll(raw));
    assert.deepEqual(
        events.map((e) => e.type),
        [
            "SETUP COMPLETE",
            "FUNCTION_CALL",
            "FUNCTION_CALL_CANCELLATION",
            "VOICE_ACTIVITY",
            "INPUT_TRANSCRIPTION",
            "VIDEO",
            "TEXT",
            "OUTPUT_TRANSCRIPTION",
            "END_OF_TURN",
            "RESUMPTION",
            "GO_AWAY",
            "USAGE",
        ]
    );
    assert.equal(events[0].sessionId, "sess-1");
    assert.equal(events[0].answerSdp, "v=0\r\n");
    assert.deepEqual(events[1].data, [{ name: "good_fn", id: "c1" }]);
    assert.deepEqual(events[2].data, []);
    assert.equal(events[3].audioOffset, "1.2s");
    assert.equal(events[4].data, "");
    assert.equal(events[4].finished, true);
    assert.equal(events[5].mimeType, "image/png; charset=utf-8");
    assert.equal(events[6].data, "hello");
    assert.equal(events[7].data, "world");
    assert.equal(events[7].finished, false);
    assert.equal(events[9].data, "h-42");
    assert.equal(events[10].data, "30s");
});

test("randomId() falls through to getRandomValues() and Math.random() when Web Crypto throws", () => {
    const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

    // 1. Throwing randomUUID() falls through to getRandomValues().
    {
        let getRandomValuesCalls = 0;
        const { randomId: genId } = loadScript("gemini-live-api.js", ["randomId"], {
            crypto: {
                randomUUID() {
                    throw new Error("randomUUID unavailable");
                },
                getRandomValues(arr) {
                    getRandomValuesCalls++;
                    arr.fill(0xab);
                    return arr;
                },
            },
        });
        const id = genId();
        assert.equal(getRandomValuesCalls, 1);
        assert.match(id, uuidV4);
        assert.equal(id, "abababab-abab-4bab-abab-abababababab");
    }

    // 2. Blank or non-string randomUUID() return falls through to getRandomValues().
    {
        let getRandomValuesCalls = 0;
        const { randomId: genId } = loadScript("gemini-live-api.js", ["randomId"], {
            crypto: {
                randomUUID: () => "   ",
                getRandomValues(arr) {
                    getRandomValuesCalls++;
                    arr.fill(0x12);
                    return arr;
                },
            },
        });
        const id = genId();
        assert.equal(getRandomValuesCalls, 1);
        assert.equal(id, "12121212-1212-4212-9212-121212121212");
    }

    // 3. Throwing randomUUID and getRandomValues getters/calls fall through to Math.random().
    {
        const { randomId: genId } = loadScript("gemini-live-api.js", ["randomId"], {
            crypto: {
                get randomUUID() {
                    throw new Error("getter boom");
                },
                getRandomValues() {
                    throw new Error("quota exceeded");
                },
            },
        });
        assert.match(genId(), uuidV4);
    }

    // 4. Hostile getRandomValues return (throwing element getter) falls through to Math.random().
    {
        const hostileArray = new Proxy(new Uint8Array(16), {
            get(target, prop) {
                if (prop === "length") return 16;
                throw new Error("index boom");
            },
        });
        const { randomId: genId } = loadScript("gemini-live-api.js", ["randomId"], {
            crypto: {
                getRandomValues: () => hostileArray,
            },
        });
        assert.match(genId(), uuidV4);
    }
});

test("updateBandwidthUsage() and stopUpdateBandwidthUsage() handle timer ID 0 without leaking intervals", () => {
    const scheduled = [];
    const cleared = [];
    const { GeminiLiveAPI: API } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
        document: { getElementById: () => null },
        setInterval: (fn, ms) => {
            const id = scheduled.length; // First timer gets ID 0.
            scheduled.push({ id, fn, ms });
            return id;
        },
        clearInterval: (id) => {
            cleared.push(id);
        },
    });
    const api = new API("ws://x/ws", "/api/control", "/api/post_endpoint");

    api.updateBandwidthUsage();
    assert.strictEqual(api.intervalId, 0);
    assert.equal(scheduled.length, 1);

    // Calling updateBandwidthUsage() again must see active timer ID 0 and not create a duplicate.
    api.updateBandwidthUsage();
    assert.equal(scheduled.length, 1);
    assert.strictEqual(api.intervalId, 0);

    // stopUpdateBandwidthUsage() must clear timer ID 0 and reset intervalId to null.
    api.stopUpdateBandwidthUsage();
    assert.deepEqual(cleared, [0]);
    assert.strictEqual(api.intervalId, null);

    // Subsequent stop is a no-op; subsequent start allocates the next timer ID.
    api.stopUpdateBandwidthUsage();
    assert.deepEqual(cleared, [0]);
    api.updateBandwidthUsage();
    assert.strictEqual(api.intervalId, 1);
    api.stopUpdateBandwidthUsage();
    assert.deepEqual(cleared, [0, 1]);
});

test("connect() closes any prior webRtcManager with markClosed: false so negotiating state is preserved", async () => {
    const closes = [];
    const { GeminiLiveAPI: API } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
        clearTimeout() {},
        clearInterval() {},
    });
    const api = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
    api.setTransportMode("webrtc");
    api.webRtcManager = {
        close: (options) => closes.push(plain(options)),
    };
    api.prepare = async () => false;

    await api.connect();
    assert.deepEqual(closes, [{ markClosed: false }]);
});

test("GeminiLiveAPI guards throwing document.getElementById, callback, and function-declaration getters", () => {
    // 1. Throwing document.getElementById getter must not abort _teardownSession()/disconnect().
    {
        const warnings = [];
        const clearedTimeouts = [];
        const clearedIntervals = [];
        let rtcClosed = 0;
        let wsClosedCode = null;
        const { GeminiLiveAPI: API } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            console: { warn: (...args) => warnings.push(args.join(" ")), error() {}, log() {} },
            document: {
                get getElementById() {
                    throw new Error("getElementById getter boom");
                },
            },
            WebSocket: { CONNECTING: 0, OPEN: 1 },
            clearTimeout: (id) => clearedTimeouts.push(id),
            clearInterval: (id) => clearedIntervals.push(id),
        });
        const api = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.intervalId = 7;
        api.idleTimer = 11;
        api.webRtcManager = { close: () => rtcClosed++ };
        api.webSocket = {
            readyState: 1,
            close: (code) => {
                wsClosedCode = code;
            },
        };

        assert.doesNotThrow(() => api.disconnect());
        assert.deepEqual(clearedIntervals, [7]);
        assert.ok(clearedTimeouts.includes(11));
        assert.equal(api.idleTimer, null);
        assert.equal(rtcClosed, 1);
        assert.equal(wsClosedCode, 1000);
        assert.equal(api.webSocket, null);
        assert.ok(warnings.some((w) => w.includes("upload-speed")));
        assert.ok(warnings.some((w) => w.includes("download-speed")));
    }

    // 1b. _setBandwidthText() reads document.getElementById once with document as `this`.
    {
        let reads = 0;
        const seenReceivers = [];
        const elements = { "upload-speed": { textContent: "" } };
        const fakeDoc = {
            get getElementById() {
                reads++;
                return function (id) {
                    seenReceivers.push(this);
                    return elements[id] || null;
                };
            },
        };
        const { GeminiLiveAPI: API } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            document: fakeDoc,
        });
        const api = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
        api._setBandwidthText("upload-speed", "12.34");
        assert.equal(reads, 1);
        assert.equal(seenReceivers[0], fakeDoc);
        assert.equal(elements["upload-speed"].textContent, "12.34");
    }

    // 2. Throwing onErrorMessage and onIdleTimeout getters are caught by _reportError/_reportIdleTimeout.
    {
        const errors = [];
        const { GeminiLiveAPI: API } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            console: { error: (...args) => errors.push(args.join(" ")), warn() {}, log() {} },
        });
        const api = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
        Object.defineProperty(api, "onErrorMessage", {
            configurable: true,
            get() {
                throw new Error("onErrorMessage getter boom");
            },
        });
        Object.defineProperty(api, "onIdleTimeout", {
            configurable: true,
            get() {
                throw new Error("onIdleTimeout getter boom");
            },
        });

        assert.doesNotThrow(() => api._reportError("boom"));
        assert.doesNotThrow(() => api._reportIdleTimeout("idle"));
        assert.ok(errors.some((e) => e.includes("onErrorMessage")));
        assert.ok(errors.some((e) => e.includes("onIdleTimeout")));
    }

    // 3. Throwing onReceiveResponse getter still runs onConnectionStarted; throwing onConnectionStarted
    //    or onTransportFallback getters tear down the session and report the error cleanly.
    {
        const errors = [];
        const { GeminiLiveAPI: API } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            console: { error: (...args) => errors.push(args.join(" ")), warn() {}, log() {} },
            setInterval: () => 1,
            clearTimeout() {},
            clearInterval() {},
            WebSocket: { CONNECTING: 0, OPEN: 1 },
        });

        // 3a. Throwing onReceiveResponse getter does not prevent onConnectionStarted on SETUP COMPLETE.
        const apiA = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
        apiA.transportMode = "websocket";
        apiA.webSocket = { readyState: 1, close() {} };
        let startedA = 0;
        let startedReceiver = null;
        apiA.onConnectionStarted = function () {
            startedA++;
            startedReceiver = this;
        };
        Object.defineProperty(apiA, "onReceiveResponse", {
            configurable: true,
            get() {
                throw new Error("onReceiveResponse getter boom");
            },
        });
        assert.doesNotThrow(() => apiA.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) }));
        assert.equal(startedA, 1);
        assert.equal(startedReceiver, apiA);
        assert.ok(errors.some((e) => e.includes("Error handling SETUP COMPLETE event:")));

        // 3b. Throwing onConnectionStarted getter tears down the session and reports the error.
        const apiB = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
        apiB.transportMode = "websocket";
        let closedB = 0;
        apiB.webSocket = {
            readyState: 1,
            close: () => closedB++,
        };
        const reportedB = [];
        apiB.onErrorMessage = (msg) => reportedB.push(msg);
        Object.defineProperty(apiB, "onConnectionStarted", {
            configurable: true,
            get() {
                throw new Error("onConnectionStarted getter boom");
            },
        });
        assert.doesNotThrow(() => apiB.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) }));
        assert.equal(closedB, 1);
        assert.equal(apiB.webSocket, null);
        assert.equal(reportedB.length, 1);
        assert.match(reportedB[0], /onConnectionStarted getter boom/);

        // 3c. Throwing onTransportFallback getter on SETUP COMPLETE without answerSdp tears down and reports error;
        //     a one-shot getter returning a function succeeds without re-reading.
        const apiC = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
        apiC.transportMode = "webrtc";
        let closedC = 0;
        apiC.webSocket = {
            readyState: 1,
            close: () => closedC++,
        };
        apiC.webRtcManager = { close() {} };
        const reportedC = [];
        apiC.onErrorMessage = (msg) => reportedC.push(msg);
        Object.defineProperty(apiC, "onTransportFallback", {
            configurable: true,
            get() {
                throw new Error("onTransportFallback getter boom");
            },
        });
        assert.doesNotThrow(() => apiC.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) }));
        assert.equal(closedC, 1);
        assert.equal(apiC.webSocket, null);
        assert.equal(reportedC.length, 1);
        assert.match(reportedC[0], /onTransportFallback getter boom/);

        const apiD = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
        apiD.transportMode = "webrtc";
        apiD.webRtcManager = { close() {} };
        apiD.updateBandwidthUsage = () => {};
        let fallbackReads = 0;
        let fallbackCalls = 0;
        Object.defineProperty(apiD, "onTransportFallback", {
            configurable: true,
            get() {
                fallbackReads++;
                if (fallbackReads > 1) throw new Error("read twice");
                return function () {
                    fallbackCalls++;
                    assert.equal(this, apiD);
                    return "ok";
                };
            },
        });
        assert.equal(apiD.fallBackToWebSocketMedia(), "ok");
        assert.equal(fallbackReads, 1);
        assert.equal(fallbackCalls, 1);
    }

    // 4. Throwing onReconnectNeeded getter on resumable 1001 close cleans up and reports error cleanly.
    {
        const clearedTimeouts = [];
        let createdWs = null;
        class StubWS {
            constructor() {
                this.readyState = 1;
                createdWs = this;
            }
            send() {}
            close() {}
        }
        StubWS.CONNECTING = 0;
        StubWS.OPEN = 1;
        const { GeminiLiveAPI: API } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: StubWS,
            URL,
            setTimeout: () => 99,
            clearTimeout: (id) => clearedTimeouts.push(id),
            setInterval: () => 100,
            clearInterval() {},
            performance: { now: () => 1000 },
        });
        const api = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.sessionId = "s-1";
        api.transportMode = "webrtc";
        api.enableSessionResumption = true;
        api.latestResumptionHandle = "handle-1";
        let rtcClosed = 0;
        api.webRtcManager = { close: () => rtcClosed++ };
        const reported = [];
        api.onErrorMessage = (msg) => reported.push(msg);
        Object.defineProperty(api, "onReconnectNeeded", {
            configurable: true,
            get() {
                throw new Error("onReconnectNeeded getter boom");
            },
        });

        api.setupWebSocketToService();
        api.isSetupComplete = true;
        api.idleTimer = 55;
        assert.doesNotThrow(() => createdWs.onclose({ code: 1001, reason: "Server restarting" }));
        assert.ok(clearedTimeouts.includes(55));
        assert.equal(api.idleTimer, null);
        assert.equal(rtcClosed, 2); // Once for keepLocalMedia, once in error handler.
        assert.equal(reported.length, 1);
        assert.match(reported[0], /onReconnectNeeded getter boom/);
    }

    // 5. _functionDeclarations() filters out entries with throwing name getters and reads name once.
    {
        const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        let onceReads = 0;
        const oneShotValid = {
            get name() {
                onceReads++;
                if (onceReads > 1) throw new Error("name read twice");
                return "one_shot_fn";
            },
        };
        const throwingEntry = {
            get name() {
                throw new Error("name getter boom");
            },
        };
        api.setFunctionCall([throwingEntry, { name: "ok_fn" }, oneShotValid, { name: "   " }]);

        const declarations = api._functionDeclarations();
        assert.equal(declarations.length, 2);
        assert.equal(declarations[0].name, "ok_fn");
        assert.equal(onceReads, 1);

        // _buildToolsConfig() also succeeds without throwing when a throwing entry is present.
        api.setFunctionCall([throwingEntry, { name: "weather", description: "desc" }]);
        const tools = api._buildToolsConfig();
        assert.deepEqual(plain(tools), [{ function_declarations: [{ name: "weather", description: "desc" }] }]);
    }
});

test("stringByteSize() and calculateByteSize() guard throwing and one-shot TextEncoder/Blob global getters", () => {
    const vm = require("node:vm");
    const sample = "héllo 🌍";
    const expectedUtf8Bytes = Buffer.byteLength(sample, "utf8");
    assert.notEqual(expectedUtf8Bytes, sample.length);

    // 1. Throwing globalThis.TextEncoder getter falls back to Blob for UTF-8 byte count.
    {
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI", "globalThis"], { Blob });
        Object.defineProperty(ctx.globalThis, "TextEncoder", {
            configurable: true,
            get() {
                throw new Error("TextEncoder getter boom");
            },
        });
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        assert.equal(api.calculateByteSize(sample), expectedUtf8Bytes);
    }

    // 2. Throwing globalThis.TextEncoder and Blob getters fall back to string.length across
    //    calculateByteSize(), onReceiveMessage(), and sendMessage().
    {
        const sent = [];
        class StubWS {
            constructor() {
                this.readyState = 1;
            }
            send(data) {
                sent.push(data);
            }
            close() {}
        }
        StubWS.CONNECTING = 0;
        StubWS.OPEN = 1;
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI", "globalThis"], {
            WebSocket: StubWS,
            URL,
            setTimeout: () => 1,
            clearTimeout() {},
            setInterval: () => 1,
            clearInterval() {},
        });
        Object.defineProperty(ctx.globalThis, "TextEncoder", {
            configurable: true,
            get() {
                throw new Error("TextEncoder getter boom");
            },
        });
        Object.defineProperty(ctx.globalThis, "Blob", {
            configurable: true,
            get() {
                throw new Error("Blob getter boom");
            },
        });
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.sessionId = "s-1";
        api.transportMode = "websocket";
        assert.equal(api.calculateByteSize(sample), sample.length);

        const received = [];
        api.onReceiveResponse = (msg) => received.push(msg);
        api.setupWebSocketToService();
        const incoming = JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: sample }] } } });
        assert.doesNotThrow(() => api.webSocket.onmessage({ data: incoming }));
        assert.equal(api.bytesIn, incoming.length);
        assert.equal(received.length, 1);

        const outgoing = { client_content: { turns: [{ role: "user", parts: [{ text: sample }] }] } };
        const outgoingJson = JSON.stringify(outgoing);
        assert.equal(api.sendMessage(outgoing), true);
        assert.equal(sent.length, 1);
        assert.equal(api.bytesOut, outgoingJson.length);
    }

    // 3. Undeclared TextEncoder + throwing globalThis.Blob getter falls back to string.length.
    {
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI", "globalThis"]);
        delete ctx.globalThis.TextEncoder;
        Object.defineProperty(ctx.globalThis, "Blob", {
            configurable: true,
            get() {
                throw new Error("Blob getter boom");
            },
        });
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        assert.equal(api.calculateByteSize(sample), sample.length);
    }

    // 4. One-shot globalThis.TextEncoder getter is read once; a subsequent throwing read
    //    clears the cached encoder and falls back to Blob.
    {
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI", "globalThis"], { Blob });
        let constructions = 0;
        class SpyTextEncoder {
            constructor() {
                constructions++;
                this._enc = new TextEncoder();
            }
            encode(s) {
                return this._enc.encode(s);
            }
        }
        let reads = 0;
        let shouldThrow = false;
        Object.defineProperty(ctx.globalThis, "TextEncoder", {
            configurable: true,
            get() {
                reads++;
                if (shouldThrow) throw new Error("TextEncoder getter boom");
                if (reads > 1 && constructions === 0) throw new Error("TextEncoder read more than once");
                return SpyTextEncoder;
            },
        });
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        assert.equal(api.calculateByteSize(sample), expectedUtf8Bytes);
        assert.equal(reads, 1);
        assert.equal(constructions, 1);

        // Second call throws from TextEncoder getter, clears cache, and falls back to Blob.
        shouldThrow = true;
        assert.equal(api.calculateByteSize(sample), expectedUtf8Bytes);
        assert.equal(constructions, 1);

        // Third call with working getter again must reconstruct because cache was cleared.
        shouldThrow = false;
        const readsBeforeThird = reads;
        assert.equal(api.calculateByteSize(sample), expectedUtf8Bytes);
        assert.equal(reads - readsBeforeThird, 1);
        assert.equal(constructions, 2);
    }

    // 5. Undeclared TextEncoder + one-shot globalThis.Blob getter is read once.
    {
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI", "globalThis"]);
        delete ctx.globalThis.TextEncoder;
        let reads = 0;
        Object.defineProperty(ctx.globalThis, "Blob", {
            configurable: true,
            get() {
                reads++;
                if (reads > 1) throw new Error("Blob read more than once");
                return Blob;
            },
        });
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        assert.equal(api.calculateByteSize(sample), expectedUtf8Bytes);
        assert.equal(reads, 1);
    }

    // 6. Throwing globalThis.Blob getter in calculateByteSize() still falls back to
    //    Object.prototype.toString for cross-realm Blob/File instances, and a one-shot
    //    Blob getter is read once for instanceof checks.
    {
        const otherRealm = vm.createContext({});
        const foreignBlob = vm.runInContext(
            `class ForeignBlob { get size() { return 42; } get [Symbol.toStringTag]() { return "Blob"; } } new ForeignBlob();`,
            otherRealm
        );
        const foreignFile = vm.runInContext(
            `class ForeignFile { get size() { return 128; } get [Symbol.toStringTag]() { return "File"; } } new ForeignFile();`,
            otherRealm
        );

        const ctxThrow = loadScript("gemini-live-api.js", ["GeminiLiveAPI", "globalThis"], { TextEncoder });
        Object.defineProperty(ctxThrow.globalThis, "Blob", {
            configurable: true,
            get() {
                throw new Error("Blob getter boom");
            },
        });
        const apiThrow = new ctxThrow.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        assert.equal(apiThrow.calculateByteSize(new Blob(["hello"])), 5);
        assert.equal(apiThrow.calculateByteSize(foreignBlob), 42);
        assert.equal(apiThrow.calculateByteSize(foreignFile), 128);

        class CustomBlob {
            constructor(size) {
                this.size = size;
            }
        }
        const ctxOnce = loadScript("gemini-live-api.js", ["GeminiLiveAPI", "globalThis"], { TextEncoder });
        let blobReads = 0;
        Object.defineProperty(ctxOnce.globalThis, "Blob", {
            configurable: true,
            get() {
                blobReads++;
                if (blobReads > 1) throw new Error("Blob read more than once");
                return CustomBlob;
            },
        });
        const apiOnce = new ctxOnce.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        assert.equal(apiOnce.calculateByteSize(new CustomBlob(77)), 77);
        assert.equal(blobReads, 1);
    }
});

test("cancelPrepare(), _closeWebRtcManager(), _teardownSession(), and resume() isolate teardown throws and one-shot getters", async () => {
    // 1. cancelPrepare() and prepare(): throwing abort()/abort getter or cancelResumeClose still clears both
    //    references and never escapes disconnect()/prepare(); one-shot abort getter reads once with bound `this`.
    {
        const warnings = [];
        const { GeminiLiveAPI } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            AbortController,
            console: { log() {}, warn: (...args) => warnings.push(args), error() {} },
            setTimeout: () => 1,
            clearTimeout() {},
            setInterval: () => 1,
            clearInterval() {},
        });
        const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");

        let resumeCancelCalls = 0;
        api.prepareController = {
            abort() {
                throw new Error("abort boom");
            },
        };
        api.cancelResumeClose = () => {
            resumeCancelCalls++;
        };
        assert.doesNotThrow(() => api.cancelPrepare());
        assert.equal(api.prepareController, null);
        assert.equal(api.cancelResumeClose, null);
        assert.equal(resumeCancelCalls, 1);

        // Throwing abort getter + throwing cancelResumeClose still clears both and does not escape disconnect().
        const throwingAbortGetter = {};
        Object.defineProperty(throwingAbortGetter, "abort", {
            get() {
                throw new Error("abort getter boom");
            },
        });
        api.prepareController = throwingAbortGetter;
        api.cancelResumeClose = () => {
            throw new Error("cancelResumeClose boom");
        };
        assert.doesNotThrow(() => api.disconnect());
        assert.equal(api.prepareController, null);
        assert.equal(api.cancelResumeClose, null);

        // One-shot prepareController.abort getter reads once with controller as `this`.
        let abortReads = 0;
        let abortReceiver = null;
        const oneShotController = {};
        Object.defineProperty(oneShotController, "abort", {
            get() {
                abortReads++;
                if (abortReads > 1) throw new Error("abort read twice");
                return function () {
                    abortReceiver = this;
                };
            },
        });
        api.prepareController = oneShotController;
        assert.doesNotThrow(() => api.cancelPrepare());
        assert.equal(abortReads, 1);
        assert.equal(abortReceiver, oneShotController);
        assert.equal(api.prepareController, null);

        // prepare() replaces a prior throwing prepareController and still succeeds.
        api.prepareController = {
            abort() {
                throw new Error("stale prepare abort boom");
            },
        };
        api.initBackendService = async () => ({ project_id: "proj-1", idle_timeout_s: 0 });
        api.setupFuncDeclarationToService = async () => {};
        assert.equal(await api.prepare(api.connectAttempt), true);
        assert.equal(api.prepareController, null);
        assert.equal(api.projectId, "proj-1");
        assert.ok(warnings.some((args) => String(args[0]).includes("Error aborting prepare controller")));
    }

    // 2. _closeWebRtcManager(): throwing this.webRtcManager getter does not escape teardown, and
    //    one-shot manager.close getter reads once with manager as `this` for undefined and explicit options.
    {
        const { GeminiLiveAPI } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            clearTimeout() {},
            clearInterval() {},
        });
        const apiThrow = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        Object.defineProperty(apiThrow, "webRtcManager", {
            configurable: true,
            get() {
                throw new Error("webRtcManager getter boom");
            },
        });
        assert.doesNotThrow(() => apiThrow.disconnect());

        const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");

        let reads = 0;
        let receiver = null;
        let argCount = -1;
        const oneShotNoOpts = {};
        Object.defineProperty(oneShotNoOpts, "close", {
            get() {
                reads++;
                if (reads > 1) throw new Error("close read twice");
                return function (...args) {
                    receiver = this;
                    argCount = args.length;
                };
            },
        });
        api.webRtcManager = oneShotNoOpts;
        assert.doesNotThrow(() => api._closeWebRtcManager());
        assert.equal(reads, 1);
        assert.equal(receiver, oneShotNoOpts);
        assert.equal(argCount, 0);

        let reads2 = 0;
        let receiver2 = null;
        let seenOpts = null;
        const oneShotWithOpts = {};
        Object.defineProperty(oneShotWithOpts, "close", {
            get() {
                reads2++;
                if (reads2 > 1) throw new Error("close read twice");
                return function (opts) {
                    receiver2 = this;
                    seenOpts = opts;
                };
            },
        });
        api.webRtcManager = oneShotWithOpts;
        assert.doesNotThrow(() => api._closeWebRtcManager({ markClosed: true }));
        assert.equal(reads2, 1);
        assert.equal(receiver2, oneShotWithOpts);
        assert.deepEqual(plain(seenOpts), { markClosed: true });
    }

    // 3. _teardownSession(): throwing handler setters, throwing readyState / WebSocket global getter,
    //    and one-shot webSocket.close getter still detach remaining handlers, abandon CONNECTING sessions,
    //    and close the socket without escaping.
    {
        const StubWS = { CONNECTING: 0, OPEN: 1, CLOSED: 3 };
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI", "globalThis"], {
            WebSocket: StubWS,
            setTimeout: () => 1,
            clearTimeout() {},
            setInterval: () => 1,
            clearInterval() {},
        });
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        const abandoned = [];
        api.abandonSession = (id) => abandoned.push(id);

        // Throwing onopen setter must not skip clearing onclose/onerror/onmessage, abandonSession, or close(1000).
        const cleared = [];
        let closeReads = 0;
        let closeReceiver = null;
        let closeCode = null;
        const hostileWs = { readyState: StubWS.CONNECTING };
        Object.defineProperty(hostileWs, "onopen", {
            set() {
                throw new Error("onopen setter boom");
            },
        });
        for (const prop of ["onclose", "onerror", "onmessage"]) {
            Object.defineProperty(hostileWs, prop, {
                set(v) {
                    cleared.push([prop, v]);
                },
            });
        }
        Object.defineProperty(hostileWs, "close", {
            get() {
                closeReads++;
                if (closeReads > 1) throw new Error("close read twice");
                return function (code) {
                    closeReceiver = this;
                    closeCode = code;
                };
            },
        });
        api.sessionId = "sid-connecting";
        api.webSocket = hostileWs;
        assert.doesNotThrow(() => api._teardownSession());
        assert.equal(api.webSocket, null);
        assert.deepEqual(cleared, [
            ["onclose", null],
            ["onerror", null],
            ["onmessage", null],
        ]);
        assert.deepEqual(abandoned, ["sid-connecting"]);
        assert.equal(closeReads, 1);
        assert.equal(closeReceiver, hostileWs);
        assert.equal(closeCode, 1000);

        // Throwing readyState getter still closes the socket without escaping.
        let closedOnThrowingReadyState = 0;
        const badReadyStateWs = {
            onopen: () => {},
            onclose: () => {},
            onerror: () => {},
            onmessage: () => {},
            get readyState() {
                throw new Error("readyState getter boom");
            },
            close() {
                closedOnThrowingReadyState++;
            },
        };
        api.webSocket = badReadyStateWs;
        assert.doesNotThrow(() => api._teardownSession());
        assert.equal(closedOnThrowingReadyState, 1);
        assert.equal(badReadyStateWs.onmessage, null);

        // Throwing globalThis.WebSocket getter still closes the socket without escaping.
        Object.defineProperty(ctx.globalThis, "WebSocket", {
            configurable: true,
            get() {
                throw new Error("WebSocket global getter boom");
            },
        });
        let closedOnThrowingGlobal = 0;
        api.webSocket = {
            readyState: 0,
            close() {
                closedOnThrowingGlobal++;
            },
        };
        assert.doesNotThrow(() => api._teardownSession());
        assert.equal(closedOnThrowingGlobal, 1);
    }

    // 4. resume(): throwing oldWebSocket.readyState getter and throwing handler setters do not reject
    //    resume(), still close oldWebSocket, and open the replacement WebSocket cleanly.
    {
        const openedUrls = [];
        class StubWS {
            constructor(url) {
                openedUrls.push(String(url));
                this.readyState = StubWS.OPEN;
            }
            send() {}
            close() {}
        }
        StubWS.CONNECTING = 0;
        StubWS.OPEN = 1;
        StubWS.CLOSED = 3;
        const { GeminiLiveAPI } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: StubWS,
            URL,
            AbortController,
            setTimeout: () => 1,
            clearTimeout() {},
            setInterval: () => 1,
            clearInterval() {},
        });
        const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.transportMode = "websocket";
        api.initBackendService = async () => ({ project_id: "proj-1", idle_timeout_s: 0 });
        api.setupFuncDeclarationToService = async () => {};

        let oldClosed = 0;
        const hostileOldWs = {
            get readyState() {
                throw new Error("old readyState boom");
            },
            set onopen(_) {
                throw new Error("old onopen boom");
            },
            set onclose(_) {
                throw new Error("old onclose boom");
            },
            close() {
                oldClosed++;
            },
        };
        api.webSocket = hostileOldWs;
        await assert.doesNotReject(() => api.resume("handle-1"));
        assert.equal(oldClosed, 1);
        assert.equal(openedUrls.length, 1);
        assert.equal(api.cancelResumeClose, null);
    }
});

test("postWithRetry(), sendMessage(), httpErrorDetail(), and toFunctionDeclarations() guard throwing and one-shot getters", async () => {
    // 1. postWithRetry(): throwing options getters fall back to defaults (attempts=4, isCurrent=true, signal=undefined),
    //    primitive options work, explicit null attempts still maps to 1, and one-shot getters are read once.
    {
        const timers = [];
        const { GeminiLiveAPI } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            AbortController,
            setTimeout: (fn) => {
                timers.push(fn);
                return timers.length;
            },
            clearTimeout() {},
        });
        const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");

        // Throwing signal / isCurrent / attempts getters fall back to defaults instead of rejecting with the getter error.
        let calls = 0;
        api.sendPostRequest = async () => {
            calls++;
            return { ok: calls };
        };
        const throwingSignalOpts = {
            get signal() {
                throw new Error("options.signal boom");
            },
            get isCurrent() {
                throw new Error("options.isCurrent boom");
            },
            get attempts() {
                throw new Error("options.attempts boom");
            },
        };
        assert.deepEqual(plain(await api.postWithRetry("/api/control", { a: 1 }, throwingSignalOpts)), { ok: 1 });
        assert.equal(calls, 1);

        // Throwing attempts getter defaults to 4 retries (matching omitted attempts).
        timers.length = 0;
        calls = 0;
        api.sendPostRequest = async () => {
            calls++;
            throw Object.assign(new Error("HTTP 503"), { status: 503 });
        };
        const retryPromise = api.postWithRetry("/api/control", { a: 1 }, {
            get attempts() {
                throw new Error("attempts boom");
            },
        });
        for (let i = 0; i < 3; i++) {
            await new Promise((resolve) => setImmediate(resolve));
            assert.equal(timers.length, 1);
            timers.shift()();
        }
        await assert.rejects(() => retryPromise, /HTTP 503/);
        assert.equal(calls, 4);

        // Explicit attempts: null still resolves to 1 attempt (not default 4).
        timers.length = 0;
        calls = 0;
        await assert.rejects(() => api.postWithRetry("/api/control", { a: 1 }, { attempts: null }), /HTTP 503/);
        assert.equal(calls, 1);

        // Primitive options fall back cleanly.
        calls = 0;
        api.sendPostRequest = async () => {
            calls++;
            return { ok: true };
        };
        assert.deepEqual(plain(await api.postWithRetry("/api/control", { a: 1 }, /** @type {any} */ (42))), {
            ok: true,
        });
        assert.equal(calls, 1);

        // One-shot getters on options (attempts, isCurrent, signal) are each read once and respected.
        let attemptsReads = 0;
        let isCurrentReads = 0;
        let signalReads = 0;
        let seenSignal = null;
        const controller = new AbortController();
        api.sendPostRequest = async (_url, _data, opts) => {
            seenSignal = opts.signal;
            return { ok: "once" };
        };
        const oneShotOpts = {
            get attempts() {
                attemptsReads++;
                return attemptsReads === 1 ? 2 : 0;
            },
            get isCurrent() {
                isCurrentReads++;
                return isCurrentReads === 1 ? () => true : () => false;
            },
            get signal() {
                signalReads++;
                return signalReads === 1 ? controller.signal : undefined;
            },
        };
        assert.deepEqual(plain(await api.postWithRetry("/api/control", { a: 1 }, oneShotOpts)), { ok: "once" });
        assert.equal(attemptsReads, 1);
        assert.equal(isCurrentReads, 1);
        assert.equal(signalReads, 1);
        assert.equal(seenSignal, controller.signal);
    }

    // 2. sendMessage() (and callers sendTextMessage/sendRealtimeInputMessage/sendAudioStreamEnd):
    //    throwing webSocket / readyState / global WebSocket / WebSocket.OPEN getters return false,
    //    non-numeric WebSocket.OPEN does not match undefined readyState, non-function send returns false,
    //    and one-shot webSocket / send getters work with receiver binding.
    {
        const errors = [];
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI", "globalThis"], {
            WebSocket: { OPEN: 1 },
            console: {
                log() {},
                warn() {},
                error: (...args) => errors.push(args.join(" ")),
            },
        });
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");

        // Throwing webSocket.readyState getter returns false across sendMessage and its callers.
        api.webSocket = {
            get readyState() {
                throw new Error("readyState boom");
            },
            send() {},
        };
        assert.equal(api.sendMessage({ hello: "world" }), false);
        assert.equal(api.sendTextMessage("hi"), false);
        assert.equal(api.sendRealtimeInputMessage("AAAA", "audio/pcm"), false);
        assert.equal(api.sendAudioStreamEnd(), false);

        // Throwing this.webSocket getter returns false without escaping.
        Object.defineProperty(api, "webSocket", {
            configurable: true,
            get() {
                throw new Error("this.webSocket boom");
            },
        });
        assert.equal(api.sendMessage({ hello: "world" }), false);

        // One-shot this.webSocket and webSocket.send getters succeed with receiver binding.
        let wsReads = 0;
        let sendReads = 0;
        let sentPayload = null;
        let sendReceiver = null;
        const oneShotWs = {
            readyState: 1,
            get send() {
                sendReads++;
                return sendReads === 1
                    ? function (payload) {
                          sendReceiver = this;
                          sentPayload = payload;
                      }
                    : undefined;
            },
        };
        Object.defineProperty(api, "webSocket", {
            configurable: true,
            get() {
                wsReads++;
                return wsReads === 1 ? oneShotWs : null;
            },
        });
        assert.equal(api.sendMessage({ ok: 1 }), true);
        assert.equal(wsReads, 1);
        assert.equal(sendReads, 1);
        assert.equal(sendReceiver, oneShotWs);
        assert.equal(sentPayload, '{"ok":1}');

        // Non-function webSocket.send returns false cleanly.
        Object.defineProperty(api, "webSocket", {
            configurable: true,
            writable: true,
            value: { readyState: 1, send: null },
        });
        assert.equal(api.sendMessage({ ok: 2 }), false);

        // Non-numeric WebSocket.OPEN (undefined) does not match undefined readyState.
        ctx.globalThis.WebSocket = {};
        api.webSocket = { readyState: undefined, send() {} };
        assert.equal(api.sendMessage({ ok: 3 }), false);

        // Throwing WebSocket.OPEN getter returns false.
        ctx.globalThis.WebSocket = {
            get OPEN() {
                throw new Error("WebSocket.OPEN boom");
            },
        };
        api.webSocket = { readyState: 1, send() {} };
        assert.equal(api.sendMessage({ ok: 4 }), false);

        // Throwing globalThis.WebSocket getter returns false.
        Object.defineProperty(ctx.globalThis, "WebSocket", {
            configurable: true,
            get() {
                throw new Error("global WebSocket boom");
            },
        });
        assert.equal(api.sendMessage({ ok: 5 }), false);
        assert.ok(errors.length >= 4);
    }

    // 3. httpErrorDetail() (direct and via fetchJson()): throwing error/message/status getters fall back cleanly,
    //    and one-shot getters are read once.
    {
        const { GeminiLiveAPI, httpErrorDetail } = loadScript(
            "gemini-live-api.js",
            ["GeminiLiveAPI", "httpErrorDetail"],
            {
                fetch: async () => ({
                    ok: false,
                    status: 502,
                    statusText: "Bad Gateway",
                    headers: { get: () => "application/json" },
                    json: async () => ({
                        get error() {
                            throw new Error("error getter boom");
                        },
                    }),
                }),
            }
        );

        assert.equal(
            httpErrorDetail(
                {
                    get error() {
                        throw new Error("error getter boom");
                    },
                },
                "  Bad Gateway  "
            ),
            "Bad Gateway"
        );
        assert.equal(
            httpErrorDetail(
                {
                    error: {
                        get message() {
                            throw new Error("message getter boom");
                        },
                        status: "  UNAVAILABLE  ",
                    },
                },
                "Service Unavailable"
            ),
            "UNAVAILABLE"
        );
        assert.equal(
            httpErrorDetail(
                {
                    error: {
                        get message() {
                            throw new Error("message getter boom");
                        },
                        get status() {
                            throw new Error("status getter boom");
                        },
                    },
                },
                "Service Unavailable"
            ),
            "Service Unavailable"
        );
        assert.equal(
            httpErrorDetail(
                {
                    error: {
                        get message() {
                            throw new Error("message getter boom");
                        },
                        get status() {
                            throw new Error("status getter boom");
                        },
                    },
                },
                ""
            ),
            ""
        );

        // One-shot getters for error, message, and status are each read once.
        let errReads = 0;
        assert.equal(
            httpErrorDetail(
                {
                    get error() {
                        errReads++;
                        return errReads === 1 ? "  top-level detail  " : "";
                    },
                },
                "Fallback"
            ),
            "top-level detail"
        );
        assert.equal(errReads, 1);

        let msgReads = 0;
        assert.equal(
            httpErrorDetail(
                {
                    error: {
                        get message() {
                            msgReads++;
                            return msgReads === 1 ? "  nested message  " : "";
                        },
                    },
                },
                "Fallback"
            ),
            "nested message"
        );
        assert.equal(msgReads, 1);

        let statusReads = 0;
        assert.equal(
            httpErrorDetail(
                {
                    error: {
                        get status() {
                            statusReads++;
                            return statusReads === 1 ? "  PERMISSION_DENIED  " : "";
                        },
                    },
                },
                "Fallback"
            ),
            "PERMISSION_DENIED"
        );
        assert.equal(statusReads, 1);

        // End-to-end through fetchJson(): throws HTTP 502: Bad Gateway instead of getter error.
        const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        await assert.rejects(
            () => api.fetchJson("/api/control", {}),
            (err) => err.message === "HTTP 502: Bad Gateway" && err.status === 502
        );
    }

    // 4. toFunctionDeclarations(): throwing property and array-slot getters do not escape,
    //    valid siblings are preserved, and one-shot getters are read once.
    {
        const declA = { name: "fn_a", description: "a" };
        const declB = { name: "fn_b", description: "b" };

        // Throwing tools getter falls back to treating input as a single entry/wrapper.
        const throwingToolsOnly = {
            get tools() {
                throw new Error("tools getter boom");
            },
        };
        assert.equal(GeminiLiveAPI.toFunctionDeclarations(throwingToolsOnly).length, 1);

        const throwingToolsWithCamel = {
            get tools() {
                throw new Error("tools getter boom");
            },
            functionDeclarations: [declA],
        };
        assert.deepEqual(plain(GeminiLiveAPI.toFunctionDeclarations(throwingToolsWithCamel)), [declA]);

        // Throwing functionDeclarations still unpacks valid function_declarations (and vice versa).
        const throwingCamel = {
            get functionDeclarations() {
                throw new Error("camel getter boom");
            },
            function_declarations: [declA],
        };
        assert.deepEqual(plain(GeminiLiveAPI.toFunctionDeclarations(throwingCamel)), [declA]);

        const throwingSnake = {
            functionDeclarations: [declA],
            get function_declarations() {
                throw new Error("snake getter boom");
            },
        };
        assert.deepEqual(plain(GeminiLiveAPI.toFunctionDeclarations(throwingSnake)), [declA]);

        // Throwing type and function getters in unwrap() do not escape.
        const throwingType = {
            name: "kept",
            get type() {
                throw new Error("type getter boom");
            },
        };
        const typeResult = GeminiLiveAPI.toFunctionDeclarations([throwingType, declA]);
        assert.equal(typeResult.length, 2);
        assert.equal(typeResult[0], throwingType);
        assert.deepEqual(plain(typeResult[1]), declA);

        const throwingFn = {
            type: "function",
            get function() {
                throw new Error("function getter boom");
            },
        };
        const fnResult = GeminiLiveAPI.toFunctionDeclarations([throwingFn, declB]);
        assert.equal(fnResult.length, 2);
        assert.equal(fnResult[0], throwingFn);
        assert.deepEqual(plain(fnResult[1]), declB);

        // Throwing array element getters skip unreadable slots while preserving valid siblings.
        const hostileArray = [undefined, declA];
        Object.defineProperty(hostileArray, 0, {
            enumerable: true,
            get() {
                throw new Error("slot 0 boom");
            },
        });
        assert.deepEqual(plain(GeminiLiveAPI.toFunctionDeclarations(hostileArray)), [declA]);
        assert.deepEqual(plain(GeminiLiveAPI.toFunctionDeclarations({ tools: hostileArray })), [declA]);
        assert.deepEqual(
            plain(GeminiLiveAPI.toFunctionDeclarations({ functionDeclarations: hostileArray })),
            [declA]
        );
        assert.deepEqual(
            plain(GeminiLiveAPI.toFunctionDeclarations({ function_declarations: hostileArray })),
            [declA]
        );

        // One-shot getters for tools, functionDeclarations, function_declarations, type, and function are read once.
        let toolsReads = 0;
        let camelReads = 0;
        let snakeReads = 0;
        let typeReads = 0;
        let fnReads = 0;
        const oneShotOpenAi = {
            get type() {
                typeReads++;
                return typeReads === 1 ? "function" : "other";
            },
            get function() {
                fnReads++;
                return fnReads === 1 ? declA : null;
            },
        };
        const oneShotInput = {
            get tools() {
                toolsReads++;
                return toolsReads === 1
                    ? [
                          {
                              get functionDeclarations() {
                                  camelReads++;
                                  return camelReads === 1 ? [oneShotOpenAi] : [];
                              },
                              get function_declarations() {
                                  snakeReads++;
                                  return snakeReads === 1 ? [declB] : [];
                              },
                          },
                      ]
                    : [];
            },
        };
        assert.deepEqual(plain(GeminiLiveAPI.toFunctionDeclarations(oneShotInput)), [declA, declB]);
        assert.equal(toolsReads, 1);
        assert.equal(camelReads, 1);
        assert.equal(snakeReads, 1);
        assert.equal(typeReads, 1);
        assert.equal(fnReads, 1);
    }
});

test("clearSetupTimer(), clearIdleTimer(), stopUpdateBandwidthUsage(), sendPostRequest(), and postWithRetry() guard clearTimeout/clearInterval throws and timer ID 0", async () => {
    // 1. clearSetupTimer(), clearIdleTimer(), and stopUpdateBandwidthUsage():
    //    skip null/undefined, preserve timer ID 0, clear timer fields before calling
    //    clearTimeout/clearInterval, isolate throwing/missing clearTimeout/clearInterval
    //    so bandwidth reset, _teardownSession()/disconnect(), startIdleTimer(), and resume()
    //    complete cleanly.
    {
        const clearedTimeouts = [];
        const clearedIntervals = [];
        let throwTimeout = false;
        let throwInterval = false;
        let nextTimeoutId = 10;
        const speedEls = {
            "upload-speed": { textContent: "12.34" },
            "download-speed": { textContent: "56.78" },
        };
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI", "globalThis"], {
            WebSocket: { CONNECTING: 0, OPEN: 1 },
            document: { getElementById: (id) => speedEls[id] || null },
            performance: { now: () => 1000 },
            setTimeout: () => nextTimeoutId++,
            clearTimeout: (id) => {
                clearedTimeouts.push(id);
                if (throwTimeout) throw new Error("clearTimeout boom");
            },
            clearInterval: (id) => {
                clearedIntervals.push(id);
                if (throwInterval) throw new Error("clearInterval boom");
            },
        });
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");

        // Null and undefined timer IDs skip clearTimeout/clearInterval and normalize to null.
        api.setupTimer = null;
        api.idleTimer = undefined;
        api.intervalId = undefined;
        api.clearSetupTimer();
        api.clearIdleTimer();
        api.stopUpdateBandwidthUsage();
        assert.equal(api.setupTimer, null);
        assert.equal(api.idleTimer, null);
        assert.equal(api.intervalId, null);
        assert.deepEqual(clearedTimeouts, []);
        assert.deepEqual(clearedIntervals, []);

        // Timer ID 0 is preserved and cleared.
        api.setupTimer = 0;
        api.idleTimer = 0;
        api.intervalId = 0;
        api.clearSetupTimer();
        api.clearIdleTimer();
        api.stopUpdateBandwidthUsage();
        assert.equal(api.setupTimer, null);
        assert.equal(api.idleTimer, null);
        assert.equal(api.intervalId, null);
        assert.deepEqual(clearedTimeouts, [0, 0]);
        assert.deepEqual(clearedIntervals, [0]);

        // Throwing clearTimeout and clearInterval do not abort stopUpdateBandwidthUsage(),
        // disconnect()/_teardownSession(), or startIdleTimer().
        clearedTimeouts.length = 0;
        clearedIntervals.length = 0;
        throwTimeout = true;
        throwInterval = true;
        api.setupTimer = 101;
        api.idleTimer = 102;
        api.intervalId = 201;
        api.bytesIn = 999;
        api.bytesOut = 888;
        api.history = [{ upload: 1, download: 2 }];
        speedEls["upload-speed"].textContent = "9.99";
        speedEls["download-speed"].textContent = "8.88";
        let rtcClosed = 0;
        let wsClosedCode = null;
        api.webRtcManager = { close: () => rtcClosed++ };
        api.webSocket = {
            readyState: 1,
            close: (code) => {
                wsClosedCode = code;
            },
        };

        assert.doesNotThrow(() => api.disconnect());
        assert.equal(api.setupTimer, null);
        assert.equal(api.idleTimer, null);
        assert.equal(api.intervalId, null);
        assert.equal(api.bytesIn, 0);
        assert.equal(api.bytesOut, 0);
        assert.deepEqual(plain(api.history), []);
        assert.equal(speedEls["upload-speed"].textContent, "0.00");
        assert.equal(speedEls["download-speed"].textContent, "0.00");
        assert.equal(rtcClosed, 1);
        assert.equal(wsClosedCode, 1000);
        assert.equal(api.webSocket, null);
        assert.deepEqual(clearedTimeouts, [101, 102]);
        assert.deepEqual(clearedIntervals, [201]);

        // Timer fields were cleared before throwing, so a repeat disconnect does not re-invoke timers.
        assert.doesNotThrow(() => api.disconnect());
        assert.deepEqual(clearedTimeouts, [101, 102]);
        assert.deepEqual(clearedIntervals, [201]);

        // startIdleTimer() succeeds and re-arms idleTimer even if clearing the old timer throws.
        api.idleTimeoutMs = 5000;
        api.idleTimer = 103;
        assert.doesNotThrow(() => api.startIdleTimer());
        assert.equal(api.idleTimer, 10);
        assert.deepEqual(clearedTimeouts, [101, 102, 103]);

        // resume() completes cleanup (closing old WebRTC manager) even when clearTimeout/clearInterval throw.
        api.setupTimer = 104;
        api.intervalId = 202;
        let resumeRtcClosed = 0;
        api.webRtcManager = { close: () => resumeRtcClosed++ };
        api.prepare = async () => {
            throw new Error("stop after teardown");
        };
        await assert.rejects(() => api.resume("handle-1"), /stop after teardown/);
        assert.equal(api.setupTimer, null);
        assert.equal(api.intervalId, null);
        assert.equal(resumeRtcClosed, 1);
        assert.deepEqual(clearedTimeouts, [101, 102, 103, 104]);
        assert.deepEqual(clearedIntervals, [201, 202]);

        // Missing clearTimeout / clearInterval globals are also guarded.
        delete ctx.globalThis.clearTimeout;
        delete ctx.globalThis.clearInterval;
        api.setupTimer = 301;
        api.idleTimer = 302;
        api.intervalId = 303;
        assert.doesNotThrow(() => api.disconnect());
        assert.equal(api.setupTimer, null);
        assert.equal(api.idleTimer, null);
        assert.equal(api.intervalId, null);
    }

    // 2. sendPostRequest() clearTimer():
    //    preserves timer ID 0, skips undefined timer IDs, isolates throwing/missing clearTimeout
    //    during both forwardAbort() (still aborting controller and removing abort listener)
    //    and finally (still removing abort listener and preserving response/error).
    {
        const cleared = [];
        let nextTimerId = 0;
        let throwClear = false;
        let pendingFetchReject;
        let fetchSignal;
        let nextFetchMode = "resolve";
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI", "globalThis"], {
            AbortController,
            setTimeout: () => nextTimerId,
            clearTimeout: (id) => {
                cleared.push(id);
                if (throwClear) throw new Error("sendPostRequest clearTimeout boom");
            },
            fetch: async (_url, init) => {
                fetchSignal = init.signal;
                if (nextFetchMode === "resolve") {
                    return {
                        ok: true,
                        headers: { get: () => "application/json" },
                        json: async () => ({ ok: true }),
                    };
                }
                if (nextFetchMode === "error") {
                    throw new Error("network boom");
                }
                return new Promise((_resolve, reject) => {
                    pendingFetchReject = reject;
                    init.signal.addEventListener("abort", () => {
                        reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
                    });
                });
            },
        });
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");

        const makeTrackedSignal = () => {
            const listeners = new Set();
            return {
                aborted: false,
                reason: undefined,
                listeners,
                addEventListener(type, fn) {
                    if (type === "abort") listeners.add(fn);
                },
                removeEventListener(type, fn) {
                    if (type === "abort") listeners.delete(fn);
                },
                fireAbort(reason) {
                    this.aborted = true;
                    this.reason = reason;
                    for (const fn of [...listeners]) fn();
                },
            };
        };

        // 2a. Timer ID 0 cleared on normal response, and throwing clearTimeout in finally
        //     still removes abort listener and preserves resolved JSON.
        nextTimerId = 0;
        throwClear = true;
        nextFetchMode = "resolve";
        const sigResolve = makeTrackedSignal();
        const res = await api.sendPostRequest("/api/control", { a: 1 }, { timeoutMs: 5000, signal: sigResolve });
        assert.deepEqual(plain(res), { ok: true });
        assert.deepEqual(cleared, [0]);
        assert.equal(sigResolve.listeners.size, 0);

        // 2b. Throwing clearTimeout in finally on fetch error still removes abort listener
        //     and preserves original error.
        cleared.length = 0;
        nextTimerId = 12;
        throwClear = true;
        nextFetchMode = "error";
        const sigErr = makeTrackedSignal();
        await assert.rejects(
            () => api.sendPostRequest("/api/control", { a: 1 }, { timeoutMs: 5000, signal: sigErr }),
            /network boom/
        );
        assert.deepEqual(cleared, [12]);
        assert.equal(sigErr.listeners.size, 0);

        // 2c. Throwing clearTimeout inside forwardAbort() still aborts fetch's controller.signal,
        //     clears timer once, and removes the caller abort listener in finally.
        cleared.length = 0;
        nextTimerId = 0;
        throwClear = true;
        nextFetchMode = "hang";
        fetchSignal = null;
        pendingFetchReject = null;
        const sigAbort = makeTrackedSignal();
        const reqPromise = api.sendPostRequest("/api/control", { a: 1 }, { timeoutMs: 5000, signal: sigAbort });
        assert.equal(sigAbort.listeners.size, 1);
        assert.ok(fetchSignal);
        assert.equal(fetchSignal.aborted, false);
        assert.doesNotThrow(() => sigAbort.fireAbort("user-stop"));
        assert.equal(fetchSignal.aborted, true);
        assert.equal(fetchSignal.reason, "user-stop");
        await assert.rejects(() => reqPromise, /aborted/);
        assert.deepEqual(cleared, [0]); // Not called a second time in finally.
        assert.equal(sigAbort.listeners.size, 0);
        assert.ok(pendingFetchReject);

        // 2d. Undefined timer ID skips clearTimeout, and missing clearTimeout global is guarded.
        cleared.length = 0;
        nextTimerId = undefined;
        throwClear = false;
        nextFetchMode = "resolve";
        const sigUndef = makeTrackedSignal();
        assert.deepEqual(
            plain(await api.sendPostRequest("/api/control", { a: 1 }, { timeoutMs: 5000, signal: sigUndef })),
            { ok: true }
        );
        assert.deepEqual(cleared, []);
        assert.equal(sigUndef.listeners.size, 0);

        delete ctx.globalThis.clearTimeout;
        nextTimerId = 99;
        const sigMissing = makeTrackedSignal();
        assert.deepEqual(
            plain(await api.sendPostRequest("/api/control", { a: 1 }, { timeoutMs: 5000, signal: sigMissing })),
            { ok: true }
        );
        assert.equal(sigMissing.listeners.size, 0);
    }

    // 3. postWithRetry() backoff settle(true):
    //    preserves timer ID 0, skips undefined timer IDs, and isolates throwing/missing
    //    clearTimeout on abort so removeAbortListener() and resolve() still run instead of
    //    hanging the backoff promise permanently.
    {
        const cleared = [];
        let nextBackoffTimerId = 0;
        let nextControlTimerId = 500;
        let throwClear = false;
        let backoffTimerFn = null;
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI", "globalThis"], {
            AbortController,
            setTimeout: (fn, ms) => {
                // Distinguish postWithRetry() backoff timers (<= 2000 ms) from sendPostRequest()
                // CONTROL_TIMEOUT_MS (15000 ms) so we specifically exercise backoff abort.
                if (ms < 5000) {
                    backoffTimerFn = fn;
                    return nextBackoffTimerId;
                }
                return nextControlTimerId++;
            },
            clearTimeout: (id) => {
                cleared.push(id);
                if (throwClear) throw new Error("postWithRetry clearTimeout boom");
            },
            fetch: async () => ({
                ok: false,
                status: 503,
                statusText: "Service Unavailable",
                headers: { get: () => "application/json" },
                json: async () => ({ error: "busy" }),
            }),
        });
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");

        const makeTrackedSignal = () => {
            const listeners = new Set();
            return {
                aborted: false,
                listeners,
                addEventListener(type, fn) {
                    if (type === "abort") listeners.add(fn);
                },
                removeEventListener(type, fn) {
                    if (type === "abort") listeners.delete(fn);
                },
                fireAbort() {
                    this.aborted = true;
                    for (const fn of [...listeners]) fn();
                },
            };
        };

        const waitForBackoff = async () => {
            for (let i = 0; i < 20 && !backoffTimerFn; i++) {
                await Promise.resolve();
            }
            assert.ok(backoffTimerFn, "expected postWithRetry() to enter backoff wait");
        };

        // 3a. Timer ID 0 with throwing clearTimeout during backoff abort settles cleanly
        //     and removes the abort listener (does not hang).
        nextBackoffTimerId = 0;
        throwClear = false;
        backoffTimerFn = null;
        const sig1 = makeTrackedSignal();
        const p1 = api.postWithRetry("/api/control", { a: 1 }, { attempts: 3, signal: sig1 });
        await waitForBackoff();
        cleared.length = 0;
        throwClear = true;
        assert.equal(sig1.listeners.size, 1);
        assert.doesNotThrow(() => sig1.fireAbort());
        await assert.rejects(() => p1, (err) => err && err.cancelled === true);
        assert.deepEqual(cleared, [0]);
        assert.equal(sig1.listeners.size, 0);

        // 3b. Undefined timer ID skips clearTimeout on backoff abort.
        nextBackoffTimerId = undefined;
        throwClear = false;
        backoffTimerFn = null;
        const sig2 = makeTrackedSignal();
        const p2 = api.postWithRetry("/api/control", { a: 1 }, { attempts: 3, signal: sig2 });
        await waitForBackoff();
        cleared.length = 0;
        sig2.fireAbort();
        await assert.rejects(() => p2, (err) => err && err.cancelled === true);
        assert.deepEqual(cleared, []);
        assert.equal(sig2.listeners.size, 0);

        // 3c. Missing clearTimeout global is also guarded during backoff abort.
        nextBackoffTimerId = 77;
        throwClear = false;
        backoffTimerFn = null;
        const sig3 = makeTrackedSignal();
        const p3 = api.postWithRetry("/api/control", { a: 1 }, { attempts: 3, signal: sig3 });
        await waitForBackoff();
        delete ctx.globalThis.clearTimeout;
        assert.doesNotThrow(() => sig3.fireAbort());
        await assert.rejects(() => p3, (err) => err && err.cancelled === true);
        assert.equal(sig3.listeners.size, 0);
    }
});

test("randomId() and GeminiLiveAPI._setBandwidthText() use single bound reads", () => {
    const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    function defineOneShot(target, prop, value) {
        const probe = { reads: 0 };
        Object.defineProperty(target, prop, {
            configurable: true,
            get() {
                probe.reads++;
                return probe.reads === 1 ? value : undefined;
            },
        });
        return probe;
    }

    // 1a. randomId() reads globalThis.crypto and webCrypto.randomUUID once with bound receiver.
    {
        const ctx = loadScript("gemini-live-api.js", ["globalThis", "randomId"]);
        const receivers = [];
        const fakeCrypto = {};
        const uuidProbe = defineOneShot(fakeCrypto, "randomUUID", function () {
            receivers.push(this);
            return "11111111-2222-4333-8444-555555555555";
        });
        const cryptoProbe = defineOneShot(ctx.globalThis, "crypto", fakeCrypto);

        assert.equal(ctx.randomId(), "11111111-2222-4333-8444-555555555555");
        assert.equal(cryptoProbe.reads, 1);
        assert.equal(uuidProbe.reads, 1);
        assert.deepEqual(receivers, [fakeCrypto]);
    }

    // 1b. randomId() reads globalThis.crypto, webCrypto.getRandomValues, and result.length once with bound receiver.
    {
        const ctx = loadScript("gemini-live-api.js", ["globalThis", "randomId"]);
        const receivers = [];
        const distinctResult = {};
        for (let i = 0; i < 16; i++) {
            distinctResult[i] = 0xcd;
        }
        const lengthProbe = defineOneShot(distinctResult, "length", 16);
        const fakeCrypto = {};
        const grvProbe = defineOneShot(fakeCrypto, "getRandomValues", function () {
            receivers.push(this);
            return distinctResult;
        });
        const cryptoProbe = defineOneShot(ctx.globalThis, "crypto", fakeCrypto);

        const id = ctx.randomId();
        assert.equal(id, "cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd");
        assert.equal(cryptoProbe.reads, 1);
        assert.equal(grvProbe.reads, 1);
        assert.equal(lengthProbe.reads, 1);
        assert.deepEqual(receivers, [fakeCrypto]);

        // Throwing globalThis.crypto getter still falls back cleanly to Math.random().
        Object.defineProperty(ctx.globalThis, "crypto", {
            configurable: true,
            get() {
                throw new Error("crypto getter boom");
            },
        });
        assert.match(ctx.randomId(), uuidV4);
    }

    // 2. GeminiLiveAPI._setBandwidthText() reads globalThis.document and doc.getElementById once with bound receiver.
    {
        const warnings = [];
        const ctx = loadScript("gemini-live-api.js", ["globalThis", "GeminiLiveAPI"], {
            console: { warn: (...args) => warnings.push(args.join(" ")), error() {}, log() {} },
        });
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        const el = { textContent: "old" };
        const getByIdCalls = [];
        const fakeDoc = {};
        const getByIdProbe = defineOneShot(fakeDoc, "getElementById", function (id) {
            getByIdCalls.push({ receiver: this, id });
            return id === "upload-speed" ? el : null;
        });
        const docProbe = defineOneShot(ctx.globalThis, "document", fakeDoc);

        api._setBandwidthText("upload-speed", "42.50");
        assert.equal(docProbe.reads, 1);
        assert.equal(getByIdProbe.reads, 1);
        assert.equal(getByIdCalls.length, 1);
        assert.equal(getByIdCalls[0].receiver, fakeDoc);
        assert.equal(getByIdCalls[0].id, "upload-speed");
        assert.equal(el.textContent, "42.50");
        assert.equal(warnings.length, 0);

        // Throwing globalThis.document getter is caught and logged.
        Object.defineProperty(ctx.globalThis, "document", {
            configurable: true,
            get() {
                throw new Error("document getter boom");
            },
        });
        assert.doesNotThrow(() => api._setBandwidthText("upload-speed", "99.99"));
        assert.equal(el.textContent, "42.50");
        assert.ok(warnings.some((w) => w.includes("upload-speed")));
    }
});

test("canResume(), startIdleTimer(), _buildSystemInstructionConfig(), and _buildSessionResumptionConfig() use single reads", () => {
    function defineOneShot(target, prop, value) {
        const probe = { reads: 0, writes: [] };
        Object.defineProperty(target, prop, {
            configurable: true,
            get() {
                probe.reads++;
                return probe.reads === 1 ? value : undefined;
            },
            set(next) {
                probe.writes.push(next);
            },
        });
        return probe;
    }

    // 1. canResume() reads latestResumptionHandle once (and skips it when resumption is off).
    {
        const { GeminiLiveAPI } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"]);
        const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.enableSessionResumption = false;
        const skippedProbe = defineOneShot(api, "latestResumptionHandle", "handle-off");
        assert.equal(api.canResume(), false);
        assert.equal(skippedProbe.reads, 0);

        api.enableSessionResumption = true;
        const handleProbe = defineOneShot(api, "latestResumptionHandle", "  resume-tok  ");
        assert.equal(api.canResume(), true);
        assert.equal(handleProbe.reads, 1);
    }

    // 2. _buildSystemInstructionConfig() reads systemInstructions once.
    {
        const { GeminiLiveAPI } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"]);
        const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        const siProbe = defineOneShot(api, "systemInstructions", "  Be concise.  ");
        assert.deepEqual(JSON.parse(JSON.stringify(api._buildSystemInstructionConfig())), {
            parts: [{ text: "  Be concise.  " }],
        });
        assert.equal(siProbe.reads, 1);
    }

    // 3. _buildSessionResumptionConfig() reads resumptionHandle once.
    {
        const { GeminiLiveAPI } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"]);
        const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.enableSessionResumption = true;
        const handleProbe = defineOneShot(api, "resumptionHandle", "  handle-42\n");
        assert.deepEqual(JSON.parse(JSON.stringify(api._buildSessionResumptionConfig())), {
            handle: "handle-42",
        });
        assert.equal(handleProbe.reads, 1);
    }

    // 4. startIdleTimer() reads lastActivityAt and idleTimeoutMs once at arm time and once per check().
    {
        let now = 10000;
        const timers = [];
        const cleared = [];
        const { GeminiLiveAPI } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            performance: { now: () => now },
            setTimeout: (fn, ms) => {
                timers.push({ fn, ms });
                return timers.length;
            },
            clearTimeout: (id) => {
                cleared.push(id);
            },
        });
        const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        const idleMessages = [];
        api.onIdleTimeout = (msg) => idleMessages.push(msg);

        // 4a. Arm time with keepActivity: true reads lastActivityAt and idleTimeoutMs once each.
        const armLastProbe = defineOneShot(api, "lastActivityAt", 7000);
        const armTimeoutProbe = defineOneShot(api, "idleTimeoutMs", 5000);
        api.startIdleTimer({ keepActivity: true });
        assert.equal(armLastProbe.reads, 1);
        assert.equal(armTimeoutProbe.reads, 1);
        assert.equal(timers.length, 1);
        assert.equal(timers[0].ms, 2000);

        // 4b. check() re-arm reads idleTimeoutMs and lastActivityAt once each.
        now = 11000;
        const rearmLastProbe = defineOneShot(api, "lastActivityAt", 8500);
        const rearmTimeoutProbe = defineOneShot(api, "idleTimeoutMs", 5000);
        timers[0].fn();
        assert.equal(rearmLastProbe.reads, 1);
        assert.equal(rearmTimeoutProbe.reads, 1);
        assert.equal(timers.length, 2);
        assert.equal(timers[1].ms, 2500);
        assert.equal(idleMessages.length, 0);

        // 4c. check() expiration reads idleTimeoutMs and lastActivityAt once each and uses current timeout in message.
        now = 16000;
        const expireLastProbe = defineOneShot(api, "lastActivityAt", 8500);
        const expireTimeoutProbe = defineOneShot(api, "idleTimeoutMs", 5000);
        timers[1].fn();
        assert.equal(expireLastProbe.reads, 1);
        assert.equal(expireTimeoutProbe.reads, 1);
        assert.deepEqual(idleMessages, ["Disconnected after 5 seconds without activity."]);
    }
});

test("_responseModalities(), _functionDeclarations(), and _buildRealtimeInputConfig() use single reads", () => {
    function defineOneShot(target, prop, value) {
        const probe = { reads: 0 };
        Object.defineProperty(target, prop, {
            configurable: true,
            get() {
                probe.reads++;
                return probe.reads === 1 ? value : undefined;
            },
        });
        return probe;
    }

    // 1. _responseModalities() reads responseModalities once for both array and non-array values.
    {
        const { GeminiLiveAPI } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"]);
        const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        const arrProbe = defineOneShot(api, "responseModalities", ["AUDIO", "VIDEO"]);
        assert.deepEqual(JSON.parse(JSON.stringify(api._responseModalities())), ["AUDIO", "VIDEO"]);
        assert.equal(arrProbe.reads, 1);

        const nonArrProbe = defineOneShot(api, "responseModalities", "AUDIO");
        assert.deepEqual(JSON.parse(JSON.stringify(api._responseModalities())), []);
        assert.equal(nonArrProbe.reads, 1);
    }

    // 2. _functionDeclarations() reads functionCallDefinition once for arrays, single objects, and falsy values.
    {
        const { GeminiLiveAPI } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"]);
        const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");

        const arrProbe = defineOneShot(api, "functionCallDefinition", [
            { name: "get_weather", description: "Weather lookup" },
            { name: "  " },
            null,
        ]);
        assert.deepEqual(JSON.parse(JSON.stringify(api._functionDeclarations())), [
            { name: "get_weather", description: "Weather lookup" },
        ]);
        assert.equal(arrProbe.reads, 1);

        const objProbe = defineOneShot(api, "functionCallDefinition", {
            name: "lookup_order",
            description: "Order lookup",
        });
        assert.deepEqual(JSON.parse(JSON.stringify(api._functionDeclarations())), [
            { name: "lookup_order", description: "Order lookup" },
        ]);
        assert.equal(objProbe.reads, 1);

        const falsyProbe = defineOneShot(api, "functionCallDefinition", null);
        assert.deepEqual(JSON.parse(JSON.stringify(api._functionDeclarations())), []);
        assert.equal(falsyProbe.reads, 1);
    }

    // 3. _buildRealtimeInputConfig() reads disableDetection and sibling VAD/interruption properties once each.
    {
        const { GeminiLiveAPI } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"]);
        const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");

        const disOnlyProbe = defineOneShot(api, "disableDetection", true);
        assert.deepEqual(JSON.parse(JSON.stringify(api._buildRealtimeInputConfig())), {
            automatic_activity_detection: { disabled: true },
        });
        assert.equal(disOnlyProbe.reads, 1);

        const startProbe = defineOneShot(api, "startSensitivity", "high");
        const endProbe = defineOneShot(api, "endSensitivity", "low");
        const disProbe = defineOneShot(api, "disableDetection", true);
        const intrProbe = defineOneShot(api, "disableInterruption", true);
        assert.deepEqual(JSON.parse(JSON.stringify(api._buildRealtimeInputConfig())), {
            automatic_activity_detection: {
                start_of_speech_sensitivity: "START_SENSITIVITY_HIGH",
                end_of_speech_sensitivity: "END_SENSITIVITY_LOW",
                disabled: true,
            },
            activity_handling: "NO_INTERRUPTION",
        });
        assert.equal(startProbe.reads, 1);
        assert.equal(endProbe.reads, 1);
        assert.equal(disProbe.reads, 1);
        assert.equal(intrProbe.reads, 1);

        const emptyStart = defineOneShot(api, "startSensitivity", "");
        const emptyEnd = defineOneShot(api, "endSensitivity", "");
        const emptyDis = defineOneShot(api, "disableDetection", false);
        const emptyIntr = defineOneShot(api, "disableInterruption", false);
        assert.equal(api._buildRealtimeInputConfig(), null);
        assert.equal(emptyStart.reads, 1);
        assert.equal(emptyEnd.reads, 1);
        assert.equal(emptyDis.reads, 1);
        assert.equal(emptyIntr.reads, 1);
    }
});

test("GeminiLiveAPI guards webRtcManager, options, endPoint, and G3RtcWebRtcManager reads", async () => {
    function defineOneShot(target, prop, value, { writable = false } = {}) {
        const probe = { reads: 0, writes: [] };
        Object.defineProperty(target, prop, {
            configurable: true,
            get() {
                probe.reads++;
                return probe.reads === 1 ? value : undefined;
            },
            ...(writable
                ? {
                      set(v) {
                          probe.writes.push(v);
                      },
                  }
                : {}),
        });
        return probe;
    }

    // 1. onReceiveMessage() guards throwing and one-shot webRtcManager and transportMode getters.
    {
        const { GeminiLiveAPI } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: FakeWebSocket,
        });
        const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.setTransportMode("webrtc");
        api.webSocket = new FakeWebSocket("ws://x/ws?session_id=s1");
        api.webSocket.readyState = FakeWebSocket.OPEN;
        const errors = [];
        let started = 0;
        api.onErrorMessage = (msg) => errors.push(msg);
        api.onConnectionStarted = () => {
            started++;
        };
        Object.defineProperty(api, "webRtcManager", {
            configurable: true,
            get() {
                throw new Error("webRtcManager boom");
            },
        });
        assert.doesNotThrow(() =>
            api.onReceiveMessage({
                data: JSON.stringify({
                    setupComplete: { rtcSetupComplete: { answerSdp: "v=0\r\n" } },
                }),
            })
        );
        assert.equal(started, 0);
        assert.equal(api.webSocket, null);
        assert.equal(errors.length, 1);
        assert.match(errors[0], /WebRTC answer negotiation failed: webRtcManager boom/);

        const api2 = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        api2.setTransportMode("webrtc");
        api2.webSocket = new FakeWebSocket("ws://x/ws?session_id=s2");
        api2.webSocket.readyState = FakeWebSocket.OPEN;
        const completed = [];
        const errors2 = [];
        let started2 = 0;
        api2.onErrorMessage = (msg) => errors2.push(msg);
        api2.onConnectionStarted = () => {
            started2++;
        };
        const rtcProbe = defineOneShot(api2, "webRtcManager", {
            completeSession(sdp) {
                completed.push(sdp);
            },
            close() {},
        });
        const modeProbe = defineOneShot(api2, "transportMode", "webrtc");
        api2.onReceiveMessage({
            data: JSON.stringify({
                setupComplete: { rtcSetupComplete: { answerSdp: "v=0\r\n" } },
            }),
        });
        assert.equal(rtcProbe.reads, 1);
        assert.equal(modeProbe.reads, 1);
        assert.deepEqual(completed, ["v=0\r\n"]);
        assert.equal(started2, 1);
        assert.deepEqual(errors2, []);
    }

    // 2. sendInitialSetupMessages() reads this.webRtcManager once.
    {
        const { GeminiLiveAPI } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: FakeWebSocket,
        });
        const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.setTransportMode("webrtc");
        const ws = new FakeWebSocket("ws://x/ws?session_id=s3");
        ws.readyState = FakeWebSocket.OPEN;
        api.webSocket = ws;
        const initiateCalls = [];
        const rtcProbe = defineOneShot(api, "webRtcManager", {
            async initiateSession(opts) {
                initiateCalls.push(JSON.parse(JSON.stringify(opts)));
                return "v=0\r\noffer\r\n";
            },
        });
        await api.sendInitialSetupMessages();
        assert.equal(rtcProbe.reads, 1);
        assert.deepEqual(initiateCalls, [{ wantsVideo: true }]);
        assert.equal(ws.sent.length, 1);
        assert.equal(ws.sent[0].setup.rtc_setup.offer_sdp, "v=0\r\noffer\r\n");
    }

    // 3. _teardownSession(options) and startIdleTimer(options) tolerate throwing option getters.
    {
        let now = 5000;
        const timers = [];
        const cleared = [];
        const { GeminiLiveAPI } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: FakeWebSocket,
            performance: { now: () => now },
            setTimeout: (fn, ms) => {
                timers.push({ fn, ms });
                return timers.length;
            },
            clearTimeout: (id) => {
                cleared.push(id);
            },
        });
        const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        const closedRtc = [];
        const abandoned = [];
        let closedWs = 0;
        api.webRtcManager = {
            close(opts) {
                closedRtc.push(JSON.parse(JSON.stringify(opts || {})));
            },
        };
        api.abandonSession = (sid) => abandoned.push(sid);
        api.sessionId = "sid-teardown";
        api.webSocket = {
            readyState: FakeWebSocket.CONNECTING,
            close() {
                closedWs++;
            },
        };
        api.setupTimer = 11;
        api.idleTimer = 12;
        Object.defineProperty(api, "transportMode", {
            configurable: true,
            get() {
                throw new Error("transportMode boom");
            },
        });
        assert.doesNotThrow(() =>
            api._teardownSession({
                get abandonConnecting() {
                    throw new Error("abandonConnecting boom");
                },
                get closeWebRtc() {
                    throw new Error("closeWebRtc boom");
                },
                get markClosed() {
                    throw new Error("markClosed boom");
                },
            })
        );
        assert.equal(api.webSocket, null);
        assert.equal(api.setupTimer, null);
        assert.equal(api.idleTimer, null);
        assert.equal(closedWs, 1);
        assert.deepEqual(abandoned, ["sid-teardown"]);
        assert.deepEqual(closedRtc, [{ markClosed: false }]);
        assert.deepEqual(cleared, [11, 12]);

        api.idleTimeoutMs = 10000;
        api.lastActivityAt = 1000;
        api.startIdleTimer({ keepActivity: true });
        const firstTimer = api.idleTimer;
        assert.equal(timers[0].ms, 6000);
        now = 7000;
        assert.doesNotThrow(() =>
            api.startIdleTimer({
                get keepActivity() {
                    throw new Error("keepActivity boom");
                },
            })
        );
        assert.ok(cleared.includes(firstTimer));
        assert.notEqual(api.idleTimer, firstTimer);
        assert.equal(api.lastActivityAt, 7000);
        assert.equal(timers[1].ms, 10000);
        api.clearIdleTimer();
    }

    // 4. Constructor reads G3RtcWebRtcManager once and handles throwing/non-function globals;
    //    initBackendService() reads this.endPoint once across normal, empty, and early-exp paths.
    {
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI", "globalThis"]);
        let ctorReads = 0;
        class FakeRtc {}
        Object.defineProperty(ctx.globalThis, "G3RtcWebRtcManager", {
            configurable: true,
            get() {
                ctorReads++;
                return ctorReads === 1 ? FakeRtc : undefined;
            },
        });
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        assert.equal(ctorReads, 1);
        assert.ok(api.webRtcManager instanceof FakeRtc);
        assert.equal(typeof api.webRtcManager.onConnectionFailed, "function");

        Object.defineProperty(ctx.globalThis, "G3RtcWebRtcManager", {
            configurable: true,
            get() {
                throw new Error("G3RtcWebRtcManager getter boom");
            },
        });
        const apiThrow = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        assert.equal(apiThrow.webRtcManager, null);

        Object.defineProperty(ctx.globalThis, "G3RtcWebRtcManager", {
            configurable: true,
            value: 123,
        });
        const apiNonFn = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        assert.equal(apiNonFn.webRtcManager, null);

        const posts = [];
        const apiNet = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        apiNet.postWithRetry = async (url, body) => {
            posts.push(JSON.parse(JSON.stringify(body)));
            return { project_id: "p1" };
        };

        // 4a. Normal one-shot endPoint getter.
        const epProbe = defineOneShot(apiNet, "endPoint", "autopush-common", { writable: true });
        await apiNet.initBackendService("sid-1", () => true);
        assert.equal(epProbe.reads, 1);
        assert.equal(posts[0].endpoint, "autopush-common");

        // 4b. Empty one-shot endPoint falls back to setApiHost(this.environment) without re-reading endPoint.
        apiNet.environment = "prod-us-rep";
        const emptyEpProbe = defineOneShot(apiNet, "endPoint", "", { writable: true });
        await apiNet.initBackendService("sid-2", () => true);
        assert.equal(emptyEpProbe.reads, 1);
        assert.equal(posts[1].endpoint, "aiplatform.us.rep.googleapis.com");

        // 4c. Early-exp model remaps endpoint and location with a single endPoint read.
        apiNet.model = "gemini-3.5-live-early-exp";
        const earlyEpProbe = defineOneShot(apiNet, "endPoint", "autopush-common", { writable: true });
        await apiNet.initBackendService("sid-3", () => true);
        assert.equal(earlyEpProbe.reads, 1);
        assert.equal(posts[2].endpoint, "autopush-aiplatform.sandbox.googleapis.com");
        assert.equal(posts[2].location, "us-central1");
    }
});

test("parseAll() guards Proxy array lengths, _buildToolsConfig() skips throwing NON_BLOCKING spreads, and postWithRetry() distinguishes abort(TypeError)", async () => {
    // 1. parseAll() survives Proxy arrays with throwing/one-shot length getters and revoked Proxies.
    {
        const badParts = new Proxy([], {
            get(target, prop) {
                if (prop === "length") throw new Error("parts length boom");
                return Reflect.get(target, prop);
            },
        });
        const badCalls = new Proxy([], {
            get(target, prop) {
                if (prop === "length") throw new Error("calls length boom");
                return Reflect.get(target, prop);
            },
        });
        const events = GeminiLiveResponseMessage.parseAll({
            setupComplete: { sessionId: "s-proxy" },
            toolCall: { functionCalls: badCalls },
            serverContent: { modelTurn: { parts: badParts }, turnComplete: true },
        });
        assert.deepEqual(
            plain(events.map((e) => e.type)),
            ["SETUP COMPLETE", "END_OF_TURN"]
        );
        assert.equal(events[0].sessionId, "s-proxy");

        // Revoked Proxies for array fields and individual functionCall entries do not throw.
        const revParts = Proxy.revocable([], {});
        const revCalls = Proxy.revocable([], {});
        const revEntry = Proxy.revocable({ name: "revoked" }, {});
        revParts.revoke();
        revCalls.revoke();
        revEntry.revoke();
        assert.deepEqual(
            plain(
                GeminiLiveResponseMessage.parseAll({
                    toolCall: { functionCalls: revCalls.proxy },
                    serverContent: { modelTurn: { parts: revParts.proxy }, turnComplete: true },
                }).map((e) => e.type)
            ),
            ["END_OF_TURN"]
        );
        const mixedCalls = GeminiLiveResponseMessage.parseAll({
            toolCall: { functionCalls: [revEntry.proxy, { name: "goodFn" }] },
        });
        assert.equal(mixedCalls.length, 1);
        assert.equal(mixedCalls[0].type, "FUNCTION_CALL");
        assert.deepEqual(plain(mixedCalls[0].data), [{ name: "goodFn" }]);

        // One-shot Proxy length getter is read once and still emits the element.
        let lenReads = 0;
        const oneShotParts = new Proxy([{ text: "hello" }], {
            get(target, prop) {
                if (prop === "length") {
                    lenReads++;
                    if (lenReads > 1) throw new Error("length read twice");
                    return target.length;
                }
                return Reflect.get(target, prop);
            },
        });
        const parsedOneShot = GeminiLiveResponseMessage.parseAll({
            serverContent: { modelTurn: { parts: oneShotParts } },
        });
        assert.equal(lenReads, 1);
        assert.deepEqual(
            plain(parsedOneShot.map((e) => [e.type, e.data])),
            [["TEXT", "hello"]]
        );
    }

    // 2. _buildToolsConfig() isolates throwing enumerable getters when spreading NON_BLOCKING declarations.
    {
        const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.toolBehavior = "NON_BLOCKING";
        const badDecl = { name: "badFn" };
        Object.defineProperty(badDecl, "parameters", {
            enumerable: true,
            get() {
                throw new Error("parameters boom");
            },
        });
        const goodDecl = { name: "goodFn", description: "valid" };

        // Only throwing declaration -> omitted cleanly (no empty function_declarations wrapper).
        api.setFunctionCall([badDecl]);
        assert.equal(api._buildToolsConfig(), null);

        // With Google Search enabled -> preserves googleSearch without empty function_declarations.
        api.googleSearchEnabled = true;
        assert.deepEqual(plain(api._buildToolsConfig()), [{ googleSearch: {} }]);

        // Mixed throwing + valid declarations -> keeps valid declaration with NON_BLOCKING.
        api.googleSearchEnabled = false;
        api.setFunctionCall([badDecl, goodDecl]);
        assert.deepEqual(plain(api._buildToolsConfig()), [
            {
                function_declarations: [{ name: "goodFn", description: "valid", behavior: "NON_BLOCKING" }],
            },
        ]);
    }

    // 3. postWithRetry() distinguishes caller abort(TypeError) from genuine network TypeErrors,
    //    preserves serializationError exclusion, and guards throwing instanceof Proxies.
    {
        // 3a. In-flight abort with a same-realm TypeError marks abortedInFlight: true and abandons session.
        const { api } = apiWithFetch(() => "hang");
        const ac = new AbortController();
        const abortErr = new TypeError("caller aborted with TypeError");
        const p = api.postWithRetry("/api/control", { command: "connect" }, { signal: ac.signal });
        await new Promise((resolve) => setImmediate(resolve));
        ac.abort(abortErr);
        await assert.rejects(
            () => p,
            (err) => err.cancelled === true && err.abortedInFlight === true && err.timeouts === 0
        );

        // initBackendService() abandons the session when aborted in-flight with a TypeError.
        const abandoned = [];
        api.abandonSession = (sid) => abandoned.push(sid);
        const ac2 = new AbortController();
        const initPromise = api.initBackendService("sid-abort-typeerror", () => true, ac2.signal);
        await new Promise((resolve) => setImmediate(resolve));
        ac2.abort(new TypeError("disconnect TypeError"));
        await assert.rejects(() => initPromise, /Could not start the session/);
        assert.deepEqual(abandoned, ["sid-abort-typeerror"]);

        // 3b. Genuine network TypeError while signal aborted with a different reason stays abortedInFlight: false.
        const netAc = new AbortController();
        const { api: netApi } = apiWithFetch(() => {
            netAc.abort(new TypeError("different abort TypeError"));
            return "network";
        });
        const netAbandoned = [];
        netApi.abandonSession = (sid) => netAbandoned.push(sid);
        await assert.rejects(
            () => netApi.postWithRetry("/api/control", { command: "connect" }, { signal: netAc.signal }),
            (err) => err.cancelled === true && err.abortedInFlight === false && err.timeouts === 0
        );
        const netAc2 = new AbortController();
        const { api: netApi2 } = apiWithFetch(() => {
            netAc2.abort(new TypeError("different abort TypeError"));
            return "network";
        });
        netApi2.abandonSession = (sid) => netAbandoned.push(sid);
        await assert.rejects(
            () => netApi2.initBackendService("sid-net-typeerror", () => true, netAc2.signal),
            /Could not start the session/
        );
        assert.deepEqual(netAbandoned, []);

        // 3c. Signal aborted with TypeError inside toJSON() keeps abortedInFlight: false (fetch never ran).
        const { api: serApi, posts: serPosts } = apiWithFetch(() => ({ text: JSON.stringify({ ok: true }) }));
        const serAc = new AbortController();
        const serErr = new TypeError("aborted in toJSON");
        await assert.rejects(
            () =>
                serApi.postWithRetry(
                    "/api/control",
                    {
                        toJSON() {
                            serAc.abort(serErr);
                            throw serErr;
                        },
                    },
                    { attempts: 3, signal: serAc.signal }
                ),
            (err) => err.cancelled === true && err.abortedInFlight === false && err.timeouts === 0
        );
        assert.equal(serPosts.length, 0);

        // 3d. Proxy error whose getPrototypeOf trap throws does not crash instanceof TypeError.
        const proxyErr = new Proxy(
            { message: "proxy boom" },
            {
                getPrototypeOf() {
                    throw new Error("getPrototypeOf boom");
                },
            }
        );
        serApi.sendPostRequest = async () => {
            throw proxyErr;
        };
        await assert.rejects(
            () => serApi.postWithRetry("/api/control", { command: "connect" }, { attempts: 1 }),
            (err) => err === proxyErr && err.timeouts === 0
        );
    }
});

test("takeAutoResume(), updateBandwidthUsage(), and fetchJson() use single property reads", async () => {
    function defineOneShot(target, prop, value, { writable = false } = {}) {
        const probe = { reads: 0, writes: [] };
        Object.defineProperty(target, prop, {
            configurable: true,
            get() {
                probe.reads++;
                return probe.reads === 1 ? value : undefined;
            },
            ...(writable
                ? {
                      set(v) {
                          probe.writes.push(v);
                      },
                  }
                : {}),
        });
        return probe;
    }

    // 1. takeAutoResume() reads this.autoResumeTimes once on both allow and rate-limited paths.
    {
        const fake = { now: 100000 };
        const { GeminiLiveAPI: API } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            performance: { now: () => fake.now },
        });
        const api = new API("ws://x/ws", "/api/control", "/api/post_endpoint");

        const allowProbe = defineOneShot(api, "autoResumeTimes", [1000, 99000], { writable: true });
        assert.equal(api.takeAutoResume(), true);
        assert.equal(allowProbe.reads, 1);
        assert.equal(allowProbe.writes.length, 1);
        assert.deepEqual(plain(allowProbe.writes[0]), [99000, 100000]);

        const limitProbe = defineOneShot(api, "autoResumeTimes", [97000, 98000, 99000], { writable: true });
        assert.equal(api.takeAutoResume(), false);
        assert.equal(limitProbe.reads, 1);
        assert.equal(limitProbe.writes.length, 1);
        assert.deepEqual(plain(limitProbe.writes[0]), [97000, 98000, 99000]);
    }

    // 2. updateBandwidthUsage() reads this.intervalId once and reads this.history once per tick.
    {
        const intervals = [];
        const dom = {
            "upload-speed": { textContent: "" },
            "download-speed": { textContent: "" },
        };
        const { GeminiLiveAPI: API } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            setInterval: (fn, ms) => {
                intervals.push({ fn, ms });
                return intervals.length;
            },
            clearInterval: () => {},
            document: { getElementById: (id) => dom[id] || null },
        });

        // 2a. Already-running intervalId (including 0) is read once and does not schedule a duplicate interval.
        const runningApi = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
        const idProbe = defineOneShot(runningApi, "intervalId", 0, { writable: true });
        runningApi.updateBandwidthUsage();
        assert.equal(idProbe.reads, 1);
        assert.equal(intervals.length, 0);

        // 2b. Tick pushes stats and trims >60 entries with a single this.history read per tick.
        const api = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.updateBandwidthUsage();
        assert.equal(intervals.length, 1);
        const tick = intervals[0].fn;

        const shortHistory = [];
        const shortProbe = defineOneShot(api, "history", shortHistory);
        api.bytesOut = 2048;
        api.bytesIn = 1024;
        tick();
        assert.equal(shortProbe.reads, 1);
        assert.equal(shortHistory.length, 1);
        assert.equal(shortHistory[0].uploadKbps, 1);
        assert.equal(shortHistory[0].downloadKbps, 0.5);
        assert.equal(dom["upload-speed"].textContent, "1.00");
        assert.equal(dom["download-speed"].textContent, "0.50");
        assert.equal(api.bytesOut, 0);
        assert.equal(api.bytesIn, 0);

        const fullHistory = Array.from({ length: 60 }, (_, i) => ({
            uploadKbps: i,
            downloadKbps: 0,
            totalKbps: i,
        }));
        const fullProbe = defineOneShot(api, "history", fullHistory);
        api.bytesOut = 4096;
        api.bytesIn = 0;
        tick();
        assert.equal(fullProbe.reads, 1);
        assert.equal(fullHistory.length, 60);
        assert.equal(fullHistory[0].uploadKbps, 1);
        assert.equal(fullHistory[59].uploadKbps, 2);
    }

    // 3. fetchJson() reads response.status once when constructing HTTP errors.
    {
        let nextResponse;
        const { GeminiLiveAPI: API } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            fetch: async () => nextResponse,
        });
        const api = new API("ws://x/ws", "/api/control", "/api/post_endpoint");

        const jsonResp = {
            ok: false,
            statusText: "Service Unavailable",
            json: async () => ({ error: "overloaded" }),
        };
        const statusProbe1 = defineOneShot(jsonResp, "status", 503);
        nextResponse = jsonResp;
        await assert.rejects(
            () => api.fetchJson("/api/control", { command: "connect" }),
            (err) => err.name === "Error" && err.message === "HTTP 503: overloaded" && err.status === 503
        );
        assert.equal(statusProbe1.reads, 1);

        const textResp = {
            ok: false,
            statusText: "Bad Gateway",
            json: async () => {
                throw new SyntaxError("not json");
            },
        };
        const statusProbe2 = defineOneShot(textResp, "status", 502);
        nextResponse = textResp;
        await assert.rejects(
            () => api.fetchJson("/api/control", { command: "connect" }),
            (err) => err.name === "Error" && err.message === "HTTP 502: Bad Gateway" && err.status === 502
        );
        assert.equal(statusProbe2.reads, 1);
    }
});

test("setupWebSocketToService(), sendInitialSetupMessages(), and postWithRetry() use single property reads", async () => {
    function defineOneShot(target, prop, value) {
        const probe = { reads: 0 };
        Object.defineProperty(target, prop, {
            configurable: true,
            get() {
                probe.reads++;
                return probe.reads === 1 ? value : undefined;
            },
        });
        return probe;
    }

    // 1. setupWebSocketToService() reads this.proxyUrl once (logging + URL construction).
    {
        const openedUrls = [];
        class RecordingWebSocket {
            constructor(url) {
                openedUrls.push(String(url));
                this.readyState = 1;
            }
            send() {}
            close() {}
        }
        const { GeminiLiveAPI: API } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: RecordingWebSocket,
            setTimeout: () => 1,
            clearTimeout: () => {},
            setInterval: () => 1,
            clearInterval: () => {},
        });
        const api = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.sessionId = "sid-proxy-url";
        const proxyProbe = defineOneShot(api, "proxyUrl", "ws://example.test/ws");
        api.setupWebSocketToService();
        assert.equal(proxyProbe.reads, 1);
        assert.deepEqual(openedUrls, ["ws://example.test/ws?session_id=sid-proxy-url"]);
        api.disconnect();
    }

    // 2. sendInitialSetupMessages() reads this.responseModalities once across generation_config,
    //    avatar_config, and WebRTC wantsVideo.
    {
        const sent = [];
        const ws = {
            readyState: 1,
            send(msg) {
                sent.push(JSON.parse(msg));
            },
            close() {},
        };
        const initCalls = [];
        const { GeminiLiveAPI: API } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: { OPEN: 1 },
        });
        const api = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.setProjectId("proj-1");
        api.setLocation("us-central1");
        api.setModel("gemini-3.8-live");
        api.setTransportMode("webrtc");
        api.webRtcManager = {
            async initiateSession(opts) {
                initCalls.push(opts);
                return "v=0\r\n";
            },
            close() {},
        };
        api.webSocket = ws;
        const modalitiesProbe = defineOneShot(api, "responseModalities", ["AUDIO", "VIDEO"]);
        await api.sendInitialSetupMessages(ws);
        assert.equal(modalitiesProbe.reads, 1);
        assert.deepEqual(plain(initCalls), [{ wantsVideo: true }]);
        assert.equal(sent.length, 1);
        assert.deepEqual(sent[0].setup.generation_config.response_modalities, ["AUDIO", "VIDEO"]);
        assert.deepEqual(sent[0].setup.avatar_config, { avatar_name: "Piper" });
        assert.deepEqual(sent[0].setup.rtc_setup, { offer_sdp: "v=0\r\n" });
    }

    // 3. postWithRetry() reuses already-read cancelled, status, and serializationError metadata
    //    when wrapping frozen error objects in withTimeouts().
    {
        let nextError;
        const { GeminiLiveAPI: API } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"]);
        const api = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.sendPostRequest = async () => {
            throw nextError;
        };

        // 3a. Frozen cancelled error: cancelled is read once, not re-read in withTimeouts().
        const cancelledErr = {};
        const cancelledProbe = defineOneShot(cancelledErr, "cancelled", true);
        Object.defineProperty(cancelledErr, "message", { value: "cancelled by user" });
        Object.freeze(cancelledErr);
        nextError = cancelledErr;
        await assert.rejects(
            () => api.postWithRetry("/api/control", {}, { attempts: 1 }),
            (err) => err !== cancelledErr && err.cancelled === true && err.timeouts === 0
        );
        assert.equal(cancelledProbe.reads, 1);

        // 3b. Frozen HTTP error with one-shot status and serializationError getters: each read once.
        const httpErr = {};
        const cancelledProbe2 = defineOneShot(httpErr, "cancelled", false);
        const statusProbe = defineOneShot(httpErr, "status", 400);
        const serProbe = defineOneShot(httpErr, "serializationError", true);
        Object.defineProperty(httpErr, "message", { value: "bad payload" });
        Object.freeze(httpErr);
        nextError = httpErr;
        await assert.rejects(
            () => api.postWithRetry("/api/control", {}, { attempts: 2 }),
            (err) =>
                err !== httpErr &&
                err.cancelled === undefined &&
                err.status === 400 &&
                err.serializationError === true &&
                err.timeouts === 0
        );
        assert.equal(cancelledProbe2.reads, 1);
        assert.equal(statusProbe.reads, 1);
        assert.equal(serProbe.reads, 1);
    }
});

test("sendInitialSetupMessages()/_buildGenerationConfig(), webSocket.onclose, and calculateByteSize() use single reads", async () => {
    function defineOneShot(target, prop, value) {
        const probe = { reads: 0 };
        Object.defineProperty(target, prop, {
            configurable: true,
            get() {
                probe.reads++;
                return probe.reads === 1 ? value : undefined;
            },
        });
        return probe;
    }

    // 1. sendInitialSetupMessages() reads this.enableS2ST once and shares it with _buildGenerationConfig().
    {
        const sent = [];
        const ws = {
            readyState: 1,
            send(msg) {
                sent.push(JSON.parse(msg));
            },
            close() {},
        };
        const { GeminiLiveAPI: API } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: { OPEN: 1 },
        });
        const api = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.setProjectId("proj-1");
        api.setLocation("us-central1");
        api.setModel("gemini-3.8-live");
        api.setVoice("Puck", "en-US");
        api.setS2ST(true, "es-ES");
        api.webSocket = ws;
        const s2stProbe = defineOneShot(api, "enableS2ST", true);

        await api.sendInitialSetupMessages(ws);
        assert.equal(s2stProbe.reads, 1);
        assert.equal(sent.length, 1);
        assert.equal(sent[0].setup.generation_config.speech_config.language_code, "es-ES");
        assert.equal(sent[0].setup.enable_speech_to_speech_translation, true);

        // Direct _buildGenerationConfig() without a second argument still reads this.enableS2ST once.
        const s2stDirectProbe = defineOneShot(api, "enableS2ST", true);
        const genConfig = api._buildGenerationConfig(["AUDIO"]);
        assert.equal(s2stDirectProbe.reads, 1);
        assert.equal(genConfig.speech_config.language_code, "es-ES");
    }

    // 2. setupWebSocketToService() webSocket.onclose reads this.transportMode once across initial
    //    WebRTC teardown and the 1001 onReconnectNeeded error handler (both sync throw and async reject).
    for (const mode of ["sync", "async"]) {
        let lastWs;
        class FakeWebSocket {
            constructor() {
                this.readyState = 1;
                lastWs = this;
            }
            send() {}
            close() {}
        }
        const { GeminiLiveAPI: API } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: FakeWebSocket,
            setTimeout: () => 1,
            clearTimeout: () => {},
            setInterval: () => 1,
            clearInterval: () => {},
        });
        const api = new API("ws://example.test/ws", "/api/control", "/api/post_endpoint");
        api.sessionId = `sid-onclose-${mode}`;
        api.setResumption(true, "handle-1");
        api.latestResumptionHandle = "handle-1";
        api.setTransportMode("webrtc");
        const closeCalls = [];
        const reportedErrors = [];
        api._closeWebRtcManager = (opts) => closeCalls.push(opts);
        api.onErrorMessage = (msg) => reportedErrors.push(msg);
        api.onReconnectNeeded =
            mode === "sync"
                ? () => {
                      throw new Error("sync resume boom");
                  }
                : () => Promise.reject(new Error("async resume boom"));

        api.setupWebSocketToService();
        api.isSetupComplete = true;
        const transportProbe = defineOneShot(api, "transportMode", "webrtc");

        lastWs.onclose({ code: 1001, reason: "redeploy" });
        await new Promise((r) => setImmediate(r));

        assert.equal(transportProbe.reads, 1);
        assert.deepEqual(plain(closeCalls), [
            { keepLocalMedia: true, markClosed: true },
            { markClosed: true },
        ]);
        assert.equal(reportedErrors.length, 1);
        assert.ok(reportedErrors[0].includes(`${mode} resume boom`));
    }

    // 3. calculateByteSize() invokes Object.prototype.toString.call(data) at most once for Blob/File-like
    //    objects, throwing Symbol.toStringTag getters, and objects whose instanceof ArrayBuffer throws.
    {
        const { GeminiLiveAPI: API } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"]);
        const api = new API("ws://x/ws", "/api/control", "/api/post_endpoint");

        // 3a. One-shot Symbol.toStringTag returning "Blob".
        let blobTagReads = 0;
        const blobLike = {
            size: 1234,
            get [Symbol.toStringTag]() {
                blobTagReads++;
                return blobTagReads === 1 ? "Blob" : undefined;
            },
        };
        assert.equal(api.calculateByteSize(blobLike), 1234);
        assert.equal(blobTagReads, 1);

        // 3b. One-shot Symbol.toStringTag returning "File".
        let fileTagReads = 0;
        const fileLike = {
            size: 5678,
            get [Symbol.toStringTag]() {
                fileTagReads++;
                return fileTagReads === 1 ? "File" : undefined;
            },
        };
        assert.equal(api.calculateByteSize(fileLike), 5678);
        assert.equal(fileTagReads, 1);

        // 3c. Throwing Symbol.toStringTag getter is read once and returns 0.
        let throwingTagReads = 0;
        const throwingTagObj = {
            size: 99,
            get [Symbol.toStringTag]() {
                throwingTagReads++;
                throw new Error("tag boom");
            },
        };
        assert.equal(api.calculateByteSize(throwingTagObj), 0);
        assert.equal(throwingTagReads, 1);

        // 3d. Proxy whose getPrototypeOf throws during `instanceof ArrayBuffer` still detects
        //     a one-shot Symbol.toStringTag === "Blob" in the Blob check with 1 tag read.
        let proxyTagReads = 0;
        const protoThrowBlob = new Proxy(
            { size: 42 },
            {
                getPrototypeOf() {
                    throw new Error("proto boom");
                },
                get(target, prop, receiver) {
                    if (prop === Symbol.toStringTag) {
                        proxyTagReads++;
                        return proxyTagReads === 1 ? "Blob" : undefined;
                    }
                    return Reflect.get(target, prop, receiver);
                },
            }
        );
        assert.equal(api.calculateByteSize(protoThrowBlob), 42);
        assert.equal(proxyTagReads, 1);
    }
});

test("toFunctionDeclarations(), _functionDeclarations(), _responseModalities(), httpErrorDetail(), prepare(), and fetchJson() guard revoked and throwing Proxy arrays", async () => {
    const makeRevoked = (target = []) => {
        const pair = Proxy.revocable(target, {});
        pair.revoke();
        return pair.proxy;
    };

    // 1. _functionDeclarations(): revoked Proxy, throwing/non-finite length, throwing slot, revoked element.
    {
        const { GeminiLiveAPI: API } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"]);

        const apiRevoked = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
        apiRevoked.functionCallDefinition = makeRevoked([{ name: "fn" }]);
        assert.deepEqual(plain(apiRevoked._functionDeclarations()), []);

        const apiThrowingLen = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
        apiThrowingLen.functionCallDefinition = new Proxy([{ name: "fn" }], {
            get(target, prop) {
                if (prop === "length") throw new Error("fc length boom");
                return Reflect.get(target, prop);
            },
        });
        assert.deepEqual(plain(apiThrowingLen._functionDeclarations()), []);

        const apiInfLen = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
        apiInfLen.functionCallDefinition = new Proxy([{ name: "fn" }], {
            get(target, prop) {
                if (prop === "length") return Infinity;
                return Reflect.get(target, prop);
            },
        });
        assert.deepEqual(plain(apiInfLen._functionDeclarations()), []);

        const apiThrowingSlot = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
        apiThrowingSlot.functionCallDefinition = new Proxy([{ name: "bad" }, { name: "ok" }], {
            get(target, prop) {
                if (prop === "0") throw new Error("slot 0 boom");
                return Reflect.get(target, prop);
            },
        });
        assert.deepEqual(plain(apiThrowingSlot._functionDeclarations()), [{ name: "ok" }]);

        const apiRevokedElem = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
        apiRevokedElem.functionCallDefinition = [makeRevoked({ name: "rev" }), { name: "ok" }];
        assert.deepEqual(plain(apiRevokedElem._functionDeclarations()), [{ name: "ok" }]);
    }

    // 2. toFunctionDeclarations(): revoked Proxies across json, tools, entry, function, camel/snake wrappers,
    //    and non-finite Proxy lengths.
    {
        const { GeminiLiveAPI: API } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"]);
        const api = new API("ws://x/ws", "/api/control", "/api/post_endpoint");

        const topRevoked = makeRevoked([{ name: "fn" }]);
        const topOut = API.toFunctionDeclarations(topRevoked);
        assert.equal(topOut.length, 1);
        assert.equal(topOut[0], topRevoked);
        api.setFunctionCall(topOut);
        assert.deepEqual(plain(api._functionDeclarations()), []);

        const toolsRevoked = { tools: makeRevoked([{ name: "fn" }]) };
        assert.equal(API.toFunctionDeclarations(toolsRevoked).length, 1);

        const elemRevoked = makeRevoked({ name: "rev" });
        const elemOut = API.toFunctionDeclarations([elemRevoked, { name: "keep" }]);
        assert.equal(elemOut.length, 2);
        assert.equal(elemOut[0], elemRevoked);
        assert.deepEqual(plain(elemOut[1]), { name: "keep" });

        const fnRevoked = makeRevoked({ name: "fn" });
        const fnWrapper = { type: "function", function: fnRevoked };
        const fnOut = API.toFunctionDeclarations(fnWrapper);
        assert.equal(fnOut.length, 1);
        assert.equal(fnOut[0], fnWrapper);

        assert.deepEqual(
            plain(
                API.toFunctionDeclarations({
                    functionDeclarations: makeRevoked([{ name: "a" }]),
                    function_declarations: [{ name: "snake_ok" }],
                })
            ),
            [{ name: "snake_ok" }]
        );
        assert.deepEqual(
            plain(
                API.toFunctionDeclarations({
                    functionDeclarations: [{ name: "camel_ok" }],
                    function_declarations: makeRevoked([{ name: "b" }]),
                })
            ),
            [{ name: "camel_ok" }]
        );

        const infProxy = new Proxy([{ name: "fn" }], {
            get(target, prop) {
                if (prop === "length") return Infinity;
                return Reflect.get(target, prop);
            },
        });
        assert.deepEqual(plain(API.toFunctionDeclarations(infProxy)), []);
    }

    // 3. _responseModalities(), _buildGenerationConfig(), _buildAvatarConfig(), sendInitialSetupMessages():
    //    revoked Proxy, throwing .includes, throwing .length/slot, and direct-arg Proxy safety.
    {
        const sent = [];
        const ws = {
            readyState: 1,
            send(msg) {
                sent.push(JSON.parse(msg));
            },
            close() {},
        };
        const initCalls = [];
        const { GeminiLiveAPI: API } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: { OPEN: 1 },
        });
        const api = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.setProjectId("proj-1");
        api.setLocation("us-central1");
        api.setModel("gemini-3.8-live");
        api.setTransportMode("webrtc");
        api.webRtcManager = {
            async initiateSession(opts) {
                initCalls.push(opts);
                return "v=0\r\n";
            },
            close() {},
        };
        api.webSocket = ws;

        const revokedMod = makeRevoked(["VIDEO"]);
        api.responseModalities = revokedMod;
        assert.deepEqual(plain(api._responseModalities()), []);
        assert.deepEqual(plain(api._buildGenerationConfig().response_modalities), []);
        assert.equal(api._buildAvatarConfig(), null);
        assert.deepEqual(plain(api._buildGenerationConfig(revokedMod).response_modalities), []);
        assert.equal(api._buildAvatarConfig(revokedMod), null);

        const badIncludes = new Proxy(["AUDIO", "VIDEO"], {
            get(target, prop) {
                if (prop === "includes") throw new Error("includes getter boom");
                return Reflect.get(target, prop);
            },
        });
        api.responseModalities = badIncludes;
        assert.deepEqual(plain(api._responseModalities()), ["AUDIO", "VIDEO"]);
        assert.deepEqual(plain(api._buildAvatarConfig()), { avatar_name: "Piper" });
        assert.deepEqual(plain(api._buildAvatarConfig(badIncludes)), { avatar_name: "Piper" });
        await api.sendInitialSetupMessages(ws);
        assert.deepEqual(plain(initCalls), [{ wantsVideo: true }]);
        assert.equal(sent.length, 1);
        assert.deepEqual(sent[0].setup.generation_config.response_modalities, ["AUDIO", "VIDEO"]);
        assert.deepEqual(sent[0].setup.avatar_config, { avatar_name: "Piper" });

        const partialSlotProxy = new Proxy(["BAD", "VIDEO"], {
            get(target, prop) {
                if (prop === "0") throw new Error("slot 0 boom");
                return Reflect.get(target, prop);
            },
        });
        api.responseModalities = partialSlotProxy;
        assert.deepEqual(plain(api._responseModalities()), ["VIDEO"]);
        assert.deepEqual(plain(api._buildAvatarConfig()), { avatar_name: "Piper" });
    }

    // 4. httpErrorDetail(), fetchJson(), postWithRetry(), and prepare(): revoked Proxies do not
    //    throw TypeError or cause HTTP 4xx retries.
    {
        const { GeminiLiveAPI: API, httpErrorDetail } = loadScript(
            "gemini-live-api.js",
            ["GeminiLiveAPI", "httpErrorDetail"],
            { AbortController, setTimeout, clearTimeout }
        );
        assert.equal(httpErrorDetail(makeRevoked({ error: "x" }), "  Bad Request "), "Bad Request");
        assert.equal(httpErrorDetail({ error: makeRevoked({ message: "x" }) }, "Bad Request"), "Bad Request");

        const http400Responses = [
            // Revoked nested `error` field in JSON object.
            () => ({
                ok: false,
                status: 400,
                statusText: "Bad Request",
                headers: { get: () => "application/json" },
                json: async () => ({ error: makeRevoked({ message: "bad" }) }),
            }),
            // Top-level body revoked immediately after response.json() settles.
            () => {
                const pair = Proxy.revocable({ error: "bad" }, {});
                return {
                    get ok() {
                        pair.revoke();
                        return false;
                    },
                    status: 400,
                    statusText: "Bad Request",
                    headers: { get: () => "application/json" },
                    json: async () => pair.proxy,
                };
            },
        ];

        for (const makeResponse of http400Responses) {
            let fetches = 0;
            const timers = [];
            const { GeminiLiveAPI: FetchAPI } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
                AbortController,
                setTimeout: (fn, ms) => timers.push({ fn, ms, cleared: false }),
                clearTimeout: (id) => {
                    if (timers[id - 1]) timers[id - 1].cleared = true;
                },
                fetch: async () => {
                    fetches++;
                    return makeResponse();
                },
            });
            const api = new FetchAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
            const err = await api
                .postWithRetry("/api/control", { command: "connect" }, { attempts: 4 })
                .then(
                    () => null,
                    (e) => e
                );
            assert.ok(err && typeof err === "object");
            assert.equal(err.status, 400);
            assert.equal(err.message, "HTTP 400: Bad Request");
            assert.equal(fetches, 1);
            assert.ok(timers.every((t) => t.cleared));
        }

        // fetchJson() with 200 OK whose body is revoked after response.json() reports non-JSON
        // cleanly instead of throwing a raw Proxy IsArray TypeError.
        const pair200 = Proxy.revocable({ project_id: "p1", idle_timeout_s: 30 }, {});
        const { GeminiLiveAPI: OkAPI } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            AbortController,
            setTimeout: () => 1,
            clearTimeout: () => {},
            fetch: async () => ({
                get ok() {
                    pair200.revoke();
                    return true;
                },
                status: 200,
                statusText: "OK",
                headers: { get: () => "application/json" },
                json: async () => pair200.proxy,
            }),
        });
        const okApi = new OkAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        await assert.rejects(
            () => okApi.fetchJson("/api/control", { command: "connect" }),
            /the server's reply wasn't JSON \(HTTP 200, application\/json\)/
        );

        // prepare() tolerates a control Proxy revoked after initBackendService() settles.
        const pairCtrl = Proxy.revocable({ project_id: "p1", idle_timeout_s: 30 }, {});
        const apiRevCtrl = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
        apiRevCtrl.setProjectId("existing-proj");
        apiRevCtrl.initBackendService = async () => pairCtrl.proxy;
        apiRevCtrl.setupFuncDeclarationToService = async () => {};
        let attemptReads = 0;
        Object.defineProperty(apiRevCtrl, "connectAttempt", {
            configurable: true,
            get() {
                attemptReads++;
                // Read 1: default arg; Read 2: before initBackendService; Read 3: right after await initBackendService.
                if (attemptReads === 3) pairCtrl.revoke();
                return 0;
            },
        });
        const prepared = await apiRevCtrl.prepare();
        assert.equal(prepared, true);
        assert.equal(apiRevCtrl.projectId, "existing-proj");
        assert.equal(apiRevCtrl.idleTimeoutMs, 0);

        // prepare() also tolerates throwing project_id / idle_timeout_s getters on control object.
        const throwingControl = {
            get project_id() {
                throw new Error("project_id boom");
            },
            get idle_timeout_s() {
                throw new Error("idle_timeout_s boom");
            },
        };
        const apiThrowCtrl = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
        apiThrowCtrl.setProjectId("keep-proj");
        apiThrowCtrl.initBackendService = async () => throwingControl;
        apiThrowCtrl.setupFuncDeclarationToService = async () => {};
        assert.equal(await apiThrowCtrl.prepare(), true);
        assert.equal(apiThrowCtrl.projectId, "keep-proj");
        assert.equal(apiThrowCtrl.idleTimeoutMs, 0);
    }
});

test("onReceiveMessage(), fallBackToWebSocketMedia(), resume(), and setupWebSocketToService() guard hostile transportMode accessors", async () => {
    const makeLocalCtx = () => {
        const localTimers = [];
        const localIntervals = [];
        const sockets = [];
        class LocalWS extends FakeWebSocket {
            constructor(url) {
                super();
                this.url = String(url);
                this.closed = 0;
                sockets.push(this);
            }
            close(code = 1000) {
                this.closed++;
                this.readyState = LocalWS.CLOSED;
                if (typeof this.onclose === "function") {
                    this.onclose({ code, reason: "" });
                }
            }
        }
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: LocalWS,
            AbortController,
            document: { getElementById: () => null },
            setTimeout: (fn, ms) => {
                localTimers.push({ fn, ms, cleared: false });
                return localTimers.length;
            },
            clearTimeout: (id) => {
                if (localTimers[id - 1]) localTimers[id - 1].cleared = true;
            },
            setInterval: (fn, ms) => {
                localIntervals.push({ fn, ms, cleared: false });
                return localIntervals.length;
            },
            clearInterval: (id) => {
                if (localIntervals[id - 1]) localIntervals[id - 1].cleared = true;
            },
        });
        return { ctx, LocalWS, localTimers, localIntervals, sockets };
    };

    // 1. onReceiveMessage(): throwing this.transportMode getter on SETUP COMPLETE (with and
    //    without answerSdp) tears down the session, closes WebRTC once, reports the error,
    //    and skips onReceiveResponse, onConnectionStarted, and trailing events.
    for (const testCase of [
        {
            name: "without answerSdp",
            payload: { setupComplete: {}, serverContent: { turnComplete: true } },
            expectedError: /Could not switch media to the WebSocket: transportMode boom/,
        },
        {
            name: "with answerSdp",
            payload: {
                setupComplete: { rtcSetupComplete: { answerSdp: "v=0\r\n" } },
                serverContent: { turnComplete: true },
            },
            expectedError: /WebRTC answer negotiation failed: transportMode boom/,
        },
    ]) {
        const { ctx, LocalWS } = makeLocalCtx();
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        const ws = new LocalWS("ws://x/ws?session_id=s1");
        api.webSocket = ws;
        api.setupTimer = 1;
        let rtcCloses = 0;
        api.webRtcManager = { close: () => rtcCloses++ };
        const received = [];
        const errors = [];
        let started = 0;
        api.onReceiveResponse = (m) => received.push(m.type);
        api.onConnectionStarted = () => started++;
        api.onErrorMessage = (msg) => errors.push(msg);
        Object.defineProperty(api, "transportMode", {
            configurable: true,
            get() {
                throw new Error("transportMode boom");
            },
        });

        assert.doesNotThrow(
            () => api.onReceiveMessage({ data: JSON.stringify(testCase.payload) }),
            testCase.name
        );
        assert.equal(api.isSetupComplete, false, testCase.name);
        assert.equal(api.setupTimer, null, testCase.name);
        assert.equal(api.webSocket, null, testCase.name);
        assert.equal(ws.closed, 1, testCase.name);
        assert.equal(rtcCloses, 1, testCase.name);
        assert.deepEqual(received, [], testCase.name);
        assert.equal(started, 0, testCase.name);
        assert.equal(errors.length, 1, testCase.name);
        assert.match(errors[0], testCase.expectedError, testCase.name);
    }

    // 2. onReceiveMessage() + fallBackToWebSocketMedia(): throwing this.transportMode setter
    //    and throwing this.fallBackToWebSocketMedia getter each close webRtcManager once.
    {
        const { ctx, LocalWS } = makeLocalCtx();
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        const ws = new LocalWS("ws://x/ws?session_id=s-setter");
        api.webSocket = ws;
        let rtcCloses = 0;
        const errors = [];
        let started = 0;
        api.webRtcManager = { close: () => rtcCloses++ };
        api.onConnectionStarted = () => started++;
        api.onErrorMessage = (msg) => errors.push(msg);
        Object.defineProperty(api, "transportMode", {
            configurable: true,
            get() {
                return "webrtc";
            },
            set() {
                throw new Error("setter boom");
            },
        });
        assert.doesNotThrow(() => api.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) }));
        assert.equal(rtcCloses, 1);
        assert.equal(ws.closed, 1);
        assert.equal(api.webSocket, null);
        assert.equal(api.isSetupComplete, false);
        assert.equal(started, 0);
        assert.equal(errors.length, 1);
        assert.match(errors[0], /Could not switch media to the WebSocket: setter boom/);

        // Direct fallBackToWebSocketMedia() call with throwing setter still closes webRtcManager.
        const apiDirect = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        let directCloses = 0;
        apiDirect.webRtcManager = { close: () => directCloses++ };
        Object.defineProperty(apiDirect, "transportMode", {
            configurable: true,
            get() {
                return "webrtc";
            },
            set() {
                throw new Error("direct setter boom");
            },
        });
        assert.throws(() => apiDirect.fallBackToWebSocketMedia(), /direct setter boom/);
        assert.equal(directCloses, 1);

        // Throwing fallBackToWebSocketMedia getter closes webRtcManager via _teardownSession.
        const apiBadGetter = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        const wsBad = new LocalWS("ws://x/ws?session_id=s-getter");
        apiBadGetter.webSocket = wsBad;
        apiBadGetter.transportMode = "webrtc";
        let getterCloses = 0;
        const getterErrors = [];
        apiBadGetter.webRtcManager = { close: () => getterCloses++ };
        apiBadGetter.onErrorMessage = (msg) => getterErrors.push(msg);
        Object.defineProperty(apiBadGetter, "fallBackToWebSocketMedia", {
            configurable: true,
            get() {
                throw new Error("fallback getter boom");
            },
        });
        assert.doesNotThrow(() => apiBadGetter.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) }));
        assert.equal(getterCloses, 1);
        assert.equal(wsBad.closed, 1);
        assert.equal(getterErrors.length, 1);
        assert.match(getterErrors[0], /Could not switch media to the WebSocket: fallback getter boom/);
    }

    // 3. onReceiveMessage(): re-entrant transportMode getter that disconnects skips fallback /
    //    completeSession, and one-shot transportMode getter is read once.
    for (const withAnswer of [false, true]) {
        const { ctx, LocalWS, localIntervals } = makeLocalCtx();
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.webSocket = new LocalWS("ws://x/ws?session_id=s-reent");
        let fallbackCalled = 0;
        let completedCalled = 0;
        let started = 0;
        api.onTransportFallback = () => fallbackCalled++;
        api.onConnectionStarted = () => started++;
        api.webRtcManager = {
            close() {},
            completeSession() {
                completedCalled++;
            },
        };
        let reads = 0;
        Object.defineProperty(api, "transportMode", {
            configurable: true,
            get() {
                reads++;
                if (reads === 1) api.disconnect();
                return "webrtc";
            },
            set() {},
        });
        const payload = withAnswer
            ? { setupComplete: { rtcSetupComplete: { answerSdp: "v=0\r\n" } } }
            : { setupComplete: {} };
        assert.doesNotThrow(() => api.onReceiveMessage({ data: JSON.stringify(payload) }));
        assert.equal(fallbackCalled, 0);
        assert.equal(completedCalled, 0);
        assert.equal(started, 0);
        assert.equal(api.webSocket, null);
        assert.equal(localIntervals.length, 0);

        // One-shot getter returning "webrtc" on first read (and "websocket" thereafter).
        const apiOnce = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        apiOnce.webSocket = new LocalWS("ws://x/ws?session_id=s-once");
        let onceReads = 0;
        let onceFallbacks = 0;
        let onceCompletes = 0;
        let onceStarted = 0;
        let currentMode = "webrtc";
        apiOnce.onTransportFallback = () => onceFallbacks++;
        apiOnce.onConnectionStarted = () => onceStarted++;
        apiOnce.webRtcManager = {
            close() {},
            completeSession() {
                onceCompletes++;
            },
        };
        Object.defineProperty(apiOnce, "transportMode", {
            configurable: true,
            get() {
                onceReads++;
                return onceReads === 1 ? currentMode : "websocket";
            },
            set(v) {
                currentMode = v;
            },
        });
        apiOnce.onReceiveMessage({ data: JSON.stringify(payload) });
        assert.equal(onceReads, 1);
        assert.equal(onceFallbacks, withAnswer ? 0 : 1);
        assert.equal(onceCompletes, withAnswer ? 1 : 0);
        assert.equal(onceStarted, 1);
    }

    // 4. resume(): throwing this.transportMode getter closes oldWebSocket and webRtcManager,
    //    aborts prepareController, bumps connectAttempt, and completes resume cleanly.
    {
        const { ctx, LocalWS, localIntervals, sockets } = makeLocalCtx();
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        const oldWs = new LocalWS("ws://x/ws?session_id=old-s");
        api.webSocket = oldWs;
        const rtcCloseOpts = [];
        api.webRtcManager = { close: (opts) => rtcCloseOpts.push(plain(opts)) };
        let prepareAborted = 0;
        api.prepareController = { abort: () => prepareAborted++ };
        api.idleTimeoutMs = 30000;
        api.startIdleTimer();
        api.prepare = async () => true;
        const prevAttempt = api.connectAttempt;
        Object.defineProperty(api, "transportMode", {
            configurable: true,
            get() {
                throw new Error("resume transportMode boom");
            },
        });

        await api.resume("h-resume");
        assert.equal(oldWs.closed, 1);
        assert.deepEqual(rtcCloseOpts, [{ keepLocalMedia: true, markClosed: false }]);
        assert.equal(prepareAborted, 1);
        assert.equal(api.connectAttempt, prevAttempt + 1);
        assert.equal(sockets.length, 2);
        assert.equal(api.webSocket, sockets[1]);
        assert.equal(localIntervals.length, 1);
        api.disconnect();
    }

    // 5. setupWebSocketToService() and webSocket.onclose: throwing this.transportMode getter
    //    does not escape, still closes WebRTC, and runs onErrorMessage or onReconnectNeeded.
    {
        const { ctx, localIntervals } = makeLocalCtx();
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        const rtcCloseOpts = [];
        const errors = [];
        api.webRtcManager = { close: (opts) => rtcCloseOpts.push(plain(opts)) };
        api.onErrorMessage = (msg) => errors.push(msg);
        api.idleTimeoutMs = 30000;
        api.startIdleTimer();
        Object.defineProperty(api, "transportMode", {
            configurable: true,
            get() {
                throw new Error("ws transportMode boom");
            },
        });

        assert.doesNotThrow(() => api.setupWebSocketToService());
        assert.ok(api.webSocket);
        assert.equal(localIntervals.length, 1);

        // Non-resumable close: still closes WebRTC, clears idleTimer, and reports error.
        assert.doesNotThrow(() => api.webSocket.onclose({ code: 1006, reason: "" }));
        assert.equal(api.webSocket, null);
        assert.equal(api.idleTimer, null);
        assert.deepEqual(rtcCloseOpts, [{ keepLocalMedia: false, markClosed: false }]);
        assert.deepEqual(errors, ["Lost the connection to the server."]);

        // Resumable 1001 close (with throwing onReconnectNeeded): closes WebRTC before and
        // after reconnect error without throwing, and reports the reconnect failure.
        const api1001 = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        const rtcClose1001 = [];
        const errors1001 = [];
        let reconnectCalls = 0;
        api1001.enableSessionResumption = true;
        api1001.latestResumptionHandle = "h-1001";
        api1001.webRtcManager = { close: (opts) => rtcClose1001.push(plain(opts)) };
        api1001.onReconnectNeeded = () => {
            reconnectCalls++;
            throw new Error("reconnect boom");
        };
        api1001.onErrorMessage = (msg) => errors1001.push(msg);
        Object.defineProperty(api1001, "transportMode", {
            configurable: true,
            get() {
                throw new Error("1001 transportMode boom");
            },
        });
        api1001.setupWebSocketToService();
        api1001.isSetupComplete = true;
        api1001.idleTimeoutMs = 30000;
        api1001.startIdleTimer();

        assert.doesNotThrow(() => api1001.webSocket.onclose({ code: 1001, reason: "restart" }));
        assert.equal(reconnectCalls, 1);
        assert.equal(api1001.idleTimer, null);
        assert.deepEqual(rtcClose1001, [
            { keepLocalMedia: true, markClosed: false },
            { markClosed: false },
        ]);
        assert.equal(errors1001.length, 1);
        assert.match(errors1001[0], /Could not resume the session: reconnect boom/);
    }
});

test("takeAutoResume(), updateBandwidthUsage(), and postWithRetry() guard corrupted state and silent setters", async () => {
    const plain = (value) => JSON.parse(JSON.stringify(value));

    // 1. takeAutoResume(): null, non-array, revoked Proxy, throwing-length/slot Proxies,
    //    Symbol/non-finite entries, throwing getter/setter, and 1001 onclose teardown isolation.
    {
        const fake = { now: 100000 };
        const { GeminiLiveAPI: API } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            performance: { now: () => fake.now },
            WebSocket: FakeWebSocket,
            setTimeout: () => 1,
            clearTimeout: () => {},
            setInterval: () => 1,
            clearInterval: () => {},
        });

        // 1a. null, non-array object, and revoked Proxy recover cleanly.
        const revoked = Proxy.revocable([99000], {});
        revoked.revoke();
        for (const badTimes of [null, { notArray: true }, revoked.proxy]) {
            const api = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
            api.autoResumeTimes = badTimes;
            assert.equal(api.takeAutoResume(), true);
            assert.deepEqual(plain(api.autoResumeTimes), [100000]);
        }

        // 1b. Proxy with throwing length, non-finite length, or throwing slot + Symbol/non-finite entries.
        {
            const api = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
            api.autoResumeTimes = new Proxy([99000], {
                get(target, prop, receiver) {
                    if (prop === "length") throw new Error("length boom");
                    return Reflect.get(target, prop, receiver);
                },
            });
            assert.equal(api.takeAutoResume(), true);
            assert.deepEqual(plain(api.autoResumeTimes), [100000]);

            api.autoResumeTimes = new Proxy([99000], {
                get(target, prop, receiver) {
                    if (prop === "length") return Infinity;
                    return Reflect.get(target, prop, receiver);
                },
            });
            assert.equal(api.takeAutoResume(), true);
            assert.deepEqual(plain(api.autoResumeTimes), [100000]);

            // Throwing slot 1 is skipped while valid slots 0, 2, 3 still enforce AUTO_RESUME_LIMIT (3).
            api.autoResumeTimes = new Proxy([97000, 98000, 98500, 99000], {
                get(target, prop, receiver) {
                    if (prop === "1") throw new Error("slot 1 boom");
                    return Reflect.get(target, prop, receiver);
                },
            });
            assert.equal(api.takeAutoResume(), false);
            assert.deepEqual(plain(api.autoResumeTimes), [97000, 98500, 99000]);

            // Symbol, NaN, Infinity, string, and null entries are ignored without throwing.
            api.autoResumeTimes = [Symbol("bad"), NaN, Infinity, "99000", null, 99500];
            assert.equal(api.takeAutoResume(), true);
            assert.deepEqual(plain(api.autoResumeTimes), [99500, 100000]);
        }

        // 1c. Throwing setter enforces rate limit and refuses auto-resume; inside 1001 onclose,
        //     clearIdleTimer(), _closeWebRtcManager(), and _reportError() still run.
        {
            const apiLimited = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
            Object.defineProperty(apiLimited, "autoResumeTimes", {
                configurable: true,
                get: () => [97000, 98000, 99000],
                set() {
                    throw new Error("setter boom");
                },
            });
            assert.equal(apiLimited.takeAutoResume(), false);

            const apiUnwritable = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
            const rtcCloses = [];
            const errors = [];
            let reconnectCalls = 0;
            apiUnwritable.enableSessionResumption = true;
            apiUnwritable.latestResumptionHandle = "h-unwritable";
            apiUnwritable.webRtcManager = { close: (opts) => rtcCloses.push(plain(opts)) };
            apiUnwritable.onReconnectNeeded = () => reconnectCalls++;
            apiUnwritable.onErrorMessage = (msg) => errors.push(msg);
            Object.defineProperty(apiUnwritable, "autoResumeTimes", {
                configurable: true,
                get: () => [],
                set() {
                    throw new Error("cannot store resume times");
                },
            });
            apiUnwritable.setupWebSocketToService();
            apiUnwritable.isSetupComplete = true;
            apiUnwritable.idleTimeoutMs = 30000;
            apiUnwritable.startIdleTimer();
            assert.notEqual(apiUnwritable.idleTimer, null);

            assert.doesNotThrow(() => apiUnwritable.webSocket.onclose({ code: 1001, reason: "restart" }));
            assert.equal(reconnectCalls, 0);
            assert.equal(apiUnwritable.idleTimer, null);
            assert.equal(rtcCloses.length, 1);
            assert.equal(errors.length, 1);
        }

        // 1d. Revoked autoResumeTimes inside 1001 onclose recovers cleanly and triggers reconnect.
        {
            const api = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
            let reconnectCalls = 0;
            api.enableSessionResumption = true;
            api.latestResumptionHandle = "h-revoked";
            api.onReconnectNeeded = () => reconnectCalls++;
            const revTimes = Proxy.revocable([], {});
            revTimes.revoke();
            api.autoResumeTimes = revTimes.proxy;
            api.setupWebSocketToService();
            api.isSetupComplete = true;

            assert.doesNotThrow(() => api.webSocket.onclose({ code: 1001, reason: "restart" }));
            assert.equal(reconnectCalls, 1);
            assert.deepEqual(plain(api.autoResumeTimes), [100000]);
        }
    }

    // 2. updateBandwidthUsage(): throwing intervalId/intervalMs getters, corrupted/frozen/
    //    revoked/throwing history, non-finite/negative/throwing bytesOut & bytesIn, and
    //    throwing counter setters.
    {
        const intervals = [];
        const dom = {
            "upload-speed": { textContent: "" },
            "download-speed": { textContent: "" },
        };
        const { GeminiLiveAPI: API } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            setInterval: (fn, ms) => {
                intervals.push({ fn, ms });
                return intervals.length;
            },
            clearInterval: () => {},
            document: { getElementById: (id) => dom[id] || null },
        });

        // 2a. Throwing intervalId and intervalMs getters fall back cleanly and start the interval.
        {
            const api = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
            let storedId = null;
            Object.defineProperty(api, "intervalId", {
                configurable: true,
                get() {
                    throw new Error("intervalId getter boom");
                },
                set(v) {
                    storedId = v;
                },
            });
            Object.defineProperty(api, "intervalMs", {
                configurable: true,
                get() {
                    throw new Error("intervalMs getter boom");
                },
            });
            assert.doesNotThrow(() => api.updateBandwidthUsage());
            assert.equal(intervals.length, 1);
            assert.equal(intervals[0].ms, 2000);
            assert.equal(storedId, 1);
        }

        // 2b. null, non-array, and revoked Proxy history recover, update DOM, and reset counters.
        {
            const api = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
            intervals.length = 0;
            api.updateBandwidthUsage();
            const tick = intervals[0].fn;

            const revHist = Proxy.revocable([], {});
            revHist.revoke();
            for (const badHistory of [null, { bad: true }, revHist.proxy]) {
                api.history = badHistory;
                api.bytesOut = 4096;
                api.bytesIn = 2048;
                dom["upload-speed"].textContent = "";
                dom["download-speed"].textContent = "";

                assert.doesNotThrow(() => tick());
                assert.equal(Array.isArray(api.history), true);
                assert.equal(api.history.length, 1);
                assert.equal(dom["upload-speed"].textContent, "2.00");
                assert.equal(dom["download-speed"].textContent, "1.00");
                assert.equal(api.bytesOut, 0);
                assert.equal(api.bytesIn, 0);
            }

            // 2c. Frozen history preserves prior entries when replacing this.history.
            const prev = { uploadKbps: 5, downloadKbps: 6, totalKbps: 11 };
            api.history = Object.freeze([prev]);
            api.bytesOut = 2048;
            api.bytesIn = 1024;
            assert.doesNotThrow(() => tick());
            assert.equal(api.history.length, 2);
            assert.deepEqual(plain(api.history[0]), prev);
            assert.equal(api.history[1].uploadKbps, 1);
            assert.equal(api.history[1].downloadKbps, 0.5);
            assert.equal(dom["upload-speed"].textContent, "1.00");
            assert.equal(dom["download-speed"].textContent, "0.50");

            // 2d. Proxy where push() succeeds on a 60-item array and shift() throws trims to 60 without duplicating stats.
            const backing = Array.from({ length: 60 }, (_, i) => ({
                uploadKbps: i,
                downloadKbps: i,
                totalKbps: i * 2,
            }));
            api.history = new Proxy(backing, {
                get(target, prop, receiver) {
                    if (prop === "shift") {
                        return () => {
                            throw new Error("shift boom");
                        };
                    }
                    return Reflect.get(target, prop, receiver);
                },
            });
            api.bytesOut = 6144;
            api.bytesIn = 2048;
            assert.doesNotThrow(() => tick());
            assert.equal(api.history.length, 60);
            assert.equal(api.history[0].uploadKbps, 1);
            assert.equal(api.history[59].uploadKbps, 3);
            assert.equal(api.history[58].uploadKbps, 59);
            assert.equal(dom["upload-speed"].textContent, "3.00");
            assert.equal(dom["download-speed"].textContent, "1.00");

            // 2e. Non-finite, negative, non-number, and throwing bytesOut/bytesIn clamp to 0 ("0.00").
            for (const [badOut, badIn] of [
                [NaN, Infinity],
                [-1024, -Infinity],
                ["bad", null],
            ]) {
                api.bytesOut = badOut;
                api.bytesIn = badIn;
                assert.doesNotThrow(() => tick());
                assert.equal(dom["upload-speed"].textContent, "0.00");
                assert.equal(dom["download-speed"].textContent, "0.00");
                assert.equal(api.history.at(-1).uploadKbps, 0);
                assert.equal(api.history.at(-1).downloadKbps, 0);
                assert.equal(api.bytesOut, 0);
                assert.equal(api.bytesIn, 0);
            }

            // 2f. Throwing history getter/setter and throwing bytesIn getter/setter still update DOM and reset bytesOut.
            const apiHostile = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
            intervals.length = 0;
            apiHostile.updateBandwidthUsage();
            const hostileTick = intervals[0].fn;
            Object.defineProperty(apiHostile, "history", {
                configurable: true,
                get() {
                    throw new Error("history getter boom");
                },
                set() {
                    throw new Error("history setter boom");
                },
            });
            Object.defineProperty(apiHostile, "bytesIn", {
                configurable: true,
                get() {
                    throw new Error("bytesIn getter boom");
                },
                set() {
                    throw new Error("bytesIn setter boom");
                },
            });
            apiHostile.bytesOut = 2048;
            dom["upload-speed"].textContent = "";
            dom["download-speed"].textContent = "";
            assert.doesNotThrow(() => hostileTick());
            assert.equal(dom["upload-speed"].textContent, "1.00");
            assert.equal(dom["download-speed"].textContent, "0.00");
            assert.equal(apiHostile.bytesOut, 0);
        }
    }

    // 3. postWithRetry() withTimeouts(): silent no-op or throwing timeouts accessor falls back to wrapping
    //    so timeouts/status/cancelled/abortedInFlight/serializationError survive and initBackendService abandons.
    {
        // 3a. Attempt 1 times out, attempt 2 fails with HTTP 500 error whose timeouts setter is a silent no-op:
        //     withTimeouts() wraps it with timeouts: 1, status: 500, and initBackendService() abandons the session.
        {
            const { api, timers } = apiWithFetch();
            let calls = 0;
            const abandoned = [];
            const silentErr = new Error("HTTP 500: backend down");
            silentErr.status = 500;
            Object.defineProperty(silentErr, "timeouts", {
                configurable: true,
                enumerable: true,
                get() {
                    return 0;
                },
                set() {
                    // Silent no-op setter drops assigned timeouts value.
                },
            });
            api.sendPostRequest = async () => {
                calls++;
                if (calls === 1) {
                    throw Object.assign(new Error("request timed out"), { timeout: true });
                }
                throw silentErr;
            };
            api.abandonSession = (id) => abandoned.push(id);

            const req = api.initBackendService("s-silent-timeouts");
            const caught = req.catch((e) => e);
            await fireNextTimer(timers);
            const err = await caught;
            assert.equal(calls, 2);
            assert.match(err.message, /HTTP 500: backend down/);
            assert.equal(err.cause.timeouts, 1);
            assert.equal(err.cause.status, 500);
            assert.equal(err.cause.cause, silentErr);
            assert.deepEqual(abandoned, ["s-silent-timeouts"]);
        }

        // 3b. Throwing timeouts getter with silent setter wraps with timeouts: 1 and preserves status.
        {
            const { api, timers } = apiWithFetch();
            let calls = 0;
            const throwingErr = new Error("HTTP 400: bad payload");
            throwingErr.status = 400;
            Object.defineProperty(throwingErr, "timeouts", {
                configurable: true,
                enumerable: true,
                get() {
                    throw new Error("timeouts getter boom");
                },
                set() {},
            });
            api.sendPostRequest = async () => {
                calls++;
                if (calls === 1) {
                    throw Object.assign(new Error("request timed out"), { timeout: true });
                }
                throw throwingErr;
            };

            const req = api.postWithRetry("/api/control", { a: 1 });
            const caught = req.catch((e) => e);
            await fireNextTimer(timers);
            const err = await caught;
            assert.notEqual(err, throwingErr);
            assert.equal(err.timeouts, 1);
            assert.equal(err.status, 400);
            assert.equal(err.cause, throwingErr);
        }

        // 3c. Cancelled error with abortedInFlight: true and silent timeouts setter preserves both flags when wrapped.
        {
            const { api, timers } = apiWithFetch();
            let calls = 0;
            const cancelledSilent = new Error("cancelled");
            cancelledSilent.cancelled = true;
            cancelledSilent.abortedInFlight = true;
            Object.defineProperty(cancelledSilent, "timeouts", {
                configurable: true,
                enumerable: true,
                get() {
                    return undefined;
                },
                set() {},
            });
            api.sendPostRequest = async () => {
                calls++;
                if (calls === 1) {
                    throw Object.assign(new Error("request timed out"), { timeout: true });
                }
                throw cancelledSilent;
            };

            const req = api.postWithRetry("/api/control", { a: 1 });
            const caught = req.catch((e) => e);
            await fireNextTimer(timers);
            const err = await caught;
            assert.notEqual(err, cancelledSilent);
            assert.equal(err.timeouts, 1);
            assert.equal(err.cancelled, true);
            assert.equal(err.abortedInFlight, true);
            assert.equal(err.cause, cancelledSilent);
        }

        // 3d. Silent timeouts setter returning undefined even with timeouts === 0 wraps and keeps serializationError.
        {
            const { api } = apiWithFetch();
            const serSilent = new Error("bad json");
            serSilent.serializationError = true;
            Object.defineProperty(serSilent, "timeouts", {
                configurable: true,
                enumerable: true,
                get() {
                    return undefined;
                },
                set() {},
            });
            api.sendPostRequest = async () => {
                throw serSilent;
            };

            await assert.rejects(
                () => api.postWithRetry("/api/control", { a: 1 }),
                (err) =>
                    err !== serSilent &&
                    err.timeouts === 0 &&
                    err.serializationError === true &&
                    err.cause === serSilent
            );
        }
    }
});

test("setupWebSocketToService(), prepare(), cancelPrepare(), and teardown guard throwing resource-field setters", async () => {
    const makeHarness = (overrides = {}) => {
        const timers = [];
        const intervals = [];
        const sockets = [];
        const startId = overrides.startTimerId ?? 1;
        class TrackingWebSocket {
            constructor(url) {
                this.url = url;
                this.readyState = TrackingWebSocket.CONNECTING;
                this.closedWith = [];
                this.onopen = null;
                this.onclose = null;
                this.onerror = null;
                this.onmessage = null;
                if (!overrides.omitSend) {
                    this.send = () => {};
                }
                sockets.push(this);
            }
            close(code) {
                this.closedWith.push(code);
                this.readyState = TrackingWebSocket.CLOSED;
            }
        }
        TrackingWebSocket.CONNECTING = 0;
        TrackingWebSocket.OPEN = 1;
        TrackingWebSocket.CLOSING = 2;
        TrackingWebSocket.CLOSED = 3;

        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: TrackingWebSocket,
            AbortController,
            document: { getElementById: () => null },
            setTimeout: (fn, ms) => {
                const id = startId + timers.length;
                timers.push({ id, fn, ms, cleared: false });
                return id;
            },
            clearTimeout: (id) => {
                if (overrides.clearTimeoutThrows) throw new Error("clearTimeout boom");
                const entry = timers.find((t) => t.id === id);
                if (entry) entry.cleared = true;
            },
            setInterval: (fn, ms) => {
                const id = 1 + intervals.length;
                intervals.push({ id, fn, ms, cleared: false });
                return id;
            },
            clearInterval: (id) => {
                const entry = intervals.find((i) => i.id === id);
                if (entry) entry.cleared = true;
            },
        });
        return { GeminiLiveAPI: ctx.GeminiLiveAPI, timers, intervals, sockets };
    };

    // 1a. Throwing this.webSocket setter in openPreparedWebSocket() closes the socket once,
    //     abandons the session, reports the original error, and rethrows it.
    {
        const { GeminiLiveAPI: Api, sockets } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        const abandoned = [];
        const errors = [];
        api.abandonSession = (id) => abandoned.push(id);
        api.onErrorMessage = (msg) => errors.push(msg);
        const wsErr = new Error("webSocket setter boom");
        Object.defineProperty(api, "webSocket", {
            configurable: true,
            get() {
                return null;
            },
            set() {
                throw wsErr;
            },
        });
        assert.throws(() => api.openPreparedWebSocket("s-ws-setter"), (err) => err === wsErr);
        assert.equal(sockets.length, 1);
        assert.deepEqual(sockets[0].closedWith, [1000]);
        assert.equal(sockets[0].onclose, null);
        assert.deepEqual(abandoned, ["s-ws-setter"]);
        assert.deepEqual(errors, ["Could not open the WebSocket connection: webSocket setter boom"]);
    }

    // 1b. Frozen GeminiLiveAPI in openPreparedWebSocket() closes the created socket,
    //     abandons once, reports error, and rethrows TypeError without teardown masking.
    {
        const { GeminiLiveAPI: Api, sockets } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        const abandoned = [];
        const errors = [];
        api.abandonSession = (id) => abandoned.push(id);
        api.onErrorMessage = (msg) => errors.push(msg);
        Object.freeze(api);
        assert.throws(() => api.openPreparedWebSocket("s-frozen"), { name: "TypeError" });
        assert.equal(sockets.length, 1);
        assert.deepEqual(sockets[0].closedWith, [1000]);
        assert.deepEqual(abandoned, ["s-frozen"]);
        assert.equal(errors.length, 1);
        assert.match(errors[0], /^Could not open the WebSocket connection:/);
    }

    // 1c. Throwing this.setupTimer setter (including timer ID 0) clears the setup timer,
    //     resets this.webSocket, closes the socket once, abandons once, and reports the original error.
    {
        const { GeminiLiveAPI: Api, timers, sockets } = makeHarness({ startTimerId: 0 });
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        const abandoned = [];
        const errors = [];
        api.abandonSession = (id) => abandoned.push(id);
        api.onErrorMessage = (msg) => errors.push(msg);
        const timerErr = new Error("setupTimer setter boom");
        Object.defineProperty(api, "setupTimer", {
            configurable: true,
            get() {
                return null;
            },
            set() {
                throw timerErr;
            },
        });
        assert.throws(() => api.openPreparedWebSocket("s-timer-0"), (err) => err === timerErr);
        assert.equal(timers.length, 1);
        assert.equal(timers[0].id, 0);
        assert.equal(timers[0].cleared, true);
        assert.equal(api.webSocket, null);
        assert.equal(sockets.length, 1);
        assert.deepEqual(sockets[0].closedWith, [1000]);
        assert.deepEqual(abandoned, ["s-timer-0"]);
        assert.deepEqual(errors, ["Could not open the WebSocket connection: setupTimer setter boom"]);
    }

    // 1d. Direct setupWebSocketToService() throw after setupTimer/webSocket are stored
    //     cleans up both even without openPreparedWebSocket(), and tolerates throwing clearTimeout.
    {
        const { GeminiLiveAPI: Api, timers, sockets } = makeHarness({
            omitSend: true,
            clearTimeoutThrows: true,
        });
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        assert.throws(() => api.setupWebSocketToService(), { name: "TypeError" });
        assert.equal(timers.length, 1);
        assert.equal(api.setupTimer, null);
        assert.equal(api.webSocket, null);
        assert.equal(sockets.length, 1);
        assert.deepEqual(sockets[0].closedWith, [1000]);
        assert.equal(sockets[0].onclose, null);
        assert.equal(sockets[0].onopen, null);
        assert.equal(sockets[0].onmessage, null);
        assert.equal(sockets[0].onerror, null);
    }

    // 1e. Setup timer callback tolerates a throwing setupTimer setter and does not clobber a newer timer.
    {
        const { GeminiLiveAPI: Api, timers, sockets } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        api.setupWebSocketToService();
        const firstTimer = timers[0];
        api.setupTimer = 999; // Simulate a newer timer replacing it.
        const firstSocket = sockets[0];
        api.webSocket = null;
        assert.doesNotThrow(() => firstTimer.fn());
        assert.equal(api.setupTimer, 999);
        assert.deepEqual(errors, []);

        // Restore socket and make setupTimer setter throw on reset.
        api.webSocket = firstSocket;
        Object.defineProperty(api, "setupTimer", {
            configurable: true,
            get() {
                return firstTimer.id;
            },
            set() {
                throw new Error("cannot clear setupTimer");
            },
        });
        assert.doesNotThrow(() => firstTimer.fn());
        assert.deepEqual(firstSocket.closedWith, [1000]);
        assert.equal(errors.length, 1);
        assert.match(errors[0], /Timed out waiting for the server/);
    }

    // 2a. Throwing this.prepareController setter (and frozen instance) in prepare() aborts
    //     the superseded previousController, tears down safely, reports error, and rejects with setter error.
    {
        const { GeminiLiveAPI: Api } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        let prevAborted = 0;
        const previousController = { abort: () => prevAborted++ };
        const errors = [];
        let rtcClosed = 0;
        api.webRtcManager = { close: () => rtcClosed++ };
        api.onErrorMessage = (msg) => errors.push(msg);
        const ctrlErr = new Error("prepareController setter boom");
        Object.defineProperty(api, "prepareController", {
            configurable: true,
            get() {
                return previousController;
            },
            set() {
                throw ctrlErr;
            },
        });
        await assert.rejects(() => api.prepare(), (err) => err === ctrlErr);
        assert.equal(prevAborted, 1);
        assert.equal(rtcClosed, 1);
        assert.deepEqual(errors, ["prepareController setter boom"]);

        // Frozen instance with an active previousController.
        const frozenApi = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        let frozenPrevAborted = 0;
        const frozenErrors = [];
        frozenApi.prepareController = { abort: () => frozenPrevAborted++ };
        frozenApi.onErrorMessage = (msg) => frozenErrors.push(msg);
        Object.freeze(frozenApi);
        await assert.rejects(() => frozenApi.prepare(), { name: "TypeError" });
        assert.equal(frozenPrevAborted, 1);
        assert.equal(frozenErrors.length, 1);
    }

    // 2b. Throwing this.prepareController getter/setter in prepare()'s finally neither masks
    //     an upstream failure nor fails a successful prepare().
    {
        const { GeminiLiveAPI: Api } = makeHarness();
        const apiFail = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        const initErr = new Error("backend connect failed");
        apiFail.initBackendService = async () => {
            throw initErr;
        };
        apiFail.onErrorMessage = () => {};
        let stored = null;
        let writes = 0;
        Object.defineProperty(apiFail, "prepareController", {
            configurable: true,
            get() {
                return stored;
            },
            set(value) {
                writes++;
                if (writes === 2) throw new Error("finally setter boom");
                stored = value;
            },
        });
        await assert.rejects(() => apiFail.prepare(), (err) => err === initErr);

        const apiOk = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        apiOk.initBackendService = async () => ({ project_id: "p", idle_timeout_s: 0 });
        apiOk.setupFuncDeclarationToService = async () => {};
        let reads = 0;
        let storedOk = null;
        Object.defineProperty(apiOk, "prepareController", {
            configurable: true,
            get() {
                reads++;
                if (reads === 2) throw new Error("finally getter boom");
                return storedOk;
            },
            set(value) {
                storedOk = value;
            },
        });
        assert.equal(await apiOk.prepare(), true);
    }

    // 2c. cancelPrepare() and disconnect() on a frozen instance still abort prepareController,
    //     run cancelResumeClose, clear timers/interval, and close the active WebSocket.
    {
        const { GeminiLiveAPI: Api, timers, intervals, sockets } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.transportMode = "websocket";
        api.setupWebSocketToService();
        let ctrlAborted = 0;
        let resumeCancelled = 0;
        api.prepareController = { abort: () => ctrlAborted++ };
        api.cancelResumeClose = () => resumeCancelled++;
        Object.freeze(api);

        assert.doesNotThrow(() => api.cancelPrepare());
        assert.equal(ctrlAborted, 1);
        assert.equal(resumeCancelled, 1);

        assert.doesNotThrow(() => api._teardownSession({ abandonConnecting: false }));
        assert.equal(timers[0].cleared, true);
        assert.equal(intervals[0].cleared, true);
        assert.deepEqual(sockets[0].closedWith, [1000]);
    }
});

test("startIdleTimer() and updateBandwidthUsage() clear scheduled timers when setters throw", () => {
    const makeHarness = (overrides = {}) => {
        let now = overrides.startNow ?? 10000;
        const timers = [];
        const clearedTimeouts = [];
        const intervals = [];
        const clearedIntervals = [];
        const sockets = [];
        const startTimerId = overrides.startTimerId ?? 0;
        const startIntervalId = overrides.startIntervalId ?? 0;

        class TrackingWebSocket {
            constructor(url) {
                this.url = url;
                this.readyState = TrackingWebSocket.CONNECTING;
                this.closedWith = [];
                this.onopen = null;
                this.onclose = null;
                this.onerror = null;
                this.onmessage = null;
                this.send = () => {};
                sockets.push(this);
            }
            close(code) {
                this.closedWith.push(code);
                this.readyState = TrackingWebSocket.CLOSED;
            }
        }
        TrackingWebSocket.CONNECTING = 0;
        TrackingWebSocket.OPEN = 1;
        TrackingWebSocket.CLOSING = 2;
        TrackingWebSocket.CLOSED = 3;

        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: TrackingWebSocket,
            document: { getElementById: () => null },
            performance: { now: () => now },
            setTimeout: (fn, ms) => {
                const id = startTimerId + timers.length;
                timers.push({ id, fn, ms, cleared: false });
                return id;
            },
            clearTimeout: (id) => {
                clearedTimeouts.push(id);
                if (overrides.clearTimeoutThrows) throw new Error("clearTimeout boom");
                const entry = timers.find((t) => t.id === id);
                if (entry) entry.cleared = true;
            },
            setInterval: (fn, ms) => {
                const id = startIntervalId + intervals.length;
                intervals.push({ id, fn, ms, cleared: false });
                return id;
            },
            clearInterval: (id) => {
                clearedIntervals.push(id);
                if (overrides.clearIntervalThrows) throw new Error("clearInterval boom");
                const entry = intervals.find((i) => i.id === id);
                if (entry) entry.cleared = true;
            },
        });
        return {
            GeminiLiveAPI: ctx.GeminiLiveAPI,
            timers,
            clearedTimeouts,
            intervals,
            clearedIntervals,
            sockets,
            advance(ms) {
                now += ms;
            },
        };
    };

    // 1a. Initial startIdleTimer() arm with throwing idleTimer setter (including timer ID 0)
    //     clears the scheduled timeout and rethrows the original setter error.
    {
        const { GeminiLiveAPI: Api, timers, clearedTimeouts } = makeHarness({ startTimerId: 0 });
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.idleTimeoutMs = 5000;
        const setterErr = new Error("idleTimer setter boom");
        Object.defineProperty(api, "idleTimer", {
            configurable: true,
            get() {
                return null;
            },
            set() {
                throw setterErr;
            },
        });
        assert.throws(() => api.startIdleTimer(), (err) => err === setterErr);
        assert.equal(timers.length, 1);
        assert.equal(timers[0].id, 0);
        assert.equal(timers[0].cleared, true);
        assert.deepEqual(clearedTimeouts, [0]);
    }

    // 1b. Frozen instance with keepActivity: true and throwing clearTimeout during rollback
    //     still attempts clearTimeout and rethrows the original TypeError without masking.
    {
        const { GeminiLiveAPI: Api, timers, clearedTimeouts } = makeHarness({
            startTimerId: 0,
            clearTimeoutThrows: true,
        });
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.idleTimeoutMs = 5000;
        api.lastActivityAt = 9000;
        Object.freeze(api);
        assert.throws(() => api.startIdleTimer({ keepActivity: true }), { name: "TypeError" });
        assert.equal(timers.length, 1);
        assert.equal(timers[0].id, 0);
        assert.deepEqual(clearedTimeouts, [0]);
    }

    // 1c. check() re-arm with throwing idleTimer setter (including timer ID 0) clears the
    //     re-armed timeout, disconnects the session, and reports the error without throwing uncaught.
    {
        const { GeminiLiveAPI: Api, timers, clearedTimeouts, advance } = makeHarness({ startTimerId: -1 });
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        const errors = [];
        let disconnected = 0;
        api.onErrorMessage = (msg) => errors.push(msg);
        api.disconnect = () => {
            disconnected++;
        };
        api.idleTimeoutMs = 5000;
        api.startIdleTimer();
        assert.equal(timers.length, 1);
        assert.equal(api.idleTimer, -1);

        advance(1000);
        const rearmErr = new Error("rearm setter boom");
        Object.defineProperty(api, "idleTimer", {
            configurable: true,
            get() {
                return -1;
            },
            set(value) {
                if (value !== null) throw rearmErr;
            },
        });
        assert.doesNotThrow(() => timers[0].fn());
        assert.equal(timers.length, 2);
        assert.equal(timers[1].id, 0);
        assert.equal(timers[1].cleared, true);
        assert.deepEqual(clearedTimeouts, [0]);
        assert.equal(disconnected, 1);
        assert.deepEqual(errors, ["Session idle timer failed: rearm setter boom"]);
    }

    // 1d. Frozen instance when check() re-arms tolerates idleTimer=null throw, clears re-arm timer,
    //     tears down the session without throwing uncaught, and reports the setter TypeError (not clearTimeout).
    {
        const { GeminiLiveAPI: Api, timers, clearedTimeouts, advance } = makeHarness({
            startTimerId: 5,
            clearTimeoutThrows: true,
        });
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        const errors = [];
        const wsClosed = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        api.webSocket = { readyState: 1, close: (code) => wsClosed.push(code) };
        const controller = new AbortController();
        api.prepareController = controller;
        api.idleTimeoutMs = 5000;
        api.startIdleTimer();
        advance(1000);
        Object.freeze(api);
        assert.doesNotThrow(() => timers[0].fn());
        assert.equal(timers.length, 2);
        assert.deepEqual(clearedTimeouts, [6, 5]);
        assert.equal(controller.signal.aborted, true);
        assert.deepEqual(wsClosed, [1000]);
        assert.equal(errors.length, 1);
        assert.match(errors[0], /^Session idle timer failed: /);
        assert.doesNotMatch(errors[0], /clearTimeout boom/);
    }

    // 1e. check() does not clobber a newer idleTimer on stale callback, and on expiry tolerates
    //     a throwing idleTimer setter while still disconnecting and reporting idle timeout.
    {
        const { GeminiLiveAPI: Api, timers, advance } = makeHarness({ startTimerId: 1 });
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        const idleMessages = [];
        let disconnected = 0;
        api.onIdleTimeout = (msg) => idleMessages.push(msg);
        api.disconnect = () => {
            disconnected++;
        };
        api.idleTimeoutMs = 5000;
        api.startIdleTimer();
        const firstCheck = timers[0].fn;

        // Simulate a newer timer replacing idleTimer while timeout is turned off.
        api.idleTimer = 999;
        api.idleTimeoutMs = 0;
        assert.doesNotThrow(() => firstCheck());
        assert.equal(api.idleTimer, 999);
        assert.equal(disconnected, 0);

        // Now expire with a throwing idleTimer setter.
        api.idleTimeoutMs = 5000;
        advance(6000);
        Object.defineProperty(api, "idleTimer", {
            configurable: true,
            get() {
                return 1;
            },
            set() {
                throw new Error("cannot clear idleTimer");
            },
        });
        assert.doesNotThrow(() => firstCheck());
        assert.equal(disconnected, 1);
        assert.deepEqual(idleMessages, ["Disconnected after 5 seconds without activity."]);
    }

    // 2a. updateBandwidthUsage() with throwing intervalId setter (including timer ID 0)
    //     clears the scheduled interval and rethrows the original setter error.
    {
        const { GeminiLiveAPI: Api, intervals, clearedIntervals } = makeHarness({ startIntervalId: 0 });
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        const intervalErr = new Error("intervalId setter boom");
        Object.defineProperty(api, "intervalId", {
            configurable: true,
            get() {
                return null;
            },
            set() {
                throw intervalErr;
            },
        });
        assert.throws(() => api.updateBandwidthUsage(), (err) => err === intervalErr);
        assert.equal(intervals.length, 1);
        assert.equal(intervals[0].id, 0);
        assert.equal(intervals[0].cleared, true);
        assert.deepEqual(clearedIntervals, [0]);
    }

    // 2b. updateBandwidthUsage() on a frozen instance with throwing clearInterval during rollback
    //     still attempts clearInterval and rethrows TypeError without masking.
    {
        const { GeminiLiveAPI: Api, intervals, clearedIntervals } = makeHarness({
            startIntervalId: 0,
            clearIntervalThrows: true,
        });
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        Object.freeze(api);
        assert.throws(() => api.updateBandwidthUsage(), { name: "TypeError" });
        assert.equal(intervals.length, 1);
        assert.equal(intervals[0].id, 0);
        assert.deepEqual(clearedIntervals, [0]);
    }

    // 2c. openPreparedWebSocket() in WebSocket mode when this.intervalId setter throws (ID 0)
    //     rolls back interval 0 inside updateBandwidthUsage() without aborting the WebSocket session.
    {
        const { GeminiLiveAPI: Api, timers, intervals, clearedIntervals, sockets } = makeHarness({
            startTimerId: 10,
            startIntervalId: 0,
        });
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.transportMode = "websocket";
        const abandoned = [];
        const errors = [];
        api.abandonSession = (id) => abandoned.push(id);
        api.onErrorMessage = (msg) => errors.push(msg);
        const intervalErr = new Error("ws intervalId setter boom");
        Object.defineProperty(api, "intervalId", {
            configurable: true,
            get() {
                return null;
            },
            set() {
                throw intervalErr;
            },
        });
        assert.doesNotThrow(() => api.openPreparedWebSocket("s-bw-0"));
        assert.equal(intervals.length, 1);
        assert.equal(intervals[0].id, 0);
        assert.equal(intervals[0].cleared, true);
        assert.deepEqual(clearedIntervals, [0]);
        assert.equal(timers.length, 1);
        assert.equal(timers[0].cleared, false);
        assert.equal(api.setupTimer, 10);
        assert.equal(api.webSocket, sockets[0]);
        assert.equal(sockets.length, 1);
        assert.deepEqual(sockets[0].closedWith, []);
        assert.deepEqual(abandoned, []);
        assert.deepEqual(errors, []);
    }
});

test("resume() cleans up oldWebSocket and guards cancelResumeClose and connectAttempt accessors", async () => {
    const makeHarness = ({ syncClose = false } = {}) => {
        const timers = [];
        const intervals = [];
        const sockets = [];
        let nextTimerId = 1;
        let nextIntervalId = 1;
        class FakeWebSocket {
            static CONNECTING = 0;
            static OPEN = 1;
            static CLOSING = 2;
            static CLOSED = 3;
            constructor(url) {
                this.url = String(url);
                this.readyState = FakeWebSocket.OPEN;
                this.onopen = null;
                this.onclose = null;
                this.onerror = null;
                this.onmessage = null;
                this.closedWith = [];
                sockets.push(this);
            }
            send() {}
            close(code) {
                this.closedWith.push(code);
                if (syncClose) {
                    this.readyState = FakeWebSocket.CLOSED;
                    this.onclose?.({ code });
                }
            }
        }
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: FakeWebSocket,
            setTimeout: (fn, ms) => {
                const entry = { id: nextTimerId++, fn, ms, cleared: false };
                timers.push(entry);
                return entry.id;
            },
            clearTimeout: (id) => {
                const entry = timers.find((t) => t.id === id);
                if (entry) entry.cleared = true;
            },
            setInterval: (fn, ms) => {
                const entry = { id: nextIntervalId++, fn, ms, cleared: false };
                intervals.push(entry);
                return entry.id;
            },
            clearInterval: (id) => {
                const entry = intervals.find((t) => t.id === id);
                if (entry) entry.cleared = true;
            },
            performance: { now: () => 1000 },
        });
        return { GeminiLiveAPI: ctx.GeminiLiveAPI, FakeWebSocket, timers, intervals, sockets };
    };

    // 1a. Early setter throw (sessionId setter throws after webSocket=null) still detaches & closes
    //     oldWebSocket once, abandons oldSessionId when CONNECTING, releases WebRTC local media, and cancels prepare.
    for (const [label, readyState, expectAbandon] of [
        ["OPEN", 1, false],
        ["CONNECTING", 0, true],
    ]) {
        const { GeminiLiveAPI: Api, FakeWebSocket } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.sessionId = "old-sess-1";
        api.transportMode = "webrtc";
        const oldWs = new FakeWebSocket("ws://x/ws?session_id=old-sess-1");
        oldWs.readyState = readyState;
        oldWs.onopen = () => {};
        oldWs.onmessage = () => {};
        oldWs.onclose = () => {};
        oldWs.onerror = () => {};
        api.webSocket = oldWs;
        const rtcCloses = [];
        api.webRtcManager = { close: (opts) => rtcCloses.push(opts) };
        const prevController = new AbortController();
        api.prepareController = prevController;
        const abandoned = [];
        let prepareCalls = 0;
        api.abandonSession = (id) => abandoned.push(id);
        api.prepare = async () => {
            prepareCalls++;
            return true;
        };
        const setterErr = new Error(`sessionId boom (${label})`);
        Object.defineProperty(api, "sessionId", {
            configurable: true,
            get() {
                return "old-sess-1";
            },
            set() {
                throw setterErr;
            },
        });
        await assert.rejects(() => api.resume("h-1"), (err) => err === setterErr);
        assert.equal(oldWs.onopen, null);
        assert.equal(oldWs.onmessage, null);
        assert.equal(oldWs.onclose, null);
        assert.equal(oldWs.onerror, null);
        assert.deepEqual(oldWs.closedWith, [1000]);
        assert.deepEqual(abandoned, expectAbandon ? ["old-sess-1"] : []);
        assert.deepEqual(JSON.parse(JSON.stringify(rtcCloses)), [
            { keepLocalMedia: true, markClosed: true },
            { markClosed: true },
        ]);
        assert.equal(prevController.signal.aborted, true);
        assert.equal(prepareCalls, 0);
    }

    // 1b. Frozen instance in resume() still clears setupTimer, bandwidth interval, WebRTC, prepareController,
    //     abandons CONNECTING oldSessionId, and detaches/closes oldWebSocket once.
    {
        const { GeminiLiveAPI: Api, FakeWebSocket, timers, intervals } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.sessionId = "frozen-old";
        api.transportMode = "websocket";
        const oldWs = new FakeWebSocket("ws://x/ws?session_id=frozen-old");
        oldWs.readyState = FakeWebSocket.CONNECTING;
        oldWs.onopen = () => {};
        oldWs.onmessage = () => {};
        oldWs.onclose = () => {};
        oldWs.onerror = () => {};
        api.webSocket = oldWs;
        api.setupTimer = 1;
        timers.push({ id: 1, cleared: false });
        api.intervalId = 1;
        intervals.push({ id: 1, cleared: false });
        const rtcCloses = [];
        api.webRtcManager = { close: (opts) => rtcCloses.push(opts) };
        const prevController = new AbortController();
        api.prepareController = prevController;
        const abandoned = [];
        let prepareCalls = 0;
        api.abandonSession = (id) => abandoned.push(id);
        api.prepare = async () => {
            prepareCalls++;
            return true;
        };
        Object.freeze(api);
        await assert.rejects(() => api.resume("h-frozen"), { name: "TypeError" });
        assert.equal(timers[0].cleared, true);
        assert.equal(intervals[0].cleared, true);
        assert.equal(rtcCloses.length, 1);
        assert.equal(prevController.signal.aborted, true);
        assert.deepEqual(abandoned, ["frozen-old"]);
        assert.equal(oldWs.onopen, null);
        assert.equal(oldWs.onmessage, null);
        assert.equal(oldWs.onclose, null);
        assert.equal(oldWs.onerror, null);
        assert.deepEqual(oldWs.closedWith, [1000]);
        assert.equal(prepareCalls, 0);
    }

    // 2a. Throwing cancelResumeClose getter/setter inside done() (async onclose and sync close)
    //     still resolves `closed` and completes resume() without hanging or rejecting.
    for (const mode of ["throwing-get", "throwing-clear-set", "sync-throwing-get"]) {
        const { GeminiLiveAPI: Api, FakeWebSocket, sockets } = makeHarness({
            syncClose: mode === "sync-throwing-get",
        });
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        const oldWs = new FakeWebSocket("ws://x/ws?session_id=old-done");
        api.webSocket = oldWs;
        let storedCancel = null;
        let throwOnGet = mode === "sync-throwing-get";
        let throwOnClear = false;
        Object.defineProperty(api, "cancelResumeClose", {
            configurable: true,
            get() {
                if (throwOnGet) throw new Error("cancelResumeClose get boom");
                return storedCancel;
            },
            set(value) {
                if (throwOnClear && value === null) throw new Error("cancelResumeClose clear boom");
                storedCancel = value;
            },
        });
        api.prepare = async () => {
            if (mode === "throwing-get") throwOnGet = true;
            if (mode === "throwing-clear-set") throwOnClear = true;
            if (mode !== "sync-throwing-get") {
                oldWs.readyState = FakeWebSocket.CLOSED;
                oldWs.onclose?.({ code: 1000 });
            }
            return true;
        };
        await api.resume("h-done");
        assert.deepEqual(oldWs.closedWith, [1000]);
        assert.equal(sockets.length, 2);
        assert.equal(api.webSocket, sockets[1]);
    }

    // 2b. Throwing cancelResumeClose setter on initial registration (including mutate-then-throw)
    //     does not abort resume() or double-close oldWebSocket, and clears storedCancel when done.
    for (const mutateBeforeThrow of [false, true]) {
        const { GeminiLiveAPI: Api, FakeWebSocket, sockets } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        const oldWs = new FakeWebSocket("ws://x/ws?session_id=old-reg");
        api.webSocket = oldWs;
        let storedCancel = null;
        const setterErr = new Error("cancelResumeClose register boom");
        Object.defineProperty(api, "cancelResumeClose", {
            configurable: true,
            get() {
                return storedCancel;
            },
            set(value) {
                if (value !== null) {
                    if (mutateBeforeThrow) storedCancel = value;
                    throw setterErr;
                }
                storedCancel = null;
            },
        });
        api.prepare = async () => {
            oldWs.readyState = FakeWebSocket.CLOSED;
            oldWs.onclose?.({ code: 1000 });
            return true;
        };
        await api.resume("h-reg");
        assert.deepEqual(oldWs.closedWith, [1000]);
        assert.equal(oldWs.onopen, null);
        assert.equal(oldWs.onmessage, null);
        assert.equal(storedCancel, null);
        assert.equal(sockets.length, 2);
        assert.equal(api.webSocket, sockets[1]);
    }

    // 2c. Throwing cancelResumeClose getter/setter in finally never masks prepare() rejections.
    for (const mode of ["get", "set"]) {
        const { GeminiLiveAPI: Api, FakeWebSocket } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        const oldWs = new FakeWebSocket("ws://x/ws?session_id=old-fin");
        api.webSocket = oldWs;
        let storedCancel = null;
        let armed = false;
        Object.defineProperty(api, "cancelResumeClose", {
            configurable: true,
            get() {
                if (armed && mode === "get") throw new Error("finally get boom");
                return storedCancel;
            },
            set(value) {
                if (armed && mode === "set" && value === null) throw new Error("finally set boom");
                storedCancel = value;
            },
        });
        const prepErr = new Error("prepare failed");
        api.prepare = async () => {
            armed = true;
            throw prepErr;
        };
        await assert.rejects(() => api.resume("h-fin"), (err) => err === prepErr);
        assert.deepEqual(oldWs.closedWith, [1000]);
    }

    // 3. Throwing connectAttempt getter after prepare() succeeds abandons the newly prepared session
    //    instead of leaking the backend record.
    {
        const { GeminiLiveAPI: Api, FakeWebSocket, sockets } = makeHarness({ syncClose: true });
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        const oldWs = new FakeWebSocket("ws://x/ws?session_id=old-ca");
        api.webSocket = oldWs;
        const abandoned = [];
        api.abandonSession = (id) => abandoned.push(id);
        let attemptVal = 0;
        let failAttemptGet = false;
        Object.defineProperty(api, "connectAttempt", {
            configurable: true,
            get() {
                if (failAttemptGet) throw new Error("connectAttempt get boom");
                return attemptVal;
            },
            set(v) {
                attemptVal = v;
            },
        });
        api.prepare = async () => {
            failAttemptGet = true;
            return true;
        };
        await api.resume("h-ca");
        assert.equal(abandoned.length, 1);
        assert.equal(abandoned[0], api.sessionId);
        assert.equal(sockets.length, 1); // No new WebSocket opened.
    }
});

test("startIdleTimer() failures tear down and report in connect(), resume(), and check()", async () => {
    const makeHarness = (overrides = {}) => {
        let now = overrides.startNow ?? 10000;
        const timers = [];
        const intervals = [];
        const sockets = [];
        const posts = [];

        class TrackingWebSocket {
            constructor(url) {
                this.url = String(url);
                this.readyState = TrackingWebSocket.CONNECTING;
                this.closedWith = [];
                this.onopen = null;
                this.onclose = null;
                this.onerror = null;
                this.onmessage = null;
                this.send = () => {};
                sockets.push(this);
            }
            close(code) {
                this.closedWith.push(code);
                this.readyState = TrackingWebSocket.CLOSED;
                if (overrides.syncClose && this.onclose) {
                    this.onclose({ code, reason: "" });
                }
            }
        }
        TrackingWebSocket.CONNECTING = 0;
        TrackingWebSocket.OPEN = 1;
        TrackingWebSocket.CLOSING = 2;
        TrackingWebSocket.CLOSED = 3;

        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: TrackingWebSocket,
            document: { getElementById: () => null },
            performance: { now: () => now },
            fetch: async (url, init) => {
                const body = JSON.parse(init.body);
                posts.push({ url, body });
                return {
                    ok: true,
                    status: 200,
                    headers: { get: () => "application/json" },
                    json: async () => ({ project_id: "p-1", idle_timeout_s: 30 }),
                };
            },
            setTimeout: (fn, ms) => {
                const id = timers.length + 1;
                timers.push({ id, fn, ms, cleared: false });
                return id;
            },
            clearTimeout: (id) => {
                const entry = timers.find((t) => t.id === id);
                if (entry) entry.cleared = true;
            },
            setInterval: (fn, ms) => {
                const id = intervals.length + 1;
                intervals.push({ id, fn, ms, cleared: false });
                return id;
            },
            clearInterval: (id) => {
                const entry = intervals.find((i) => i.id === id);
                if (entry) entry.cleared = true;
            },
        });
        return {
            GeminiLiveAPI: ctx.GeminiLiveAPI,
            FakeWebSocket: TrackingWebSocket,
            timers,
            intervals,
            sockets,
            posts,
            advance(ms) {
                now += ms;
            },
        };
    };

    // 1a. connect() abandons the prepared session, tears down socket/timers/WebRTC, and reports
    //     when startIdleTimer() throws on idleTimer setter, lastActivityAt setter, or idleTimeoutMs getter.
    for (const mode of ["idleTimer-set", "lastActivityAt-set", "idleTimeoutMs-get"]) {
        const { GeminiLiveAPI: Api, timers, intervals, sockets, posts } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.transportMode = "websocket";
        const errors = [];
        const rtcCloses = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        api.webRtcManager = { close: (opts) => rtcCloses.push(opts) };

        const boom = new Error(`connect ${mode} boom`);
        if (mode === "idleTimer-set") {
            Object.defineProperty(api, "idleTimer", {
                configurable: true,
                get() {
                    return null;
                },
                set(v) {
                    if (v !== null) throw boom;
                },
            });
        } else if (mode === "lastActivityAt-set") {
            Object.defineProperty(api, "lastActivityAt", {
                configurable: true,
                get() {
                    return null;
                },
                set(v) {
                    if (v !== null) throw boom;
                },
            });
        } else {
            let storedTimeout = 0;
            let armed = false;
            Object.defineProperty(api, "idleTimeoutMs", {
                configurable: true,
                get() {
                    if (armed) throw boom;
                    return storedTimeout;
                },
                set(v) {
                    storedTimeout = v;
                    armed = true;
                },
            });
        }

        await api.connect();
        // Let the fire-and-forget abandonSession() POST settle and clear its request timeout.
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(sockets.length, 1, mode);
        assert.deepEqual(sockets[0].closedWith, [1000], mode);
        assert.equal(api.webSocket, null, mode);
        assert.equal(api.setupTimer, null, mode);
        assert.equal(api.intervalId, null, mode);
        assert.ok(timers.every((t) => t.cleared), mode);
        assert.ok(intervals.every((i) => i.cleared), mode);
        assert.ok(rtcCloses.length >= 2, mode); // Initial connect() teardown + rollback teardown.
        const disconnects = posts.filter((p) => p.body.command === "disconnect");
        assert.equal(disconnects.length, 1, mode);
        assert.equal(disconnects[0].body.session_id, api.sessionId, mode);
        assert.deepEqual(errors, [`Could not start the session idle timer: connect ${mode} boom`], mode);
    }

    // 1b. connect() falls back to prototype abandonSession(), tears down, and reports if abandonSession() throws during idle-timer rollback.
    {
        const { GeminiLiveAPI: Api, timers, intervals, sockets, posts } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.transportMode = "websocket";
        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        api.abandonSession = () => {
            throw new Error("abandon boom");
        };
        Object.defineProperty(api, "idleTimer", {
            configurable: true,
            get() {
                return null;
            },
            set(v) {
                if (v !== null) throw new Error("idle boom");
            },
        });
        await api.connect();
        // Let the prototype fallback abandonSession() POST settle and clear its request timeout.
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(sockets.length, 1);
        assert.deepEqual(sockets[0].closedWith, [1000]);
        assert.equal(api.webSocket, null);
        assert.ok(timers.every((t) => t.cleared));
        assert.ok(intervals.every((i) => i.cleared));
        const disconnects = posts.filter((p) => p.body.command === "disconnect");
        assert.equal(disconnects.length, 1);
        assert.equal(disconnects[0].body.session_id, api.sessionId);
        assert.deepEqual(errors, ["Could not start the session idle timer: idle boom"]);
    }

    // 2. resume() abandons the new session, tears down socket/timers/WebRTC, reports via onErrorMessage,
    //    and rejects with the original error when startIdleTimer({ keepActivity: true }) throws.
    for (const mode of ["idleTimer-set", "lastActivityAt-get", "idleTimeoutMs-get"]) {
        const { GeminiLiveAPI: Api, FakeWebSocket, timers, intervals, sockets, posts } = makeHarness({
            syncClose: true,
        });
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.transportMode = "websocket";
        const oldWs = new FakeWebSocket("ws://x/ws?session_id=old-1");
        oldWs.readyState = FakeWebSocket.OPEN;
        api.sessionId = "old-1";
        api.webSocket = oldWs;
        api.lastActivityAt = 10000;
        const errors = [];
        const rtcCloses = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        api.webRtcManager = { close: (opts) => rtcCloses.push(opts) };

        const boom = new Error(`resume ${mode} boom`);
        if (mode === "idleTimer-set") {
            Object.defineProperty(api, "idleTimer", {
                configurable: true,
                get() {
                    return null;
                },
                set(v) {
                    if (v !== null) throw boom;
                },
            });
        } else if (mode === "lastActivityAt-get") {
            Object.defineProperty(api, "lastActivityAt", {
                configurable: true,
                get() {
                    throw boom;
                },
                set() {},
            });
        } else {
            let storedTimeout = 0;
            let armed = false;
            Object.defineProperty(api, "idleTimeoutMs", {
                configurable: true,
                get() {
                    if (armed) throw boom;
                    return storedTimeout;
                },
                set(v) {
                    storedTimeout = v;
                    armed = true;
                },
            });
        }

        await assert.rejects(() => api.resume("h-1"), (err) => err === boom);
        // Let the fire-and-forget abandonSession() POST settle and clear its request timeout.
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(sockets.length, 2, mode);
        assert.deepEqual(sockets[1].closedWith, [1000], mode);
        assert.equal(api.webSocket, null, mode);
        assert.equal(api.setupTimer, null, mode);
        assert.equal(api.intervalId, null, mode);
        assert.ok(timers.every((t) => t.cleared), mode);
        assert.ok(intervals.every((i) => i.cleared), mode);
        assert.equal(rtcCloses.length, 2, mode); // Old PC close + rollback teardown close.
        const disconnects = posts.filter((p) => p.body.command === "disconnect");
        assert.equal(disconnects.length, 1, mode);
        assert.equal(disconnects[0].body.session_id, api.sessionId, mode);
        assert.deepEqual(errors, [`Could not start the session idle timer: resume ${mode} boom`], mode);
    }

    // 3a. check() catches throwing idleTimeoutMs and lastActivityAt getters without uncaught errors,
    //     tears down the active session, and reports the error via onErrorMessage.
    for (const prop of ["idleTimeoutMs", "lastActivityAt"]) {
        const { GeminiLiveAPI: Api, FakeWebSocket, timers, advance } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        const ws = new FakeWebSocket("ws://x/ws?session_id=s-check");
        ws.readyState = FakeWebSocket.OPEN;
        api.webSocket = ws;
        const controller = new AbortController();
        api.prepareController = controller;
        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        api.idleTimeoutMs = 5000;
        api.startIdleTimer();
        advance(1000);

        Object.defineProperty(api, prop, {
            configurable: true,
            get() {
                throw new Error(`${prop} getter boom`);
            },
            set() {},
        });
        assert.doesNotThrow(() => timers[0].fn());
        assert.equal(controller.signal.aborted, true, prop);
        assert.deepEqual(ws.closedWith, [1000], prop);
        assert.equal(api.webSocket, null, prop);
        assert.deepEqual(errors, [`Session idle timer failed: ${prop} getter boom`], prop);
    }

    // 3b. check() falls back to cancelPrepare() + _teardownSession() if disconnect() throws
    //     (both on re-arm failure and on expiry with a frozen instance).
    {
        const { GeminiLiveAPI: Api, FakeWebSocket, timers, advance } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        const ws = new FakeWebSocket("ws://x/ws?session_id=s-throw-disc");
        ws.readyState = FakeWebSocket.OPEN;
        api.webSocket = ws;
        const controller = new AbortController();
        api.prepareController = controller;
        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        api.disconnect = () => {
            throw new Error("disconnect boom");
        };
        api.idleTimeoutMs = 5000;
        api.startIdleTimer();
        advance(1000);
        Object.defineProperty(api, "idleTimer", {
            configurable: true,
            get() {
                return 1;
            },
            set(v) {
                if (v !== null) throw new Error("rearm boom");
            },
        });
        assert.doesNotThrow(() => timers[0].fn());
        assert.equal(controller.signal.aborted, true);
        assert.deepEqual(ws.closedWith, [1000]);
        assert.equal(api.webSocket, null);
        assert.deepEqual(errors, ["Session idle timer failed: rearm boom"]);
    }
    {
        const { GeminiLiveAPI: Api, FakeWebSocket, timers, advance } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        const ws = new FakeWebSocket("ws://x/ws?session_id=s-frozen-exp");
        ws.readyState = FakeWebSocket.OPEN;
        api.webSocket = ws;
        const controller = new AbortController();
        api.prepareController = controller;
        const idleMessages = [];
        api.onIdleTimeout = (msg) => idleMessages.push(msg);
        api.idleTimeoutMs = 5000;
        api.startIdleTimer();
        advance(6000);
        Object.freeze(api);
        assert.doesNotThrow(() => timers[0].fn());
        assert.equal(controller.signal.aborted, true);
        assert.deepEqual(ws.closedWith, [1000]);
        assert.deepEqual(idleMessages, ["Disconnected after 5 seconds without activity."]);
    }
});

test("disconnect(), webSocket.onclose, abandonSession(), _teardownSession(), and prepare() guard throwing teardown accessors", async () => {
    const makeHarness = () => {
        const timers = [];
        const intervals = [];
        const posts = [];
        const sockets = [];
        let now = 10000;

        class FakeWebSocket {
            static CONNECTING = 0;
            static OPEN = 1;
            static CLOSING = 2;
            static CLOSED = 3;
            constructor(url) {
                this.url = String(url);
                this.readyState = FakeWebSocket.CONNECTING;
                this.closedWith = [];
                this.sent = [];
                this.onopen = null;
                this.onclose = null;
                this.onerror = null;
                this.onmessage = null;
                sockets.push(this);
            }
            send(data) {
                this.sent.push(data);
            }
            close(code) {
                this.closedWith.push(code);
                this.readyState = FakeWebSocket.CLOSED;
            }
        }

        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: FakeWebSocket,
            URL,
            AbortController,
            performance: { now: () => now },
            setTimeout: (fn, ms) => {
                const entry = { id: timers.length + 1, fn, ms, cleared: false };
                timers.push(entry);
                return entry.id;
            },
            clearTimeout: (id) => {
                const entry = timers.find((t) => t.id === id);
                if (entry) entry.cleared = true;
            },
            setInterval: (fn, ms) => {
                const entry = { id: intervals.length + 1, fn, ms, cleared: false };
                intervals.push(entry);
                return entry.id;
            },
            clearInterval: (id) => {
                const entry = intervals.find((i) => i.id === id);
                if (entry) entry.cleared = true;
            },
            fetch: async (url, opts) => {
                const body = JSON.parse(opts.body);
                posts.push({ url, body });
                return {
                    ok: true,
                    status: 200,
                    headers: { get: () => "application/json" },
                    json: async () => ({ project_id: "proj-1", idle_timeout_s: 0 }),
                    text: async () => "{}",
                };
            },
        });
        return { GeminiLiveAPI: ctx.GeminiLiveAPI, FakeWebSocket, timers, intervals, posts, sockets };
    };

    // 1a. disconnect() on a frozen instance still aborts prepare, cancels resume close,
    //     clears timers/intervals, closes WebRTC, abandons a CONNECTING session, and closes WebSocket.
    {
        const { GeminiLiveAPI: Api, timers, intervals, posts } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.setTransportMode("webrtc");
        api.sessionId = "s-frozen-disc";
        const controller = new AbortController();
        api.prepareController = controller;
        let resumeCancelled = 0;
        api.cancelResumeClose = () => {
            resumeCancelled++;
        };
        const rtcCloses = [];
        api.webRtcManager = { close: (opts) => rtcCloses.push(plain(opts)) };
        api.idleTimeoutMs = 30000;
        api.setupWebSocketToService();
        api.startIdleTimer();
        api.updateBandwidthUsage();
        const ws = api.webSocket;
        Object.freeze(api);

        assert.doesNotThrow(() => api.disconnect());
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(controller.signal.aborted, true);
        assert.equal(resumeCancelled, 1);
        assert.ok(timers.every((t) => t.cleared));
        assert.ok(intervals.every((i) => i.cleared));
        assert.deepEqual(rtcCloses, [{ markClosed: true }]);
        assert.deepEqual(ws.closedWith, [1000]);
        assert.equal(
            posts.filter((p) => p.body.command === "disconnect" && p.body.session_id === "s-frozen-disc").length,
            1
        );
    }

    // 1b. disconnect() survives throwing connectAttempt getter/setter and throwing cancelPrepare override.
    for (const mode of ["attempt-get", "attempt-set", "cancelPrepare-throw"]) {
        const { GeminiLiveAPI: Api, FakeWebSocket, timers } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        const controller = new AbortController();
        api.prepareController = controller;
        const ws = new FakeWebSocket("ws://x/ws?session_id=s-disc");
        ws.readyState = FakeWebSocket.OPEN;
        api.webSocket = ws;
        api.idleTimeoutMs = 30000;
        api.startIdleTimer();

        if (mode === "attempt-get") {
            Object.defineProperty(api, "connectAttempt", {
                configurable: true,
                get() {
                    throw new Error("attempt get boom");
                },
                set() {},
            });
        } else if (mode === "attempt-set") {
            Object.defineProperty(api, "connectAttempt", {
                configurable: true,
                get() {
                    return 1;
                },
                set() {
                    throw new Error("attempt set boom");
                },
            });
        } else {
            api.cancelPrepare = () => {
                throw new Error("cancelPrepare boom");
            };
        }

        assert.doesNotThrow(() => api.disconnect(), mode);
        if (mode !== "cancelPrepare-throw") {
            assert.equal(controller.signal.aborted, true, mode);
        }
        assert.deepEqual(ws.closedWith, [1000], mode);
        assert.equal(api.webSocket, null, mode);
        assert.ok(timers.every((t) => t.cleared), mode);
    }

    // 2a. webSocket.onclose guards throwing webSocket/isSetupComplete/lastActivityAt setters and frozen instances.
    for (const mode of ["ws-set", "setup-set", "setup-get", "activity-set", "frozen-unopened"]) {
        const { GeminiLiveAPI: Api, timers, intervals, posts } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.setTransportMode("webrtc");
        api.sessionId = `s-onclose-${mode}`;
        const rtcCloses = [];
        const errors = [];
        api.webRtcManager = {
            initiateSession: async () => "v=0\r\n",
            close: (opts) => rtcCloses.push(plain(opts)),
        };
        api.onErrorMessage = (msg) => errors.push(msg);
        api.idleTimeoutMs = 30000;
        api.setupWebSocketToService();
        api.startIdleTimer();
        api.updateBandwidthUsage();
        const ws = api.webSocket;
        if (mode !== "frozen-unopened") {
            ws.readyState = 1;
            await ws.onopen();
            api.isSetupComplete = true;
        }

        if (mode === "ws-set") {
            Object.defineProperty(api, "webSocket", {
                configurable: true,
                get() {
                    return ws;
                },
                set() {
                    throw new Error("ws setter boom");
                },
            });
        } else if (mode === "setup-set") {
            Object.defineProperty(api, "isSetupComplete", {
                configurable: true,
                get() {
                    return true;
                },
                set() {
                    throw new Error("isSetupComplete setter boom");
                },
            });
        } else if (mode === "setup-get") {
            Object.defineProperty(api, "isSetupComplete", {
                configurable: true,
                get() {
                    throw new Error("isSetupComplete getter boom");
                },
                set() {},
            });
        } else if (mode === "activity-set") {
            Object.defineProperty(api, "lastActivityAt", {
                configurable: true,
                get() {
                    return 10000;
                },
                set() {
                    throw new Error("lastActivityAt setter boom");
                },
            });
        } else {
            Object.freeze(api);
        }

        assert.doesNotThrow(() => ws.onclose({ code: 1006, reason: "" }), mode);
        await new Promise((resolve) => setImmediate(resolve));
        assert.ok(timers.every((t) => t.cleared), mode);
        assert.ok(intervals.every((i) => i.cleared), mode);
        assert.deepEqual(rtcCloses, [{ keepLocalMedia: false, markClosed: true }], mode);
        assert.deepEqual(errors, ["Lost the connection to the server."], mode);
        if (mode === "frozen-unopened") {
            assert.equal(
                posts.filter((p) => p.body.command === "disconnect" && p.body.session_id === api.sessionId).length,
                1
            );
        }
    }

    // 2b. webSocket.onclose on code 1001 guards throwing canResume/takeAutoResume getters and overrides.
    for (const mode of ["resumption-get", "handle-get", "canResume-throw", "takeAutoResume-throw"]) {
        const { GeminiLiveAPI: Api, timers } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.setTransportMode("webrtc");
        api.setResumption(true, "h-1");
        api.latestResumptionHandle = "h-1";
        const rtcCloses = [];
        const errors = [];
        api.webRtcManager = {
            initiateSession: async () => "v=0\r\n",
            close: (opts) => rtcCloses.push(plain(opts)),
        };
        api.onErrorMessage = (msg) => errors.push(msg);
        api.idleTimeoutMs = 30000;
        api.setupWebSocketToService();
        api.startIdleTimer();
        const ws = api.webSocket;
        ws.readyState = 1;
        await ws.onopen();
        api.isSetupComplete = true;

        if (mode === "resumption-get") {
            Object.defineProperty(api, "enableSessionResumption", {
                configurable: true,
                get() {
                    throw new Error("resumption getter boom");
                },
            });
        } else if (mode === "handle-get") {
            Object.defineProperty(api, "latestResumptionHandle", {
                configurable: true,
                get() {
                    throw new Error("handle getter boom");
                },
            });
        } else if (mode === "canResume-throw") {
            api.canResume = () => {
                throw new Error("canResume boom");
            };
        } else {
            api.takeAutoResume = () => {
                throw new Error("takeAutoResume boom");
            };
        }

        assert.doesNotThrow(() => ws.onclose({ code: 1001, reason: "restart" }), mode);
        assert.ok(timers.every((t) => t.cleared), mode);
        assert.equal(api.lastActivityAt, null, mode);
        assert.deepEqual(rtcCloses, [{ keepLocalMedia: false, markClosed: true }], mode);
        assert.deepEqual(errors, ["Connection closed (code 1001): restart"], mode);
    }

    // 2c. webSocket.onclose 1001 failed reconnect still cleans up and reports when webSocket setter,
    //     lastActivityAt setter, or connectAttempt getter throws.
    for (const mode of ["ws-set", "activity-set", "attempt-get"]) {
        const { GeminiLiveAPI: Api, timers } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.setTransportMode("webrtc");
        api.setResumption(true, "h-1");
        api.latestResumptionHandle = "h-1";
        const rtcCloses = [];
        const errors = [];
        api.webRtcManager = {
            initiateSession: async () => "v=0\r\n",
            close: (opts) => rtcCloses.push(plain(opts)),
        };
        api.onErrorMessage = (msg) => errors.push(msg);
        api.onReconnectNeeded = async () => {
            throw new Error("reconnect boom");
        };
        api.idleTimeoutMs = 30000;
        api.setupWebSocketToService();
        api.startIdleTimer();
        const ws = api.webSocket;
        ws.readyState = 1;
        await ws.onopen();
        api.isSetupComplete = true;

        if (mode === "ws-set") {
            Object.defineProperty(api, "webSocket", {
                configurable: true,
                get() {
                    return ws;
                },
                set() {
                    throw new Error("ws setter boom");
                },
            });
        } else if (mode === "activity-set") {
            Object.defineProperty(api, "lastActivityAt", {
                configurable: true,
                get() {
                    return 10000;
                },
                set() {
                    throw new Error("activity setter boom");
                },
            });
        } else {
            Object.defineProperty(api, "connectAttempt", {
                configurable: true,
                get() {
                    throw new Error("attempt getter boom");
                },
            });
        }

        assert.doesNotThrow(() => ws.onclose({ code: 1001, reason: "restart" }), mode);
        await new Promise((resolve) => setImmediate(resolve));
        assert.ok(timers.every((t) => t.cleared), mode);
        assert.deepEqual(
            rtcCloses,
            [
                { keepLocalMedia: true, markClosed: true },
                { markClosed: true },
            ],
            mode
        );
        assert.deepEqual(errors, ["Could not resume the session: reconnect boom"], mode);
    }

    // 2d. Throwing webSocket getter in onclose/onopen/onmessage does not escape or reject unhandled.
    {
        const { GeminiLiveAPI: Api } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.setupWebSocketToService();
        const ws = api.webSocket;
        Object.defineProperty(api, "webSocket", {
            configurable: true,
            get() {
                throw new Error("ws getter boom");
            },
        });
        assert.doesNotThrow(() => ws.onclose({ code: 1006, reason: "" }));
        assert.doesNotThrow(() => ws.onmessage({ data: "{}" }));
        await assert.doesNotReject(() => ws.onopen());
    }

    // 3a. abandonSession() guards throwing controlUrl/sendPostRequest getters, sync throws,
    //     non-thenables, and Symbol sessionId; _teardownSession() still closes CONNECTING sockets.
    for (const mode of ["controlUrl-get", "sendPost-get", "sendPost-throw", "sendPost-non-thenable", "symbol-id"]) {
        const { GeminiLiveAPI: Api, FakeWebSocket } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.sessionId = mode === "symbol-id" ? Symbol("sid") : "s-abandon";
        const ws = new FakeWebSocket("ws://x/ws?session_id=s-abandon");
        api.webSocket = ws;

        if (mode === "controlUrl-get") {
            Object.defineProperty(api, "controlUrl", {
                configurable: true,
                get() {
                    throw new Error("controlUrl boom");
                },
            });
        } else if (mode === "sendPost-get") {
            Object.defineProperty(api, "sendPostRequest", {
                configurable: true,
                get() {
                    throw new Error("sendPostRequest getter boom");
                },
            });
        } else if (mode === "sendPost-throw") {
            api.sendPostRequest = () => {
                throw new Error("sendPostRequest sync boom");
            };
        } else if (mode === "sendPost-non-thenable") {
            api.sendPostRequest = () => null;
        } else {
            api.sendPostRequest = async () => {
                throw new Error("network fail");
            };
        }

        assert.doesNotThrow(() => api._teardownSession(), mode);
        await new Promise((resolve) => setImmediate(resolve));
        assert.deepEqual(ws.closedWith, [1000], mode);
        assert.equal(api.webSocket, null, mode);
    }

    // 3b. _teardownSession() guards throwing sessionId getter and throwing abandonSession override
    //     on CONNECTING sockets, still calling webSocket.close(1000).
    for (const mode of ["sessionId-get", "abandon-throw"]) {
        const { GeminiLiveAPI: Api, FakeWebSocket } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        const ws = new FakeWebSocket("ws://x/ws?session_id=s-conn");
        api.webSocket = ws;
        if (mode === "sessionId-get") {
            Object.defineProperty(api, "sessionId", {
                configurable: true,
                get() {
                    throw new Error("sessionId getter boom");
                },
            });
        } else {
            api.sessionId = "s-conn";
            api.abandonSession = () => {
                throw new Error("abandon override boom");
            };
        }

        assert.doesNotThrow(() => api._teardownSession(), mode);
        assert.deepEqual(ws.closedWith, [1000], mode);
        assert.equal(api.webSocket, null, mode);
    }

    // 3c. openPreparedWebSocket() and webSocket.onclose survive throwing controlUrl / abandonSession.
    for (const mode of ["controlUrl-get", "abandon-throw"]) {
        const { GeminiLiveAPI: Api } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        api.setupWebSocketToService = () => {
            throw new Error("open ws boom");
        };
        if (mode === "controlUrl-get") {
            Object.defineProperty(api, "controlUrl", {
                configurable: true,
                get() {
                    throw new Error("controlUrl boom");
                },
            });
        } else {
            api.abandonSession = () => {
                throw new Error("abandon boom");
            };
        }
        assert.throws(() => api.openPreparedWebSocket("s-open"), /open ws boom/, mode);
        assert.deepEqual(errors, ["Could not open the WebSocket connection: open ws boom"], mode);
    }

    // 4a. prepare(): throwing connectAttempt getter in catch (before or after backend session creation)
    //     still abandons any created session, tears down, reports the original error, and rethrows it.
    for (const created of [false, true]) {
        const { GeminiLiveAPI: Api, FakeWebSocket, posts } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.sessionId = created ? "s-prep-created" : "s-prep-pre";
        const ws = new FakeWebSocket("ws://x/ws?session_id=stale");
        ws.readyState = FakeWebSocket.OPEN;
        api.webSocket = ws;
        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);

        let throwAttempt = false;
        Object.defineProperty(api, "connectAttempt", {
            configurable: true,
            get() {
                if (throwAttempt) throw new Error("connectAttempt getter boom");
                return 1;
            },
            set() {},
        });

        const origErr = new Error(created ? "fc setup boom" : "init backend boom");
        if (created) {
            api.setupFuncDeclarationToService = async () => {
                throwAttempt = true;
                throw origErr;
            };
        } else {
            api.initBackendService = async () => {
                throwAttempt = true;
                throw origErr;
            };
        }

        await assert.rejects(() => api.prepare(1), (err) => err === origErr);
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(api.prepareController, null);
        assert.equal(api.webSocket, null);
        assert.deepEqual(ws.closedWith, [1000]);
        assert.deepEqual(errors, [origErr.message]);
        const disconnects = posts.filter(
            (p) => p.body.command === "disconnect" && p.body.session_id === api.sessionId
        );
        assert.equal(disconnects.length, created ? 1 : 0);
    }

    // 4b. prepare(): throwing connectAttempt getter after initBackendService or post-finally
    //     clears prepareController, abandons the created backend session, and returns false.
    for (const stage of ["post-init", "post-finally"]) {
        const { GeminiLiveAPI: Api, posts } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.sessionId = `s-prep-${stage}`;
        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);

        let throwAttempt = false;
        Object.defineProperty(api, "connectAttempt", {
            configurable: true,
            get() {
                if (throwAttempt) throw new Error("connectAttempt getter boom");
                return 1;
            },
            set() {},
        });

        if (stage === "post-init") {
            const origInit = api.initBackendService.bind(api);
            api.initBackendService = async (...args) => {
                const res = await origInit(...args);
                throwAttempt = true;
                return res;
            };
        } else {
            api.setupFuncDeclarationToService = async () => {
                throwAttempt = true;
            };
        }

        const result = await api.prepare(1);
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(result, false, stage);
        assert.equal(api.prepareController, null, stage);
        assert.deepEqual(errors, [], stage);
        assert.equal(
            posts.filter((p) => p.body.command === "disconnect" && p.body.session_id === api.sessionId).length,
            1,
            stage
        );
    }

    // 4c. prepare(): normal superseding via disconnect() still returns false without reporting an error.
    {
        const { GeminiLiveAPI: Api, posts } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.sessionId = "s-prep-superseded";
        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        api.connectAttempt = 1;
        api.setupFuncDeclarationToService = async () => {
            api.disconnect();
            throw new Error("cancelled fc");
        };
        const result = await api.prepare(1);
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(result, false);
        assert.deepEqual(errors, []);
        assert.equal(
            posts.filter((p) => p.body.command === "disconnect" && p.body.session_id === "s-prep-superseded").length,
            1
        );
    }
});

test("onReceiveMessage() guards isSetupComplete and fallback WebRTC teardown, and webSocket.send isolates bytesOut accounting", async () => {
    const makeHarness = () => {
        const timers = [];
        const intervals = [];
        const sockets = [];
        class FakeWebSocket {
            constructor(url) {
                this.url = url;
                this.readyState = FakeWebSocket.CONNECTING;
                this.sent = [];
                this.closedWith = [];
                sockets.push(this);
            }
            send(data) {
                this.sent.push(data);
            }
            close(code) {
                this.closedWith.push(code);
                this.readyState = FakeWebSocket.CLOSED;
            }
        }
        FakeWebSocket.CONNECTING = 0;
        FakeWebSocket.OPEN = 1;
        FakeWebSocket.CLOSED = 3;

        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: FakeWebSocket,
            setTimeout: (fn, ms) => {
                const entry = { id: timers.length + 1, fn, ms, cleared: false };
                timers.push(entry);
                return entry.id;
            },
            clearTimeout: (id) => {
                const entry = timers.find((t) => t.id === id);
                if (entry) entry.cleared = true;
            },
            setInterval: (fn, ms) => {
                const entry = { id: intervals.length + 1, fn, ms, cleared: false };
                intervals.push(entry);
                return entry.id;
            },
            clearInterval: (id) => {
                const entry = intervals.find((t) => t.id === id);
                if (entry) entry.cleared = true;
            },
            performance: { now: () => 1000 },
        });
        return { GeminiLiveAPI: ctx.GeminiLiveAPI, FakeWebSocket, timers, intervals, sockets };
    };

    // 1a. Throwing isSetupComplete setter clears setupTimer, tears down the session,
    //     reports an error, and skips fallback/callbacks/trailing events without throwing.
    {
        const { GeminiLiveAPI: Api, FakeWebSocket, timers, intervals } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.transportMode = "webrtc";
        const ws = new FakeWebSocket("ws://x/ws?session_id=s-setup-err");
        ws.readyState = FakeWebSocket.OPEN;
        api.webSocket = ws;
        api.setupTimer = 1;
        timers.push({ id: 1, cleared: false });
        api.intervalId = 1;
        intervals.push({ id: 1, cleared: false });
        let rtcCloses = 0;
        api.webRtcManager = { close: () => rtcCloses++ };
        const errors = [];
        const responses = [];
        let started = 0;
        let fallbacks = 0;
        api.onErrorMessage = (msg) => errors.push(msg);
        api.onReceiveResponse = (msg) => responses.push(msg);
        api.onConnectionStarted = () => started++;
        api.onTransportFallback = () => fallbacks++;

        Object.defineProperty(api, "isSetupComplete", {
            configurable: true,
            get() {
                return false;
            },
            set(value) {
                if (value) throw new Error("setupComplete setter boom");
            },
        });

        assert.doesNotThrow(() =>
            api.onReceiveMessage({
                data: JSON.stringify({
                    setupComplete: {},
                    serverContent: { modelTurn: { parts: [{ text: "trailing" }] } },
                }),
            })
        );
        assert.equal(timers[0].cleared, true);
        assert.equal(api.setupTimer, null);
        assert.equal(intervals[0].cleared, true);
        assert.equal(rtcCloses, 1);
        assert.equal(api.webSocket, null);
        assert.deepEqual(ws.closedWith, [1000]);
        assert.equal(fallbacks, 0);
        assert.equal(responses.length, 0);
        assert.equal(started, 0);
        assert.equal(errors.length, 1);
        assert.match(errors[0], /setupComplete setter boom/);
    }

    // 1b. Re-entrant isSetupComplete setter that disconnects then throws clears setupTimer
    //     without double-tearing down or reporting a stale error.
    {
        const { GeminiLiveAPI: Api, FakeWebSocket, timers } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        const ws = new FakeWebSocket("ws://x/ws?session_id=s-setup-reentrant");
        ws.readyState = FakeWebSocket.OPEN;
        api.webSocket = ws;
        api.setupTimer = 1;
        timers.push({ id: 1, cleared: false });
        let rtcCloses = 0;
        api.webRtcManager = { close: () => rtcCloses++ };
        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);

        Object.defineProperty(api, "isSetupComplete", {
            configurable: true,
            get() {
                return false;
            },
            set(value) {
                if (value) {
                    api.disconnect();
                    throw new Error("post-disconnect setter boom");
                }
            },
        });

        assert.doesNotThrow(() =>
            api.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) })
        );
        assert.equal(timers[0].cleared, true);
        assert.equal(rtcCloses, 1);
        assert.deepEqual(errors, []);
    }

    // 2a. Overridden fallBackToWebSocketMedia() that throws synchronously or rejects asynchronously
    //     before closing webRtcManager still closes webRtcManager once and reports the error.
    for (const mode of ["sync", "async"]) {
        const { GeminiLiveAPI: Api, FakeWebSocket } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.transportMode = "webrtc";
        const ws = new FakeWebSocket(`ws://x/ws?session_id=s-fb-${mode}`);
        ws.readyState = FakeWebSocket.OPEN;
        api.webSocket = ws;
        let rtcCloses = 0;
        api.webRtcManager = { close: () => rtcCloses++ };
        const errors = [];
        const responses = [];
        let started = 0;
        api.onErrorMessage = (msg) => errors.push(msg);
        api.onReceiveResponse = (msg) => responses.push(msg);
        api.onConnectionStarted = () => started++;
        api.fallBackToWebSocketMedia =
            mode === "sync"
                ? () => {
                      throw new Error("custom sync fallback boom");
                  }
                : () => Promise.reject(new Error("custom async fallback boom"));

        assert.doesNotThrow(() =>
            api.onReceiveMessage({
                data: JSON.stringify({
                    setupComplete: {},
                    serverContent: { modelTurn: { parts: [{ text: "after" }] } },
                }),
            })
        );
        if (mode === "async") {
            await new Promise((resolve) => setImmediate(resolve));
        }
        assert.equal(rtcCloses, 1, mode);
        assert.equal(api.webSocket, null, mode);
        assert.deepEqual(ws.closedWith, [1000], mode);
        assert.equal(errors.length, 1, mode);
        assert.match(errors[0], new RegExp(`custom ${mode} fallback boom`), mode);
        if (mode === "sync") {
            assert.equal(responses.length, 0);
            assert.equal(started, 0);
        }
    }

    // 2b. Overridden fallBackToWebSocketMedia() that closes via _closeWebRtcManager() and then
    //     throws or rejects closes webRtcManager once (no double-close).
    for (const mode of ["sync", "async"]) {
        const { GeminiLiveAPI: Api, FakeWebSocket } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.transportMode = "webrtc";
        const ws = new FakeWebSocket(`ws://x/ws?session_id=s-fb-closed-${mode}`);
        ws.readyState = FakeWebSocket.OPEN;
        api.webSocket = ws;
        let rtcCloses = 0;
        api.webRtcManager = { close: () => rtcCloses++ };
        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        api.fallBackToWebSocketMedia =
            mode === "sync"
                ? function () {
                      this._closeWebRtcManager();
                      throw new Error("after-close sync boom");
                  }
                : function () {
                      this._closeWebRtcManager();
                      return Promise.reject(new Error("after-close async boom"));
                  };

        assert.doesNotThrow(() =>
            api.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) })
        );
        if (mode === "async") {
            await new Promise((resolve) => setImmediate(resolve));
        }
        assert.equal(rtcCloses, 1, mode);
        assert.equal(errors.length, 1, mode);
        assert.match(errors[0], new RegExp(`after-close ${mode} boom`), mode);
    }

    // 2c. Default fallBackToWebSocketMedia() with throwing transportMode setter still closes
    //     webRtcManager exactly once.
    {
        const { GeminiLiveAPI: Api, FakeWebSocket } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        const ws = new FakeWebSocket("ws://x/ws?session_id=s-fb-default");
        ws.readyState = FakeWebSocket.OPEN;
        api.webSocket = ws;
        let rtcCloses = 0;
        api.webRtcManager = { close: () => rtcCloses++ };
        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        Object.defineProperty(api, "transportMode", {
            configurable: true,
            get() {
                return "webrtc";
            },
            set() {
                throw new Error("transportMode write boom");
            },
        });
        assert.doesNotThrow(() =>
            api.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) })
        );
        assert.equal(rtcCloses, 1);
        assert.equal(errors.length, 1);
        assert.match(errors[0], /transportMode write boom/);
    }

    // 3a. setupWebSocketToService() webSocket.send isolates throwing bytesOut setter/getter,
    //     throwing calculateByteSize, and frozen instances after originalSend() succeeds.
    for (const kind of ["setter", "getter", "calcThrow", "frozen"]) {
        const { GeminiLiveAPI: Api } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.sessionId = `s-send-${kind}`;
        api.setupWebSocketToService();
        const ws = api.webSocket;
        ws.readyState = 1;
        api.isSetupComplete = true;

        if (kind === "setter") {
            Object.defineProperty(api, "bytesOut", {
                configurable: true,
                get() {
                    return 0;
                },
                set() {
                    throw new Error("bytesOut setter boom");
                },
            });
        } else if (kind === "getter") {
            Object.defineProperty(api, "bytesOut", {
                configurable: true,
                get() {
                    throw new Error("bytesOut getter boom");
                },
                set() {},
            });
        } else if (kind === "calcThrow") {
            api.calculateByteSize = () => {
                throw new Error("calc boom");
            };
        } else {
            Object.freeze(api);
        }

        const before = ws.sent.length;
        const ok =
            kind === "frozen"
                ? api.sendMessage({ client_content: { turns: [], turn_complete: true } })
                : api.sendTextMessage("hello world");
        assert.equal(ws.sent.length, before + 1, kind);
        assert.equal(ok, true, kind);
        if (kind !== "frozen") {
            api.disconnect();
        }
    }

    // 3b. When originalSend() itself throws, sendMessage() still returns false without bumping bytesOut.
    {
        let failOriginal = false;
        const ctx2 = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: class ThrowingWebSocket {
                static CONNECTING = 0;
                static OPEN = 1;
                static CLOSED = 3;
                constructor() {
                    this.readyState = 1;
                }
                send() {
                    if (failOriginal) throw new Error("wire send failed");
                }
                close() {
                    this.readyState = 3;
                }
            },
            setTimeout: () => 1,
            clearTimeout: () => {},
            setInterval: () => 1,
            clearInterval: () => {},
            performance: { now: () => 1000 },
        });
        const api2 = new ctx2.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        api2.sessionId = "s-wire-fail";
        api2.setupWebSocketToService();
        failOriginal = true;
        assert.equal(api2.sendMessage({ hello: "world" }), false);
        assert.equal(api2.bytesOut, 0);
        api2.disconnect();
    }
});

test("onReceiveMessage(), sendTextMessage(), and sendVoiceActivityMessage() guard bytesIn, latestResumptionHandle, and noteActivity() throws", () => {
    const makeHarness = ({ now = () => 1000 } = {}) => {
        const timers = [];
        const intervals = [];
        class LocalWebSocket {
            static CONNECTING = 0;
            static OPEN = 1;
            static CLOSING = 2;
            static CLOSED = 3;
            constructor(url) {
                this.url = String(url);
                this.readyState = LocalWebSocket.OPEN;
                this.sent = [];
                this.closedWith = [];
            }
            send(data) {
                this.sent.push(data);
            }
            close(code = 1000) {
                this.closedWith.push(code);
                this.readyState = LocalWebSocket.CLOSED;
                if (typeof this.onclose === "function") {
                    this.onclose({ code, reason: "" });
                }
            }
        }
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: LocalWebSocket,
            AbortController,
            document: { getElementById: () => null },
            performance: { now },
            setTimeout: (fn, ms) => {
                const entry = { fn, ms, cleared: false };
                timers.push(entry);
                return timers.length;
            },
            clearTimeout: (id) => {
                if (timers[id - 1]) timers[id - 1].cleared = true;
            },
            setInterval: (fn, ms) => {
                const entry = { fn, ms, cleared: false };
                intervals.push(entry);
                return intervals.length;
            },
            clearInterval: (id) => {
                if (intervals[id - 1]) intervals[id - 1].cleared = true;
            },
        });
        return { GeminiLiveAPI: ctx.GeminiLiveAPI, LocalWebSocket, timers, intervals };
    };

    const installThrowingBytesIn = (api, kind) => {
        if (kind === "setter") {
            Object.defineProperty(api, "bytesIn", {
                configurable: true,
                get() {
                    return 0;
                },
                set() {
                    throw new Error("bytesIn setter boom");
                },
            });
        } else if (kind === "getter") {
            Object.defineProperty(api, "bytesIn", {
                configurable: true,
                get() {
                    throw new Error("bytesIn getter boom");
                },
                set() {},
            });
        } else if (kind === "calcMethod") {
            api.calculateByteSize = () => {
                throw new Error("calculateByteSize boom");
            };
        } else if (kind === "calcGetter") {
            Object.defineProperty(api, "calculateByteSize", {
                configurable: true,
                get() {
                    throw new Error("calculateByteSize getter boom");
                },
            });
        } else {
            Object.freeze(api);
        }
    };

    // 1a. onReceiveMessage(): throwing bytesIn/calculateByteSize still processes SETUP COMPLETE,
    //     tool calls, GO_AWAY, and binary frames; frozen instance reaches isSetupComplete guard
    //     on SETUP COMPLETE and still delivers non-setup frames.
    for (const kind of ["setter", "getter", "calcMethod", "calcGetter", "frozen"]) {
        const { GeminiLiveAPI: Api, LocalWebSocket, timers } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.transportMode = "websocket";
        const ws = new LocalWebSocket(`ws://x/ws?session_id=s-bin-${kind}`);
        api.webSocket = ws;
        api.setupTimer = timers.push({ fn: () => {}, ms: 15000, cleared: false });
        const responses = [];
        const errors = [];
        let started = 0;
        api.onReceiveResponse = (msg) => responses.push(msg.type);
        api.onErrorMessage = (msg) => errors.push(msg);
        api.onConnectionStarted = () => started++;
        installThrowingBytesIn(api, kind);

        // Binary frame must be ignored quietly without throwing.
        assert.doesNotThrow(() => api.onReceiveMessage({ data: new ArrayBuffer(8) }), `${kind}: binary`);

        // Non-setup frame (tool call + GO_AWAY) must still be delivered to onReceiveResponse.
        assert.doesNotThrow(
            () =>
                api.onReceiveMessage({
                    data: JSON.stringify({
                        toolCall: { functionCalls: [{ id: "fc-1", name: "lookup", args: {} }] },
                        goAway: { timeLeft: "5s" },
                    }),
                }),
            `${kind}: tool+goaway`
        );
        assert.deepEqual(responses, ["FUNCTION_CALL", "GO_AWAY"], `${kind}: non-setup delivered`);

        // SETUP COMPLETE: mutable host completes setup; frozen instance hits isSetupComplete
        // teardown/error path cleanly instead of escaping uncaught at bytesIn.
        responses.length = 0;
        assert.doesNotThrow(
            () => api.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) }),
            `${kind}: setupComplete`
        );
        assert.equal(timers[0].cleared, true, `${kind}: setupTimer cleared`);
        if (kind === "frozen") {
            assert.equal(started, 0, `${kind}: not started`);
            assert.deepEqual(ws.closedWith, [1000], `${kind}: socket closed`);
            assert.equal(errors.length, 1, `${kind}: error reported`);
            assert.match(errors[0], /Could not start the session:/, `${kind}: setup error`);
        } else {
            assert.equal(api.isSetupComplete, true, `${kind}: setup complete`);
            assert.deepEqual(responses, ["SETUP COMPLETE"], `${kind}: setup delivered`);
            assert.equal(started, 1, `${kind}: started`);
            assert.deepEqual(errors, [], `${kind}: no errors`);
        }
    }

    // 1b. onReceiveMessage(): throwing latestResumptionHandle setter or frozen instance still
    //     delivers RESUMPTION and all trailing events in the frame.
    for (const kind of ["setter", "frozen"]) {
        const { GeminiLiveAPI: Api, LocalWebSocket } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.webSocket = new LocalWebSocket(`ws://x/ws?session_id=s-res-${kind}`);
        const responses = [];
        api.onReceiveResponse = (msg) => responses.push({ type: msg.type, data: msg.data });
        if (kind === "setter") {
            Object.defineProperty(api, "latestResumptionHandle", {
                configurable: true,
                get() {
                    return "";
                },
                set() {
                    throw new Error("latestResumptionHandle setter boom");
                },
            });
        } else {
            Object.freeze(api);
        }

        assert.doesNotThrow(
            () =>
                api.onReceiveMessage({
                    data: JSON.stringify({
                        sessionResumptionUpdate: { newHandle: "h-new", resumable: true },
                        serverContent: {
                            modelTurn: { parts: [{ text: "hello" }] },
                            turnComplete: true,
                        },
                        goAway: { timeLeft: "10s" },
                    }),
                }),
            kind
        );
        assert.deepEqual(
            responses.map((r) => r.type),
            ["TEXT", "END_OF_TURN", "RESUMPTION", "GO_AWAY"],
            kind
        );
        assert.equal(responses[0].data, "hello", kind);
        assert.equal(responses[2].data, "h-new", kind);
    }

    // 1c. onReceiveMessage(): re-entrant latestResumptionHandle setter calling disconnect()
    //     (throwing or not) stops delivering the RESUMPTION event and trailing events.
    for (const shouldThrow of [false, true]) {
        const { GeminiLiveAPI: Api, LocalWebSocket } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.webSocket = new LocalWebSocket(`ws://x/ws?session_id=s-res-disc-${shouldThrow}`);
        const responses = [];
        api.onReceiveResponse = (msg) => responses.push(msg.type);
        Object.defineProperty(api, "latestResumptionHandle", {
            configurable: true,
            get() {
                return "";
            },
            set() {
                api.disconnect();
                if (shouldThrow) throw new Error("reentrant resumption boom");
            },
        });
        assert.doesNotThrow(() =>
            api.onReceiveMessage({
                data: JSON.stringify({
                    sessionResumptionUpdate: { newHandle: "h-disc", resumable: true },
                    goAway: { timeLeft: "5s" },
                }),
            })
        );
        assert.deepEqual(responses, [], `shouldThrow=${shouldThrow}`);
    }

    // 1d. onReceiveMessage(): throwing lastActivityAt/noteActivity/performance.now or frozen
    //     instance on activity events still delivers the event and all trailing events.
    for (const kind of [
        "lastActivityAtSetter",
        "noteActivityMethod",
        "noteActivityGetter",
        "noteActivityNull",
        "perfNow",
        "frozen",
    ]) {
        const { GeminiLiveAPI: Api, LocalWebSocket } = makeHarness({
            now: () => {
                if (kind === "perfNow") throw new Error("perf.now boom");
                return 2000;
            },
        });
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.webSocket = new LocalWebSocket(`ws://x/ws?session_id=s-act-${kind}`);
        const responses = [];
        api.onReceiveResponse = (msg) => responses.push(msg.type);
        if (kind === "lastActivityAtSetter") {
            Object.defineProperty(api, "lastActivityAt", {
                configurable: true,
                get() {
                    return null;
                },
                set() {
                    throw new Error("lastActivityAt setter boom");
                },
            });
        } else if (kind === "noteActivityMethod") {
            api.noteActivity = () => {
                throw new Error("noteActivity method boom");
            };
        } else if (kind === "noteActivityGetter") {
            Object.defineProperty(api, "noteActivity", {
                configurable: true,
                get() {
                    throw new Error("noteActivity getter boom");
                },
            });
        } else if (kind === "noteActivityNull") {
            api.noteActivity = null;
        } else if (kind === "frozen") {
            Object.freeze(api);
        }

        assert.doesNotThrow(
            () =>
                api.onReceiveMessage({
                    data: JSON.stringify({
                        serverContent: {
                            modelTurn: { parts: [{ text: "hi" }] },
                            outputTranscription: { text: "hi" },
                            turnComplete: true,
                        },
                        voiceActivity: { type: "ACTIVITY_START" },
                        goAway: { timeLeft: "3s" },
                    }),
                }),
            kind
        );
        assert.deepEqual(
            responses,
            ["VOICE_ACTIVITY", "TEXT", "OUTPUT_TRANSCRIPTION", "END_OF_TURN", "GO_AWAY"],
            kind
        );
    }

    // 1e. onReceiveMessage(): re-entrant noteActivity() calling disconnect() (throwing or not)
    //     stops delivering the current activity event and trailing events.
    for (const shouldThrow of [false, true]) {
        const { GeminiLiveAPI: Api, LocalWebSocket } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.webSocket = new LocalWebSocket(`ws://x/ws?session_id=s-act-disc-${shouldThrow}`);
        const responses = [];
        api.onReceiveResponse = (msg) => responses.push(msg.type);
        api.noteActivity = () => {
            api.disconnect();
            if (shouldThrow) throw new Error("reentrant noteActivity boom");
        };
        assert.doesNotThrow(() =>
            api.onReceiveMessage({
                data: JSON.stringify({
                    serverContent: {
                        modelTurn: { parts: [{ text: "drop me" }] },
                        turnComplete: true,
                    },
                }),
            })
        );
        assert.deepEqual(responses, [], `shouldThrow=${shouldThrow}`);
    }

    // 2. sendTextMessage() and sendVoiceActivityMessage(): throwing lastActivityAt/noteActivity/
    //    performance.now or frozen instance still transmits once and returns true; failed send
    //    still returns false without calling noteActivity().
    for (const kind of [
        "lastActivityAtSetter",
        "noteActivityMethod",
        "noteActivityGetter",
        "noteActivityNull",
        "perfNow",
        "frozen",
    ]) {
        const { GeminiLiveAPI: Api } = makeHarness({
            now: () => {
                if (kind === "perfNow") throw new Error("perf.now boom");
                return 3000;
            },
        });
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.sessionId = `s-tx-${kind}`;
        api.setupWebSocketToService();
        const ws = api.webSocket;
        api.isSetupComplete = true;

        if (kind === "lastActivityAtSetter") {
            Object.defineProperty(api, "lastActivityAt", {
                configurable: true,
                get() {
                    return null;
                },
                set() {
                    throw new Error("lastActivityAt setter boom");
                },
            });
        } else if (kind === "noteActivityMethod") {
            api.noteActivity = () => {
                throw new Error("noteActivity method boom");
            };
        } else if (kind === "noteActivityGetter") {
            Object.defineProperty(api, "noteActivity", {
                configurable: true,
                get() {
                    throw new Error("noteActivity getter boom");
                },
            });
        } else if (kind === "noteActivityNull") {
            api.noteActivity = null;
        } else if (kind === "frozen") {
            Object.freeze(api);
        }

        const before = ws.sent.length;
        assert.equal(api.sendTextMessage("hello"), true, `${kind}: sendTextMessage`);
        assert.equal(ws.sent.length, before + 1, `${kind}: text sent`);
        assert.equal(api.sendVoiceActivityMessage(true), true, `${kind}: activity start`);
        assert.equal(ws.sent.length, before + 2, `${kind}: activity start sent`);
        assert.equal(api.sendVoiceActivityMessage(false), true, `${kind}: activity end`);
        assert.equal(ws.sent.length, before + 3, `${kind}: activity end sent`);
        if (kind !== "frozen") {
            api.disconnect();
        }
    }

    // Failed sendMessage() still returns false without calling noteActivity().
    {
        const { GeminiLiveAPI: Api, LocalWebSocket } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        const ws = new LocalWebSocket("ws://x/ws?session_id=s-closed");
        ws.readyState = LocalWebSocket.CLOSED;
        api.webSocket = ws;
        api.isSetupComplete = true;
        let noteCalls = 0;
        api.noteActivity = () => noteCalls++;
        assert.equal(api.sendTextMessage("nope"), false);
        assert.equal(api.sendVoiceActivityMessage(true), false);
        assert.equal(noteCalls, 0);
    }
});

test("connect() setup setters, openPreparedWebSocket() teardown, and onReceiveMessage() isCurrent() guard throwing accessors", async () => {
    const makeHarness = () => {
        const timers = [];
        class LocalWebSocket {
            static CONNECTING = 0;
            static OPEN = 1;
            static CLOSED = 3;
            constructor(url) {
                this.url = String(url);
                this.readyState = LocalWebSocket.OPEN;
                this.closed = false;
                this.sent = [];
            }
            send(data) {
                this.sent.push(data);
            }
            close() {
                this.closed = true;
                this.readyState = LocalWebSocket.CLOSED;
            }
        }
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: LocalWebSocket,
            setTimeout: (fn, ms) => {
                const entry = { fn, ms, cleared: false };
                timers.push(entry);
                return timers.length;
            },
            clearTimeout: (id) => {
                if (timers[id - 1]) timers[id - 1].cleared = true;
            },
        });
        return { GeminiLiveAPI: ctx.GeminiLiveAPI, LocalWebSocket, timers };
    };

    // 1a. connect(): throwing setup setters, frozen instance, or throwing cancelPrepare()/
    //     _teardownSession() do not reject unhandled, mark WebRTC closed, and report via
    //     onErrorMessage without invoking prepare().
    for (const kind of [
        "sessionId",
        "latestResumptionHandle",
        "connectAttempt",
        "autoResumeTimes",
        "frozen",
        "cancelPrepare",
        "teardown",
    ]) {
        const { GeminiLiveAPI: Api, LocalWebSocket, timers } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.transportMode = "webrtc";
        const prevWs = new LocalWebSocket("ws://x/ws?session_id=prev-s");
        prevWs.readyState = LocalWebSocket.CONNECTING;
        api.webSocket = prevWs;
        api.sessionId = "prev-s";
        const timerId = timers.push({ fn: () => {}, ms: 15000, cleared: false });
        api.setupTimer = timerId;
        const abandoned = [];
        api.abandonSession = (id) => abandoned.push(id);
        const closeOpts = [];
        api.webRtcManager = {
            close(opts) {
                closeOpts.push(opts);
            },
        };
        let prepareCalls = 0;
        api.prepare = async () => {
            prepareCalls++;
            return true;
        };
        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);

        if (kind === "frozen") {
            Object.freeze(api);
        } else if (kind === "cancelPrepare") {
            api.cancelPrepare = () => {
                throw new Error("cancelPrepare boom");
            };
        } else if (kind === "teardown") {
            api._teardownSession = () => {
                throw new Error("teardown boom");
            };
        } else if (kind === "connectAttempt") {
            Object.defineProperty(api, "connectAttempt", {
                configurable: true,
                get() {
                    return 1;
                },
                set() {
                    throw new Error("connectAttempt setter boom");
                },
            });
        } else {
            Object.defineProperty(api, kind, {
                configurable: true,
                get() {
                    return kind === "sessionId" ? "prev-s" : "";
                },
                set() {
                    throw new Error(`${kind} setter boom`);
                },
            });
        }

        await assert.doesNotReject(() => api.connect(), kind);
        assert.equal(prepareCalls, 0, `${kind}: prepare skipped`);
        assert.equal(errors.length, 1, `${kind}: error reported`);
        assert.match(errors[0], /^Could not start the connection:/, kind);
        if (kind !== "frozen") {
            assert.match(errors[0], /boom/, kind);
        }
        assert.ok(
            closeOpts.some((opts) => opts && opts.markClosed === true),
            `${kind}: WebRTC marked closed`
        );
        if (kind !== "teardown") {
            assert.equal(prevWs.closed, true, `${kind}: previous socket closed`);
            assert.equal(timers[timerId - 1].cleared, true, `${kind}: setup timer cleared`);
            assert.deepEqual(abandoned, ["prev-s"], `${kind}: previous connecting session abandoned once`);
        }
    }

    // 1b. openPreparedWebSocket(): a throwing _teardownSession() override in catch does not
    //     mask the original setupWebSocketToService() error or skip onErrorMessage.
    {
        const { GeminiLiveAPI: Api } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        const abandoned = [];
        api.abandonSession = (id) => abandoned.push(id);
        const origErr = new Error("ws open failed");
        api.setupWebSocketToService = () => {
            throw origErr;
        };
        api._teardownSession = () => {
            throw new Error("teardown failed");
        };
        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);

        assert.throws(() => api.openPreparedWebSocket("s-open"), (err) => err === origErr);
        assert.deepEqual(abandoned, ["s-open"]);
        assert.equal(errors.length, 1);
        assert.match(errors[0], /ws open failed/);
        assert.doesNotMatch(errors[0], /teardown failed/);
    }

    // 1c. onReceiveMessage(): throwing webSocket or connectAttempt getter (initially or
    //     mid-frame after the first event) is caught and treated as non-current instead of
    //     escaping uncaught out of the WebSocket message handler.
    for (const prop of ["webSocket", "connectAttempt"]) {
        // Throws on initial read.
        {
            const { GeminiLiveAPI: Api } = makeHarness();
            const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
            const responses = [];
            api.onReceiveResponse = (msg) => responses.push(msg.type);
            Object.defineProperty(api, prop, {
                configurable: true,
                get() {
                    throw new Error(`${prop} initial boom`);
                },
            });
            assert.doesNotThrow(
                () =>
                    api.onReceiveMessage({
                        data: JSON.stringify({
                            serverContent: { modelTurn: { parts: [{ text: "hello" }] } },
                        }),
                    }),
                `${prop} initial`
            );
            assert.deepEqual(responses, [], `${prop} initial: no events delivered`);
        }

        // Throws on mid-frame read inside isCurrent() (after delivering the first event).
        {
            const { GeminiLiveAPI: Api, LocalWebSocket } = makeHarness();
            const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
            const ws = new LocalWebSocket(`ws://x/ws?session_id=s-mid-${prop}`);
            api.webSocket = ws;
            let reads = 0;
            const responses = [];
            api.onReceiveResponse = (msg) => responses.push(msg.type);
            Object.defineProperty(api, prop, {
                configurable: true,
                get() {
                    reads++;
                    // Read 1: initial capture; Read 2: loop entry for event 1;
                    // Read 3+: throw mid-frame (e.g. after event 1 / before event 2).
                    if (reads >= 3) {
                        throw new Error(`${prop} mid-frame boom`);
                    }
                    return prop === "webSocket" ? ws : 0;
                },
            });
            assert.doesNotThrow(
                () =>
                    api.onReceiveMessage({
                        data: JSON.stringify({
                            serverContent: {
                                modelTurn: { parts: [{ text: "first" }] },
                                turnComplete: true,
                            },
                            goAway: { timeLeft: "5s" },
                        }),
                    }),
                `${prop} mid-frame`
            );
            // TEXT checks isCurrent() before noteActivity (read 2), then after noteActivity
            // (read 3 -> throws -> stops before delivering TEXT and trailing events).
            assert.deepEqual(responses, [], `${prop} mid-frame: stops cleanly on throw`);
            assert.ok(reads >= 3, `${prop} mid-frame: getter threw during isCurrent()`);
        }

        // Throws specifically on the second event after the first event is delivered.
        {
            const { GeminiLiveAPI: Api, LocalWebSocket } = makeHarness();
            const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
            const ws = new LocalWebSocket(`ws://x/ws?session_id=s-second-${prop}`);
            api.webSocket = ws;
            let fail = false;
            const responses = [];
            api.onReceiveResponse = (msg) => {
                responses.push(msg.type);
                fail = true;
            };
            Object.defineProperty(api, prop, {
                configurable: true,
                get() {
                    if (fail) {
                        throw new Error(`${prop} post-first boom`);
                    }
                    return prop === "webSocket" ? ws : 0;
                },
            });
            assert.doesNotThrow(
                () =>
                    api.onReceiveMessage({
                        data: JSON.stringify({
                            serverContent: {
                                modelTurn: { parts: [{ text: "first" }] },
                                turnComplete: true,
                            },
                            goAway: { timeLeft: "5s" },
                        }),
                    }),
                `${prop} post-first`
            );
            assert.deepEqual(responses, ["TEXT"], `${prop} post-first: trailing events dropped`);
        }

        // Throws when initial value is undefined (e.g. uninitialized webSocket) — must not
        // mis-match a subsequent throw as `undefined === undefined`.
        {
            const { GeminiLiveAPI: Api } = makeHarness();
            const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
            let fail = false;
            const responses = [];
            api.onReceiveResponse = (msg) => {
                responses.push(msg.type);
                fail = true;
            };
            Object.defineProperty(api, prop, {
                configurable: true,
                get() {
                    if (fail) {
                        throw new Error(`${prop} undefined-match boom`);
                    }
                    return undefined;
                },
            });
            assert.doesNotThrow(
                () =>
                    api.onReceiveMessage({
                        data: JSON.stringify({
                            serverContent: {
                                modelTurn: { parts: [{ text: "first" }] },
                                turnComplete: true,
                            },
                            goAway: { timeLeft: "5s" },
                        }),
                    }),
                `${prop} undefined-match`
            );
            assert.deepEqual(
                responses,
                ["TEXT"],
                `${prop} undefined-match: throw treated as non-current even when initial was undefined`
            );
        }
    }
});

test("_teardownSessionQuietly() isolates throwing _teardownSession overrides across error paths", async () => {
    const makeHarness = () => {
        const timers = [];
        const sockets = [];
        class LocalWebSocket {
            static CONNECTING = 0;
            static OPEN = 1;
            static CLOSED = 3;
            constructor(url) {
                this.url = String(url);
                this.readyState = LocalWebSocket.OPEN;
                this.sent = [];
                this.closed = false;
                this.closeCode = null;
                sockets.push(this);
            }
            send(data) {
                this.sent.push(data);
            }
            close(code) {
                this.closed = true;
                this.closeCode = code;
                this.readyState = LocalWebSocket.CLOSED;
            }
        }
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: LocalWebSocket,
            setTimeout: (fn, ms) => {
                const entry = { fn, ms, cleared: false };
                timers.push(entry);
                return timers.length;
            },
            clearTimeout: (id) => {
                if (timers[id - 1]) timers[id - 1].cleared = true;
            },
            setInterval: (fn, ms) => {
                const entry = { fn, ms, cleared: false };
                timers.push(entry);
                return timers.length;
            },
            clearInterval: (id) => {
                if (timers[id - 1]) timers[id - 1].cleared = true;
            },
        });
        return { GeminiLiveAPI: ctx.GeminiLiveAPI, LocalWebSocket, timers, sockets };
    };

    const installHostileTeardown = (api, mode) => {
        if (mode === "throw") {
            api._teardownSession = () => {
                throw new Error("teardown override boom");
            };
        } else if (mode === "getter") {
            Object.defineProperty(api, "_teardownSession", {
                configurable: true,
                get() {
                    throw new Error("teardown getter boom");
                },
            });
        } else if (mode === "nonfn") {
            api._teardownSession = null;
        } else if (mode === "double-throw") {
            api._teardownSession = () => {
                throw new Error("teardown override boom");
            };
            api.clearSetupTimer = () => {
                throw new Error("prototype clearSetupTimer boom");
            };
        }
    };

    // 1. prepare() catch: throwing _teardownSession does not mask original error or skip _reportError(),
    //    and prototype fallback still tears down WebRTC/timers.
    for (const mode of ["throw", "getter", "nonfn", "double-throw"]) {
        const { GeminiLiveAPI: Api } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.transportMode = "webrtc";
        api.sessionId = "s-prep";
        let rtcClosed = 0;
        api.webRtcManager = {
            close() {
                rtcClosed++;
            },
        };
        const origErr = new Error("control init failed");
        api.initBackendService = async () => {
            throw origErr;
        };
        installHostileTeardown(api, mode);
        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);

        await assert.rejects(() => api.prepare(), (err) => err === origErr, mode);
        assert.equal(errors.length, 1, `${mode}: _reportError called once`);
        assert.match(errors[0], /control init failed/, mode);
        assert.doesNotMatch(errors[0], /teardown|clearSetupTimer/, mode);
        if (mode !== "double-throw") {
            assert.equal(rtcClosed, 1, `${mode}: prototype teardown closed WebRTC`);
        }
    }

    // 2. setupTimer callback: throwing _teardownSession does not throw uncaught out of setTimeout,
    //    prototype fallback closes socket/WebRTC, and timeout error is still reported.
    for (const mode of ["throw", "nonfn", "double-throw"]) {
        const { GeminiLiveAPI: Api, timers, sockets } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.transportMode = "webrtc";
        api.sessionId = "s-timeout";
        let rtcClosed = 0;
        api.webRtcManager = {
            close() {
                rtcClosed++;
            },
        };
        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        api.setupWebSocketToService();
        const ws = sockets.at(-1);
        const setupTimerEntry = timers[api.setupTimer - 1];
        assert.ok(setupTimerEntry && setupTimerEntry.ms === 30000, `${mode}: setup timer armed`);
        installHostileTeardown(api, mode);

        assert.doesNotThrow(() => setupTimerEntry.fn(), mode);
        assert.equal(errors.length, 1, `${mode}: timeout reported`);
        assert.match(errors[0], /Timed out waiting for the server to set up the session/, mode);
        if (mode !== "double-throw") {
            assert.equal(ws.closed, true, `${mode}: prototype teardown closed WebSocket`);
            assert.equal(rtcClosed, 1, `${mode}: prototype teardown closed WebRTC`);
        }
    }

    // 3. webSocket.onopen catch: throwing _teardownSession does not reject unhandled,
    //    prototype fallback closes socket/WebRTC, and setup failure is still reported.
    for (const mode of ["throw", "getter", "double-throw"]) {
        const { GeminiLiveAPI: Api, sockets } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.transportMode = "webrtc";
        api.sessionId = "s-onopen";
        let rtcClosed = 0;
        api.webRtcManager = {
            close() {
                rtcClosed++;
            },
        };
        api.sendInitialSetupMessages = async () => {
            throw new Error("initial setup failed");
        };
        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        api.setupWebSocketToService();
        const ws = sockets.at(-1);
        installHostileTeardown(api, mode);

        await assert.doesNotReject(() => ws.onopen(), mode);
        assert.equal(errors.length, 1, `${mode}: setup failure reported`);
        assert.match(errors[0], /^Setup failed: initial setup failed$/, mode);
        if (mode !== "double-throw") {
            assert.equal(ws.closed, true, `${mode}: prototype teardown closed WebSocket`);
            assert.equal(rtcClosed, 1, `${mode}: prototype teardown closed WebRTC`);
        }
    }

    // 4a. onReceiveMessage() SETUP COMPLETE: throwing isSetupComplete setter + throwing _teardownSession.
    {
        const { GeminiLiveAPI: Api, LocalWebSocket } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        const ws = new LocalWebSocket("ws://x/ws?session_id=s-setup-set");
        api.webSocket = ws;
        let rtcClosed = 0;
        api.webRtcManager = { close() { rtcClosed++; } };
        Object.defineProperty(api, "isSetupComplete", {
            configurable: true,
            get() {
                return false;
            },
            set() {
                throw new Error("isSetupComplete setter boom");
            },
        });
        installHostileTeardown(api, "throw");
        const errors = [];
        const responses = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        api.onReceiveResponse = (msg) => responses.push(msg.type);

        assert.doesNotThrow(() =>
            api.onReceiveMessage({
                data: JSON.stringify({
                    setupComplete: {},
                    serverContent: { modelTurn: { parts: [{ text: "after" }] } },
                }),
            })
        );
        assert.equal(ws.closed, true);
        assert.equal(rtcClosed, 1);
        assert.deepEqual(responses, []);
        assert.equal(errors.length, 1);
        assert.match(errors[0], /^Could not start the session: isSetupComplete setter boom$/);
    }

    // 4b. onReceiveMessage() SETUP COMPLETE: failing fallBackToWebSocketMedia() (sync throw + async reject,
    //     both before and after closing WebRTC) + throwing _teardownSession.
    for (const variant of ["sync-unclosed", "sync-closed", "async-reject"]) {
        const { GeminiLiveAPI: Api, LocalWebSocket } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.transportMode = "webrtc";
        const ws = new LocalWebSocket(`ws://x/ws?session_id=s-fb-${variant}`);
        api.webSocket = ws;
        let rtcClosed = 0;
        api.webRtcManager = { close() { rtcClosed++; } };
        api.fallBackToWebSocketMedia = () => {
            if (variant === "sync-closed") {
                api._closeWebRtcManager();
                throw new Error("fallback after close boom");
            }
            if (variant === "async-reject") {
                return Promise.reject(new Error("fallback async boom"));
            }
            throw new Error("fallback sync boom");
        };
        installHostileTeardown(api, "throw");
        const errors = [];
        const responses = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        api.onReceiveResponse = (msg) => responses.push(msg.type);

        assert.doesNotThrow(
            () =>
                api.onReceiveMessage({
                    data: JSON.stringify({
                        setupComplete: {},
                        serverContent: { modelTurn: { parts: [{ text: "after" }] } },
                    }),
                }),
            variant
        );
        if (variant === "async-reject") {
            await Promise.resolve();
            await Promise.resolve();
        }
        assert.equal(ws.closed, true, `${variant}: WebSocket closed via prototype fallback`);
        assert.equal(rtcClosed, 1, `${variant}: WebRTC closed exactly once`);
        assert.equal(errors.length, 1, `${variant}: fallback error reported`);
        assert.match(errors[0], /^Could not switch media to the WebSocket: fallback/, variant);
        if (variant !== "async-reject") {
            assert.deepEqual(responses, [], `${variant}: trailing events dropped`);
        }
    }

    // 4c. onReceiveMessage() SETUP COMPLETE: failing webRtcManager.completeSession() (sync + async)
    //     + throwing _teardownSession.
    for (const asyncReject of [false, true]) {
        const { GeminiLiveAPI: Api, LocalWebSocket } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.transportMode = "webrtc";
        const ws = new LocalWebSocket(`ws://x/ws?session_id=s-rtc-${asyncReject}`);
        api.webSocket = ws;
        let rtcClosed = 0;
        api.webRtcManager = {
            completeSession() {
                if (asyncReject) return Promise.reject(new Error("sdp async boom"));
                throw new Error("sdp sync boom");
            },
            close() {
                rtcClosed++;
            },
        };
        installHostileTeardown(api, "throw");
        const errors = [];
        const responses = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        api.onReceiveResponse = (msg) => responses.push(msg.type);

        assert.doesNotThrow(() =>
            api.onReceiveMessage({
                data: JSON.stringify({
                    setupComplete: { rtcSetupComplete: { answerSdp: "v=0\r\n" } },
                    serverContent: { modelTurn: { parts: [{ text: "after" }] } },
                }),
            })
        );
        if (asyncReject) {
            await Promise.resolve();
            await Promise.resolve();
        }
        assert.equal(ws.closed, true);
        assert.equal(rtcClosed, 1);
        assert.equal(errors.length, 1);
        assert.match(errors[0], /^WebRTC answer negotiation failed: sdp/);
        if (!asyncReject) {
            assert.deepEqual(responses, []);
        }
    }

    // 4d. onReceiveMessage() SETUP COMPLETE: failing onConnectionStarted() (sync + async)
    //     + throwing _teardownSession.
    for (const asyncReject of [false, true]) {
        const { GeminiLiveAPI: Api, LocalWebSocket } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.transportMode = "websocket";
        const ws = new LocalWebSocket(`ws://x/ws?session_id=s-started-${asyncReject}`);
        api.webSocket = ws;
        api.onConnectionStarted = () => {
            if (asyncReject) return Promise.reject(new Error("started async boom"));
            throw new Error("started sync boom");
        };
        installHostileTeardown(api, "throw");
        const errors = [];
        const responses = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        api.onReceiveResponse = (msg) => responses.push(msg.type);

        assert.doesNotThrow(() =>
            api.onReceiveMessage({
                data: JSON.stringify({
                    setupComplete: {},
                    serverContent: { modelTurn: { parts: [{ text: "after" }] } },
                }),
            })
        );
        if (asyncReject) {
            await Promise.resolve();
            await Promise.resolve();
        }
        assert.equal(ws.closed, true);
        assert.equal(errors.length, 1);
        assert.match(errors[0], /^Could not start the session: started/);
        if (!asyncReject) {
            assert.deepEqual(responses, ["SETUP COMPLETE"]);
        }
    }

    // 5. openPreparedWebSocket() and _startIdleTimerForSession(): prototype teardown runs when
    //    _teardownSession override throws, without masking the original error.
    {
        const { GeminiLiveAPI: Api, LocalWebSocket } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        const ws = new LocalWebSocket("ws://x/ws?session_id=s-idle-open");
        api.webSocket = ws;
        let rtcClosed = 0;
        api.webRtcManager = { close() { rtcClosed++; } };
        const abandoned = [];
        api.abandonSession = (id) => abandoned.push(id);
        const idleErr = new Error("idle arm boom");
        api.startIdleTimer = () => {
            throw idleErr;
        };
        installHostileTeardown(api, "throw");
        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);

        assert.throws(() => api._startIdleTimerForSession("s-idle-open"), (err) => err === idleErr);
        assert.deepEqual(abandoned, ["s-idle-open"]);
        assert.equal(ws.closed, true);
        assert.equal(rtcClosed, 1);
        assert.equal(errors.length, 1);
        assert.match(errors[0], /idle arm boom/);
    }
});

test("webSocket.onclose and SETUP COMPLETE isolate throwing teardown helper overrides with prototype fallbacks", async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    const makeHarness = () => {
        const sockets = [];
        const clearedTimeouts = [];
        const clearedIntervals = [];
        let nextTimerId = 1;
        let nextIntervalId = 1;
        class LocalWebSocket {
            constructor(url) {
                this.url = url;
                this.readyState = LocalWebSocket.OPEN;
                this.closed = false;
                sockets.push(this);
            }
            send() {}
            close() {
                this.closed = true;
                this.readyState = LocalWebSocket.CLOSED;
            }
        }
        LocalWebSocket.CONNECTING = 0;
        LocalWebSocket.OPEN = 1;
        LocalWebSocket.CLOSING = 2;
        LocalWebSocket.CLOSED = 3;

        const { GeminiLiveAPI: Api } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: LocalWebSocket,
            setTimeout: () => nextTimerId++,
            clearTimeout: (id) => clearedTimeouts.push(id),
            setInterval: () => nextIntervalId++,
            clearInterval: (id) => clearedIntervals.push(id),
        });
        return { Api, sockets, clearedTimeouts, clearedIntervals };
    };

    const installHostile = (target, prop, mode) => {
        if (mode === "throw") {
            target[prop] = () => {
                throw new Error(`${prop} override boom`);
            };
        } else if (mode === "getter") {
            Object.defineProperty(target, prop, {
                configurable: true,
                get() {
                    throw new Error(`${prop} getter boom`);
                },
            });
        } else {
            target[prop] = null;
        }
    };

    try {
        // 1. onReceiveMessage() SETUP COMPLETE isolates throwing/getter/non-function clearSetupTimer overrides.
        for (const mode of ["throw", "getter", "null"]) {
            const { Api, sockets, clearedTimeouts } = makeHarness();
            const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
            api.transportMode = "websocket";
            api.setupWebSocketToService();
            const ws = sockets[0];
            const setupTimerId = api.setupTimer;
            assert.notEqual(setupTimerId, null);
            let started = 0;
            const responses = [];
            api.onConnectionStarted = () => started++;
            api.onReceiveResponse = (m) => responses.push(m.type);
            installHostile(api, "clearSetupTimer", mode);

            assert.doesNotThrow(() =>
                ws.onmessage({ data: JSON.stringify({ setupComplete: {} }) })
            );
            assert.equal(api.setupTimer, null, `mode=${mode}: setupTimer cleared`);
            assert.ok(clearedTimeouts.includes(setupTimerId), `mode=${mode}: clearTimeout called`);
            assert.equal(api.isSetupComplete, true, `mode=${mode}: setup marked complete`);
            assert.equal(started, 1, `mode=${mode}: onConnectionStarted ran`);
            assert.deepEqual(responses, ["SETUP COMPLETE"], `mode=${mode}: onReceiveResponse ran`);
        }

        // 1b. Non-throwing clearSetupTimer override that disconnects stops SETUP COMPLETE before setting isSetupComplete.
        {
            const { Api, sockets } = makeHarness();
            const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
            api.transportMode = "websocket";
            api.setupWebSocketToService();
            const ws = sockets[0];
            let started = 0;
            api.onConnectionStarted = () => started++;
            api.clearSetupTimer = function () {
                this.disconnect();
            };
            assert.doesNotThrow(() =>
                ws.onmessage({ data: JSON.stringify({ setupComplete: {} }) })
            );
            assert.equal(api.isSetupComplete, false);
            assert.equal(started, 0);
        }

        // 2. webSocket.onclose (non-resumable) isolates each teardown helper across throw/getter/null modes.
        const helpers = [
            "clearSetupTimer",
            "stopUpdateBandwidthUsage",
            "clearIdleTimer",
            "_closeWebRtcManager",
        ];
        for (const helper of helpers) {
            for (const mode of ["throw", "getter", "null"]) {
                const { Api, sockets, clearedTimeouts, clearedIntervals } = makeHarness();
                const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
                api.transportMode = "webrtc";
                api.idleTimeoutMs = 60_000;
                const rtcCloseCalls = [];
                api.webRtcManager = {
                    close(opts) {
                        rtcCloseCalls.push(opts);
                    },
                };
                api.setupWebSocketToService();
                const ws = sockets[0];
                api.updateBandwidthUsage();
                const setupTimerId = api.setupTimer;
                const intervalId = api.intervalId;
                api.startIdleTimer();
                const idleTimerId = api.idleTimer;
                assert.notEqual(setupTimerId, null);
                assert.notEqual(intervalId, null);
                assert.notEqual(idleTimerId, null);

                const errors = [];
                api.onErrorMessage = (msg) => errors.push(msg);
                installHostile(api, helper, mode);

                assert.doesNotThrow(() => ws.onclose({ code: 1006, reason: "" }));
                assert.equal(api.setupTimer, null, `${helper}/${mode}: setupTimer cleared`);
                assert.equal(api.intervalId, null, `${helper}/${mode}: intervalId cleared`);
                assert.equal(api.idleTimer, null, `${helper}/${mode}: idleTimer cleared`);
                assert.equal(api.lastActivityAt, null, `${helper}/${mode}: lastActivityAt cleared`);
                assert.ok(clearedTimeouts.includes(setupTimerId), `${helper}/${mode}: setup timer cleared`);
                assert.ok(clearedIntervals.includes(intervalId), `${helper}/${mode}: bandwidth interval cleared`);
                assert.ok(clearedTimeouts.includes(idleTimerId), `${helper}/${mode}: idle timer cleared`);
                assert.deepEqual(
                    JSON.parse(JSON.stringify(rtcCloseCalls)),
                    [{ keepLocalMedia: false, markClosed: true }],
                    `${helper}/${mode}: webRtcManager closed`
                );
                assert.equal(errors.length, 1, `${helper}/${mode}: onErrorMessage called`);
            }
        }

        // 2b. All four teardown helpers throwing simultaneously in webSocket.onclose still finishes full cleanup.
        {
            const { Api, sockets, clearedTimeouts, clearedIntervals } = makeHarness();
            const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
            api.transportMode = "webrtc";
            api.idleTimeoutMs = 60_000;
            const rtcCloseCalls = [];
            api.webRtcManager = { close: (opts) => rtcCloseCalls.push(opts) };
            api.setupWebSocketToService();
            const ws = sockets[0];
            api.updateBandwidthUsage();
            const setupTimerId = api.setupTimer;
            const intervalId = api.intervalId;
            api.startIdleTimer();
            const idleTimerId = api.idleTimer;
            const errors = [];
            api.onErrorMessage = (msg) => errors.push(msg);
            for (const helper of helpers) {
                installHostile(api, helper, "throw");
            }

            assert.doesNotThrow(() => ws.onclose({ code: 1006, reason: "" }));
            assert.ok(clearedTimeouts.includes(setupTimerId));
            assert.ok(clearedIntervals.includes(intervalId));
            assert.ok(clearedTimeouts.includes(idleTimerId));
            assert.deepEqual(JSON.parse(JSON.stringify(rtcCloseCalls)), [
                { keepLocalMedia: false, markClosed: true },
            ]);
            assert.equal(errors.length, 1);
        }

        // 2c. Unoverridden stopUpdateBandwidthUsage whose _setBandwidthText throws does not escape onclose or double-run.
        {
            const { Api, sockets, clearedIntervals } = makeHarness();
            const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
            api.transportMode = "websocket";
            api.idleTimeoutMs = 60_000;
            api.setupWebSocketToService();
            const ws = sockets[0];
            const intervalId = api.intervalId;
            api.startIdleTimer();
            const bandwidthIds = [];
            api._setBandwidthText = (id) => {
                bandwidthIds.push(id);
                throw new Error("bandwidth text boom");
            };
            const errors = [];
            api.onErrorMessage = (msg) => errors.push(msg);

            assert.doesNotThrow(() => ws.onclose({ code: 1006, reason: "" }));
            assert.deepEqual(bandwidthIds, ["upload-speed", "download-speed"]);
            assert.deepEqual(clearedIntervals, [intervalId]);
            assert.equal(api.idleTimer, null);
            assert.equal(errors.length, 1);
        }

        // 3. webSocket.onclose resumable 1001 failure path isolates throwing clearIdleTimer and _closeWebRtcManager.
        for (const helper of ["clearIdleTimer", "_closeWebRtcManager"]) {
            for (const mode of ["throw", "getter", "null"]) {
                for (const asyncReject of [false, true]) {
                    const { Api, sockets, clearedTimeouts } = makeHarness();
                    const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
                    api.transportMode = "webrtc";
                    api.idleTimeoutMs = 60_000;
                    api.setResumption(true);
                    api.latestResumptionHandle = "handle-1";
                    const rtcCloseCalls = [];
                    api.webRtcManager = { close: (opts) => rtcCloseCalls.push(opts) };
                    api.setupWebSocketToService();
                    const ws = sockets[0];
                    api.isSetupComplete = true;
                    api.startIdleTimer();
                    const idleTimerId = api.idleTimer;
                    api.onReconnectNeeded = () => {
                        if (asyncReject) return Promise.reject(new Error("resume async boom"));
                        throw new Error("resume sync boom");
                    };
                    const errors = [];
                    api.onErrorMessage = (msg) => errors.push(msg);
                    installHostile(api, helper, mode);

                    assert.doesNotThrow(() => ws.onclose({ code: 1001, reason: "restarting" }));
                    if (asyncReject) {
                        await Promise.resolve();
                        await Promise.resolve();
                    }
                    assert.equal(api.idleTimer, null, `${helper}/${mode}/${asyncReject}: idleTimer cleared`);
                    assert.ok(clearedTimeouts.includes(idleTimerId), `${helper}/${mode}/${asyncReject}: idle timer cleared`);
                    assert.equal(api.lastActivityAt, null, `${helper}/${mode}/${asyncReject}: lastActivityAt cleared`);
                    assert.deepEqual(
                        JSON.parse(JSON.stringify(rtcCloseCalls)),
                        [
                            { keepLocalMedia: true, markClosed: true },
                            { markClosed: true },
                        ],
                        `${helper}/${mode}/${asyncReject}: webRtcManager closed with keepLocalMedia then full close`
                    );
                    assert.equal(errors.length, 1, `${helper}/${mode}/${asyncReject}: onErrorMessage called`);
                    assert.match(errors[0], /^Could not resume the session: resume /);
                }
            }
        }

        await new Promise((r) => setImmediate(r));
        assert.equal(unhandled.length, 0, `unexpected unhandled rejections: ${unhandled.map(String).join(", ")}`);
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
});

test("_teardownSession(), disconnect(), updateBandwidthUsage(), and stopUpdateBandwidthUsage() isolate throwing helper overrides with prototype fallbacks", () => {
    const makeHarness = () => {
        const sockets = [];
        const timeouts = [];
        const intervals = [];
        const clearedTimeouts = [];
        const clearedIntervals = [];
        const domElements = {
            "upload-speed": { textContent: "9.99" },
            "download-speed": { textContent: "8.88" },
        };
        let nowMs = 1_000;
        class LocalWebSocket {
            constructor(url) {
                this.url = url;
                this.readyState = LocalWebSocket.CONNECTING;
                this.closedWith = null;
                sockets.push(this);
            }
            send() {}
            close(code) {
                this.closedWith = code;
                this.readyState = LocalWebSocket.CLOSED;
            }
        }
        LocalWebSocket.CONNECTING = 0;
        LocalWebSocket.OPEN = 1;
        LocalWebSocket.CLOSING = 2;
        LocalWebSocket.CLOSED = 3;

        const { GeminiLiveAPI: Api } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: LocalWebSocket,
            AbortController,
            performance: { now: () => nowMs },
            document: {
                getElementById: (id) => domElements[id] || null,
            },
            setTimeout: (fn, ms) => {
                const entry = { id: timeouts.length + 1, fn, ms };
                timeouts.push(entry);
                return entry.id;
            },
            clearTimeout: (id) => clearedTimeouts.push(id),
            setInterval: (fn, ms) => {
                const entry = { id: intervals.length + 1, fn, ms };
                intervals.push(entry);
                return entry.id;
            },
            clearInterval: (id) => clearedIntervals.push(id),
        });
        return {
            Api,
            sockets,
            timeouts,
            intervals,
            clearedTimeouts,
            clearedIntervals,
            domElements,
            advance: (ms) => {
                nowMs += ms;
            },
        };
    };

    const installHostile = (target, prop, mode) => {
        if (mode === "throw") {
            target[prop] = () => {
                throw new Error(`${prop} override boom`);
            };
        } else if (mode === "getter") {
            Object.defineProperty(target, prop, {
                configurable: true,
                get() {
                    throw new Error(`${prop} getter boom`);
                },
            });
        } else {
            target[prop] = null;
        }
    };

    const setupActiveApi = (harness) => {
        const api = new harness.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.transportMode = "webrtc";
        api.sessionId = "s-teardown";
        api.idleTimeoutMs = 60_000;
        const rtcCloseCalls = [];
        api.webRtcManager = { close: (opts) => rtcCloseCalls.push(opts) };
        const abandoned = [];
        api.abandonSession = (id) => abandoned.push(id);
        api.setupWebSocketToService();
        const ws = harness.sockets[0];
        api.updateBandwidthUsage();
        api.isSetupComplete = true;
        api.bytesIn = 2048;
        api.bytesOut = 1024;
        api.history = [{ uploadKbps: 1, downloadKbps: 2, totalKbps: 3 }];
        const setupTimerId = api.setupTimer;
        const intervalId = api.intervalId;
        api.startIdleTimer();
        const idleTimerId = api.idleTimer;
        assert.notEqual(setupTimerId, null);
        assert.notEqual(intervalId, null);
        assert.notEqual(idleTimerId, null);
        return { api, ws, setupTimerId, intervalId, idleTimerId, rtcCloseCalls, abandoned };
    };

    // 1. _teardownSession() isolates each teardown helper across throw/getter/null modes and when all four throw.
    const teardownHelpers = [
        "clearSetupTimer",
        "stopUpdateBandwidthUsage",
        "clearIdleTimer",
        "_closeWebRtcManager",
    ];
    for (const helper of teardownHelpers) {
        for (const mode of ["throw", "getter", "null"]) {
            const harness = makeHarness();
            const { api, ws, setupTimerId, intervalId, idleTimerId, rtcCloseCalls, abandoned } =
                setupActiveApi(harness);
            installHostile(api, helper, mode);

            assert.doesNotThrow(() => api._teardownSession(), `${helper}/${mode}`);
            assert.equal(api.setupTimer, null, `${helper}/${mode}: setupTimer cleared`);
            assert.equal(api.intervalId, null, `${helper}/${mode}: intervalId cleared`);
            assert.equal(api.idleTimer, null, `${helper}/${mode}: idleTimer cleared`);
            assert.equal(api.lastActivityAt, null, `${helper}/${mode}: lastActivityAt cleared`);
            assert.equal(api.webSocket, null, `${helper}/${mode}: webSocket cleared`);
            assert.equal(api.isSetupComplete, false, `${helper}/${mode}: isSetupComplete cleared`);
            assert.equal(api.bytesIn, 0, `${helper}/${mode}: bytesIn reset`);
            assert.equal(api.bytesOut, 0, `${helper}/${mode}: bytesOut reset`);
            assert.deepEqual(JSON.parse(JSON.stringify(api.history)), [], `${helper}/${mode}: history reset`);
            assert.equal(harness.domElements["upload-speed"].textContent, "0.00", `${helper}/${mode}: upload DOM reset`);
            assert.equal(
                harness.domElements["download-speed"].textContent,
                "0.00",
                `${helper}/${mode}: download DOM reset`
            );
            assert.ok(harness.clearedTimeouts.includes(setupTimerId), `${helper}/${mode}: setup timer cleared`);
            assert.ok(harness.clearedIntervals.includes(intervalId), `${helper}/${mode}: bandwidth interval cleared`);
            assert.ok(harness.clearedTimeouts.includes(idleTimerId), `${helper}/${mode}: idle timer cleared`);
            assert.deepEqual(
                JSON.parse(JSON.stringify(rtcCloseCalls)),
                [{ markClosed: true }],
                `${helper}/${mode}: webRtcManager closed`
            );
            assert.deepEqual(abandoned, ["s-teardown"], `${helper}/${mode}: CONNECTING session abandoned`);
            assert.equal(ws.closedWith, 1000, `${helper}/${mode}: WebSocket closed`);
        }
    }
    {
        const harness = makeHarness();
        const { api, ws, setupTimerId, intervalId, idleTimerId, rtcCloseCalls, abandoned } =
            setupActiveApi(harness);
        for (const helper of teardownHelpers) {
            installHostile(api, helper, "throw");
        }
        assert.doesNotThrow(() => api._teardownSession());
        assert.ok(harness.clearedTimeouts.includes(setupTimerId));
        assert.ok(harness.clearedIntervals.includes(intervalId));
        assert.ok(harness.clearedTimeouts.includes(idleTimerId));
        assert.deepEqual(JSON.parse(JSON.stringify(rtcCloseCalls)), [{ markClosed: true }]);
        assert.deepEqual(abandoned, ["s-teardown"]);
        assert.equal(ws.closedWith, 1000);
    }

    // 1b. Non-throwing custom teardown overrides run once without invoking prototype fallbacks.
    {
        const harness = makeHarness();
        const { api, setupTimerId, intervalId, idleTimerId, rtcCloseCalls } = setupActiveApi(harness);
        const called = [];
        api.clearSetupTimer = () => called.push("clearSetupTimer");
        api.stopUpdateBandwidthUsage = () => called.push("stopUpdateBandwidthUsage");
        api.clearIdleTimer = () => called.push("clearIdleTimer");
        api._closeWebRtcManager = (opts) => called.push(["_closeWebRtcManager", opts.markClosed]);

        assert.doesNotThrow(() => api._teardownSession());
        assert.deepEqual(called, [
            "clearSetupTimer",
            "stopUpdateBandwidthUsage",
            "clearIdleTimer",
            ["_closeWebRtcManager", true],
        ]);
        assert.equal(api.setupTimer, setupTimerId);
        assert.equal(api.intervalId, intervalId);
        assert.equal(api.idleTimer, idleTimerId);
        assert.deepEqual(rtcCloseCalls, []);
    }

    // 2. disconnect() falls back to prototype cancelPrepare() and _teardownSession() across throw/getter/null modes.
    for (const helper of ["cancelPrepare", "_teardownSession"]) {
        for (const mode of ["throw", "getter", "null"]) {
            const harness = makeHarness();
            const { api, ws, setupTimerId, intervalId, idleTimerId, rtcCloseCalls, abandoned } =
                setupActiveApi(harness);
            const controller = new AbortController();
            let cancelResumeCloseCalls = 0;
            api.prepareController = controller;
            api.cancelResumeClose = () => {
                cancelResumeCloseCalls++;
            };
            installHostile(api, helper, mode);

            assert.doesNotThrow(() => api.disconnect(), `${helper}/${mode}`);
            assert.equal(controller.signal.aborted, true, `${helper}/${mode}: prepareController aborted`);
            assert.equal(api.prepareController, null, `${helper}/${mode}: prepareController cleared`);
            assert.equal(cancelResumeCloseCalls, 1, `${helper}/${mode}: cancelResumeClose called`);
            assert.equal(api.cancelResumeClose, null, `${helper}/${mode}: cancelResumeClose cleared`);
            assert.ok(harness.clearedTimeouts.includes(setupTimerId), `${helper}/${mode}: setup timer cleared`);
            assert.ok(harness.clearedIntervals.includes(intervalId), `${helper}/${mode}: bandwidth interval cleared`);
            assert.ok(harness.clearedTimeouts.includes(idleTimerId), `${helper}/${mode}: idle timer cleared`);
            assert.deepEqual(
                JSON.parse(JSON.stringify(rtcCloseCalls)),
                [{ markClosed: true }],
                `${helper}/${mode}: webRtcManager closed`
            );
            assert.deepEqual(abandoned, ["s-teardown"], `${helper}/${mode}: CONNECTING session abandoned`);
            assert.equal(ws.closedWith, 1000, `${helper}/${mode}: WebSocket closed`);
        }
    }
    // 2b. disconnect() with both cancelPrepare and _teardownSession throwing still cleans up everything.
    {
        const harness = makeHarness();
        const { api, ws, setupTimerId, intervalId, idleTimerId, rtcCloseCalls } = setupActiveApi(harness);
        const controller = new AbortController();
        let cancelResumeCloseCalls = 0;
        api.prepareController = controller;
        api.cancelResumeClose = () => {
            cancelResumeCloseCalls++;
        };
        installHostile(api, "cancelPrepare", "throw");
        installHostile(api, "_teardownSession", "throw");

        assert.doesNotThrow(() => api.disconnect());
        assert.equal(controller.signal.aborted, true);
        assert.equal(cancelResumeCloseCalls, 1);
        assert.ok(harness.clearedTimeouts.includes(setupTimerId));
        assert.ok(harness.clearedIntervals.includes(intervalId));
        assert.ok(harness.clearedTimeouts.includes(idleTimerId));
        assert.deepEqual(JSON.parse(JSON.stringify(rtcCloseCalls)), [{ markClosed: true }]);
        assert.equal(ws.closedWith, 1000);
    }
    // 2c. startIdleTimer() stopSession() falls back to prototype cancelPrepare() when disconnect() and cancelPrepare() both throw.
    {
        const harness = makeHarness();
        const { api, ws } = setupActiveApi(harness);
        const controller = new AbortController();
        let cancelResumeCloseCalls = 0;
        api.prepareController = controller;
        api.cancelResumeClose = () => {
            cancelResumeCloseCalls++;
        };
        const idleMessages = [];
        api.onIdleTimeout = (msg) => idleMessages.push(msg);
        installHostile(api, "disconnect", "throw");
        installHostile(api, "cancelPrepare", "throw");
        installHostile(api, "_teardownSession", "throw");

        const idleTimerEntry = harness.timeouts[api.idleTimer - 1];
        harness.advance(65_000);
        assert.doesNotThrow(() => idleTimerEntry.fn());
        assert.equal(controller.signal.aborted, true);
        assert.equal(cancelResumeCloseCalls, 1);
        assert.equal(ws.closedWith, 1000);
        assert.equal(idleMessages.length, 1);
    }

    // 3. updateBandwidthUsage() setInterval callback isolates throwing/getter/null _setBandwidthText overrides,
    //    falls back to prototype DOM updates, and still resets bytesIn/bytesOut.
    for (const mode of ["throw", "getter", "null"]) {
        const harness = makeHarness();
        const api = new harness.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.intervalMs = 1000;
        api.updateBandwidthUsage();
        const tick = harness.intervals[0].fn;
        api.bytesOut = 2048;
        api.bytesIn = 4096;
        installHostile(api, "_setBandwidthText", mode);

        assert.doesNotThrow(() => tick(), mode);
        assert.equal(harness.domElements["upload-speed"].textContent, "2.00", `${mode}: upload DOM updated`);
        assert.equal(harness.domElements["download-speed"].textContent, "4.00", `${mode}: download DOM updated`);
        assert.equal(api.bytesOut, 0, `${mode}: bytesOut reset`);
        assert.equal(api.bytesIn, 0, `${mode}: bytesIn reset`);
        assert.equal(api.history.length, 1, `${mode}: history recorded`);
    }
    // 3b. Non-throwing _setBandwidthText override in updateBandwidthUsage() runs without invoking prototype.
    {
        const harness = makeHarness();
        const api = new harness.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.intervalMs = 1000;
        api.updateBandwidthUsage();
        const tick = harness.intervals[0].fn;
        api.bytesOut = 1024;
        api.bytesIn = 3072;
        const calls = [];
        api._setBandwidthText = (id, text) => calls.push([id, text]);

        assert.doesNotThrow(() => tick());
        assert.deepEqual(calls, [
            ["upload-speed", "1.00"],
            ["download-speed", "3.00"],
        ]);
        assert.equal(harness.domElements["upload-speed"].textContent, "9.99");
        assert.equal(harness.domElements["download-speed"].textContent, "8.88");
        assert.equal(api.bytesOut, 0);
        assert.equal(api.bytesIn, 0);
    }

    // 4. stopUpdateBandwidthUsage() isolates throwing/getter/null _setBandwidthText overrides and resets DOM via prototype.
    for (const mode of ["throw", "getter", "null"]) {
        const harness = makeHarness();
        const api = new harness.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.updateBandwidthUsage();
        const intervalId = api.intervalId;
        api.bytesIn = 512;
        api.bytesOut = 1024;
        api.history = [{ uploadKbps: 1, downloadKbps: 0.5, totalKbps: 1.5 }];
        installHostile(api, "_setBandwidthText", mode);

        assert.doesNotThrow(() => api.stopUpdateBandwidthUsage(), mode);
        assert.equal(api.intervalId, null, `${mode}: intervalId cleared`);
        assert.deepEqual(harness.clearedIntervals, [intervalId], `${mode}: clearInterval called once`);
        assert.equal(api.bytesIn, 0, `${mode}: bytesIn reset`);
        assert.equal(api.bytesOut, 0, `${mode}: bytesOut reset`);
        assert.deepEqual(JSON.parse(JSON.stringify(api.history)), [], `${mode}: history reset`);
        assert.equal(harness.domElements["upload-speed"].textContent, "0.00", `${mode}: upload DOM reset`);
        assert.equal(harness.domElements["download-speed"].textContent, "0.00", `${mode}: download DOM reset`);
    }
    // 4b. Non-throwing _setBandwidthText override in stopUpdateBandwidthUsage() runs without invoking prototype.
    {
        const harness = makeHarness();
        const api = new harness.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.updateBandwidthUsage();
        const calls = [];
        api._setBandwidthText = (id, text) => calls.push([id, text]);

        assert.doesNotThrow(() => api.stopUpdateBandwidthUsage());
        assert.deepEqual(calls, [
            ["upload-speed", "0.00"],
            ["download-speed", "0.00"],
        ]);
        assert.equal(harness.domElements["upload-speed"].textContent, "9.99");
        assert.equal(harness.domElements["download-speed"].textContent, "8.88");
    }
});

test("resume(), connect(), and fallBackToWebSocketMedia() isolate throwing teardown helper overrides", async () => {
    const makeHarness = () => {
        const clearedTimeouts = [];
        const clearedIntervals = [];
        const timeouts = [];
        const intervals = [];
        class FakeWebSocket {
            static CONNECTING = 0;
            static OPEN = 1;
            static CLOSED = 3;
            constructor(url) {
                this.url = String(url);
                this.readyState = FakeWebSocket.CONNECTING;
                this.onopen = () => {};
                this.onmessage = () => {};
                this.onclose = () => {};
                this.onerror = () => {};
                this.closedWith = [];
            }
            send() {}
            close(code) {
                this.closedWith.push(code);
                this.readyState = FakeWebSocket.CLOSED;
            }
        }
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: FakeWebSocket,
            setTimeout: (fn, ms) => {
                const entry = { fn, ms };
                timeouts.push(entry);
                return timeouts.length;
            },
            clearTimeout: (id) => {
                clearedTimeouts.push(id);
            },
            setInterval: (fn, ms) => {
                const entry = { fn, ms };
                intervals.push(entry);
                return intervals.length;
            },
            clearInterval: (id) => {
                clearedIntervals.push(id);
            },
        });
        return { Api: ctx.GeminiLiveAPI, FakeWebSocket, timeouts, intervals, clearedTimeouts, clearedIntervals };
    };

    const installHostile = (api, name, mode) => {
        const state = { calls: 0 };
        if (mode === "throw") {
            api[name] = () => {
                state.calls++;
                throw new Error(`${name} boom`);
            };
        } else if (mode === "one-shot-throw") {
            api[name] = () => {
                state.calls++;
                if (state.calls === 1) {
                    throw new Error(`${name} once boom`);
                }
            };
        } else if (mode === "getter") {
            Object.defineProperty(api, name, {
                configurable: true,
                get() {
                    state.calls++;
                    throw new Error(`${name} getter boom`);
                },
            });
        } else {
            api[name] = null;
        }
        return state;
    };

    const setupSession = (harness, sessionId = "s-active") => {
        const api = new harness.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.transportMode = "webrtc";
        api.sessionId = sessionId;
        api.isSetupComplete = true;
        const ws = new harness.FakeWebSocket(`ws://x/ws?session_id=${sessionId}`);
        ws.readyState = harness.FakeWebSocket.CONNECTING;
        api.webSocket = ws;
        const setupTimerId = harness.timeouts.push({ fn: () => {}, ms: 15000 });
        api.setupTimer = setupTimerId;
        const intervalId = harness.intervals.push({ fn: () => {}, ms: 1000 });
        api.intervalId = intervalId;
        const rtcCloseCalls = [];
        api.webRtcManager = { close: (opts) => rtcCloseCalls.push(opts) };
        const controller = new AbortController();
        api.prepareController = controller;
        let cancelResumeCloseCalls = 0;
        api.cancelResumeClose = () => {
            cancelResumeCloseCalls++;
        };
        const abandoned = [];
        api.abandonSession = (id) => abandoned.push(id);
        let prepareCalls = 0;
        api.prepare = async () => {
            prepareCalls++;
            return true;
        };
        return {
            api,
            ws,
            setupTimerId,
            intervalId,
            rtcCloseCalls,
            controller,
            abandoned,
            getCancelResumeCloseCalls: () => cancelResumeCloseCalls,
            getPrepareCalls: () => prepareCalls,
        };
    };

    // 1a. resume(): throwing, one-shot-throwing, throwing-getter, or non-function overrides on
    //     clearSetupTimer / stopUpdateBandwidthUsage / _closeWebRtcManager / cancelPrepare fall back
    //     to prototype cleanup without re-invoking the failed override and still close oldWebSocket.
    for (const helper of ["clearSetupTimer", "stopUpdateBandwidthUsage", "_closeWebRtcManager", "cancelPrepare"]) {
        for (const mode of ["throw", "one-shot-throw", "getter", "null"]) {
            const harness = makeHarness();
            const ctx = setupSession(harness, "s-resume-fail");
            const probe = installHostile(ctx.api, helper, mode);

            await assert.rejects(
                () => ctx.api.resume("h-next"),
                (err) =>
                    mode === "null"
                        ? err && err.name === "TypeError"
                        : err && err.name === "Error" && String(err.message).includes(`${helper}`),
                `${helper}/${mode}`
            );
            if (mode === "throw" || mode === "one-shot-throw") {
                assert.equal(probe.calls, 1, `${helper}/${mode}: failed override not called twice`);
            }
            assert.equal(ctx.api.isSetupComplete, false, `${helper}/${mode}: isSetupComplete cleared`);
            assert.ok(harness.clearedTimeouts.includes(ctx.setupTimerId), `${helper}/${mode}: setup timer cleared`);
            assert.ok(harness.clearedIntervals.includes(ctx.intervalId), `${helper}/${mode}: bandwidth cleared`);
            assert.deepEqual(
                JSON.parse(JSON.stringify(ctx.rtcCloseCalls)),
                helper === "cancelPrepare"
                    ? [{ keepLocalMedia: true, markClosed: true }, { markClosed: true }]
                    : [{ markClosed: true }],
                `${helper}/${mode}: WebRTC closed without keeping local media`
            );
            assert.equal(ctx.controller.signal.aborted, true, `${helper}/${mode}: prepareController aborted`);
            assert.equal(ctx.getCancelResumeCloseCalls(), 1, `${helper}/${mode}: cancelResumeClose called`);
            assert.deepEqual(ctx.abandoned, ["s-resume-fail"], `${helper}/${mode}: CONNECTING session abandoned`);
            assert.equal(ctx.ws.onopen, null, `${helper}/${mode}: oldWebSocket detached`);
            assert.deepEqual(ctx.ws.closedWith, [1000], `${helper}/${mode}: oldWebSocket closed`);
            assert.equal(ctx.getPrepareCalls(), 0, `${helper}/${mode}: prepare skipped`);
        }
    }

    // 1b. resume(): when an earlier setter (this.webSocket = null) throws and all four teardown
    //     helpers are hostile, catch preserves the original error and runs every prototype fallback.
    for (const mode of ["throw", "getter", "null"]) {
        const harness = makeHarness();
        const ctx = setupSession(harness, "s-resume-all");
        const wsErr = new Error(`webSocket setter boom (${mode})`);
        Object.defineProperty(ctx.api, "webSocket", {
            configurable: true,
            get() {
                return ctx.ws;
            },
            set() {
                throw wsErr;
            },
        });
        for (const helper of ["clearSetupTimer", "stopUpdateBandwidthUsage", "_closeWebRtcManager", "cancelPrepare"]) {
            installHostile(ctx.api, helper, mode);
        }

        await assert.rejects(() => ctx.api.resume("h-all"), (err) => err === wsErr, mode);
        assert.ok(harness.clearedTimeouts.includes(ctx.setupTimerId), `${mode}: setup timer cleared`);
        assert.ok(harness.clearedIntervals.includes(ctx.intervalId), `${mode}: bandwidth cleared`);
        assert.deepEqual(
            JSON.parse(JSON.stringify(ctx.rtcCloseCalls)),
            [{ markClosed: true }],
            `${mode}: WebRTC closed once without keeping local media`
        );
        assert.equal(ctx.controller.signal.aborted, true, `${mode}: prepareController aborted`);
        assert.equal(ctx.getCancelResumeCloseCalls(), 1, `${mode}: cancelResumeClose called`);
        assert.deepEqual(ctx.abandoned, ["s-resume-all"], `${mode}: old session abandoned`);
        assert.deepEqual(ctx.ws.closedWith, [1000], `${mode}: old socket closed`);
        assert.equal(ctx.getPrepareCalls(), 0, `${mode}: prepare skipped`);
    }

    // 1c. resume(): non-throwing custom teardown overrides that already succeeded before a later
    //     throw (sessionId setter) are not invoked a second time in catch, while _closeWebRtcManager
    //     runs a full close without keepLocalMedia to release local mic/camera tracks.
    {
        const harness = makeHarness();
        const ctx = setupSession(harness, "s-resume-once");
        const calls = [];
        ctx.api.clearSetupTimer = () => calls.push("clearSetupTimer");
        ctx.api.stopUpdateBandwidthUsage = () => calls.push("stopUpdateBandwidthUsage");
        ctx.api._closeWebRtcManager = (opts) => calls.push(["_closeWebRtcManager", Boolean(opts && opts.keepLocalMedia)]);
        ctx.api.cancelPrepare = () => calls.push("cancelPrepare");
        const sidErr = new Error("sessionId setter boom");
        Object.defineProperty(ctx.api, "sessionId", {
            configurable: true,
            get() {
                return "s-resume-once";
            },
            set() {
                throw sidErr;
            },
        });

        await assert.rejects(() => ctx.api.resume("h-once"), (err) => err === sidErr);
        assert.deepEqual(calls, [
            "clearSetupTimer",
            "stopUpdateBandwidthUsage",
            ["_closeWebRtcManager", true],
            ["_closeWebRtcManager", false],
            "cancelPrepare",
        ]);
        assert.deepEqual(ctx.ws.closedWith, [1000]);
    }

    // 2a. connect(): hostile cancelPrepare override falls back to prototype cancelPrepare() without
    //     re-invoking the failed override, aborts prepareController, and tears down the prior session.
    for (const mode of ["throw", "one-shot-throw", "getter", "null"]) {
        const harness = makeHarness();
        const ctx = setupSession(harness, "s-conn-cp");
        const errors = [];
        ctx.api.onErrorMessage = (msg) => errors.push(msg);
        const probe = installHostile(ctx.api, "cancelPrepare", mode);

        await assert.doesNotReject(() => ctx.api.connect(), mode);
        if (mode === "throw" || mode === "one-shot-throw") {
            assert.equal(probe.calls, 1, `${mode}: failed cancelPrepare not called twice`);
        }
        assert.equal(ctx.controller.signal.aborted, true, `${mode}: prepareController aborted`);
        assert.equal(ctx.api.prepareController, null, `${mode}: prepareController cleared`);
        assert.equal(ctx.getCancelResumeCloseCalls(), 1, `${mode}: cancelResumeClose called`);
        assert.equal(ctx.api.cancelResumeClose, null, `${mode}: cancelResumeClose cleared`);
        assert.ok(harness.clearedTimeouts.includes(ctx.setupTimerId), `${mode}: setup timer cleared`);
        assert.ok(harness.clearedIntervals.includes(ctx.intervalId), `${mode}: bandwidth cleared`);
        assert.deepEqual(
            JSON.parse(JSON.stringify(ctx.rtcCloseCalls)),
            [{ markClosed: true }],
            `${mode}: WebRTC marked closed`
        );
        assert.deepEqual(ctx.abandoned, ["s-conn-cp"], `${mode}: CONNECTING session abandoned`);
        assert.deepEqual(ctx.ws.closedWith, [1000], `${mode}: previous socket closed`);
        assert.equal(ctx.getPrepareCalls(), 0, `${mode}: prepare skipped`);
        assert.equal(errors.length, 1, `${mode}: error reported`);
        assert.match(errors[0], /^Could not start the connection:/, mode);
    }

    // 2b. connect(): one-shot throwing _teardownSession falls back directly to prototype teardown
    //     without re-calling the failed override; returning false from _teardownSessionQuietly
    //     with a hostile _closeWebRtcManager still closes WebRTC via prototype fallback.
    {
        const harness = makeHarness();
        const ctx = setupSession(harness, "s-conn-td");
        const errors = [];
        ctx.api.onErrorMessage = (msg) => errors.push(msg);
        const probe = installHostile(ctx.api, "_teardownSession", "one-shot-throw");

        await assert.doesNotReject(() => ctx.api.connect());
        assert.equal(probe.calls, 1);
        assert.equal(ctx.controller.signal.aborted, true);
        assert.ok(harness.clearedTimeouts.includes(ctx.setupTimerId));
        assert.deepEqual(JSON.parse(JSON.stringify(ctx.rtcCloseCalls)), [{ markClosed: true }]);
        assert.deepEqual(ctx.abandoned, ["s-conn-td"]);
        assert.deepEqual(ctx.ws.closedWith, [1000]);
        assert.equal(errors.length, 1);
        assert.match(errors[0], /_teardownSession once boom/);
    }
    for (const mode of ["throw", "getter", "null"]) {
        const harness = makeHarness();
        const ctx = setupSession(harness, "s-conn-fallback-rtc");
        const errors = [];
        ctx.api.onErrorMessage = (msg) => errors.push(msg);
        ctx.api._teardownSessionQuietly = () => false;
        Object.defineProperty(ctx.api, "sessionId", {
            configurable: true,
            get() {
                return "s-conn-fallback-rtc";
            },
            set() {
                throw new Error("sessionId write boom");
            },
        });
        installHostile(ctx.api, "_closeWebRtcManager", mode);

        await assert.doesNotReject(() => ctx.api.connect(), mode);
        assert.ok(
            ctx.rtcCloseCalls.some((opts) => opts && opts.markClosed === true),
            `${mode}: WebRTC closed via prototype fallback`
        );
        assert.equal(errors.length, 1, `${mode}: error reported`);
        assert.match(errors[0], /sessionId write boom/, mode);
    }

    // 3a. fallBackToWebSocketMedia(): throwing transportMode setter with hostile _closeWebRtcManager
    //     preserves the original transportMode error and closes webRtcManager once via prototype
    //     (both on direct call and via onReceiveMessage() SETUP COMPLETE).
    for (const mode of ["throw", "getter", "null"]) {
        const harness = makeHarness();
        const api = new harness.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        const rtcCloses = [];
        api.webRtcManager = { close: (opts) => rtcCloses.push(opts) };
        const modeErr = new Error(`transportMode setter boom (${mode})`);
        Object.defineProperty(api, "transportMode", {
            configurable: true,
            get() {
                return "webrtc";
            },
            set() {
                throw modeErr;
            },
        });
        installHostile(api, "_closeWebRtcManager", mode);

        assert.throws(() => api.fallBackToWebSocketMedia(), (err) => err === modeErr, `direct/${mode}`);
        assert.equal(rtcCloses.length, 1, `direct/${mode}: WebRTC closed once via prototype`);

        // Via onReceiveMessage() SETUP COMPLETE without answerSdp: reports original error, closes once.
        const harness2 = makeHarness();
        const api2 = new harness2.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        const ws = new harness2.FakeWebSocket("ws://x/ws?session_id=s-fb-err");
        ws.readyState = harness2.FakeWebSocket.OPEN;
        api2.webSocket = ws;
        const rtcCloses2 = [];
        api2.webRtcManager = { close: (opts) => rtcCloses2.push(opts) };
        const errors2 = [];
        api2.onErrorMessage = (msg) => errors2.push(msg);
        Object.defineProperty(api2, "transportMode", {
            configurable: true,
            get() {
                return "webrtc";
            },
            set() {
                throw modeErr;
            },
        });
        installHostile(api2, "_closeWebRtcManager", mode);

        assert.doesNotThrow(
            () => api2.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) }),
            `onReceiveMessage/${mode}`
        );
        assert.equal(rtcCloses2.length, 1, `onReceiveMessage/${mode}: WebRTC closed once (no double close)`);
        assert.deepEqual(ws.closedWith, [1000], `onReceiveMessage/${mode}: socket closed`);
        assert.equal(errors2.length, 1, `onReceiveMessage/${mode}: error reported`);
        assert.match(errors2[0], /transportMode setter boom/, `onReceiveMessage/${mode}: original error preserved`);
    }

    // 3b. fallBackToWebSocketMedia(): normal path with hostile _closeWebRtcManager falls back to
    //     prototype close, starts bandwidth polling, and still invokes onTransportFallback / onConnectionStarted.
    for (const mode of ["throw", "getter", "null"]) {
        const harness = makeHarness();
        const api = new harness.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.transportMode = "webrtc";
        const ws = new harness.FakeWebSocket("ws://x/ws?session_id=s-fb-ok");
        ws.readyState = harness.FakeWebSocket.OPEN;
        api.webSocket = ws;
        const rtcCloses = [];
        api.webRtcManager = { close: (opts) => rtcCloses.push(opts) };
        let fallbackCalls = 0;
        let startedCalls = 0;
        const errors = [];
        api.onTransportFallback = () => fallbackCalls++;
        api.onConnectionStarted = () => startedCalls++;
        api.onErrorMessage = (msg) => errors.push(msg);
        installHostile(api, "_closeWebRtcManager", mode);

        assert.doesNotThrow(
            () => api.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) }),
            `happy/${mode}`
        );
        assert.equal(api.transportMode, "websocket", `happy/${mode}: switched to websocket`);
        assert.equal(rtcCloses.length, 1, `happy/${mode}: WebRTC closed once via prototype`);
        assert.equal(harness.intervals.length, 1, `happy/${mode}: bandwidth polling started`);
        assert.equal(fallbackCalls, 1, `happy/${mode}: onTransportFallback ran`);
        assert.equal(startedCalls, 1, `happy/${mode}: onConnectionStarted ran`);
        assert.deepEqual(errors, [], `happy/${mode}: no errors`);
    }

    // 3c. fallBackToWebSocketMedia(): non-throwing custom _closeWebRtcManager override runs once
    //     without invoking prototype fallback.
    {
        const harness = makeHarness();
        const api = new harness.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.transportMode = "webrtc";
        let protoTargetCloses = 0;
        api.webRtcManager = { close: () => protoTargetCloses++ };
        let customCloses = 0;
        api._closeWebRtcManager = () => customCloses++;
        let fallbackCalls = 0;
        api.onTransportFallback = () => fallbackCalls++;

        assert.doesNotThrow(() => api.fallBackToWebSocketMedia());
        assert.equal(customCloses, 1);
        assert.equal(protoTargetCloses, 0);
        assert.equal(fallbackCalls, 1);
    }
});

test("startIdleTimer(), setupWebSocketToService(), onConnectionFailed, and session-abandonment paths isolate clearIdleTimer/clearSetupTimer/disconnect/abandonSession overrides", async () => {
    const makeHarness = ({ syncClose = false, fetchHandler = null } = {}) => {
        const timeouts = [];
        const intervals = [];
        const sockets = [];
        const posts = [];
        const rtcInstances = [];
        let now = 50000;

        class FakeWebSocket {
            static CONNECTING = 0;
            static OPEN = 1;
            static CLOSING = 2;
            static CLOSED = 3;
            constructor(url) {
                this.url = String(url);
                this.readyState = FakeWebSocket.CONNECTING;
                this.closedWith = [];
                this.sent = [];
                this.onopen = null;
                this.onclose = null;
                this.onerror = null;
                this.onmessage = null;
                sockets.push(this);
            }
            send(data) {
                this.sent.push(data);
            }
            close(code) {
                this.closedWith.push(code);
                this.readyState = FakeWebSocket.CLOSED;
                if (syncClose && typeof this.onclose === "function") {
                    this.onclose({ code });
                }
            }
        }

        class FakeWebRtcManager {
            constructor() {
                this.closedCalls = [];
                this.onConnectionFailed = null;
                rtcInstances.push(this);
            }
            close(opts) {
                this.closedCalls.push(opts);
            }
        }

        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: FakeWebSocket,
            G3RtcWebRtcManager: FakeWebRtcManager,
            AbortController,
            URL,
            performance: { now: () => now },
            fetch: async (url, init) => {
                const body = JSON.parse(init.body);
                posts.push({ url, body, signal: init.signal });
                if (fetchHandler) {
                    return fetchHandler(url, body, init);
                }
                return {
                    ok: true,
                    status: 200,
                    statusText: "OK",
                    headers: { get: () => "application/json" },
                    json: async () => ({ project_id: "p-1", idle_timeout_s: 30 }),
                };
            },
            setTimeout: (fn, ms) => {
                const id = timeouts.length + 1;
                timeouts.push({ id, fn, ms, cleared: false });
                return id;
            },
            clearTimeout: (id) => {
                const entry = timeouts.find((t) => t.id === id);
                if (entry) entry.cleared = true;
            },
            setInterval: (fn, ms) => {
                const id = intervals.length + 1;
                intervals.push({ id, fn, ms, cleared: false });
                return id;
            },
            clearInterval: (id) => {
                const entry = intervals.find((i) => i.id === id);
                if (entry) entry.cleared = true;
            },
        });

        return {
            Api: ctx.GeminiLiveAPI,
            FakeWebSocket,
            timeouts,
            intervals,
            sockets,
            posts,
            rtcInstances,
            advance(ms) {
                now += ms;
            },
        };
    };

    const installHostile = (obj, prop, mode) => {
        if (mode === "throw") {
            obj[prop] = () => {
                throw new Error(`${prop} override boom`);
            };
        } else if (mode === "getter") {
            Object.defineProperty(obj, prop, {
                configurable: true,
                get() {
                    throw new Error(`${prop} getter boom`);
                },
            });
        } else if (mode === "null") {
            obj[prop] = null;
        }
    };

    const flush = () => new Promise((resolve) => setImmediate(resolve));

    // 1. startIdleTimer(): hostile clearIdleTimer overrides fall back to prototype, clearing previous timer and arming the new one.
    for (const mode of ["throw", "getter", "null"]) {
        const harness = makeHarness();
        const api = new harness.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.idleTimeoutMs = 10_000;
        api.startIdleTimer();
        const firstTimerId = api.idleTimer;
        assert.equal(firstTimerId, 1, mode);

        installHostile(api, "clearIdleTimer", mode);
        assert.doesNotThrow(() => api.startIdleTimer(), mode);
        assert.equal(harness.timeouts[0].cleared, true, `${mode}: previous idleTimer cleared via prototype`);
        assert.equal(api.idleTimer, 2, `${mode}: new idleTimer armed`);
        assert.equal(harness.timeouts[1].cleared, false, `${mode}: new idleTimer active`);
    }
    // 1b. startIdleTimer(): non-throwing custom clearIdleTimer override runs once without invoking prototype.
    {
        const harness = makeHarness();
        const api = new harness.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.idleTimeoutMs = 10_000;
        api.startIdleTimer();
        let customCalls = 0;
        api.clearIdleTimer = () => {
            customCalls++;
        };
        assert.doesNotThrow(() => api.startIdleTimer());
        assert.equal(customCalls, 1);
        assert.equal(harness.timeouts[0].cleared, false);
        assert.equal(api.idleTimer, 2);
    }

    // 2. setupWebSocketToService(): hostile clearSetupTimer overrides fall back to prototype, clearing previous setupTimer.
    for (const mode of ["throw", "getter", "null"]) {
        const harness = makeHarness();
        const api = new harness.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.transportMode = "websocket";
        api.setupWebSocketToService();
        const firstSetupTimerId = api.setupTimer;
        assert.equal(firstSetupTimerId, 1, mode);

        installHostile(api, "clearSetupTimer", mode);
        assert.doesNotThrow(() => api.setupWebSocketToService(), mode);
        assert.equal(harness.timeouts[0].cleared, true, `${mode}: previous setupTimer cleared via prototype`);
        assert.equal(api.setupTimer, 2, `${mode}: new setupTimer armed`);
    }

    // 3. startIdleTimer() stopSession() (expiry & check() error): hostile disconnect overrides fall back to
    //    prototype disconnect(), incrementing connectAttempt so an in-flight prepare() is superseded,
    //    aborting prepareController, and tearing down the session.
    for (const trigger of ["expiry", "check-error"]) {
        for (const mode of ["throw", "getter", "null"]) {
            const harness = makeHarness();
            const api = new harness.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
            const ws = new harness.FakeWebSocket("ws://x/ws?session_id=s-idle-disc");
            ws.readyState = harness.FakeWebSocket.OPEN;
            api.webSocket = ws;
            api.connectAttempt = 4;
            const controller = new AbortController();
            api.prepareController = controller;
            const errors = [];
            const idleMsgs = [];
            api.onErrorMessage = (msg) => errors.push(msg);
            api.onIdleTimeout = (msg) => idleMsgs.push(msg);
            api.idleTimeoutMs = 5_000;
            api.startIdleTimer();
            installHostile(api, "disconnect", mode);

            if (trigger === "expiry") {
                harness.advance(6_000);
            } else {
                harness.advance(1_000);
                Object.defineProperty(api, "lastActivityAt", {
                    configurable: true,
                    get() {
                        throw new Error("lastActivityAt boom");
                    },
                    set() {},
                });
            }

            assert.doesNotThrow(() => harness.timeouts[0].fn(), `${trigger}/${mode}`);
            assert.equal(api.connectAttempt, 5, `${trigger}/${mode}: connectAttempt bumped via prototype disconnect`);
            assert.equal(controller.signal.aborted, true, `${trigger}/${mode}: prepareController aborted`);
            assert.deepEqual(ws.closedWith, [1000], `${trigger}/${mode}: socket closed`);
            assert.equal(api.webSocket, null, `${trigger}/${mode}: webSocket cleared`);
            if (trigger === "expiry") {
                assert.equal(idleMsgs.length, 1, `${trigger}/${mode}: onIdleTimeout reported`);
                assert.deepEqual(errors, [], `${trigger}/${mode}: no error reported`);
            } else {
                assert.equal(errors.length, 1, `${trigger}/${mode}: onErrorMessage reported`);
                assert.match(errors[0], /lastActivityAt boom/, `${trigger}/${mode}`);
            }
        }
    }
    // 3b. startIdleTimer() stopSession(): non-throwing custom disconnect override runs once without double-bumping connectAttempt.
    {
        const harness = makeHarness();
        const api = new harness.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.connectAttempt = 7;
        api.idleTimeoutMs = 5_000;
        const idleMsgs = [];
        api.onIdleTimeout = (msg) => idleMsgs.push(msg);
        let customDisconnects = 0;
        api.disconnect = () => {
            customDisconnects++;
        };
        api.startIdleTimer();
        harness.advance(6_000);
        assert.doesNotThrow(() => harness.timeouts[0].fn());
        assert.equal(customDisconnects, 1);
        assert.equal(api.connectAttempt, 7);
        assert.equal(idleMsgs.length, 1);
    }

    // 4. webRtcManager.onConnectionFailed: hostile disconnect overrides fall back to prototype disconnect(),
    //    bump connectAttempt, tear down, and still invoke _reportError().
    for (const mode of ["throw", "getter", "null"]) {
        const harness = makeHarness();
        const api = new harness.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        const ws = new harness.FakeWebSocket("ws://x/ws?session_id=s-rtc-fail");
        ws.readyState = harness.FakeWebSocket.OPEN;
        api.webSocket = ws;
        api.connectAttempt = 2;
        const controller = new AbortController();
        api.prepareController = controller;
        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        installHostile(api, "disconnect", mode);

        assert.doesNotThrow(() => harness.rtcInstances[0].onConnectionFailed(), mode);
        assert.equal(api.connectAttempt, 3, `${mode}: connectAttempt bumped`);
        assert.equal(controller.signal.aborted, true, `${mode}: prepareController aborted`);
        assert.deepEqual(ws.closedWith, [1000], `${mode}: socket closed`);
        assert.equal(api.webSocket, null, `${mode}: webSocket cleared`);
        assert.equal(errors.length, 1, `${mode}: error reported`);
        assert.match(errors[0], /WebRTC connection failed/, mode);
    }

    // 5. All session-abandonment call sites fall back to prototype abandonSession() when abandonSession
    //    has a throwing override, throwing getter, or non-function override.
    const disconnectIds = (posts) => posts.filter((p) => p.body.command === "disconnect").map((p) => p.body.session_id);

    for (const mode of ["throw", "getter", "null"]) {
        // 5a. prepare(): superseded right after initBackendService().
        {
            const harness = makeHarness();
            const api = new harness.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
            api.sessionId = "s-prep-after-init";
            api.connectAttempt = 1;
            api.initBackendService = async () => {
                api.connectAttempt = 2;
                return { project_id: "p-1", idle_timeout_s: 0 };
            };
            installHostile(api, "abandonSession", mode);
            const ok = await api.prepare(1);
            await flush();
            assert.equal(ok, false, `5a/${mode}`);
            assert.deepEqual(disconnectIds(harness.posts), ["s-prep-after-init"], `5a/${mode}`);
        }

        // 5b. prepare(): catch after initBackendService() succeeded and setupFuncDeclarationToService() threw.
        {
            const harness = makeHarness();
            const api = new harness.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
            api.sessionId = "s-prep-fc-err";
            api.connectAttempt = 1;
            api.onErrorMessage = () => {};
            api.initBackendService = async () => ({ project_id: "p-1", idle_timeout_s: 0 });
            api.setupFuncDeclarationToService = async () => {
                throw new Error("fc boom");
            };
            installHostile(api, "abandonSession", mode);
            await assert.rejects(() => api.prepare(1), /fc boom/, `5b/${mode}`);
            await flush();
            assert.deepEqual(disconnectIds(harness.posts), ["s-prep-fc-err"], `5b/${mode}`);
        }

        // 5c. prepare(): superseded right after setupFuncDeclarationToService().
        {
            const harness = makeHarness();
            const api = new harness.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
            api.sessionId = "s-prep-after-fc";
            api.connectAttempt = 1;
            api.initBackendService = async () => ({ project_id: "p-1", idle_timeout_s: 0 });
            api.setupFuncDeclarationToService = async () => {
                api.connectAttempt = 2;
            };
            installHostile(api, "abandonSession", mode);
            const ok = await api.prepare(1);
            await flush();
            assert.equal(ok, false, `5c/${mode}`);
            assert.deepEqual(disconnectIds(harness.posts), ["s-prep-after-fc"], `5c/${mode}`);
        }

        // 5d. _teardownSession(): CONNECTING socket abandons via prototype fallback.
        {
            const harness = makeHarness();
            const api = new harness.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
            api.sessionId = "s-td-conn";
            const ws = new harness.FakeWebSocket("ws://x/ws?session_id=s-td-conn");
            api.webSocket = ws;
            installHostile(api, "abandonSession", mode);
            assert.doesNotThrow(() => api._teardownSession(), `5d/${mode}`);
            await flush();
            assert.deepEqual(ws.closedWith, [1000], `5d/${mode}`);
            assert.deepEqual(disconnectIds(harness.posts), ["s-td-conn"], `5d/${mode}`);
        }

        // 5e. openPreparedWebSocket(): setupWebSocketToService() throw abandons via prototype fallback.
        {
            const harness = makeHarness();
            const api = new harness.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
            api.onErrorMessage = () => {};
            api.setupWebSocketToService = () => {
                throw new Error("ws open boom");
            };
            installHostile(api, "abandonSession", mode);
            assert.throws(() => api.openPreparedWebSocket("s-open-fail"), /ws open boom/, `5e/${mode}`);
            await flush();
            assert.deepEqual(disconnectIds(harness.posts), ["s-open-fail"], `5e/${mode}`);
        }

        // 5f. _startIdleTimerForSession(): startIdleTimer() throw abandons via prototype fallback.
        {
            const harness = makeHarness();
            const api = new harness.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
            api.onErrorMessage = () => {};
            api.startIdleTimer = () => {
                throw new Error("idle start boom");
            };
            installHostile(api, "abandonSession", mode);
            assert.throws(() => api._startIdleTimerForSession("s-idle-fail"), /idle start boom/, `5f/${mode}`);
            await flush();
            assert.deepEqual(disconnectIds(harness.posts), ["s-idle-fail"], `5f/${mode}`);
        }

        // 5g. resume(): old CONNECTING socket + superseded after Promise.all([closed, prepare]) both abandon via prototype fallback.
        {
            const harness = makeHarness({ syncClose: false });
            const api = new harness.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
            api.sessionId = "s-old-conn";
            const oldWs = new harness.FakeWebSocket("ws://x/ws?session_id=s-old-conn");
            oldWs.readyState = harness.FakeWebSocket.CONNECTING;
            api.webSocket = oldWs;
            api.prepare = async () => true;
            installHostile(api, "abandonSession", mode);

            const resumePromise = api.resume("h-1");
            const newSessionId = api.sessionId;
            await flush();
            // Old socket's pending session was abandoned immediately.
            assert.deepEqual(disconnectIds(harness.posts), ["s-old-conn"], `5g-old/${mode}`);
            // Supersede while waiting for oldWs to close, then resolve close.
            api.connectAttempt++;
            oldWs.onclose();
            await resumePromise;
            await flush();
            assert.deepEqual(disconnectIds(harness.posts), ["s-old-conn", newSessionId], `5g-new/${mode}`);
        }

        // 5h. initBackendService(): abortedInFlight/timeout error abandons via prototype fallback.
        {
            const harness = makeHarness();
            const api = new harness.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
            api.postWithRetry = async () => {
                throw Object.assign(new Error("timed out"), { timeouts: 1 });
            };
            installHostile(api, "abandonSession", mode);
            await assert.rejects(() => api.initBackendService("s-init-to"), /timed out/, `5h/${mode}`);
            await flush();
            assert.deepEqual(disconnectIds(harness.posts), ["s-init-to"], `5h/${mode}`);
        }

        // 5i. setupWebSocketToService() webSocket.onclose before open abandons via prototype fallback.
        {
            const harness = makeHarness();
            const api = new harness.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
            api.sessionId = "s-ws-preopen";
            api.transportMode = "websocket";
            api.onErrorMessage = () => {};
            api.setupWebSocketToService();
            installHostile(api, "abandonSession", mode);
            assert.doesNotThrow(() => harness.sockets[0].onclose({ code: 1006, reason: "" }), `5i/${mode}`);
            await flush();
            assert.deepEqual(disconnectIds(harness.posts), ["s-ws-preopen"], `5i/${mode}`);
        }
    }

    // 5j. Non-throwing custom abandonSession override runs once without invoking prototype POST.
    {
        const harness = makeHarness();
        const api = new harness.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.sessionId = "s-custom-abandon";
        const ws = new harness.FakeWebSocket("ws://x/ws?session_id=s-custom-abandon");
        api.webSocket = ws;
        const customAbandoned = [];
        api.abandonSession = (id) => customAbandoned.push(id);
        api._teardownSession();
        await flush();
        assert.deepEqual(customAbandoned, ["s-custom-abandon"]);
        assert.deepEqual(disconnectIds(harness.posts), []);
    }
});

test("fallBackToWebSocketMedia() isolates updateBandwidthUsage() failures without aborting fallback or SETUP COMPLETE", () => {
    const makeHarness = ({ startIntervalId = 0 } = {}) => {
        let nextIntervalId = startIntervalId;
        const intervals = [];
        const clearedIntervals = [];
        const warnings = [];
        const { GeminiLiveAPI: Api } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            console: {
                log() {},
                warn(...args) {
                    warnings.push(args.map(String).join(" "));
                },
                error() {},
            },
            setInterval(fn, ms) {
                const entry = { id: nextIntervalId++, fn, ms, cleared: false };
                intervals.push(entry);
                return entry.id;
            },
            clearInterval(id) {
                clearedIntervals.push(id);
                const entry = intervals.find((e) => e.id === id);
                if (entry) entry.cleared = true;
            },
        });
        return { Api, intervals, clearedIntervals, warnings };
    };

    // 1. Direct fallBackToWebSocketMedia() with throwing intervalId setter (including timer ID 0)
    //    clears the leaked interval, warns, invokes onTransportFallback, and returns its value.
    {
        const { Api, intervals, clearedIntervals, warnings } = makeHarness({ startIntervalId: 0 });
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.transportMode = "webrtc";
        let rtcClosed = 0;
        api.webRtcManager = {
            close() {
                rtcClosed++;
            },
        };
        let fallbackCalls = 0;
        api.onTransportFallback = () => {
            fallbackCalls++;
            return "fallback-ok";
        };
        Object.defineProperty(api, "intervalId", {
            configurable: true,
            get() {
                return null;
            },
            set() {
                throw new Error("intervalId setter boom");
            },
        });
        assert.equal(api.fallBackToWebSocketMedia(), "fallback-ok");
        assert.equal(api.transportMode, "websocket");
        assert.equal(rtcClosed, 1);
        assert.equal(fallbackCalls, 1);
        assert.equal(intervals.length, 1);
        assert.equal(intervals[0].cleared, true);
        assert.deepEqual(clearedIntervals, [0]);
        assert.ok(warnings.some((w) => w.includes("Could not start bandwidth usage updates:")));
    }

    // 2. Instance frozen during webRtcManager.close() still completes fallback without leaking interval.
    {
        const { Api, intervals, clearedIntervals, warnings } = makeHarness({ startIntervalId: 0 });
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.transportMode = "webrtc";
        let fallbackCalls = 0;
        api.onTransportFallback = () => {
            fallbackCalls++;
        };
        api.webRtcManager = {
            close() {
                Object.freeze(api);
            },
        };
        assert.doesNotThrow(() => api.fallBackToWebSocketMedia());
        assert.equal(api.transportMode, "websocket");
        assert.equal(fallbackCalls, 1);
        assert.equal(intervals.length, 1);
        assert.equal(intervals[0].cleared, true);
        assert.deepEqual(clearedIntervals, [0]);
        assert.ok(warnings.some((w) => w.includes("Could not start bandwidth usage updates:")));
    }

    // 3. Throwing updateBandwidthUsage override, throwing getter, non-function override, and one-shot getter.
    for (const mode of ["throw", "getter-throw", "non-function"]) {
        const { Api, warnings } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.transportMode = "webrtc";
        let fallbackCalls = 0;
        api.onTransportFallback = () => {
            fallbackCalls++;
            return mode;
        };
        if (mode === "throw") {
            api.updateBandwidthUsage = () => {
                throw new Error("override boom");
            };
        } else if (mode === "getter-throw") {
            Object.defineProperty(api, "updateBandwidthUsage", {
                configurable: true,
                get() {
                    throw new Error("getter boom");
                },
            });
        } else {
            api.updateBandwidthUsage = null;
        }
        assert.equal(api.fallBackToWebSocketMedia(), mode, mode);
        assert.equal(api.transportMode, "websocket", mode);
        assert.equal(fallbackCalls, 1, mode);
        if (mode !== "non-function") {
            assert.ok(warnings.some((w) => w.includes("Could not start bandwidth usage updates:")), mode);
        }
    }

    // 4. One-shot updateBandwidthUsage getter is read once and invoked normally.
    {
        const { Api } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.transportMode = "webrtc";
        let reads = 0;
        let called = 0;
        Object.defineProperty(api, "updateBandwidthUsage", {
            configurable: true,
            get() {
                reads++;
                if (reads > 1) throw new Error("double read");
                return () => {
                    called++;
                };
            },
        });
        assert.doesNotThrow(() => api.fallBackToWebSocketMedia());
        assert.equal(reads, 1);
        assert.equal(called, 1);
    }

    // 5. End-to-end onReceiveMessage() SETUP COMPLETE without answerSdp stays connected
    //    when updateBandwidthUsage fails (no session teardown or error report).
    {
        const { Api, intervals, clearedIntervals } = makeHarness({ startIntervalId: 0 });
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.transportMode = "webrtc";
        const ws = {
            readyState: 1,
            closed: 0,
            close() {
                this.closed++;
                this.readyState = 3;
            },
        };
        api.webSocket = ws;
        let rtcClosed = 0;
        api.webRtcManager = {
            close() {
                rtcClosed++;
            },
        };
        const events = [];
        const errors = [];
        api.onTransportFallback = () => events.push("fallback");
        api.onReceiveResponse = (msg) => events.push(`response:${msg.type}`);
        api.onConnectionStarted = () => events.push("started");
        api.onErrorMessage = (msg) => errors.push(msg);
        Object.defineProperty(api, "intervalId", {
            configurable: true,
            get() {
                return null;
            },
            set() {
                throw new Error("setupComplete intervalId boom");
            },
        });

        api.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) });

        assert.equal(api.transportMode, "websocket");
        assert.equal(api.isSetupComplete, true);
        assert.equal(api.webSocket, ws);
        assert.equal(ws.closed, 0);
        assert.equal(rtcClosed, 1);
        assert.deepEqual(events, ["fallback", "response:SETUP COMPLETE", "started"]);
        assert.deepEqual(errors, []);
        assert.equal(intervals.length, 1);
        assert.equal(intervals[0].cleared, true);
        assert.deepEqual(clearedIntervals, [0]);
    }
});

test("takeAutoResume(), noteActivity(), and startIdleTimer() guard throwing, missing, and non-finite performance.now()", () => {
    const makeClockHarness = (perfSetup) => {
        const timers = [];
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI", "globalThis"], {
            setTimeout: (fn, ms) => {
                const entry = { fn, ms, cleared: false };
                timers.push(entry);
                return timers.length;
            },
            clearTimeout: (id) => {
                if (timers[id - 1]) timers[id - 1].cleared = true;
            },
            setInterval: () => 1,
            clearInterval: () => {},
            performance: undefined,
        });
        perfSetup(ctx.globalThis);
        return { Api: ctx.GeminiLiveAPI, timers };
    };

    // 1. Single bound lookup: globalThis.performance and performance.now are each read once per call
    //    and called with performance as `this`.
    {
        let perfGets = 0;
        let nowGets = 0;
        let boundMatches = 0;
        let currentNow = 10000;
        const { Api, timers } = makeClockHarness((g) => {
            const perfObj = {};
            Object.defineProperty(perfObj, "now", {
                configurable: true,
                get() {
                    nowGets++;
                    return function () {
                        if (this === perfObj) boundMatches++;
                        return currentNow;
                    };
                },
            });
            Object.defineProperty(g, "performance", {
                configurable: true,
                get() {
                    perfGets++;
                    return perfObj;
                },
            });
        });
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        assert.equal(api.takeAutoResume(), true);
        assert.equal(perfGets, 1);
        assert.equal(nowGets, 1);
        assert.equal(boundMatches, 1);

        currentNow = 12000;
        api.noteActivity();
        assert.equal(api.lastActivityAt, 12000);
        assert.equal(perfGets, 2);
        assert.equal(nowGets, 2);
        assert.equal(boundMatches, 2);

        currentNow = 13000;
        api.idleTimeoutMs = 5000;
        api.startIdleTimer({ keepActivity: true });
        assert.equal(timers.length, 1);
        assert.equal(timers[0].ms, 4000);
        assert.equal(perfGets, 3);
        assert.equal(nowGets, 3);
        assert.equal(boundMatches, 3);

        currentNow = 14000;
        timers[0].fn();
        assert.equal(timers.length, 2);
        assert.equal(timers[1].ms, 3000);
        assert.equal(perfGets, 4);
        assert.equal(nowGets, 4);
        assert.equal(boundMatches, 4);
    }

    // 2. takeAutoResume() and goAwayAction() fail closed (return false / "limited") without throwing
    //    when performance or performance.now is missing, non-function, throws, or returns a non-finite/non-number value.
    const badClockCases = [
        ["missing-performance", (g) => { g.performance = undefined; }],
        ["null-performance", (g) => { g.performance = null; }],
        ["throwing-performance-getter", (g) => {
            Object.defineProperty(g, "performance", {
                configurable: true,
                get() {
                    throw new Error("performance getter boom");
                },
            });
        }],
        ["non-function-now", (g) => { g.performance = { now: "not-a-fn" }; }],
        ["throwing-now-getter", (g) => {
            g.performance = {};
            Object.defineProperty(g.performance, "now", {
                configurable: true,
                get() {
                    throw new Error("now getter boom");
                },
            });
        }],
        ["throwing-now-call", (g) => {
            g.performance = {
                now() {
                    throw new Error("now call boom");
                },
            };
        }],
        ["nan-now", (g) => { g.performance = { now: () => NaN }; }],
        ["pos-inf-now", (g) => { g.performance = { now: () => Infinity }; }],
        ["neg-inf-now", (g) => { g.performance = { now: () => -Infinity }; }],
        ["string-now", (g) => { g.performance = { now: () => "1000" }; }],
    ];

    for (const [label, setup] of badClockCases) {
        const { Api } = makeClockHarness(setup);
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.setResumption(true, "handle-1");
        api.latestResumptionHandle = "handle-1";
        api.autoResumeTimes = [1000];
        assert.equal(api.takeAutoResume(), false, `${label}: takeAutoResume`);
        assert.deepEqual(plain(api.autoResumeTimes), [1000], `${label}: preserves autoResumeTimes`);
        assert.equal(api.goAwayAction(), "limited", `${label}: goAwayAction`);
    }

    // 3. noteActivity() sets lastActivityAt = null (not NaN/throw) on broken/non-finite clocks,
    //    and startIdleTimer() does not throw when idleTimeoutMs is 0 (idle off) or > 0 (idle on).
    for (const [label, setup] of badClockCases) {
        const { Api, timers } = makeClockHarness(setup);
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.lastActivityAt = 5000;
        assert.doesNotThrow(() => api.noteActivity(), `${label}: noteActivity`);
        assert.equal(api.lastActivityAt, null, `${label}: lastActivityAt cleared to null`);

        // Idle timeout disabled (0): startIdleTimer() must not throw and arms no timer.
        api.idleTimeoutMs = 0;
        assert.doesNotThrow(() => api.startIdleTimer(), `${label}: startIdleTimer(0)`);
        assert.equal(api.idleTimer, null, `${label}: no timer when idle off`);
        assert.equal(timers.length, 0, `${label}: zero scheduled timers when idle off`);

        // Idle timeout enabled with keepActivity: true and a prior finite lastActivityAt:
        // must fall back to idleTimeoutMs instead of scheduling NaN (0 ms) or throwing.
        api.lastActivityAt = 5000;
        api.idleTimeoutMs = 30000;
        assert.doesNotThrow(() => api.startIdleTimer({ keepActivity: true }), `${label}: startIdleTimer(keepActivity)`);
        assert.equal(timers.length, 1, `${label}: armed one timer`);
        assert.equal(timers[0].ms, 30000, `${label}: fell back to full idleTimeoutMs`);

        // check() under a broken/non-finite clock must re-arm for currentIdleTimeoutMs instead of
        // disconnecting an active session as idle or reporting a timer error.
        const idleMessages = [];
        const errors = [];
        api.onIdleTimeout = (msg) => idleMessages.push(msg);
        api.onErrorMessage = (msg) => errors.push(msg);
        assert.doesNotThrow(() => timers[0].fn(), `${label}: check()`);
        assert.deepEqual(idleMessages, [], `${label}: no false idle disconnect`);
        assert.deepEqual(errors, [], `${label}: no error reported`);
        assert.equal(timers.length, 2, `${label}: check() re-armed`);
        assert.equal(timers[1].ms, 30000, `${label}: check() re-armed with full idleTimeoutMs`);
    }

    // 4. Recovery once the clock becomes finite again: check() resumes normal countdown and expires
    //    only after the full idle window elapses.
    {
        let currentNow = NaN;
        const { Api, timers } = makeClockHarness((g) => {
            g.performance = { now: () => currentNow };
        });
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        const idleMessages = [];
        api.onIdleTimeout = (msg) => idleMessages.push(msg);
        api.idleTimeoutMs = 10000;
        api.startIdleTimer();
        assert.equal(api.lastActivityAt, null);
        assert.equal(timers.length, 1);
        assert.equal(timers[0].ms, 10000);

        // First check while clock is still NaN: re-arms without disconnecting.
        timers[0].fn();
        assert.deepEqual(idleMessages, []);
        assert.equal(timers.length, 2);
        assert.equal(timers[1].ms, 10000);

        // Clock recovers and activity occurs; countdown then works normally and expires at 10 s.
        currentNow = 50000;
        api.noteActivity();
        assert.equal(api.lastActivityAt, 50000);
        currentNow = 54000;
        timers[1].fn();
        assert.deepEqual(idleMessages, []);
        assert.equal(timers.length, 3);
        assert.equal(timers[2].ms, 6000);

        currentNow = 60000;
        timers[2].fn();
        assert.deepEqual(idleMessages, ["Disconnected after 10 seconds without activity."]);
    }
});

test("sendPostRequest() cleans up abort listeners on forwardAbort() throws and postWithRetry() guards backoff setTimeout()", async () => {
    // 1a. Signal aborts between listenForAbort() and the follow-up isSignalAborted() check
    //     while controller.abort() throws: listener is still removed and fetch() is skipped.
    {
        let reads = 0;
        let added = 0;
        let removed = 0;
        let fetchCalls = 0;
        const timers = [];
        const signal = {
            get aborted() {
                reads++;
                return reads >= 2;
            },
            reason: "late-cancel",
            addEventListener() {
                added++;
            },
            removeEventListener() {
                removed++;
            },
        };
        class ThrowingAbortController {
            constructor() {
                this.signal = { aborted: false };
            }
            abort() {
                throw new Error("abort boom");
            }
        }
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            AbortController: ThrowingAbortController,
            fetch: async () => {
                fetchCalls++;
                return { ok: true, status: 200, json: async () => ({ ok: true }) };
            },
            setTimeout: (fn, ms) => {
                timers.push({ fn, ms, cleared: false });
                return timers.length;
            },
            clearTimeout: (id) => {
                if (timers[id - 1]) timers[id - 1].cleared = true;
            },
        });
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        await assert.rejects(
            () => api.sendPostRequest("/api/control", { command: "connect" }, { signal, timeoutMs: 15000 }),
            { message: "abort boom" }
        );
        assert.equal(added, 1);
        assert.equal(removed, 1);
        assert.equal(timers.length, 0);
        assert.equal(fetchCalls, 0);
    }

    // 1b. Signal fires abort synchronously inside addEventListener() while controller.abort()
    //     throws (including falsy null): remover is returned and invoked, fetch() is skipped.
    for (const thrown of [new Error("sync abort boom"), null]) {
        let added = 0;
        let removed = 0;
        let fetchCalls = 0;
        const signal = {
            aborted: false,
            addEventListener(_ev, fn) {
                added++;
                fn();
            },
            removeEventListener() {
                removed++;
            },
        };
        class SyncThrowingAbortController {
            constructor() {
                this.signal = { aborted: false };
            }
            abort() {
                throw thrown;
            }
        }
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            AbortController: SyncThrowingAbortController,
            fetch: async () => {
                fetchCalls++;
                return { ok: true, status: 200, json: async () => ({ ok: true }) };
            },
            setTimeout: () => 1,
            clearTimeout: () => {},
        });
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        await assert.rejects(
            () => api.sendPostRequest("/api/control", {}, { signal, timeoutMs: 15000 }),
            (err) => err === thrown
        );
        assert.equal(added, 1);
        assert.equal(removed, 1);
        assert.equal(fetchCalls, 0);
    }

    // 1c. Synchronous abort during addEventListener() without throwing invokes controller.abort() once.
    {
        let abortCalls = 0;
        let removed = 0;
        const signal = {
            aborted: false,
            reason: "sync-stop",
            addEventListener(_ev, fn) {
                this.aborted = true;
                fn();
            },
            removeEventListener() {
                removed++;
            },
        };
        class CountingAbortController {
            constructor() {
                this.signal = { aborted: false, reason: undefined };
            }
            abort(reason) {
                abortCalls++;
                this.signal.aborted = true;
                this.signal.reason = reason;
            }
        }
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            AbortController: CountingAbortController,
            fetch: async (_url, init) => {
                if (init.signal?.aborted) throw init.signal.reason;
                return { ok: true, status: 200, json: async () => ({ ok: true }) };
            },
            setTimeout: () => 1,
            clearTimeout: () => {},
        });
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        await assert.rejects(
            () => api.sendPostRequest("/api/control", {}, { signal, timeoutMs: 15000 }),
            (err) => err === "sync-stop"
        );
        assert.equal(abortCalls, 1);
        assert.equal(removed, 1);
    }

    // 1d. Async abort and timeout callback throws inside controller.abort() do not escape listeners/timers.
    {
        let onAbort = null;
        let resolveFetch;
        const timers = [];
        const signal = {
            aborted: false,
            addEventListener(_ev, fn) {
                onAbort = fn;
            },
            removeEventListener() {},
        };
        class ThrowingAbortController {
            constructor() {
                this.signal = { aborted: false };
            }
            abort() {
                throw new Error("async abort boom");
            }
        }
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            AbortController: ThrowingAbortController,
            fetch: () =>
                new Promise((resolve) => {
                    resolveFetch = resolve;
                }),
            setTimeout: (fn, ms) => {
                timers.push({ fn, ms, cleared: false });
                return timers.length;
            },
            clearTimeout: (id) => {
                if (timers[id - 1]) timers[id - 1].cleared = true;
            },
        });
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        const p1 = api.sendPostRequest("/api/control", {}, { signal, timeoutMs: 15000 });
        assert.equal(typeof onAbort, "function");
        assert.doesNotThrow(() => onAbort());
        assert.equal(timers[0].cleared, true);
        resolveFetch({ ok: true, status: 200, json: async () => ({ ok: true }) });
        assert.deepEqual(plain(await p1), { ok: true });

        // Timeout callback with throwing controller.abort() also does not throw out of timer.
        let rejectFetch;
        const ctx2 = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            AbortController: ThrowingAbortController,
            fetch: () =>
                new Promise((_resolve, reject) => {
                    rejectFetch = reject;
                }),
            setTimeout: (fn, ms) => {
                timers.push({ fn, ms, cleared: false });
                return timers.length;
            },
            clearTimeout: () => {},
        });
        const api2 = new ctx2.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        const p2 = api2.sendPostRequest("/api/control", {}, { timeoutMs: 5000 });
        assert.doesNotThrow(() => timers[1].fn());
        rejectFetch(new Error("late failure"));
        await assert.rejects(p2, { timeout: true, message: "the server didn't answer within 5 s" });
    }

    // 2a. postWithRetry() & initBackendService(): after attempt 1 times out, a throwing, null,
    //     deleted, or getter-throwing backoff setTimeout preserves the original timeout error and
    //     timeouts: 1 so initBackendService() still abandons the session and leaks no abort listener.
    const badBackoffCases = [
        ["throws", (g) => {
            let calls = 0;
            g.setTimeout = (fn, ms) => {
                calls++;
                if (calls === 2) throw new Error("backoff timer boom");
                g._timers.push({ fn, ms });
                return g._timers.length;
            };
        }],
        ["non-function", (g) => {
            g.setTimeout = (fn, ms) => {
                g._timers.push({ fn, ms });
                g.setTimeout = null;
                return g._timers.length;
            };
        }],
        ["deleted", (g) => {
            g.setTimeout = (fn, ms) => {
                g._timers.push({ fn, ms });
                delete g.setTimeout;
                return g._timers.length;
            };
        }],
        ["throwing-getter", (g) => {
            g.setTimeout = (fn, ms) => {
                g._timers.push({ fn, ms });
                Object.defineProperty(g, "setTimeout", {
                    configurable: true,
                    get() {
                        throw new Error("setTimeout getter boom");
                    },
                });
                return g._timers.length;
            };
        }],
    ];

    for (const [label, installBackoffFailure] of badBackoffCases) {
        let added = 0;
        let removed = 0;
        const signal = {
            aborted: false,
            addEventListener() {
                added++;
            },
            removeEventListener() {
                removed++;
            },
        };
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI", "globalThis"], {
            AbortController,
            fetch: (_url, init) =>
                new Promise((_resolve, reject) => {
                    init.signal.addEventListener("abort", () => reject(new Error("aborted")));
                }),
            clearTimeout: () => {},
        });
        ctx.globalThis._timers = [];
        installBackoffFailure(ctx.globalThis);
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        const abandoned = [];
        api.abandonSession = (id) => abandoned.push(id);

        const req = api.initBackendService("sess-backoff", () => true, signal);
        await new Promise((r) => setImmediate(r));
        assert.equal(ctx.globalThis._timers.length, 1, `${label}: attempt 1 armed timeout`);
        ctx.globalThis._timers[0].fn();

        await assert.rejects(req, (err) => {
            assert.match(err.message, /the server didn't answer within 15 s/, `${label}: preserves timeout message`);
            assert.equal(err.cause?.timeout, true, `${label}: preserves cause.timeout`);
            assert.equal(err.cause?.timeouts, 1, `${label}: preserves cause.timeouts`);
            return true;
        });
        assert.deepEqual(abandoned, ["sess-backoff"], `${label}: abandons timed-out session`);
        assert.equal(added, 1, `${label}: only attempt 1 registered abort listener`);
        assert.equal(removed, 1, `${label}: no leaked abort listener`);
    }

    // 2b. Transient frozen 503 with throwing backoff setTimeout preserves status: 503 and timeouts: 0.
    {
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            AbortController,
            setTimeout: () => {
                throw new Error("no backoff timer");
            },
            clearTimeout: () => {},
        });
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        const frozen503 = Object.freeze({ status: 503, message: "Too many sessions" });
        let calls = 0;
        api.sendPostRequest = async () => {
            calls++;
            throw frozen503;
        };
        await assert.rejects(
            () => api.postWithRetry("/api/control", {}, { attempts: 4 }),
            (err) => err.status === 503 && err.timeouts === 0 && err.cause === frozen503 && err.message === "Too many sessions"
        );
        assert.equal(calls, 1);
    }

    // 2c. Backoff setTimeout that cancels/aborts before throwing still surfaces cancelled: true with timeouts.
    {
        let current = true;
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            AbortController,
            setTimeout: () => {
                current = false;
                throw new Error("cancelled timer boom");
            },
            clearTimeout: () => {},
        });
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.sendPostRequest = async () => {
            throw Object.assign(new Error("the server didn't answer within 15 s"), { timeout: true });
        };
        await assert.rejects(
            () => api.postWithRetry("/api/control", {}, { attempts: 3, isCurrent: () => current }),
            { cancelled: true, timeouts: 1 }
        );
    }
});

test("updateBandwidthUsage() isolates throwing, missing, and non-function setInterval() without aborting WebSocket sessions", () => {
    const failureModes = [
        {
            label: "throwing setInterval",
            install: (g) => {
                g.setInterval = () => {
                    throw new Error("setInterval boom");
                };
            },
        },
        {
            label: "missing setInterval",
            install: (g) => {
                delete g.setInterval;
            },
        },
        {
            label: "non-function setInterval",
            install: (g) => {
                g.setInterval = null;
            },
        },
        {
            label: "throwing setInterval getter",
            install: (g) => {
                Object.defineProperty(g, "setInterval", {
                    configurable: true,
                    get() {
                        throw new Error("setInterval getter boom");
                    },
                });
            },
        },
    ];

    // 1. Throwing/missing/non-function/getter-throwing setInterval warns and returns without
    //    closing the freshly opened WebSocket, clearing setupTimer, or reporting a session error.
    for (const { label, install } of failureModes) {
        const sockets = [];
        const timers = [];
        const warnings = [];
        let nextTimerId = 10;
        class FakeWebSocket {
            static CONNECTING = 0;
            static OPEN = 1;
            static CLOSING = 2;
            static CLOSED = 3;
            constructor(url) {
                this.url = url;
                this.readyState = FakeWebSocket.CONNECTING;
                this.closedWith = [];
                sockets.push(this);
            }
            send() {}
            close(code) {
                this.closedWith.push(code);
                this.readyState = FakeWebSocket.CLOSED;
            }
        }
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI", "globalThis"], {
            WebSocket: FakeWebSocket,
            setTimeout: (fn, ms) => {
                const entry = { id: nextTimerId++, fn, ms, cleared: false };
                timers.push(entry);
                return entry.id;
            },
            clearTimeout: (id) => {
                const entry = timers.find((t) => t.id === id);
                if (entry) entry.cleared = true;
            },
            clearInterval: () => {},
            console: {
                log() {},
                warn(...args) {
                    warnings.push(args.map(String).join(" "));
                },
                error() {},
            },
        });
        install(ctx.globalThis);

        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.transportMode = "websocket";
        const abandoned = [];
        const errors = [];
        api.abandonSession = (id) => abandoned.push(id);
        api.onErrorMessage = (msg) => errors.push(msg);

        assert.doesNotThrow(() => api.openPreparedWebSocket("s-ws-telemetry"), label);
        assert.equal(sockets.length, 1, label);
        assert.deepEqual(sockets[0].closedWith, [], `${label}: WebSocket stays open`);
        assert.equal(api.webSocket, sockets[0], `${label}: webSocket remains attached`);
        assert.equal(timers.length, 1, `${label}: setupTimer armed`);
        assert.equal(timers[0].cleared, false, `${label}: setupTimer stays armed`);
        assert.equal(api.setupTimer, timers[0].id, `${label}: setupTimer preserved`);
        assert.equal(api.intervalId, null, `${label}: intervalId remains null`);
        assert.deepEqual(abandoned, [], `${label}: session not abandoned`);
        assert.deepEqual(errors, [], `${label}: no error reported`);
        assert.ok(
            warnings.some((w) => w.includes("Could not start bandwidth usage updates:")),
            `${label}: logs warning`
        );

        // Direct updateBandwidthUsage() call also warns cleanly without throwing.
        const beforeWarnCount = warnings.length;
        assert.doesNotThrow(() => api.updateBandwidthUsage(), `${label}: direct call`);
        assert.equal(api.intervalId, null, `${label}: intervalId stays null`);
        assert.equal(warnings.length, beforeWarnCount + 1, `${label}: direct call warns`);
    }

    // 2. One-shot globalThis.setInterval getter is read once and stores timer ID 0.
    {
        let reads = 0;
        const scheduled = [];
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI", "globalThis"], {
            clearInterval: () => {},
            console: { log() {}, warn() {}, error() {} },
        });
        Object.defineProperty(ctx.globalThis, "setInterval", {
            configurable: true,
            get() {
                reads++;
                if (reads > 1) throw new Error("setInterval read twice");
                return (fn, ms) => {
                    scheduled.push({ fn, ms });
                    return 0;
                };
            },
        });
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        assert.doesNotThrow(() => api.updateBandwidthUsage());
        assert.equal(reads, 1);
        assert.equal(scheduled.length, 1);
        assert.equal(api.intervalId, 0);
    }
});

test("resume() pre-prepare failures clear idleTimer, report via _reportError, and preserve the original rejection", async () => {
    // 1. Frozen instance, throwing setters (webSocket/sessionId/connectAttempt), and throwing setResumption()
    //    all clear idleTimer, report "Could not resume the session: ..." after tearing down resources, and reject.
    const cases = [
        {
            label: "frozen api",
            setup(api) {
                Object.freeze(api);
            },
            matches: (err) => err && err.name === "TypeError",
        },
        {
            label: "throwing sessionId setter",
            setup(api) {
                const err = new Error("sessionId setter failed");
                Object.defineProperty(api, "sessionId", {
                    configurable: true,
                    get() {
                        return "old-sess-pre";
                    },
                    set() {
                        throw err;
                    },
                });
                return err;
            },
            matches: (err, expected) => err === expected,
        },
        {
            label: "throwing connectAttempt setter",
            setup(api) {
                const err = new Error("connectAttempt setter failed");
                Object.defineProperty(api, "connectAttempt", {
                    configurable: true,
                    get() {
                        return 1;
                    },
                    set() {
                        throw err;
                    },
                });
                return err;
            },
            matches: (err, expected) => err === expected,
        },
        {
            label: "throwing setResumption",
            setup(api) {
                const err = new Error("setResumption failed");
                api.setResumption = () => {
                    throw err;
                };
                return err;
            },
            matches: (err, expected) => err === expected,
        },
    ];

    for (const { label, setup, matches } of cases) {
        const clearedTimeouts = [];
        const clearedIntervals = [];
        const { GeminiLiveAPI: Api } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: class {
                static CONNECTING = 0;
                static OPEN = 1;
                static CLOSED = 3;
            },
            setTimeout: () => 99,
            clearTimeout: (id) => clearedTimeouts.push(id),
            setInterval: () => 88,
            clearInterval: (id) => clearedIntervals.push(id),
        });
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.sessionId = "old-sess-pre";
        api.transportMode = "websocket";
        const events = [];
        const oldWs = {
            readyState: 0,
            onopen() {},
            onmessage() {},
            onclose() {},
            onerror() {},
            close(code) {
                events.push(`ws.close:${code}`);
            },
        };
        api.webSocket = oldWs;
        api.setupTimer = 11;
        api.idleTimer = 22;
        api.intervalId = 33;
        api.webRtcManager = {
            close(opts) {
                events.push(`rtc.close:${Boolean(opts && opts.keepLocalMedia)}`);
            },
        };
        const prevController = new AbortController();
        api.prepareController = prevController;
        api.abandonSession = (id) => events.push(`abandon:${id}`);
        const errors = [];
        api.onErrorMessage = (msg) => {
            events.push("onErrorMessage");
            errors.push(msg);
        };

        const expectedErr = setup(api);
        await assert.rejects(() => api.resume("h-pre"), (err) => matches(err, expectedErr), label);

        assert.ok(clearedTimeouts.includes(11), `${label}: setupTimer cleared`);
        assert.ok(clearedTimeouts.includes(22), `${label}: idleTimer cleared`);
        assert.ok(clearedIntervals.includes(33), `${label}: bandwidth interval cleared`);
        assert.equal(prevController.signal.aborted, true, `${label}: prepareController aborted`);
        assert.equal(errors.length, 1, `${label}: reported once`);
        assert.match(errors[0], /^Could not resume the session: /, `${label}: error prefix`);
        assert.equal(events[events.length - 1], "onErrorMessage", `${label}: reported after teardown`);
        assert.ok(events.includes("ws.close:1000"), `${label}: old socket closed`);
        assert.ok(events.includes("abandon:old-sess-pre"), `${label}: connecting session abandoned`);
    }

    // 2. Hostile clearIdleTimer and _reportError overrides fall back to prototype without masking the original error.
    for (const mode of ["throw", "getter", "null"]) {
        const clearedTimeouts = [];
        const { GeminiLiveAPI: Api } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: class {
                static CONNECTING = 0;
                static OPEN = 1;
                static CLOSED = 3;
            },
            clearTimeout: (id) => clearedTimeouts.push(id),
            clearInterval: () => {},
        });
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.idleTimer = 44;
        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        const origErr = new Error(`resume orig (${mode})`);
        api.setResumption = () => {
            throw origErr;
        };
        for (const helper of ["clearIdleTimer", "_reportError"]) {
            if (mode === "throw") {
                api[helper] = () => {
                    throw new Error(`${helper} override boom`);
                };
            } else if (mode === "getter") {
                Object.defineProperty(api, helper, {
                    configurable: true,
                    get() {
                        throw new Error(`${helper} getter boom`);
                    },
                });
            } else {
                api[helper] = null;
            }
        }
        await assert.rejects(() => api.resume("h-hostile"), (err) => err === origErr, mode);
        assert.ok(clearedTimeouts.includes(44), `${mode}: prototype clearIdleTimer ran`);
        assert.deepEqual(errors, [`Could not resume the session: resume orig (${mode})`], `${mode}: prototype _reportError ran`);
    }
});

test("prepare() guards pre-try throws (AbortController, signal, sessionId, default connectAttempt) across prepare(), connect(), and resume()", async () => {
    const makeHarness = (overrides = {}) => {
        const clearedTimeouts = [];
        const clearedIntervals = [];
        const sockets = [];
        class FakeWebSocket {
            constructor(url) {
                this.url = url;
                this.readyState = FakeWebSocket.CONNECTING;
                this.closedWith = [];
                sockets.push(this);
            }
            close(code) {
                this.closedWith.push(code);
                this.readyState = FakeWebSocket.CLOSED;
            }
        }
        FakeWebSocket.CONNECTING = 0;
        FakeWebSocket.OPEN = 1;
        FakeWebSocket.CLOSING = 2;
        FakeWebSocket.CLOSED = 3;

        const globals = {
            WebSocket: FakeWebSocket,
            AbortController,
            setTimeout: () => 99,
            clearTimeout: (id) => clearedTimeouts.push(id),
            setInterval: () => 88,
            clearInterval: (id) => clearedIntervals.push(id),
            ...overrides,
        };
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI", "globalThis"], globals);
        return { Api: ctx.GeminiLiveAPI, vmGlobal: ctx.globalThis, clearedTimeouts, clearedIntervals, sockets };
    };

    // 1. Direct prepare() tears down local state, reports the error, skips prepareController write
    //    when controller was never created, and rethrows the original error.
    const prepareCases = [
        {
            label: "missing AbortController",
            harnessOpts: { AbortController: undefined },
            setup: () => null,
            matches: (err) => err && err.name === "TypeError",
            expectNoControllerWrite: true,
        },
        {
            label: "throwing AbortController global getter",
            harnessOpts: {},
            setup: (_api, vmGlobal) => {
                const err = new Error("AbortController getter boom");
                Object.defineProperty(vmGlobal, "AbortController", {
                    configurable: true,
                    get() {
                        throw err;
                    },
                });
                return err;
            },
            matches: (err, expected) => err === expected,
            expectNoControllerWrite: true,
        },
        {
            label: "throwing AbortController constructor",
            harnessOpts: {},
            setup: (_api, vmGlobal) => {
                const err = new Error("AbortController ctor boom");
                vmGlobal.AbortController = class {
                    constructor() {
                        throw err;
                    }
                };
                return err;
            },
            matches: (err, expected) => err === expected,
            expectNoControllerWrite: true,
        },
        {
            label: "throwing controller.signal getter",
            harnessOpts: {},
            setup: (_api, vmGlobal) => {
                const err = new Error("signal getter boom");
                vmGlobal.AbortController = class {
                    get signal() {
                        throw err;
                    }
                    abort() {}
                };
                return err;
            },
            matches: (err, expected) => err === expected,
            expectNoControllerWrite: true,
        },
        {
            label: "throwing sessionId getter",
            harnessOpts: {},
            setup: (api) => {
                const err = new Error("sessionId getter boom");
                Object.defineProperty(api, "sessionId", {
                    configurable: true,
                    get() {
                        throw err;
                    },
                });
                return err;
            },
            matches: (err, expected) => err === expected,
            expectNoControllerWrite: true,
        },
        {
            label: "throwing default connectAttempt getter (one-shot)",
            harnessOpts: {},
            setup: (api) => {
                const err = new Error("connectAttempt getter boom");
                let reads = 0;
                Object.defineProperty(api, "connectAttempt", {
                    configurable: true,
                    get() {
                        reads++;
                        if (reads === 1) throw err;
                        return 0;
                    },
                });
                return err;
            },
            matches: (err, expected) => err === expected,
            expectNoControllerWrite: true,
        },
    ];

    for (const { label, harnessOpts, setup, matches, expectNoControllerWrite } of prepareCases) {
        const { Api, vmGlobal, clearedTimeouts, clearedIntervals } = makeHarness(harnessOpts);
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.transportMode = "webrtc";
        api.setupTimer = 11;
        api.idleTimer = 22;
        api.intervalId = 33;
        const rtcCloseCalls = [];
        api.webRtcManager = { close: (opts) => rtcCloseCalls.push(opts) };
        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        let controllerWrites = 0;
        let storedController = null;
        Object.defineProperty(api, "prepareController", {
            configurable: true,
            get() {
                return storedController;
            },
            set(value) {
                controllerWrites++;
                storedController = value;
            },
        });
        let initCalled = 0;
        api.initBackendService = async () => {
            initCalled++;
            return {};
        };

        const expected = setup(api, vmGlobal);
        await assert.rejects(() => api.prepare(), (err) => matches(err, expected), label);
        assert.equal(initCalled, 0, `${label}: initBackendService not called`);
        assert.ok(clearedTimeouts.includes(11), `${label}: setupTimer cleared`);
        assert.ok(clearedTimeouts.includes(22), `${label}: idleTimer cleared`);
        assert.ok(clearedIntervals.includes(33), `${label}: intervalId cleared`);
        assert.deepEqual(JSON.parse(JSON.stringify(rtcCloseCalls)), [{ markClosed: true }], `${label}: WebRTC closed`);
        assert.equal(errors.length, 1, `${label}: onErrorMessage called once`);
        if (expected) {
            assert.equal(errors[0], expected.message, `${label}: error message reported`);
        }
        if (expectNoControllerWrite) {
            assert.equal(controllerWrites, 0, `${label}: finally did not write prepareController`);
        }
    }

    // 2. connect() does not stall silently in "connecting" when prepare() fails on AbortController,
    //    controller.signal, or sessionId getter after connect() assigns sessionId.
    const connectCases = [
        {
            label: "missing AbortController in connect()",
            harnessOpts: { AbortController: undefined },
            setup: () => null,
            expectPattern: /AbortController|not a constructor/,
        },
        {
            label: "throwing AbortController ctor in connect()",
            harnessOpts: {},
            setup: (_api, vmGlobal) => {
                vmGlobal.AbortController = class {
                    constructor() {
                        throw new Error("connect AbortController boom");
                    }
                };
            },
            expectPattern: /^connect AbortController boom$/,
        },
        {
            label: "throwing signal getter in connect()",
            harnessOpts: {},
            setup: (_api, vmGlobal) => {
                vmGlobal.AbortController = class {
                    get signal() {
                        throw new Error("connect signal boom");
                    }
                    abort() {}
                };
            },
            expectPattern: /^connect signal boom$/,
        },
        {
            label: "throwing sessionId getter in connect()",
            harnessOpts: {},
            setup: (api) => {
                let stored = "";
                Object.defineProperty(api, "sessionId", {
                    configurable: true,
                    get() {
                        throw new Error("connect sessionId getter boom");
                    },
                    set(v) {
                        stored = v;
                    },
                });
                return () => stored;
            },
            expectPattern: /^connect sessionId getter boom$/,
        },
    ];

    for (const { label, harnessOpts, setup, expectPattern } of connectCases) {
        const { Api, vmGlobal, sockets } = makeHarness(harnessOpts);
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.transportMode = "webrtc";
        const rtcCloseCalls = [];
        api.webRtcManager = { close: (opts) => rtcCloseCalls.push(opts) };
        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        setup(api, vmGlobal);

        await api.connect();
        assert.equal(sockets.length, 0, `${label}: no WebSocket opened`);
        assert.equal(errors.length, 1, `${label}: onErrorMessage called once`);
        assert.match(errors[0], expectPattern, `${label}: error message`);
        assert.deepEqual(
            JSON.parse(JSON.stringify(rtcCloseCalls)),
            [{ markClosed: false }, { markClosed: true }],
            `${label}: connect teardown kept negotiating then failure marked closed`
        );
    }

    // 3. resume() clears idleTimer, reports error once, and rejects when prepare() throws on AbortController.
    {
        const { Api, vmGlobal, clearedTimeouts, sockets } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.idleTimer = 44;
        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        const ctorErr = new Error("resume AbortController boom");
        vmGlobal.AbortController = class {
            constructor() {
                throw ctorErr;
            }
        };
        await assert.rejects(() => api.resume("h-1"), (err) => err === ctorErr);
        assert.equal(sockets.length, 0);
        assert.ok(clearedTimeouts.includes(44), "idleTimer cleared on prepare failure during resume()");
        assert.deepEqual(errors, ["resume AbortController boom"]);
    }

    // 4. Superseded prepare(staleAttempt) returns false cleanly without reporting an error or tearing down.
    for (const kind of ["ctor", "signal", "sessionId"]) {
        const { Api, vmGlobal } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.connectAttempt = 5;
        let rtcClosed = 0;
        api.webRtcManager = { close: () => rtcClosed++ };
        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        if (kind === "ctor") {
            vmGlobal.AbortController = class {
                constructor() {
                    throw new Error("superseded ctor boom");
                }
            };
        } else if (kind === "signal") {
            vmGlobal.AbortController = class {
                get signal() {
                    throw new Error("superseded signal boom");
                }
                abort() {}
            };
        } else {
            Object.defineProperty(api, "sessionId", {
                configurable: true,
                get() {
                    throw new Error("superseded sessionId boom");
                },
            });
        }

        assert.equal(await api.prepare(4), false, kind);
        assert.deepEqual(errors, [], `${kind}: no error reported for superseded attempt`);
        assert.equal(rtcClosed, 0, `${kind}: active WebRTC not closed for superseded attempt`);
    }
});

test("setupWebSocketToService() isolates optional updateBandwidthUsage() failures without aborting WebSocket sessions", async () => {
    const makeHarness = ({ startIntervalId = 100 } = {}) => {
        const sockets = [];
        const warnings = [];
        const intervals = [];
        const clearedIntervals = [];
        const timeouts = [];
        const clearedTimeouts = [];
        let nextIntervalId = startIntervalId;
        let nextTimeoutId = 1;
        class FakeWebSocket {
            constructor(url) {
                this.url = String(url);
                this.readyState = FakeWebSocket.CONNECTING;
                this.sent = [];
                this.closedWith = [];
                sockets.push(this);
            }
            send(data) {
                this.sent.push(data);
            }
            close(code) {
                this.closedWith.push(code);
                this.readyState = FakeWebSocket.CLOSED;
            }
        }
        FakeWebSocket.CONNECTING = 0;
        FakeWebSocket.OPEN = 1;
        FakeWebSocket.CLOSING = 2;
        FakeWebSocket.CLOSED = 3;

        const { GeminiLiveAPI: Api } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: FakeWebSocket,
            setTimeout(fn, ms) {
                const id = nextTimeoutId++;
                timeouts.push({ id, fn, ms });
                return id;
            },
            clearTimeout(id) {
                clearedTimeouts.push(id);
            },
            setInterval(fn, ms) {
                const id = nextIntervalId++;
                intervals.push({ id, fn, ms });
                return id;
            },
            clearInterval(id) {
                clearedIntervals.push(id);
            },
            console: {
                log() {},
                warn(...args) {
                    warnings.push(args.map(String).join(" "));
                },
                error() {},
            },
        });
        return { Api, sockets, warnings, intervals, clearedIntervals, timeouts, clearedTimeouts };
    };

    // 1. Throwing override, throwing getter, non-function override, and throwing intervalId setter
    //    (including timer ID 0 rollback) do not close the WebSocket or abort setupWebSocketToService().
    for (const mode of ["throw", "getter-throw", "non-function-null", "non-function-number", "intervalId-setter-throw"]) {
        const { Api, sockets, warnings, intervals, clearedIntervals, timeouts, clearedTimeouts } = makeHarness({
            startIntervalId: mode === "intervalId-setter-throw" ? 0 : 10,
        });
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.transportMode = "websocket";
        api.sessionId = `sess-${mode}`;

        if (mode === "throw") {
            api.updateBandwidthUsage = () => {
                throw new Error("telemetry boom");
            };
        } else if (mode === "getter-throw") {
            Object.defineProperty(api, "updateBandwidthUsage", {
                configurable: true,
                get() {
                    throw new Error("telemetry getter boom");
                },
            });
        } else if (mode === "non-function-null") {
            api.updateBandwidthUsage = null;
        } else if (mode === "non-function-number") {
            api.updateBandwidthUsage = 42;
        } else if (mode === "intervalId-setter-throw") {
            Object.defineProperty(api, "intervalId", {
                configurable: true,
                get() {
                    return null;
                },
                set() {
                    throw new Error("intervalId setter boom");
                },
            });
        }

        assert.doesNotThrow(() => api.setupWebSocketToService(), mode);
        assert.equal(sockets.length, 1, `${mode}: one WebSocket created`);
        assert.equal(api.webSocket, sockets[0], `${mode}: api.webSocket remains assigned`);
        assert.deepEqual(sockets[0].closedWith, [], `${mode}: WebSocket not closed`);
        assert.equal(timeouts.length, 1, `${mode}: setupTimer armed`);
        assert.deepEqual(clearedTimeouts, [], `${mode}: setupTimer not cleared`);

        if (mode === "intervalId-setter-throw") {
            assert.equal(intervals.length, 1, `${mode}: setInterval attempted`);
            assert.deepEqual(clearedIntervals, [0], `${mode}: rolled back interval ID 0`);
            assert.throws(() => api.updateBandwidthUsage(), /intervalId setter boom/, `${mode}: direct call still throws`);
        }
        if (mode.startsWith("non-function")) {
            assert.equal(warnings.length, 0, `${mode}: no warning for non-function override`);
        } else {
            assert.ok(
                warnings.some((w) => w.includes("Could not start bandwidth usage updates:")),
                `${mode}: logged warning`
            );
        }
    }

    // 2. One-shot updateBandwidthUsage getter is read once and invoked with receiver `this === api`.
    {
        const { Api, sockets } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.transportMode = "websocket";
        api.sessionId = "sess-oneshot";
        let reads = 0;
        let calledWith = null;
        Object.defineProperty(api, "updateBandwidthUsage", {
            configurable: true,
            get() {
                reads++;
                if (reads > 1) throw new Error("double read");
                return function () {
                    calledWith = this;
                };
            },
        });

        assert.doesNotThrow(() => api.setupWebSocketToService());
        assert.equal(reads, 1);
        assert.equal(calledWith, api);
        assert.equal(api.webSocket, sockets[0]);
    }

    // 3. End-to-end openPreparedWebSocket() completes setup and fires onConnectionStarted when
    //    updateBandwidthUsage fails.
    {
        const { Api, sockets } = makeHarness();
        const api = new Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.transportMode = "websocket";
        api.sessionId = "sess-e2e";
        api.updateBandwidthUsage = () => {
            throw new Error("e2e telemetry boom");
        };
        const errors = [];
        let started = 0;
        api.onErrorMessage = (msg) => errors.push(msg);
        api.onConnectionStarted = () => {
            started++;
        };
        api.sendInitialSetupMessages = async () => {};

        assert.doesNotThrow(() => api.openPreparedWebSocket("sess-e2e"));
        assert.equal(sockets.length, 1);
        sockets[0].readyState = 1;
        await sockets[0].onopen();
        sockets[0].onmessage({ data: JSON.stringify({ setupComplete: {} }) });

        assert.equal(started, 1);
        assert.deepEqual(errors, []);
        assert.equal(api.isSetupComplete, true);
        assert.deepEqual(sockets[0].closedWith, []);
    }
});

test("error and teardown paths isolate hostile _teardownSessionQuietly, _reportError, and _reportIdleTimeout overrides via prototype fallbacks", async () => {
    const makeHarness = () => {
        const sockets = [];
        const timeouts = [];
        const clearedTimeouts = [];
        let nextTimeoutId = 1;
        let nowMs = 1000;
        let lastRtcManager = null;

        class LocalWebSocket {
            static CONNECTING = 0;
            static OPEN = 1;
            static CLOSED = 3;
            constructor(url) {
                this.url = String(url);
                this.readyState = LocalWebSocket.OPEN;
                this.closedWith = [];
                this.onopen = null;
                this.onclose = null;
                this.onerror = null;
                this.onmessage = null;
                sockets.push(this);
            }
            send() {}
            close(code) {
                this.closedWith.push(code);
                this.readyState = LocalWebSocket.CLOSED;
            }
        }

        class FakeWebRtcManager {
            constructor() {
                this.closeCalls = [];
                this.onConnectionFailed = null;
                lastRtcManager = this;
            }
            close(opts) {
                this.closeCalls.push(opts);
            }
            completeSession() {
                throw new Error("completeSession sync boom");
            }
        }

        const { GeminiLiveAPI: Api } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: LocalWebSocket,
            G3RtcWebRtcManager: FakeWebRtcManager,
            performance: {
                now: () => nowMs,
            },
            setTimeout(fn, ms) {
                const id = nextTimeoutId++;
                timeouts.push({ id, fn, ms, cleared: false });
                return id;
            },
            clearTimeout(id) {
                clearedTimeouts.push(id);
                const entry = timeouts.find((t) => t.id === id);
                if (entry) entry.cleared = true;
            },
            setInterval() {
                return 999;
            },
            clearInterval() {},
        });
        return {
            Api,
            LocalWebSocket,
            sockets,
            timeouts,
            clearedTimeouts,
            getLastRtcManager: () => lastRtcManager,
            advance: (ms) => {
                nowMs += ms;
            },
        };
    };

    const installHostile = (api, methodName, mode) => {
        if (mode === "throw") {
            api[methodName] = () => {
                throw new Error(`${methodName} override boom`);
            };
        } else if (mode === "getter") {
            Object.defineProperty(api, methodName, {
                configurable: true,
                get() {
                    throw new Error(`${methodName} getter boom`);
                },
            });
        } else if (mode === "nonfn") {
            api[methodName] = "not-a-function";
        }
    };

    const modes = ["throw", "getter", "nonfn"];

    // 1. prepare() catch: hostile _teardownSessionQuietly & _reportError preserve original error,
    //    close WebRTC, and notify onErrorMessage via prototype fallback.
    for (const mode of modes) {
        const h = makeHarness();
        const api = new h.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        const rtc = h.getLastRtcManager();
        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        const origErr = new Error(`prepare boom (${mode})`);
        api.initBackendService = async () => {
            throw origErr;
        };
        installHostile(api, "_teardownSessionQuietly", mode);
        installHostile(api, "_reportError", mode);

        await assert.rejects(() => api.prepare(), (err) => err === origErr, mode);
        assert.equal(rtc.closeCalls.length, 1, `${mode}: WebRTC closed via prototype teardown`);
        assert.deepEqual(errors, [`prepare boom (${mode})`], `${mode}: onErrorMessage ran`);
    }

    // 2. openPreparedWebSocket() & _startIdleTimerForSession() catches: hostile helpers still
    //    abandon the session, tear down, report, and rethrow the original error.
    for (const mode of modes) {
        const h1 = makeHarness();
        const api1 = new h1.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        const rtc1 = h1.getLastRtcManager();
        const abandoned1 = [];
        const errors1 = [];
        api1.abandonSession = (id) => abandoned1.push(id);
        api1.onErrorMessage = (msg) => errors1.push(msg);
        const openErr = new Error(`ws open boom (${mode})`);
        api1.setupWebSocketToService = () => {
            throw openErr;
        };
        installHostile(api1, "_teardownSessionQuietly", mode);
        installHostile(api1, "_reportError", mode);

        assert.throws(() => api1.openPreparedWebSocket("s-open"), (err) => err === openErr, mode);
        assert.deepEqual(abandoned1, ["s-open"], `${mode}: openPreparedWebSocket abandoned`);
        assert.equal(rtc1.closeCalls.length, 1, `${mode}: openPreparedWebSocket closed WebRTC`);
        assert.deepEqual(errors1, [`Could not open the WebSocket connection: ws open boom (${mode})`], mode);

        const h2 = makeHarness();
        const api2 = new h2.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        const rtc2 = h2.getLastRtcManager();
        const abandoned2 = [];
        const errors2 = [];
        api2.abandonSession = (id) => abandoned2.push(id);
        api2.onErrorMessage = (msg) => errors2.push(msg);
        const idleErr = new Error(`idle start boom (${mode})`);
        api2.startIdleTimer = () => {
            throw idleErr;
        };
        installHostile(api2, "_teardownSessionQuietly", mode);
        installHostile(api2, "_reportError", mode);

        assert.throws(() => api2._startIdleTimerForSession("s-idle"), (err) => err === idleErr, mode);
        assert.deepEqual(abandoned2, ["s-idle"], `${mode}: _startIdleTimerForSession abandoned`);
        assert.equal(rtc2.closeCalls.length, 1, `${mode}: _startIdleTimerForSession closed WebRTC`);
        assert.deepEqual(errors2, [`Could not start the session idle timer: idle start boom (${mode})`], mode);
    }

    // 3. connect() catch: hostile _teardownSessionQuietly & _reportError still tear down and report;
    //    if prototype _teardownSession also fails (returning false from fallback), connect() still
    //    runs the explicit _closeWebRtcManager fallback.
    for (const mode of modes) {
        const h = makeHarness();
        const api = new h.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        const rtc = h.getLastRtcManager();
        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        Object.defineProperty(api, "sessionId", {
            configurable: true,
            get() {
                return "s-conn";
            },
            set() {
                throw new Error(`sessionId boom (${mode})`);
            },
        });
        installHostile(api, "_teardownSessionQuietly", mode);
        installHostile(api, "_reportError", mode);

        await assert.doesNotReject(() => api.connect(), mode);
        assert.ok(
            rtc.closeCalls.some((opts) => opts && opts.markClosed === true),
            `${mode}: WebRTC closed with markClosed: true`
        );
        assert.deepEqual(errors, [`Could not start the connection: sessionId boom (${mode})`], mode);
    }
    {
        const h = makeHarness();
        const api = new h.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        const rtc = h.getLastRtcManager();
        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        // After _teardownSession({ markClosed: false }) runs once in try, make prototype
        // _teardownSession fail so prototype _teardownSessionQuietly returns false.
        let teardownCalls = 0;
        const origProtoTeardown = h.Api.prototype._teardownSession;
        h.Api.prototype._teardownSession = function (opts) {
            teardownCalls++;
            if (teardownCalls > 1) {
                throw new Error("proto teardown boom");
            }
            return origProtoTeardown.call(this, opts);
        };
        api._teardownSessionQuietly = () => {
            throw new Error("quietly boom");
        };
        Object.defineProperty(api, "sessionId", {
            configurable: true,
            get() {
                return "s-conn-false";
            },
            set() {
                throw new Error("sessionId false-fallback boom");
            },
        });

        await assert.doesNotReject(() => api.connect());
        assert.ok(
            rtc.closeCalls.some((opts) => opts && opts.markClosed === true),
            "false return from prototype _teardownSessionQuietly triggers _closeWebRtcManager"
        );
        assert.deepEqual(errors, ["Could not start the connection: sessionId false-fallback boom"]);
    }

    // 4. disconnect() and constructor webRtcManager.onConnectionFailed: hostile helpers fall back
    //    without throwing and close the active WebSocket / report the WebRTC failure.
    for (const mode of modes) {
        const h = makeHarness();
        const api = new h.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        const rtc = h.getLastRtcManager();
        const ws = new h.LocalWebSocket("ws://x/ws");
        api.webSocket = ws;
        installHostile(api, "_teardownSessionQuietly", mode);

        assert.doesNotThrow(() => api.disconnect(), mode);
        assert.equal(api.webSocket, null, `${mode}: disconnect cleared webSocket`);
        assert.deepEqual(ws.closedWith, [1000], `${mode}: disconnect closed webSocket`);
        assert.equal(rtc.closeCalls.length, 1, `${mode}: disconnect closed WebRTC`);

        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        installHostile(api, "_reportError", mode);
        assert.doesNotThrow(() => rtc.onConnectionFailed(), mode);
        assert.equal(errors.length, 1, `${mode}: onConnectionFailed reported error`);
        assert.match(errors[0], /WebRTC connection failed/, mode);
    }

    // 5. startIdleTimer() check(): idle error (_reportError), idle timeout (_reportIdleTimeout),
    //    and default onIdleTimeout -> _reportError all fall back cleanly without uncaught throws.
    for (const mode of modes) {
        // 5a. Idle check error path
        const h1 = makeHarness();
        const api1 = new h1.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        const ws1 = new h1.LocalWebSocket("ws://x/ws");
        api1.webSocket = ws1;
        api1.idleTimeoutMs = 5000;
        api1.startIdleTimer();
        const errors1 = [];
        api1.onErrorMessage = (msg) => errors1.push(msg);
        Object.defineProperty(api1, "lastActivityAt", {
            configurable: true,
            get() {
                throw new Error(`lastActivityAt boom (${mode})`);
            },
            set() {},
        });
        installHostile(api1, "_reportError", mode);

        assert.doesNotThrow(() => h1.timeouts[0].fn(), mode);
        assert.deepEqual(ws1.closedWith, [1000], `${mode}: idle check error closed ws`);
        assert.deepEqual(errors1, [`Session idle timer failed: lastActivityAt boom (${mode})`], mode);

        // 5b. Idle timeout path with custom onIdleTimeout and hostile _reportIdleTimeout
        const h2 = makeHarness();
        const api2 = new h2.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        const ws2 = new h2.LocalWebSocket("ws://x/ws");
        api2.webSocket = ws2;
        api2.idleTimeoutMs = 5000;
        api2.startIdleTimer();
        const idleMsgs = [];
        api2.onIdleTimeout = (msg) => idleMsgs.push(msg);
        installHostile(api2, "_reportIdleTimeout", mode);
        h2.advance(6000);

        assert.doesNotThrow(() => h2.timeouts[0].fn(), mode);
        assert.deepEqual(ws2.closedWith, [1000], `${mode}: idle timeout closed ws`);
        assert.equal(idleMsgs.length, 1, `${mode}: onIdleTimeout notified`);
        assert.match(idleMsgs[0], /without activity/, mode);

        // 5c. Default onIdleTimeout with hostile _reportError still notifies onErrorMessage
        const h3 = makeHarness();
        const api3 = new h3.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api3.idleTimeoutMs = 5000;
        api3.startIdleTimer();
        const errors3 = [];
        api3.onErrorMessage = (msg) => errors3.push(msg);
        installHostile(api3, "_reportError", mode);
        h3.advance(6000);

        assert.doesNotThrow(() => h3.timeouts[0].fn(), mode);
        assert.equal(errors3.length, 1, `${mode}: default onIdleTimeout reached onErrorMessage`);
        assert.match(errors3[0], /without activity/, mode);
    }

    // 6. setupWebSocketToService() setupTimer, webSocket.onopen catch, and webSocket.onclose
    //    (both normal error close and 1001 onReconnectNeeded error) isolate hostile helpers.
    for (const mode of modes) {
        // 6a. setupTimer timeout
        const h1 = makeHarness();
        const api1 = new h1.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api1.transportMode = "websocket";
        const errors1 = [];
        api1.onErrorMessage = (msg) => errors1.push(msg);
        api1.setupWebSocketToService();
        const ws1 = h1.sockets[0];
        installHostile(api1, "_teardownSessionQuietly", mode);
        installHostile(api1, "_reportError", mode);

        assert.doesNotThrow(() => h1.timeouts[0].fn(), mode);
        assert.equal(api1.webSocket, null, `${mode}: setupTimer cleared webSocket`);
        assert.deepEqual(ws1.closedWith, [1000], `${mode}: setupTimer closed ws`);
        assert.deepEqual(errors1, ["Timed out waiting for the server to set up the session."], mode);

        // 6b. webSocket.onopen sendInitialSetupMessages() failure
        const h2 = makeHarness();
        const api2 = new h2.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api2.transportMode = "websocket";
        const errors2 = [];
        api2.onErrorMessage = (msg) => errors2.push(msg);
        api2.sendInitialSetupMessages = async () => {
            throw new Error(`setup send boom (${mode})`);
        };
        api2.setupWebSocketToService();
        const ws2 = h2.sockets[0];
        installHostile(api2, "_teardownSessionQuietly", mode);
        installHostile(api2, "_reportError", mode);

        await assert.doesNotReject(() => ws2.onopen(), mode);
        assert.equal(api2.webSocket, null, `${mode}: onopen error cleared webSocket`);
        assert.deepEqual(ws2.closedWith, [1000], `${mode}: onopen error closed ws`);
        assert.deepEqual(errors2, [`Setup failed: setup send boom (${mode})`], mode);

        // 6c. webSocket.onclose non-resumable close
        const h3 = makeHarness();
        const api3 = new h3.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api3.transportMode = "websocket";
        const errors3 = [];
        api3.onErrorMessage = (msg) => errors3.push(msg);
        api3.setupWebSocketToService();
        const ws3 = h3.sockets[0];
        installHostile(api3, "_reportError", mode);

        assert.doesNotThrow(() => ws3.onclose({ code: 1011, reason: "server boom" }), mode);
        assert.deepEqual(errors3, ["Connection closed (code 1011): server boom"], mode);

        // 6d. webSocket.onclose resumable 1001 with throwing onReconnectNeeded
        const h4 = makeHarness();
        const api4 = new h4.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api4.transportMode = "websocket";
        api4.enableSessionResumption = true;
        api4.latestResumptionHandle = "h-1001";
        const errors4 = [];
        api4.onErrorMessage = (msg) => errors4.push(msg);
        api4.onReconnectNeeded = () => {
            throw new Error(`reconnect boom (${mode})`);
        };
        api4.setupWebSocketToService();
        const ws4 = h4.sockets[0];
        api4.isSetupComplete = true;
        installHostile(api4, "_reportError", mode);

        assert.doesNotThrow(() => ws4.onclose({ code: 1001, reason: "Going away" }), mode);
        assert.deepEqual(errors4, [`Could not resume the session: reconnect boom (${mode})`], mode);
    }

    // 7. onReceiveMessage() error paths (isSetupComplete setter, fallBackToWebSocketMedia,
    //    completeSession, and onConnectionStarted) isolate hostile _teardownSessionQuietly & _reportError.
    for (const scenario of ["isSetupComplete", "fallback", "completeSession", "onConnectionStarted"]) {
        for (const mode of modes) {
            const h = makeHarness();
            const api = new h.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
            api.transportMode = scenario === "fallback" || scenario === "completeSession" ? "webrtc" : "websocket";
            const errors = [];
            api.onErrorMessage = (msg) => errors.push(msg);
            api.setupWebSocketToService();
            const ws = h.sockets[0];

            let payload = { setupComplete: {} };
            let expectedError = /Could not start the session:/;
            if (scenario === "isSetupComplete") {
                Object.defineProperty(api, "isSetupComplete", {
                    configurable: true,
                    get() {
                        return false;
                    },
                    set() {
                        throw new Error(`setupComplete setter boom (${mode})`);
                    },
                });
                expectedError = new RegExp(`Could not start the session: setupComplete setter boom \\(${mode}\\)`);
            } else if (scenario === "fallback") {
                api.fallBackToWebSocketMedia = () => {
                    throw new Error(`fallback boom (${mode})`);
                };
                expectedError = new RegExp(`Could not switch media to the WebSocket: fallback boom \\(${mode}\\)`);
            } else if (scenario === "completeSession") {
                payload = { setupComplete: { rtcSetupComplete: { answerSdp: "v=0\r\n" } } };
                expectedError = /WebRTC answer negotiation failed: completeSession sync boom/;
            } else if (scenario === "onConnectionStarted") {
                api.onConnectionStarted = () => {
                    throw new Error(`started boom (${mode})`);
                };
                expectedError = new RegExp(`Could not start the session: started boom \\(${mode}\\)`);
            }

            installHostile(api, "_teardownSessionQuietly", mode);
            installHostile(api, "_reportError", mode);

            assert.doesNotThrow(() => ws.onmessage({ data: JSON.stringify(payload) }), `${scenario}/${mode}`);
            assert.equal(api.webSocket, null, `${scenario}/${mode}: cleared webSocket`);
            assert.deepEqual(ws.closedWith, [1000], `${scenario}/${mode}: closed webSocket`);
            assert.equal(errors.length, 1, `${scenario}/${mode}: reported error once`);
            assert.match(errors[0], expectedError, `${scenario}/${mode}: matched expected error`);
        }
    }

    // 8. Working overrides of _teardownSessionQuietly, _reportError, and _reportIdleTimeout are still honored.
    {
        const h = makeHarness();
        const api = new h.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        const calls = [];
        api._teardownSessionQuietly = function (opts) {
            calls.push(["teardown", opts]);
            return h.Api.prototype._teardownSessionQuietly.call(this, opts);
        };
        api._reportError = (msg) => calls.push(["error", msg]);
        api._reportIdleTimeout = (msg) => calls.push(["idle", msg]);

        api.disconnect();
        api.idleTimeoutMs = 5000;
        api.startIdleTimer();
        h.advance(6000);
        h.timeouts[0].fn();
        api.setupWebSocketToService();
        h.sockets[0].onclose({ code: 1011, reason: "custom" });

        assert.ok(calls.some(([kind]) => kind === "teardown"), "custom _teardownSessionQuietly ran");
        assert.ok(calls.some(([kind]) => kind === "idle"), "custom _reportIdleTimeout ran");
        assert.deepEqual(
            calls.filter(([kind]) => kind === "error"),
            [["error", "Connection closed (code 1011): custom"]],
            "custom _reportError ran"
        );
    }
});

test("resume() pre-prepare failures release WebRTC local media and avoid double-reporting through 1001 onReconnectNeeded", async () => {
    const makeHarness = () => {
        const sockets = [];
        const timeouts = [];
        const clearedTimeouts = [];
        let nextTimerId = 1;
        let nowMs = 1000;
        class FakeWebSocket {
            static CONNECTING = 0;
            static OPEN = 1;
            static CLOSED = 3;
            constructor(url) {
                this.url = url;
                this.readyState = FakeWebSocket.CONNECTING;
                this.sent = [];
                this.closedWith = [];
                this.onopen = null;
                this.onmessage = null;
                this.onclose = null;
                this.onerror = null;
                sockets.push(this);
            }
            send(data) {
                this.sent.push(data);
            }
            close(code) {
                this.closedWith.push(code);
                this.readyState = FakeWebSocket.CLOSED;
            }
        }
        const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            setTimeout: (fn) => {
                const id = nextTimerId++;
                timeouts.push({ id, fn });
                return id;
            },
            clearTimeout: (id) => clearedTimeouts.push(id),
            setInterval: () => nextTimerId++,
            clearInterval: () => {},
            performance: { now: () => nowMs },
        });
        const { GeminiLiveAPI: Api } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: FakeWebSocket,
            G3RtcWebRtcManager,
            setTimeout: (fn) => {
                const id = nextTimerId++;
                timeouts.push({ id, fn });
                return id;
            },
            clearTimeout: (id) => clearedTimeouts.push(id),
            setInterval: () => nextTimerId++,
            clearInterval: () => {},
            performance: { now: () => nowMs },
            fetch: async () => ({
                ok: true,
                status: 200,
                headers: { get: () => "application/json" },
                json: async () => ({ project_id: "proj-1", idle_timeout_s: 0 }),
            }),
        });
        return { Api, FakeWebSocket, sockets, timeouts, clearedTimeouts, advance: (ms) => { nowMs += ms; } };
    };

    const attachLiveWebRtcMedia = (api) => {
        let micStopped = 0;
        let pcClosed = 0;
        const micTrack = { kind: "audio", readyState: "live", stop() { micStopped++; } };
        const micStream = { getTracks: () => [micTrack], getAudioTracks: () => [micTrack] };
        const videoTrack = { kind: "video", readyState: "live", stop() {} };
        api.webRtcManager.pc = {
            close() { pcClosed++; },
            getSenders: () => [],
        };
        api.webRtcManager.micStream = micStream;
        api.webRtcManager.videoTrack = videoTrack;
        return { getMicStopped: () => micStopped, getPcClosed: () => pcClosed };
    };

    // 1. Pre-prepare failures both before and after _closeWebRtcManager({ keepLocalMedia: true })
    //    release real G3RtcWebRtcManager local media (micStream, videoTrack) and clear lastActivityAt.
    const prePrepareCases = [
        {
            label: "before _closeWebRtcManager (webSocket setter throws)",
            setup(api, ws) {
                const err = new Error("webSocket setter boom");
                Object.defineProperty(api, "webSocket", {
                    configurable: true,
                    get() { return ws; },
                    set() { throw err; },
                });
                return (e) => e === err;
            },
        },
        {
            label: "at _closeWebRtcManager (hostile override throws)",
            setup(api) {
                const err = new Error("_closeWebRtcManager override boom");
                api._closeWebRtcManager = () => { throw err; };
                return (e) => e === err;
            },
        },
        {
            label: "after _closeWebRtcManager (sessionId setter throws)",
            setup(api) {
                const err = new Error("sessionId setter boom");
                Object.defineProperty(api, "sessionId", {
                    configurable: true,
                    get() { return "s-old"; },
                    set() { throw err; },
                });
                return (e) => e === err;
            },
        },
        {
            label: "after _closeWebRtcManager (one-shot _closeWebRtcManager throws on catch full close)",
            setup(api) {
                let calls = 0;
                const orig = Object.getPrototypeOf(api)._closeWebRtcManager;
                api._closeWebRtcManager = function (opts) {
                    calls++;
                    if (calls === 1) return orig.call(this, opts);
                    throw new Error("second close boom");
                };
                const err = new Error("setResumption boom");
                api.setResumption = () => { throw err; };
                return (e) => e === err;
            },
        },
        {
            label: "after _closeWebRtcManager (connectAttempt setter throws)",
            setup(api) {
                const err = new Error("connectAttempt setter boom");
                Object.defineProperty(api, "connectAttempt", {
                    configurable: true,
                    get() { return 1; },
                    set() { throw err; },
                });
                return (e) => e === err;
            },
        },
        {
            label: "frozen api",
            setup(api) {
                Object.freeze(api);
                return (e) => e && e.name === "TypeError";
            },
        },
    ];

    for (const { label, setup } of prePrepareCases) {
        const h = makeHarness();
        const api = new h.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.transportMode = "webrtc";
        api.sessionId = "s-old";
        api.lastActivityAt = 1000;
        const ws = new h.FakeWebSocket("ws://x/ws?session_id=s-old");
        ws.readyState = h.FakeWebSocket.OPEN;
        api.webSocket = ws;
        const media = attachLiveWebRtcMedia(api);
        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);

        const matches = setup(api, ws);
        await assert.rejects(() => api.resume("h-1"), matches, label);

        assert.equal(media.getPcClosed(), 1, `${label}: peer connection closed`);
        assert.equal(media.getMicStopped(), 1, `${label}: mic track stopped`);
        assert.equal(api.webRtcManager.micStream, null, `${label}: micStream cleared`);
        assert.equal(api.webRtcManager.videoTrack, null, `${label}: videoTrack cleared`);
        if (!Object.isFrozen(api)) {
            assert.equal(api.lastActivityAt, null, `${label}: lastActivityAt cleared`);
        }
        assert.equal(errors.length, 1, `${label}: error reported once`);
        assert.match(errors[0], /^Could not resume the session: /, `${label}: error prefix`);
    }

    // 2. Standalone onReconnectNeeded returning api.resume() does not double-report on pre-prepare failures
    //    (writable instance, frozen instance, hostile connectAttempt, or primitive throws) or post-prepare
    //    failures when connectAttempt getter becomes unreadable.
    const reconnectCases = [
        {
            label: "sessionId setter throws pre-prepare",
            arm(api) {
                Object.defineProperty(api, "sessionId", {
                    configurable: true,
                    get() { return "s-active"; },
                    set() { throw new Error("sessionId setter boom"); },
                });
            },
            expectedError: /Could not resume the session: sessionId setter boom/,
        },
        {
            label: "frozen api pre-prepare",
            arm(api) {
                api.takeAutoResume = () => true;
                Object.freeze(api);
            },
            expectedError: /^Could not resume the session: /,
        },
        {
            label: "connectAttempt setter throws pre-prepare",
            arm(api) {
                Object.defineProperty(api, "connectAttempt", {
                    configurable: true,
                    get() { return 1; },
                    set() { throw new Error("connectAttempt setter boom"); },
                });
            },
            expectedError: /Could not resume the session: connectAttempt setter boom/,
        },
        {
            label: "setResumption throws primitive null pre-prepare",
            arm(api) {
                api.setResumption = () => { throw null; };
            },
            expectedError: /^Could not resume the session: /,
        },
        {
            label: "prepare() rejects after one-shot connectAttempt getter starts throwing",
            arm(api) {
                let attempt = api.connectAttempt;
                let writes = 0;
                Object.defineProperty(api, "connectAttempt", {
                    configurable: true,
                    get() {
                        if (writes > 0) throw new Error("connectAttempt getter boom");
                        return attempt;
                    },
                    set(v) {
                        writes++;
                        attempt = v;
                    },
                });
                api.initBackendService = async () => {
                    throw new Error("backend down");
                };
            },
            expectedError: /backend down/,
        },
    ];

    for (const { label, arm, expectedError } of reconnectCases) {
        const h = makeHarness();
        const api = new h.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.transportMode = "webrtc";
        api.enableSessionResumption = true;
        api.webRtcManager.initiateSession = async () => "v=0\r\n";
        api.webRtcManager.completeSession = async () => {};
        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        api.onConnectionStarted = () => {};
        api.onReconnectNeeded = () => api.resume(api.latestResumptionHandle);

        await api.connect();
        const ws = h.sockets[0];
        ws.readyState = h.FakeWebSocket.OPEN;
        await ws.onopen();
        ws.onmessage({
            data: JSON.stringify({
                setupComplete: { rtcSetupComplete: { answerSdp: "v=0\r\n" } },
                sessionResumptionUpdate: { newHandle: "h-1" },
            }),
        });
        await new Promise((r) => setImmediate(r));
        api.stopUpdateBandwidthUsage();
        const media = attachLiveWebRtcMedia(api);

        arm(api);
        ws.onclose({ code: 1001, reason: "Connection expired" });
        await new Promise((r) => setImmediate(r));
        await new Promise((r) => setImmediate(r));

        assert.equal(errors.length, 1, `${label}: reported exactly once (got ${JSON.stringify(errors)})`);
        assert.match(errors[0], expectedError, `${label}: error message`);
        assert.equal(media.getMicStopped(), 1, `${label}: mic track stopped`);
        assert.equal(api.webRtcManager.micStream, null, `${label}: micStream cleared`);
        assert.equal(api.webRtcManager.videoTrack, null, `${label}: videoTrack cleared`);
    }

    // 3. Negative control: onReconnectNeeded that throws directly without calling api.resume()
    //    is still torn down and reported once by webSocket.onclose.
    {
        const h = makeHarness();
        const api = new h.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.transportMode = "webrtc";
        api.enableSessionResumption = true;
        api.webRtcManager.initiateSession = async () => "v=0\r\n";
        api.webRtcManager.completeSession = async () => {};
        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        api.onConnectionStarted = () => {};
        api.onReconnectNeeded = async () => {
            throw new Error("custom reconnect failed");
        };

        await api.connect();
        const ws = h.sockets[0];
        ws.readyState = h.FakeWebSocket.OPEN;
        await ws.onopen();
        ws.onmessage({
            data: JSON.stringify({
                setupComplete: { rtcSetupComplete: { answerSdp: "v=0\r\n" } },
                sessionResumptionUpdate: { newHandle: "h-1" },
            }),
        });
        await new Promise((r) => setImmediate(r));
        api.stopUpdateBandwidthUsage();
        const media = attachLiveWebRtcMedia(api);

        ws.onclose({ code: 1001, reason: "Connection expired" });
        await new Promise((r) => setImmediate(r));
        await new Promise((r) => setImmediate(r));

        assert.equal(errors.length, 1);
        assert.match(errors[0], /Could not resume the session: custom reconnect failed/);
        assert.equal(media.getMicStopped(), 1);
        assert.equal(api.webRtcManager.micStream, null);
        assert.equal(api.webRtcManager.videoTrack, null);
    }
});

test("setupWebSocketToService() clears unreadable webSocket/setupTimer on rollback and isolates onReceiveMessage()", async () => {
    const makeHarness = (overrides = {}) => {
        const cleared = [];
        const sockets = [];
        const consoleErrors = [];
        let nextTimerId = overrides.startTimerId ?? 1;
        class TrackingWebSocket {
            constructor(url) {
                this.url = url;
                this.readyState = TrackingWebSocket.CONNECTING;
                this.closedWith = [];
                this.onopen = null;
                this.onclose = null;
                this.onerror = null;
                this.onmessage = null;
                if (overrides.throwOnSendSetter) {
                    Object.defineProperty(this, "send", {
                        configurable: true,
                        get() {
                            return () => {};
                        },
                        set() {
                            throw new Error("ws send setter boom");
                        },
                    });
                } else {
                    this.send = () => {};
                }
                sockets.push(this);
            }
            close(code) {
                this.closedWith.push(code);
                this.readyState = TrackingWebSocket.CLOSED;
            }
        }
        TrackingWebSocket.CONNECTING = 0;
        TrackingWebSocket.OPEN = 1;
        TrackingWebSocket.CLOSING = 2;
        TrackingWebSocket.CLOSED = 3;

        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: TrackingWebSocket,
            document: { getElementById: () => null },
            console: {
                log() {},
                warn() {},
                error(...args) {
                    consoleErrors.push(args);
                },
            },
            setTimeout: () => {
                if (overrides.setTimeoutThrows) {
                    throw new Error("setTimeout boom");
                }
                return nextTimerId++;
            },
            clearTimeout: (id) => {
                cleared.push(id);
            },
        });
        return { Api: ctx.GeminiLiveAPI, cleared, sockets, consoleErrors };
    };

    // 1. Unreadable webSocket and setupTimer getters (including timer ID 0) are cleared on rollback.
    for (const startTimerId of [1, 0]) {
        const h = makeHarness({ startTimerId, throwOnSendSetter: true });
        const api = new h.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.transportMode = "webrtc";
        let storedWs = null;
        let storedTimer = null;
        Object.defineProperty(api, "webSocket", {
            configurable: true,
            get() {
                throw new Error("ws getter boom");
            },
            set(v) {
                storedWs = v;
            },
        });
        Object.defineProperty(api, "setupTimer", {
            configurable: true,
            get() {
                throw new Error("timer getter boom");
            },
            set(v) {
                storedTimer = v;
            },
        });

        assert.throws(() => api.setupWebSocketToService(), /ws send setter boom/);
        assert.equal(storedWs, null, `startTimerId=${startTimerId}: storedWs cleared`);
        assert.equal(storedTimer, null, `startTimerId=${startTimerId}: storedTimer cleared`);
        assert.deepEqual(h.cleared, [startTimerId]);
        assert.equal(h.sockets.length, 1);
        assert.deepEqual(h.sockets[0].closedWith, [1000]);
    }

    // 2. Store-then-throw webSocket and setupTimer setters with throwing getters still clear their backing slots.
    {
        const h = makeHarness();
        const api = new h.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        let storedWs = null;
        let wsSets = 0;
        Object.defineProperty(api, "webSocket", {
            configurable: true,
            get() {
                throw new Error("ws getter boom");
            },
            set(v) {
                wsSets++;
                storedWs = v;
                if (wsSets === 1) throw new Error("ws store-then-throw");
            },
        });
        assert.throws(() => api.setupWebSocketToService(), /ws store-then-throw/);
        assert.equal(storedWs, null);
        assert.equal(wsSets, 2);
        assert.deepEqual(h.sockets[0].closedWith, [1000]);
    }
    {
        const h = makeHarness({ startTimerId: 0 });
        const api = new h.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        let storedWs = null;
        let storedTimer = null;
        let timerSets = 0;
        Object.defineProperty(api, "webSocket", {
            configurable: true,
            get() {
                throw new Error("ws getter boom");
            },
            set(v) {
                storedWs = v;
            },
        });
        Object.defineProperty(api, "setupTimer", {
            configurable: true,
            get() {
                throw new Error("timer getter boom");
            },
            set(v) {
                timerSets++;
                storedTimer = v;
                if (timerSets === 2) throw new Error("timer store-then-throw");
            },
        });
        // clearSetupTimer() performs set #1 (null), then this.setupTimer = 0 is set #2 (store-then-throw),
        // then catch clears it with set #3 (null).
        assert.throws(() => api.setupWebSocketToService(), /timer store-then-throw/);
        assert.equal(storedTimer, null);
        assert.equal(storedWs, null);
        assert.equal(timerSets, 3);
        assert.deepEqual(h.cleared, [0]);
        assert.deepEqual(h.sockets[0].closedWith, [1000]);
    }

    // 3. Throw before setupTimer assignment (setTimeout throws) does not overwrite an unreadable setupTimer field,
    //    while still clearing unreadable webSocket.
    {
        const h = makeHarness({ setTimeoutThrows: true });
        const api = new h.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        let storedWs = null;
        let storedTimer = "prior";
        let timerWritesAfterClear = 0;
        api.clearSetupTimer = () => {};
        Object.defineProperty(api, "webSocket", {
            configurable: true,
            get() {
                throw new Error("ws getter boom");
            },
            set(v) {
                storedWs = v;
            },
        });
        Object.defineProperty(api, "setupTimer", {
            configurable: true,
            get() {
                throw new Error("timer getter boom");
            },
            set(v) {
                timerWritesAfterClear++;
                storedTimer = v;
            },
        });
        assert.throws(() => api.setupWebSocketToService(), /setTimeout boom/);
        assert.equal(storedWs, null);
        assert.equal(storedTimer, "prior");
        assert.equal(timerWritesAfterClear, 0);
        assert.deepEqual(h.cleared, []);
        assert.deepEqual(h.sockets[0].closedWith, [1000]);
    }

    // 4. Re-entrantly replaced readable webSocket and setupTimer values are preserved on rollback,
    //    while local setupTimer and local webSocket are still cancelled/closed.
    {
        const h = makeHarness({ startTimerId: 7, throwOnSendSetter: true });
        const api = new h.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.transportMode = "webrtc";
        const replacementWs = { tag: "replacement-ws" };
        const replacementTimer = 99;
        let currentWs = null;
        let currentTimer = null;
        Object.defineProperty(api, "webSocket", {
            configurable: true,
            get() {
                return currentWs;
            },
            set(v) {
                currentWs = v;
            },
        });
        Object.defineProperty(api, "setupTimer", {
            configurable: true,
            get() {
                return currentTimer;
            },
            set(v) {
                if (v === 7) {
                    currentWs = replacementWs;
                    currentTimer = replacementTimer;
                    return;
                }
                currentTimer = v;
            },
        });

        assert.throws(() => api.setupWebSocketToService(), /ws send setter boom/);
        assert.equal(api.webSocket, replacementWs);
        assert.equal(api.setupTimer, replacementTimer);
        assert.deepEqual(h.cleared, [7]);
        assert.deepEqual(h.sockets[0].closedWith, [1000]);
    }

    // 5. webSocket.onmessage isolates throwing, getter-throwing, non-function, and rejecting onReceiveMessage
    //    overrides, reads one-shot getters once, skips superseded sockets, and preserves direct api.onReceiveMessage() throws.
    {
        const h = makeHarness();
        const api = new h.Api("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.transportMode = "webrtc";
        api.setupWebSocketToService();
        const ws = h.sockets[0];

        // 5a. Synchronous throw
        api.onReceiveMessage = () => {
            throw new Error("onReceiveMessage sync boom");
        };
        assert.doesNotThrow(() => ws.onmessage({ data: "{}" }));
        assert.equal(h.consoleErrors.length, 1);
        assert.match(String(h.consoleErrors[0][1]), /onReceiveMessage sync boom/);

        // Direct call still throws (not swallowed).
        assert.throws(() => api.onReceiveMessage({ data: "{}" }), /onReceiveMessage sync boom/);

        // 5b. Async rejection
        let unhandled = 0;
        const onUnhandled = () => {
            unhandled++;
        };
        process.on("unhandledRejection", onUnhandled);
        try {
            api.onReceiveMessage = async () => {
                throw new Error("onReceiveMessage async boom");
            };
            assert.doesNotThrow(() => ws.onmessage({ data: "{}" }));
            await new Promise((r) => setImmediate(r));
            assert.equal(unhandled, 0);
            assert.equal(h.consoleErrors.length, 2);
            assert.match(String(h.consoleErrors[1][1]), /onReceiveMessage async boom/);

            // 5c. Throwing .then getter on returned object
            api.onReceiveMessage = () => ({
                get then() {
                    throw new Error("then getter boom");
                },
            });
            assert.doesNotThrow(() => ws.onmessage({ data: "{}" }));
            assert.equal(h.consoleErrors.length, 3);
            assert.match(String(h.consoleErrors[2][1]), /then getter boom/);
        } finally {
            process.off("unhandledRejection", onUnhandled);
        }

        // 5d. Non-function override
        api.onReceiveMessage = null;
        assert.doesNotThrow(() => ws.onmessage({ data: "{}" }));
        api.onReceiveMessage = 42;
        assert.doesNotThrow(() => ws.onmessage({ data: "{}" }));
        assert.equal(h.consoleErrors.length, 3);

        // 5e. Throwing getter
        Object.defineProperty(api, "onReceiveMessage", {
            configurable: true,
            get() {
                throw new Error("onReceiveMessage getter boom");
            },
        });
        assert.doesNotThrow(() => ws.onmessage({ data: "{}" }));
        assert.equal(h.consoleErrors.length, 4);
        assert.match(String(h.consoleErrors[3][1]), /onReceiveMessage getter boom/);

        // 5f. One-shot getter read once with receiver === api
        let getterReads = 0;
        const seen = [];
        Object.defineProperty(api, "onReceiveMessage", {
            configurable: true,
            get() {
                getterReads++;
                if (getterReads > 1) throw new Error("second read boom");
                return function (ev) {
                    seen.push({ self: this, ev });
                };
            },
        });
        const evObj = { data: JSON.stringify({ setupComplete: {} }) };
        assert.doesNotThrow(() => ws.onmessage(evObj));
        assert.equal(getterReads, 1);
        assert.equal(seen.length, 1);
        assert.equal(seen[0].self, api);
        assert.equal(seen[0].ev, evObj);

        // 5g. Superseded socket does not read onReceiveMessage
        let supersededReads = 0;
        Object.defineProperty(api, "onReceiveMessage", {
            configurable: true,
            get() {
                supersededReads++;
                return () => {};
            },
        });
        api.webSocket = null;
        assert.doesNotThrow(() => ws.onmessage({ data: "{}" }));
        assert.equal(supersededReads, 0);
    }
});

test("prepare(), resume(), startIdleTimer(), updateBandwidthUsage(), and setupTimer clear unreadable and store-then-throw fields", async () => {
    // 1. prepare() finally: clears unreadable prepareController after assignment and on store-then-throw,
    //    preserves readable replacements, and skips untouched unreadable slots.
    {
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            AbortController,
            document: { getElementById: () => null },
        });

        // 1a. Normal completion with throwing prepareController getter clears the backing slot.
        {
            const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
            api.initBackendService = async () => ({ project_id: "p", idle_timeout_s: 0 });
            api.setupFuncDeclarationToService = async () => {};
            let stored = null;
            let sets = 0;
            Object.defineProperty(api, "prepareController", {
                configurable: true,
                get() {
                    throw new Error("prepareController getter boom");
                },
                set(v) {
                    sets++;
                    stored = v;
                },
            });
            const ok = await api.prepare();
            assert.equal(ok, true);
            assert.equal(stored, null);
            assert.equal(sets, 2);
        }

        // 1b. Store-then-throw prepareController setter with throwing getter (superseded so cancelPrepare skipped)
        //     still clears the backing slot in finally.
        {
            const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
            let stored = null;
            let sets = 0;
            Object.defineProperty(api, "prepareController", {
                configurable: true,
                get() {
                    throw new Error("prepareController getter boom");
                },
                set(v) {
                    sets++;
                    stored = v;
                    if (sets === 1) {
                        api.connectAttempt++;
                        throw new Error("prepareController store-then-throw");
                    }
                },
            });
            const ok = await api.prepare();
            assert.equal(ok, false);
            assert.equal(stored, null);
            assert.equal(sets, 2);
        }

        // 1c. Pre-assignment failure (sessionId throws) or !isCurrent() does not touch an unreadable prepareController.
        {
            const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
            let stored = "prior-controller";
            let sets = 0;
            Object.defineProperty(api, "prepareController", {
                configurable: true,
                get() {
                    throw new Error("prepareController getter boom");
                },
                set(v) {
                    sets++;
                    stored = v;
                },
            });
            api.initBackendService = async () => ({ project_id: "p", idle_timeout_s: 0 });
            api.setupFuncDeclarationToService = async () => {};
            const ok = await api.prepare(api.connectAttempt + 1);
            assert.equal(ok, false);
            assert.equal(stored, "prior-controller");
            assert.equal(sets, 0);
        }

        // 1d. Readable replacement prepareController installed mid-prepare is preserved in finally.
        {
            const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
            const replacement = new AbortController();
            api.initBackendService = async () => {
                api.prepareController = replacement;
                return { project_id: "p", idle_timeout_s: 0 };
            };
            api.setupFuncDeclarationToService = async () => {};
            const ok = await api.prepare();
            assert.equal(ok, true);
            assert.equal(api.prepareController, replacement);
        }
    }

    // 2. resume() done() and finally: clears unreadable cancelResumeClose immediately in done() and in finally,
    //    handles store-then-throw, skips untouched unreadable slots, and preserves replacements.
    {
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            AbortController,
            document: { getElementById: () => null },
        });

        // 2a. Throwing cancelResumeClose getter is cleared immediately when oldWebSocket.onclose fires done(),
        //     and a subsequent unreadable replacement installed before prepare() settles is not clobbered by finally.
        {
            const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
            const prepareDeferred = Promise.withResolvers();
            const oldWs = { readyState: 1, close() {} };
            api.webSocket = oldWs;
            api.prepare = () => prepareDeferred.promise;

            let stored = null;
            let sets = 0;
            Object.defineProperty(api, "cancelResumeClose", {
                configurable: true,
                get() {
                    throw new Error("cancelResumeClose getter boom");
                },
                set(v) {
                    sets++;
                    stored = v;
                },
            });

            const resumePromise = api.resume();
            // cancelPrepare() performs set #1 (null), then resume() assigns finishClose (set #2).
            assert.equal(typeof stored, "function");
            assert.equal(sets, 2);

            oldWs.onclose();
            assert.equal(stored, null);
            assert.equal(sets, 3);

            const replacement = () => {};
            api.cancelResumeClose = replacement;
            assert.equal(stored, replacement);
            assert.equal(sets, 4);

            prepareDeferred.resolve(false);
            await resumePromise;
            assert.equal(stored, replacement);
            assert.equal(sets, 4);
        }

        // 2b. When cancelPrepare() resolves closed directly without done(), finally clears unreadable cancelResumeClose.
        {
            const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
            const oldWs = { readyState: 1, close() {} };
            api.webSocket = oldWs;
            let stored = null;
            Object.defineProperty(api, "cancelResumeClose", {
                configurable: true,
                get() {
                    throw new Error("cancelResumeClose getter boom");
                },
                set(v) {
                    stored = v;
                },
            });
            api.prepare = async () => {
                // Simulate waking `closed` directly without calling done() or clearing the field.
                if (typeof stored === "function") stored();
                return false;
            };
            await api.resume();
            assert.equal(stored, null);
        }

        // 2c. Store-then-throw cancelResumeClose setter (readable and throwing getter) is cleared in finally.
        for (const getterThrows of [false, true]) {
            const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
            const oldWs = { readyState: 1, close() {} };
            api.webSocket = oldWs;
            let stored = null;
            let sets = 0;
            Object.defineProperty(api, "cancelResumeClose", {
                configurable: true,
                get() {
                    if (getterThrows) throw new Error("cancelResumeClose getter boom");
                    return stored;
                },
                set(v) {
                    sets++;
                    stored = v;
                    if (v !== null) throw new Error("cancelResumeClose store-then-throw");
                },
            });
            api.prepare = async () => {
                if (typeof stored === "function") stored();
                return false;
            };
            await api.resume();
            assert.equal(stored, null, `getterThrows=${getterThrows}`);
            // cancelPrepare() set #1 (null), resume() store-then-throw set #2 (finishClose), finally set #3 (null).
            assert.equal(sets, 3, `getterThrows=${getterThrows}`);
        }

        // 2d. No oldWebSocket skips touching an unreadable cancelResumeClose slot in resume() finally.
        {
            const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
            api.webSocket = null;
            api.cancelPrepare = () => {};
            api.prepare = async () => false;
            let stored = "prior-cancel";
            let sets = 0;
            Object.defineProperty(api, "cancelResumeClose", {
                configurable: true,
                get() {
                    throw new Error("cancelResumeClose getter boom");
                },
                set(v) {
                    sets++;
                    stored = v;
                },
            });
            await api.resume();
            assert.equal(stored, "prior-cancel");
            assert.equal(sets, 0);
        }

        // 2e. Readable replacement cancelResumeClose is preserved across done() and finally.
        {
            const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
            const oldWs = { readyState: 1, close() {} };
            api.webSocket = oldWs;
            const replacement = () => {};
            api.prepare = async () => {
                api.cancelResumeClose = replacement;
                oldWs.onclose();
                return false;
            };
            await api.resume();
            assert.equal(api.cancelResumeClose, replacement);
        }
    }

    // 3. startIdleTimer() arm() and check(): store-then-throw rollback (readable/throwing getter, timer ID 0,
    //    initial arm & re-arm), readable replacement preservation, and unreadable check() clearing.
    {
        for (const startId of [11, 0]) {
            for (const getterThrows of [false, true]) {
                const cleared = [];
                let nextId = startId;
                const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
                    setTimeout: () => nextId++,
                    clearTimeout: (id) => cleared.push(id),
                    performance: { now: () => 1000 },
                });
                const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
                api.idleTimeoutMs = 5000;
                let stored = null;
                let sets = 0;
                Object.defineProperty(api, "idleTimer", {
                    configurable: true,
                    get() {
                        if (getterThrows) throw new Error("idleTimer getter boom");
                        return stored;
                    },
                    set(v) {
                        sets++;
                        stored = v;
                        if (v !== null) throw new Error("idle store-then-throw");
                    },
                });
                assert.throws(() => api.startIdleTimer(), /idle store-then-throw/);
                assert.equal(stored, null, `startId=${startId} getterThrows=${getterThrows}`);
                assert.deepEqual(cleared, [startId]);
                // clearIdleTimer() set #1 (null), arm() set #2 (startId, throws), rollback set #3 (null).
                assert.equal(sets, 3);
            }
        }

        // 3b. Re-entrant readable replacement installed inside idleTimer setter before throwing is preserved,
        //     while the local scheduled timer is still cleared.
        {
            const cleared = [];
            const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
                setTimeout: () => 15,
                clearTimeout: (id) => cleared.push(id),
                performance: { now: () => 1000 },
            });
            const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
            api.idleTimeoutMs = 5000;
            let stored = null;
            Object.defineProperty(api, "idleTimer", {
                configurable: true,
                get() {
                    return stored;
                },
                set(v) {
                    if (v === 15) {
                        stored = 999;
                        throw new Error("replaced then threw");
                    }
                    stored = v;
                },
            });
            assert.throws(() => api.startIdleTimer(), /replaced then threw/);
            assert.equal(stored, 999);
            assert.deepEqual(cleared, [15]);
        }

        // 3c. check() with throwing idleTimer getter clears the fired timer (including ID 0) even when
        //     idleTimeoutMs is turned off, and re-arm store-then-throw clears the re-armed slot.
        for (const startId of [33, 0]) {
            const timers = [];
            const cleared = [];
            let now = 1000;
            let nextId = startId;
            const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
                setTimeout: (fn) => {
                    const id = nextId++;
                    timers.push({ id, fn });
                    return id;
                },
                clearTimeout: (id) => cleared.push(id),
                performance: { now: () => now },
            });
            const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
            api.idleTimeoutMs = 5000;
            let stored = null;
            Object.defineProperty(api, "idleTimer", {
                configurable: true,
                get() {
                    throw new Error("idleTimer getter boom");
                },
                set(v) {
                    stored = v;
                },
            });
            api.startIdleTimer();
            assert.equal(stored, startId);
            api.idleTimeoutMs = 0;
            timers[0].fn();
            assert.equal(stored, null, `startId=${startId}: fired unreadable idleTimer cleared`);

            // Re-arm store-then-throw on check() clears backing slot, cancels timer, disconnects, and reports.
            api.idleTimeoutMs = 5000;
            api.startIdleTimer();
            const errors = [];
            let disconnected = 0;
            api.onErrorMessage = (msg) => errors.push(msg);
            api.disconnect = () => {
                disconnected++;
            };
            Object.defineProperty(api, "idleTimer", {
                configurable: true,
                get() {
                    return stored;
                },
                set(v) {
                    stored = v;
                    if (v !== null) throw new Error("rearm store-then-throw");
                },
            });
            now += 1000;
            timers[1].fn();
            assert.equal(stored, null);
            assert.deepEqual(cleared, [startId + 2]);
            assert.equal(disconnected, 1);
            assert.deepEqual(errors, ["Session idle timer failed: rearm store-then-throw"]);
        }

        // 3d. Synchronous setTimeout invoking check() before assignment does not overwrite an unreadable slot.
        {
            const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
                setTimeout: (fn) => {
                    fn();
                    return 50;
                },
                clearTimeout: () => {},
                performance: { now: () => 1000 },
            });
            const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
            api.clearIdleTimer = () => {};
            api.idleTimeoutMs = 5000;
            const writes = [];
            Object.defineProperty(api, "idleTimer", {
                configurable: true,
                get() {
                    throw new Error("idleTimer getter boom");
                },
                set(v) {
                    writes.push(v);
                },
            });
            api.disconnect = () => {};
            // Inside setTimeout, check() runs while idleTimeoutMs is 0 -> returns early; must not write null first.
            let reads = 0;
            Object.defineProperty(api, "idleTimeoutMs", {
                configurable: true,
                get() {
                    reads++;
                    return reads === 1 ? 5000 : 0;
                },
            });
            api.startIdleTimer();
            assert.deepEqual(writes, [50]);
        }
    }

    // 4. updateBandwidthUsage(): store-then-throw rollback (readable/throwing getter, interval ID 0),
    //    readable replacement preservation, and always-throwing setter + clearInterval error isolation.
    {
        for (const startId of [22, 0]) {
            for (const getterThrows of [false, true]) {
                const cleared = [];
                const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
                    setInterval: () => startId,
                    clearInterval: (id) => cleared.push(id),
                });
                const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
                let stored = null;
                let sets = 0;
                Object.defineProperty(api, "intervalId", {
                    configurable: true,
                    get() {
                        if (getterThrows) throw new Error("intervalId getter boom");
                        return stored;
                    },
                    set(v) {
                        sets++;
                        stored = v;
                        if (v !== null) throw new Error("interval store-then-throw");
                    },
                });
                assert.throws(() => api.updateBandwidthUsage(), /interval store-then-throw/);
                assert.equal(stored, null, `startId=${startId} getterThrows=${getterThrows}`);
                assert.deepEqual(cleared, [startId]);
                assert.equal(sets, 2);
            }
        }

        // 4b. Re-entrant readable replacement installed inside intervalId setter before throwing is preserved,
        //     while the local scheduled interval is still cleared.
        {
            const cleared = [];
            const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
                setInterval: () => 25,
                clearInterval: (id) => cleared.push(id),
            });
            const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
            let stored = null;
            Object.defineProperty(api, "intervalId", {
                configurable: true,
                get() {
                    return stored;
                },
                set(v) {
                    if (v === 25) {
                        stored = 777;
                        throw new Error("interval replaced then threw");
                    }
                    stored = v;
                },
            });
            assert.throws(() => api.updateBandwidthUsage(), /interval replaced then threw/);
            assert.equal(stored, 777);
            assert.deepEqual(cleared, [25]);
        }

        // 4c. Always-throwing intervalId setter + throwing clearInterval still cancels and rethrows original error.
        {
            const cleared = [];
            const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
                setInterval: () => 0,
                clearInterval: (id) => {
                    cleared.push(id);
                    throw new Error("clearInterval boom");
                },
            });
            const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
            const setterErr = new Error("always-throw intervalId");
            Object.defineProperty(api, "intervalId", {
                configurable: true,
                get() {
                    throw new Error("intervalId getter boom");
                },
                set() {
                    throw setterErr;
                },
            });
            assert.throws(() => api.updateBandwidthUsage(), (err) => err === setterErr);
            assert.deepEqual(cleared, [0]);
        }
    }

    // 5. setupWebSocketToService() setupTimer callback clears unreadable setupTimer (including ID 0)
    //    while preserving readable replacements.
    {
        for (const startId of [44, 0]) {
            const timers = [];
            class FakeWS {
                constructor() {
                    this.readyState = 1;
                    this.send = () => {};
                }
                close() {}
            }
            FakeWS.CLOSED = 3;
            const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
                WebSocket: FakeWS,
                setTimeout: (fn) => {
                    timers.push(fn);
                    return startId;
                },
                clearTimeout: () => {},
            });
            const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
            api.transportMode = "webrtc";
            let stored = null;
            Object.defineProperty(api, "setupTimer", {
                configurable: true,
                get() {
                    throw new Error("setupTimer getter boom");
                },
                set(v) {
                    stored = v;
                },
            });
            api.setupWebSocketToService();
            assert.equal(stored, startId);
            api.isSetupComplete = true;
            timers[0]();
            assert.equal(stored, null, `startId=${startId}: fired unreadable setupTimer cleared`);
        }

        // Readable replacement setupTimer is preserved when stale timer fires.
        {
            const timers = [];
            class FakeWS {
                constructor() {
                    this.readyState = 1;
                    this.send = () => {};
                }
                close() {}
            }
            FakeWS.CLOSED = 3;
            const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
                WebSocket: FakeWS,
                setTimeout: (fn) => {
                    timers.push(fn);
                    return 45;
                },
                clearTimeout: () => {},
            });
            const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
            api.transportMode = "webrtc";
            api.setupWebSocketToService();
            api.isSetupComplete = true;
            api.setupTimer = 888;
            timers[0]();
            assert.equal(api.setupTimer, 888);
        }
    }
});

test("setupWebSocketToService() re-checks ownership across re-entrant teardown, timer, and nested setup callbacks", async () => {
    const makeHarness = (hooks = {}) => {
        let nextTimerId = hooks.startTimerId ?? 0;
        let nextIntervalId = hooks.startIntervalId ?? 0;
        const activeTimers = new Set();
        const clearedTimers = [];
        const timerCallbacks = new Map();
        const activeIntervals = new Set();
        const clearedIntervals = [];
        const sockets = [];
        let abandonCalls = 0;

        class TrackingWS {
            constructor(url) {
                this.url = String(url);
                this.readyState = hooks.initialReadyState ?? TrackingWS.OPEN;
                this.closedWith = [];
                this.onopen = null;
                this.onclose = null;
                this.onerror = null;
                this.onmessage = null;
                this.send = () => {};
                sockets.push(this);
                if (hooks.onNewWebSocket) hooks.onNewWebSocket(this, sockets.length);
            }
            close(code) {
                this.closedWith.push(code);
                this.readyState = TrackingWS.CLOSED;
            }
        }
        TrackingWS.CONNECTING = 0;
        TrackingWS.OPEN = 1;
        TrackingWS.CLOSING = 2;
        TrackingWS.CLOSED = 3;

        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: TrackingWS,
            performance: { now: () => 1000 },
            fetch: async () => ({
                ok: true,
                status: 200,
                headers: { get: () => "application/json" },
                json: async () => ({ project_id: "p1", idle_timeout_s: 60 }),
            }),
            setTimeout: (fn, ms) => {
                const id = nextTimerId++;
                activeTimers.add(id);
                timerCallbacks.set(id, { fn, ms });
                if (hooks.onSetTimeout) hooks.onSetTimeout(id, fn, ms);
                return id;
            },
            clearTimeout: (id) => {
                clearedTimers.push(id);
                activeTimers.delete(id);
            },
            setInterval: (fn, ms) => {
                const id = nextIntervalId++;
                activeIntervals.add(id);
                if (hooks.onSetInterval) hooks.onSetInterval(id, fn, ms);
                return id;
            },
            clearInterval: (id) => {
                clearedIntervals.push(id);
                activeIntervals.delete(id);
            },
        });
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.transportMode = "websocket";
        api.sessionId = "sid-1";
        api.abandonSession = () => {
            abandonCalls++;
        };
        return {
            api,
            sockets,
            activeTimers,
            clearedTimers,
            timerCallbacks,
            activeIntervals,
            clearedIntervals,
            getAbandonCalls: () => abandonCalls,
        };
    };

    // 1. Re-entrant disconnect() inside clearSetupTimer() skips setTimeout() and updateBandwidthUsage().
    {
        const h = makeHarness();
        const origClear = h.api.clearSetupTimer;
        let ran = false;
        h.api.clearSetupTimer = function () {
            origClear.call(this);
            if (!ran) {
                ran = true;
                this.disconnect();
            }
        };
        h.api.setupWebSocketToService();
        assert.equal(h.api.webSocket, null);
        assert.equal(h.api.setupTimer, null);
        assert.equal(h.api.intervalId, null);
        assert.equal(h.activeTimers.size, 0);
        assert.equal(h.activeIntervals.size, 0);
        assert.equal(h.sockets.length, 1);
        assert.deepEqual(h.sockets[0].closedWith, [1000]);
    }

    // 2. Re-entrant disconnect() inside setTimeout() (including timer ID 0) cancels setupTimer once,
    //    avoids double-closing the socket, and skips updateBandwidthUsage().
    {
        let apiRef;
        let ran = false;
        const h = makeHarness({
            startTimerId: 0,
            onSetTimeout: () => {
                if (!ran) {
                    ran = true;
                    apiRef.disconnect();
                }
            },
        });
        apiRef = h.api;
        h.api.setupWebSocketToService();
        assert.equal(h.api.webSocket, null);
        assert.equal(h.api.setupTimer, null);
        assert.equal(h.api.intervalId, null);
        assert.deepEqual([...h.activeTimers], []);
        assert.deepEqual(h.clearedTimers, [0]);
        assert.deepEqual([...h.activeIntervals], []);
        assert.deepEqual(h.sockets[0].closedWith, [1000]);
    }

    // 3. Re-entrant clearSetupTimer() (without disconnect) inside setTimeout() cancels setupTimer
    //    once and leaves setupTimer null while still completing WebSocket wiring and bandwidth polling.
    {
        let apiRef;
        let ran = false;
        const h = makeHarness({
            startTimerId: 0,
            onSetTimeout: () => {
                if (!ran) {
                    ran = true;
                    apiRef.clearSetupTimer();
                }
            },
        });
        apiRef = h.api;
        h.api.setupWebSocketToService();
        assert.equal(h.api.webSocket, h.sockets[0]);
        assert.equal(h.api.setupTimer, null);
        assert.equal(h.api.intervalId, 0);
        assert.deepEqual([...h.activeTimers], []);
        assert.deepEqual(h.clearedTimers, [0]);
        assert.deepEqual([...h.activeIntervals], [0]);
        h.api.disconnect();
    }

    // 4. Re-entrant disconnect() inside setupTimer setter (both store-before-disconnect and
    //    disconnect-before-store, plus throwing setter) avoids leaks and avoids double-clearing/double-closing.
    {
        // 4a. Store before disconnect: clearSetupTimer() clears timer once; rollback does not double-clear.
        const h1 = makeHarness({ startTimerId: 0 });
        let stored1 = null;
        let triggered1 = false;
        Object.defineProperty(h1.api, "setupTimer", {
            configurable: true,
            get: () => stored1,
            set(v) {
                stored1 = v;
                if (!triggered1 && v !== null) {
                    triggered1 = true;
                    h1.api.disconnect();
                }
            },
        });
        h1.api.setupWebSocketToService();
        assert.equal(stored1, null);
        assert.equal(h1.api.webSocket, null);
        assert.equal(h1.api.intervalId, null);
        assert.deepEqual(h1.clearedTimers, [0]);
        assert.deepEqual(h1.sockets[0].closedWith, [1000]);

        // 4b. Disconnect before store: clearSetupTimer() misses v; rollback clears field & timer once.
        const h2 = makeHarness({ startTimerId: 0 });
        let stored2 = null;
        let triggered2 = false;
        Object.defineProperty(h2.api, "setupTimer", {
            configurable: true,
            get: () => stored2,
            set(v) {
                if (!triggered2 && v !== null) {
                    triggered2 = true;
                    h2.api.disconnect();
                }
                stored2 = v;
            },
        });
        h2.api.setupWebSocketToService();
        assert.equal(stored2, null);
        assert.equal(h2.api.webSocket, null);
        assert.equal(h2.api.intervalId, null);
        assert.deepEqual(h2.clearedTimers, [0]);
        assert.deepEqual(h2.sockets[0].closedWith, [1000]);

        // 4c. Store, disconnect, then throw: rethrows original error without double-clearing or double-closing.
        const h3 = makeHarness({ startTimerId: 0 });
        let stored3 = null;
        let triggered3 = false;
        const setterErr = new Error("setupTimer setter boom");
        Object.defineProperty(h3.api, "setupTimer", {
            configurable: true,
            get: () => stored3,
            set(v) {
                stored3 = v;
                if (!triggered3 && v !== null) {
                    triggered3 = true;
                    h3.api.disconnect();
                    throw setterErr;
                }
            },
        });
        assert.throws(() => h3.api.setupWebSocketToService(), (err) => err === setterErr);
        assert.equal(stored3, null);
        assert.deepEqual(h3.clearedTimers, [0]);
        assert.deepEqual(h3.sockets[0].closedWith, [1000]);
    }

    // 5. Re-entrant nested setupWebSocketToService() inside new WebSocket() or setTimeout() preserves
    //    the inner replacement socket, setupTimer, and bandwidth interval while cleaning up outer resources once.
    {
        let apiRef;
        let nestedOnce = false;
        const h = makeHarness({
            startTimerId: 10,
            startIntervalId: 20,
            onNewWebSocket: (_ws, count) => {
                if (count === 1 && !nestedOnce) {
                    nestedOnce = true;
                    apiRef.sessionId = "sid-inner";
                    apiRef.setupWebSocketToService();
                }
            },
        });
        apiRef = h.api;
        h.api.setupWebSocketToService();
        assert.equal(h.sockets.length, 2);
        assert.equal(h.api.webSocket, h.sockets[1]);
        assert.equal(h.api.setupTimer, 10);
        assert.equal(h.api.intervalId, 20);
        assert.deepEqual(h.sockets[0].closedWith, [1000]);
        assert.deepEqual(h.sockets[1].closedWith, []);
        h.api.disconnect();
    }
    {
        let apiRef;
        let nestedOnce = false;
        const h = makeHarness({
            startTimerId: 10,
            startIntervalId: 20,
            onSetTimeout: () => {
                if (!nestedOnce) {
                    nestedOnce = true;
                    apiRef.sessionId = "sid-inner-2";
                    apiRef.setupWebSocketToService();
                }
            },
        });
        apiRef = h.api;
        h.api.setupWebSocketToService();
        assert.equal(h.sockets.length, 2);
        assert.equal(h.api.webSocket, h.sockets[1]);
        assert.equal(h.api.setupTimer, 11);
        assert.equal(h.api.intervalId, 20);
        assert.deepEqual([...h.activeTimers], [11]);
        assert.deepEqual(h.clearedTimers, [10]);
        assert.deepEqual(h.sockets[0].closedWith, [1000]);
        assert.deepEqual(h.sockets[1].closedWith, []);
        h.api.disconnect();
    }

    // 6. Re-entrant disconnect() inside transportMode getter rolls back setupTimer and webSocket
    //    without starting bandwidth polling.
    {
        const h = makeHarness({ startTimerId: 0 });
        let disconnected = false;
        Object.defineProperty(h.api, "transportMode", {
            configurable: true,
            get() {
                if (!disconnected) {
                    disconnected = true;
                    h.api.disconnect();
                }
                return "websocket";
            },
        });
        h.api.setupWebSocketToService();
        assert.equal(h.api.webSocket, null);
        assert.equal(h.api.setupTimer, null);
        assert.equal(h.api.intervalId, null);
        assert.deepEqual(h.clearedTimers, [0]);
        assert.deepEqual([...h.activeIntervals], []);
        assert.deepEqual(h.sockets[0].closedWith, [1000]);
    }

    // 7. Re-entrant disconnect() inside setupWebSocketToService() during connect() and resume()
    //    does not arm idleTimer afterward.
    {
        let apiRef;
        let disconnected = false;
        const h = makeHarness({
            startTimerId: 1,
            onSetTimeout: () => {
                if (!disconnected) {
                    disconnected = true;
                    apiRef.disconnect();
                }
            },
        });
        apiRef = h.api;
        await h.api.connect();
        assert.equal(h.api.webSocket, null);
        assert.equal(h.api.setupTimer, null);
        assert.equal(h.api.idleTimer, null);
        assert.equal(h.api.intervalId, null);
        assert.deepEqual([...h.activeTimers], []);
        assert.deepEqual([...h.activeIntervals], []);
    }

    // 8. Stale setupTimer callback fired manually after clearSetupTimer() is a no-op.
    {
        const h = makeHarness({ startTimerId: 5 });
        const errors = [];
        h.api.onErrorMessage = (m) => errors.push(m);
        h.api.setupWebSocketToService();
        const cb = h.timerCallbacks.get(5).fn;
        h.api.clearSetupTimer();
        cb();
        assert.equal(h.api.webSocket, h.sockets[0]);
        assert.deepEqual(errors, []);
        h.api.disconnect();
    }
});

test("startIdleTimer() re-checks ownership across re-entrant clear, disconnect, clock, and nested start callbacks", () => {
    const makeHarness = (hooks = {}) => {
        let now = hooks.startNow ?? 10000;
        let nextTimerId = hooks.startTimerId ?? 0;
        const activeTimers = new Set();
        const clearedTimers = [];
        const timerCallbacks = new Map();

        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            performance: {
                now: () => {
                    if (hooks.onNow) hooks.onNow();
                    return now;
                },
            },
            setTimeout: (fn, ms) => {
                const id = nextTimerId++;
                activeTimers.add(id);
                timerCallbacks.set(id, { fn, ms });
                if (hooks.onSetTimeout) hooks.onSetTimeout(id, fn, ms);
                return id;
            },
            clearTimeout: (id) => {
                clearedTimers.push(id);
                activeTimers.delete(id);
            },
        });
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.idleTimeoutMs = 5000;
        return {
            api,
            activeTimers,
            clearedTimers,
            timerCallbacks,
            advance(ms) {
                now += ms;
            },
        };
    };

    // 1. Re-entrant clearIdleTimer() and disconnect() inside setTimeout() (including timer ID 0)
    //    cancel the scheduled timer once and leave idleTimer null.
    for (const action of ["clearIdleTimer", "disconnect"]) {
        let apiRef;
        let ran = false;
        const h = makeHarness({
            startTimerId: 0,
            onSetTimeout: () => {
                if (!ran) {
                    ran = true;
                    apiRef[action]();
                }
            },
        });
        apiRef = h.api;
        h.api.startIdleTimer();
        assert.equal(h.api.idleTimer, null, `${action}: idleTimer must stay null`);
        assert.deepEqual([...h.activeTimers], [], `${action}: no leaked timer`);
        assert.deepEqual(h.clearedTimers, [0], `${action}: cleared once`);
    }

    // 2. Re-entrant clearIdleTimer() inside performance.now() stops arming before setTimeout().
    {
        let apiRef;
        let ran = false;
        const h = makeHarness({
            onNow: () => {
                if (!ran) {
                    ran = true;
                    apiRef.clearIdleTimer();
                }
            },
        });
        apiRef = h.api;
        h.api.startIdleTimer();
        assert.equal(h.api.idleTimer, null);
        assert.equal(h.timerCallbacks.size, 0);
        assert.deepEqual([...h.activeTimers], []);
    }

    // 3. Re-entrant clearIdleTimer() inside idleTimer setter:
    //    3a. store-before-clear does not double-clear;
    //    3b. clear-before-store rolls back field and cancels timer once;
    //    3c. store-then-clear-then-throw preserves original error without double-clearing.
    {
        const h1 = makeHarness({ startTimerId: 0 });
        let stored1 = null;
        let triggered1 = false;
        Object.defineProperty(h1.api, "idleTimer", {
            configurable: true,
            get: () => stored1,
            set(v) {
                stored1 = v;
                if (!triggered1 && v !== null) {
                    triggered1 = true;
                    h1.api.clearIdleTimer();
                }
            },
        });
        h1.api.startIdleTimer();
        assert.equal(stored1, null);
        assert.deepEqual([...h1.activeTimers], []);
        assert.deepEqual(h1.clearedTimers, [0]);

        const h2 = makeHarness({ startTimerId: 0 });
        let stored2 = null;
        let triggered2 = false;
        Object.defineProperty(h2.api, "idleTimer", {
            configurable: true,
            get: () => stored2,
            set(v) {
                if (!triggered2 && v !== null) {
                    triggered2 = true;
                    h2.api.clearIdleTimer();
                }
                stored2 = v;
            },
        });
        h2.api.startIdleTimer();
        assert.equal(stored2, null);
        assert.deepEqual([...h2.activeTimers], []);
        assert.deepEqual(h2.clearedTimers, [0]);

        const h3 = makeHarness({ startTimerId: 0 });
        let stored3 = null;
        let triggered3 = false;
        const setterErr = new Error("idleTimer setter boom");
        Object.defineProperty(h3.api, "idleTimer", {
            configurable: true,
            get: () => stored3,
            set(v) {
                stored3 = v;
                if (!triggered3 && v !== null) {
                    triggered3 = true;
                    h3.api.clearIdleTimer();
                    throw setterErr;
                }
            },
        });
        assert.throws(() => h3.api.startIdleTimer(), (err) => err === setterErr);
        assert.equal(stored3, null);
        assert.deepEqual([...h3.activeTimers], []);
        assert.deepEqual(h3.clearedTimers, [0]);
    }

    // 4. Re-entrant nested startIdleTimer() inside setTimeout() or idleTimer setter preserves the
    //    inner replacement timer and cancels only the superseded outer timer.
    {
        let apiRef;
        let nested = false;
        const h = makeHarness({
            startTimerId: 10,
            onSetTimeout: () => {
                if (!nested) {
                    nested = true;
                    apiRef.startIdleTimer();
                }
            },
        });
        apiRef = h.api;
        h.api.startIdleTimer();
        assert.equal(h.api.idleTimer, 11);
        assert.deepEqual([...h.activeTimers], [11]);
        assert.deepEqual(h.clearedTimers, [10]);
        h.api.clearIdleTimer();
    }

    // 5. Re-entrant clearIdleTimer() inside check() (during performance.now() or re-arm setTimeout())
    //    does not leak a timer, and a stale check() callback after clearIdleTimer() is a no-op.
    {
        let apiRef;
        let clearOnSecondNow = false;
        let nowCalls = 0;
        const h = makeHarness({
            startTimerId: 1,
            onNow: () => {
                nowCalls++;
                if (clearOnSecondNow && nowCalls === 2) {
                    apiRef.clearIdleTimer();
                }
            },
        });
        apiRef = h.api;
        const idleEvents = [];
        h.api.onIdleTimeout = (m) => idleEvents.push(m);
        h.api.startIdleTimer();
        assert.equal(h.api.idleTimer, 1);
        clearOnSecondNow = true;
        h.advance(1000);
        h.activeTimers.delete(1);
        h.timerCallbacks.get(1).fn();
        assert.equal(h.api.idleTimer, null);
        assert.equal(h.timerCallbacks.size, 1);
        assert.deepEqual([...h.activeTimers], []);
        assert.deepEqual(idleEvents, []);

        // Firing the stale check() callback again after clearIdleTimer() does nothing.
        h.advance(60000);
        h.timerCallbacks.get(1).fn();
        assert.equal(h.api.idleTimer, null);
        assert.equal(h.timerCallbacks.size, 1);
        assert.deepEqual(idleEvents, []);
    }
});

test("updateBandwidthUsage() re-checks ownership across re-entrant stop, disconnect, and nested start callbacks", () => {
    const makeHarness = (hooks = {}) => {
        let nextIntervalId = hooks.startIntervalId ?? 0;
        const activeIntervals = new Set();
        const clearedIntervals = [];
        const intervalCallbacks = new Map();
        const dom = {
            "upload-speed": { textContent: "0.00" },
            "download-speed": { textContent: "0.00" },
        };

        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            document: { getElementById: (id) => dom[id] || null },
            setInterval: (fn, ms) => {
                const id = nextIntervalId++;
                activeIntervals.add(id);
                intervalCallbacks.set(id, { fn, ms });
                if (hooks.onSetInterval) hooks.onSetInterval(id, fn, ms);
                return id;
            },
            clearInterval: (id) => {
                clearedIntervals.push(id);
                activeIntervals.delete(id);
            },
        });
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        return {
            api,
            dom,
            activeIntervals,
            clearedIntervals,
            intervalCallbacks,
        };
    };

    // 1. Re-entrant stopUpdateBandwidthUsage() and disconnect() inside setInterval() (including ID 0)
    //    cancel the scheduled interval once and leave intervalId null.
    for (const action of ["stopUpdateBandwidthUsage", "disconnect"]) {
        let apiRef;
        let ran = false;
        const h = makeHarness({
            startIntervalId: 0,
            onSetInterval: () => {
                if (!ran) {
                    ran = true;
                    apiRef[action]();
                }
            },
        });
        apiRef = h.api;
        h.api.updateBandwidthUsage();
        assert.equal(h.api.intervalId, null, `${action}: intervalId must stay null`);
        assert.deepEqual([...h.activeIntervals], [], `${action}: no leaked interval`);
        assert.deepEqual(h.clearedIntervals, [0], `${action}: cleared once`);
    }

    // 2. Re-entrant stopUpdateBandwidthUsage() inside intervalMs getter stops before setInterval().
    {
        const h = makeHarness({ startIntervalId: 0 });
        let stopped = false;
        Object.defineProperty(h.api, "intervalMs", {
            configurable: true,
            get() {
                if (!stopped) {
                    stopped = true;
                    h.api.stopUpdateBandwidthUsage();
                }
                return 2000;
            },
        });
        h.api.updateBandwidthUsage();
        assert.equal(h.api.intervalId, null);
        assert.equal(h.intervalCallbacks.size, 0);
        assert.deepEqual([...h.activeIntervals], []);
    }

    // 3. Re-entrant stopUpdateBandwidthUsage() inside intervalId setter:
    //    3a. store-before-stop does not double-clear;
    //    3b. stop-before-store clears field and cancels interval once;
    //    3c. store-then-stop-then-throw preserves error without double-clearing.
    {
        const h1 = makeHarness({ startIntervalId: 0 });
        let stored1 = null;
        let triggered1 = false;
        Object.defineProperty(h1.api, "intervalId", {
            configurable: true,
            get: () => stored1,
            set(v) {
                stored1 = v;
                if (!triggered1 && v !== null) {
                    triggered1 = true;
                    h1.api.stopUpdateBandwidthUsage();
                }
            },
        });
        h1.api.updateBandwidthUsage();
        assert.equal(stored1, null);
        assert.deepEqual([...h1.activeIntervals], []);
        assert.deepEqual(h1.clearedIntervals, [0]);

        const h2 = makeHarness({ startIntervalId: 0 });
        let stored2 = null;
        let triggered2 = false;
        Object.defineProperty(h2.api, "intervalId", {
            configurable: true,
            get: () => stored2,
            set(v) {
                if (!triggered2 && v !== null) {
                    triggered2 = true;
                    h2.api.stopUpdateBandwidthUsage();
                }
                stored2 = v;
            },
        });
        h2.api.updateBandwidthUsage();
        assert.equal(stored2, null);
        assert.deepEqual([...h2.activeIntervals], []);
        assert.deepEqual(h2.clearedIntervals, [0]);

        const h3 = makeHarness({ startIntervalId: 0 });
        let stored3 = null;
        let triggered3 = false;
        const setterErr = new Error("intervalId setter boom");
        Object.defineProperty(h3.api, "intervalId", {
            configurable: true,
            get: () => stored3,
            set(v) {
                stored3 = v;
                if (!triggered3 && v !== null) {
                    triggered3 = true;
                    h3.api.stopUpdateBandwidthUsage();
                    throw setterErr;
                }
            },
        });
        assert.throws(() => h3.api.updateBandwidthUsage(), (err) => err === setterErr);
        assert.equal(stored3, null);
        assert.deepEqual([...h3.activeIntervals], []);
        assert.deepEqual(h3.clearedIntervals, [0]);
    }

    // 4. Re-entrant nested updateBandwidthUsage() inside setInterval() preserves the inner replacement
    //    interval and cancels only the superseded outer interval; duplicate no-op updateBandwidthUsage()
    //    while already running keeps ticks working; stale ticks after stopUpdateBandwidthUsage() are no-ops.
    {
        let apiRef;
        let nested = false;
        const h = makeHarness({
            startIntervalId: 10,
            onSetInterval: () => {
                if (!nested) {
                    nested = true;
                    apiRef.updateBandwidthUsage();
                }
            },
        });
        apiRef = h.api;
        h.api.updateBandwidthUsage();
        assert.equal(h.api.intervalId, 11);
        assert.deepEqual([...h.activeIntervals], [11]);
        assert.deepEqual(h.clearedIntervals, [10]);

        // No-op duplicate updateBandwidthUsage() must not supersede the active interval's ticks.
        h.api.updateBandwidthUsage();
        assert.equal(h.api.intervalId, 11);
        h.api.bytesOut = 2048;
        h.api.bytesIn = 1024;
        h.intervalCallbacks.get(11).fn();
        assert.equal(h.dom["upload-speed"].textContent, "1.00");
        assert.equal(h.dom["download-speed"].textContent, "0.50");
        assert.equal(h.api.bytesOut, 0);
        assert.equal(h.api.bytesIn, 0);

        // Stale tick fired after stopUpdateBandwidthUsage() is ignored.
        h.api.stopUpdateBandwidthUsage();
        h.api.bytesOut = 4096;
        h.api.bytesIn = 2048;
        h.intervalCallbacks.get(11).fn();
        assert.equal(h.dom["upload-speed"].textContent, "0.00");
        assert.equal(h.dom["download-speed"].textContent, "0.00");
        assert.equal(h.api.bytesOut, 4096);
        assert.equal(h.api.bytesIn, 2048);
    }
});

test("prepare() re-checks cancellation and replacement ownership across re-entrant callbacks", async () => {
    const makeHarness = () => {
        const createdControllers = [];
        class TrackingAbortController extends AbortController {
            constructor() {
                super();
                this.abortCalls = 0;
                createdControllers.push(this);
            }
            abort(...args) {
                this.abortCalls++;
                return super.abort(...args);
            }
        }
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            AbortController: TrackingAbortController,
            document: { getElementById: () => null },
        });
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        const errors = [];
        const abandoned = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        api.abandonSession = (id) => abandoned.push(id);
        return { ctx, api, errors, abandoned, createdControllers };
    };

    // 1a. Re-entrant cancelPrepare() inside previousController's abort listener skips initBackendService(),
    //     avoids mutating location/endPoint or reporting "cancelled", and does not double-abort nextController.
    {
        const { api, errors, createdControllers } = makeHarness();
        const prev = new AbortController();
        prev.signal.addEventListener("abort", () => {
            api.cancelPrepare();
        });
        api.prepareController = prev;
        api.model = "gemini-3.5-live-early-exp";
        api.setApiHost("prod-us-rep");
        const locBefore = api.location;
        const endPointBefore = api.endPoint;
        let initCalls = 0;
        const origInit = api.initBackendService.bind(api);
        api.initBackendService = async (...args) => {
            initCalls++;
            return origInit(...args);
        };
        const ok = await api.prepare();
        assert.equal(ok, false);
        assert.equal(initCalls, 0);
        assert.equal(api.location, locBefore);
        assert.equal(api.endPoint, endPointBefore);
        assert.deepEqual(errors, []);
        assert.equal(api.prepareController, null);
        assert.equal(createdControllers.length, 1);
        assert.equal(createdControllers[0].abortCalls, 1);
        assert.equal(createdControllers[0].signal.aborted, true);
    }

    // 1b. Re-entrant disconnect() inside sessionId getter on non-writable connectAttempt aborts
    //     nextController once, leaves prepareController untouched, and skips initBackendService().
    {
        const { api, errors, createdControllers } = makeHarness();
        let reads = 0;
        Object.defineProperty(api, "sessionId", {
            configurable: true,
            get() {
                reads++;
                if (reads === 1) {
                    api.disconnect();
                }
                return "s-frozen";
            },
        });
        Object.defineProperty(api, "connectAttempt", {
            configurable: true,
            value: 0,
            writable: false,
        });
        let controllerSets = 0;
        Object.defineProperty(api, "prepareController", {
            configurable: true,
            get() {
                return null;
            },
            set() {
                controllerSets++;
            },
        });
        let initCalls = 0;
        api.initBackendService = async () => {
            initCalls++;
            return { project_id: "p", idle_timeout_s: 0 };
        };
        const ok = await api.prepare(0);
        assert.equal(ok, false);
        assert.equal(initCalls, 0);
        assert.equal(controllerSets, 1); // Only disconnect()->cancelPrepare() cleared it; prepare() never wrote it.
        assert.deepEqual(errors, []);
        assert.equal(createdControllers.length, 1);
        assert.equal(createdControllers[0].abortCalls, 1);
    }

    // 1c. Re-entrant cancelPrepare() / disconnect() inside prepareController setter (before-store,
    //     after-store, and store-then-throw) aborts each controller once, clears owned slot, and returns false.
    for (const mode of ["before-store", "after-store", "store-then-throw"]) {
        const { api, errors, createdControllers } = makeHarness();
        let prevAborts = 0;
        let stored = { abort: () => prevAborts++ };
        let triggered = false;
        Object.defineProperty(api, "prepareController", {
            configurable: true,
            get: () => stored,
            set(value) {
                if (!triggered && value !== null) {
                    triggered = true;
                    if (mode === "before-store") {
                        api.cancelPrepare();
                        stored = value;
                    } else if (mode === "after-store") {
                        stored = value;
                        api.cancelPrepare();
                    } else {
                        stored = value;
                        api.disconnect();
                        throw new Error("prepareController setter boom");
                    }
                    return;
                }
                stored = value;
            },
        });
        let initCalls = 0;
        api.initBackendService = async () => {
            initCalls++;
            return { project_id: "p", idle_timeout_s: 0 };
        };
        const ok = await api.prepare();
        assert.equal(ok, false, mode);
        assert.equal(initCalls, 0, mode);
        assert.equal(stored, null, mode);
        assert.equal(prevAborts, 1, `${mode}: previousController aborted once`);
        assert.equal(createdControllers.length, 1, mode);
        assert.equal(createdControllers[0].abortCalls, 1, `${mode}: nextController aborted once`);
        assert.deepEqual(errors, [], mode);
    }

    // 1d. Re-entrant nested prepare() inside previousController abort listener preserves the inner
    //     replacement prepareController for both readable and throwing prepareController getters.
    for (const getterThrows of [false, true]) {
        const { api, errors, createdControllers } = makeHarness();
        const innerDeferred = Promise.withResolvers();
        let nestedPromise = null;
        let stored = null;
        let throwOnGet = false;
        const prev = new AbortController();
        prev.signal.addEventListener("abort", () => {
            if (!nestedPromise) {
                if (getterThrows) throwOnGet = true;
                nestedPromise = api.prepare();
            }
        });
        stored = prev;
        Object.defineProperty(api, "prepareController", {
            configurable: true,
            get() {
                if (throwOnGet) throw new Error("prepareController getter boom");
                return stored;
            },
            set(value) {
                stored = value;
            },
        });
        let initCalls = 0;
        api.initBackendService = async () => {
            initCalls++;
            return innerDeferred.promise;
        };
        api.setupFuncDeclarationToService = async () => {};

        const outerOk = await api.prepare();
        assert.equal(outerOk, false, `getterThrows=${getterThrows}`);
        assert.equal(initCalls, 1, `getterThrows=${getterThrows}`);
        assert.equal(createdControllers.length, 2, `getterThrows=${getterThrows}`);
        assert.equal(createdControllers[0].abortCalls, 1, `getterThrows=${getterThrows}: outer aborted once`);
        assert.equal(createdControllers[1].abortCalls, 0, `getterThrows=${getterThrows}: inner still active`);
        assert.equal(stored, createdControllers[1], `getterThrows=${getterThrows}: inner slot preserved`);
        assert.deepEqual(errors, [], `getterThrows=${getterThrows}`);

        innerDeferred.resolve({ project_id: "p-inner", idle_timeout_s: 0 });
        assert.equal(await nestedPromise, true, `getterThrows=${getterThrows}`);
        assert.equal(stored, null, `getterThrows=${getterThrows}`);
    }

    // 1e. Re-entrant cancelPrepare() inside setProjectId() or idleTimeoutMs setter after initBackendService()
    //     abandons the created session, skips setupFuncDeclarationToService(), and returns false.
    for (const hook of ["setProjectId", "idleTimeoutMs"]) {
        const { api, errors, abandoned } = makeHarness();
        api.sessionId = `s-post-init-${hook}`;
        api.initBackendService = async () => ({ project_id: "p-new", idle_timeout_s: 30 });
        let fcCalls = 0;
        api.setupFuncDeclarationToService = async () => {
            fcCalls++;
        };
        if (hook === "setProjectId") {
            api.setProjectId = () => {
                api.cancelPrepare();
            };
        } else {
            let val = 0;
            Object.defineProperty(api, "idleTimeoutMs", {
                configurable: true,
                get: () => val,
                set(v) {
                    val = v;
                    api.cancelPrepare();
                },
            });
        }
        const ok = await api.prepare();
        assert.equal(ok, false, hook);
        assert.equal(fcCalls, 0, hook);
        assert.deepEqual(abandoned, [`s-post-init-${hook}`], hook);
        assert.deepEqual(errors, [], hook);
    }
});

test("resume() re-checks cancellation and replacement ownership across oldWebSocket.close() and cancelResumeClose callbacks", async () => {
    const makeHarness = () => {
        const sockets = [];
        class FakeWebSocket {
            static CONNECTING = 0;
            static OPEN = 1;
            static CLOSING = 2;
            static CLOSED = 3;
            constructor(url) {
                this.url = String(url);
                this.readyState = FakeWebSocket.OPEN;
                this.onopen = null;
                this.onmessage = null;
                this.onclose = null;
                this.onerror = null;
                this.closedWith = [];
                sockets.push(this);
            }
            close(code) {
                this.closedWith.push(code);
            }
            send() {}
        }
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: FakeWebSocket,
            AbortController,
            setTimeout: () => 1,
            clearTimeout: () => {},
            setInterval: () => 1,
            clearInterval: () => {},
            document: { getElementById: () => null },
        });
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        const errors = [];
        const abandoned = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        api.abandonSession = (id) => abandoned.push(id);
        return { ctx, api, FakeWebSocket, sockets, errors, abandoned };
    };

    // 2a. Re-entrant disconnect() or cancelPrepare() inside oldWebSocket.close() settles resume()
    //     immediately without hanging, leaves cancelResumeClose null, and skips prepare().
    for (const action of ["disconnect", "cancelPrepare", "disconnect-nonwritable-attempt"]) {
        const { api, FakeWebSocket, errors } = makeHarness();
        let prepareCalls = 0;
        api.prepare = async () => {
            prepareCalls++;
            return true;
        };
        let attemptVal = 0;
        let lockAttempt = false;
        if (action === "disconnect-nonwritable-attempt") {
            Object.defineProperty(api, "connectAttempt", {
                configurable: true,
                get: () => attemptVal,
                set(v) {
                    if (lockAttempt) throw new TypeError("connectAttempt read-only");
                    attemptVal = v;
                },
            });
        }
        const oldWs = {
            readyState: FakeWebSocket.OPEN,
            onopen: null,
            onmessage: null,
            onclose: null,
            onerror: null,
            close() {
                if (action === "cancelPrepare") {
                    api.cancelPrepare();
                } else {
                    if (action === "disconnect-nonwritable-attempt") lockAttempt = true;
                    api.disconnect();
                }
            },
        };
        api.webSocket = oldWs;

        let settled = false;
        const p = api.resume("h-1").then(() => {
            settled = true;
        });
        await p;
        assert.equal(settled, true, action);
        assert.equal(prepareCalls, 0, action);
        assert.equal(api.cancelResumeClose, null, action);
        assert.deepEqual(errors, [], action);
    }

    // 2b. Re-entrant disconnect() / cancelPrepare() inside cancelResumeClose setter (before-store,
    //     after-store, and store-then-throw) settles immediately, clears owned slot, and skips prepare().
    for (const mode of ["before-store", "after-store", "store-then-throw"]) {
        const { api, FakeWebSocket, errors } = makeHarness();
        const oldWs = new FakeWebSocket("ws://x/ws?session_id=old-setter");
        api.webSocket = oldWs;
        let prepareCalls = 0;
        api.prepare = async () => {
            prepareCalls++;
            return true;
        };
        let stored = null;
        let triggered = false;
        Object.defineProperty(api, "cancelResumeClose", {
            configurable: true,
            get: () => stored,
            set(value) {
                if (!triggered && typeof value === "function") {
                    triggered = true;
                    if (mode === "before-store") {
                        api.disconnect();
                        stored = value;
                    } else if (mode === "after-store") {
                        stored = value;
                        api.cancelPrepare();
                    } else {
                        stored = value;
                        api.disconnect();
                        throw new Error("cancelResumeClose setter boom");
                    }
                    return;
                }
                stored = value;
            },
        });
        await api.resume("h-setter");
        assert.equal(prepareCalls, 0, mode);
        assert.equal(stored, null, mode);
        assert.deepEqual(errors, [], mode);
    }

    // 2c. Re-entrant nested resume() inside oldWebSocket.close() or cancelResumeClose setter
    //     resolves outer resume() without calling outer prepare() and preserves inner cancelResumeClose
    //     (for both readable and throwing cancelResumeClose getters).
    for (const getterThrows of [false, true]) {
        const { api, FakeWebSocket, errors } = makeHarness();
        const innerPrepare = Promise.withResolvers();
        const outerWs = new FakeWebSocket("ws://x/ws?session_id=outer-ws");
        const innerWs = new FakeWebSocket("ws://x/ws?session_id=inner-ws");
        api.webSocket = outerWs;
        let prepareAttempts = [];
        api.prepare = (attempt) => {
            prepareAttempts.push(attempt);
            return innerPrepare.promise;
        };
        let stored = null;
        let nested = null;
        let triggered = false;
        let throwOnGet = false;
        Object.defineProperty(api, "cancelResumeClose", {
            configurable: true,
            get() {
                if (throwOnGet) throw new Error("cancelResumeClose getter boom");
                return stored;
            },
            set(value) {
                if (!triggered && typeof value === "function") {
                    triggered = true;
                    if (getterThrows) throwOnGet = true;
                    api.webSocket = innerWs;
                    nested = api.resume("h-inner");
                    return;
                }
                stored = value;
            },
        });

        await api.resume("h-outer");
        assert.equal(prepareAttempts.length, 1, `getterThrows=${getterThrows}: only inner prepare() ran`);
        assert.equal(typeof stored, "function", `getterThrows=${getterThrows}: inner cancelResumeClose preserved`);
        assert.deepEqual(errors, [], `getterThrows=${getterThrows}`);

        // Close innerWs and complete inner resume cleanly.
        innerWs.readyState = FakeWebSocket.CLOSED;
        innerWs.onclose();
        innerPrepare.resolve(false);
        await nested;
        assert.equal(stored, null, `getterThrows=${getterThrows}`);
    }

    // 2d. Synchronous oldWebSocket.onclose firing inside cancelResumeClose setter clears the slot
    //     immediately while still completing resume().
    {
        const { api, FakeWebSocket, sockets } = makeHarness();
        const oldWs = new FakeWebSocket("ws://x/ws?session_id=sync-onclose");
        api.webSocket = oldWs;
        let stored = null;
        let triggered = false;
        let slotDuringPrepare = "unset";
        Object.defineProperty(api, "cancelResumeClose", {
            configurable: true,
            get: () => stored,
            set(value) {
                if (!triggered && typeof value === "function") {
                    triggered = true;
                    oldWs.readyState = FakeWebSocket.CLOSED;
                    oldWs.onclose();
                }
                stored = value;
            },
        });
        api.prepare = async () => {
            slotDuringPrepare = stored;
            return true;
        };
        await api.resume("h-sync-onclose");
        assert.equal(slotDuringPrepare, null);
        assert.equal(stored, null);
        assert.equal(sockets.length, 2);
    }

    // 2e. Disconnect with non-writable connectAttempt while oldWebSocket is still closing after
    //     prepare() resolved true abandons the newly prepared session instead of opening a socket.
    {
        const { api, FakeWebSocket, sockets, abandoned } = makeHarness();
        const oldWs = new FakeWebSocket("ws://x/ws?session_id=old-post-prep");
        api.webSocket = oldWs;
        let attemptVal = 0;
        let lockAttempt = false;
        Object.defineProperty(api, "connectAttempt", {
            configurable: true,
            get: () => attemptVal,
            set(v) {
                if (lockAttempt) throw new TypeError("connectAttempt read-only");
                attemptVal = v;
            },
        });
        api.prepare = async () => {
            lockAttempt = true;
            queueMicrotask(() => api.disconnect());
            return true;
        };
        await api.resume("h-post-prep");
        assert.equal(abandoned.length, 1);
        assert.equal(abandoned[0], api.sessionId);
        assert.equal(sockets.length, 1); // No new WebSocket opened.
    }
});

test("sendPostRequest() re-checks caller abort and synchronous timeout across setTimeout() without leaking or double-clearing timers", async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
        // 1. Signal aborts synchronously inside setTimeout() (including timer ID 0):
        //    timer is cleared immediately once before fetchJson(), abort listener is detached once,
        //    and finally does not double-clear or double-remove.
        for (const timerId of [0, 42]) {
            const activeTimers = new Map();
            const cleared = [];
            let listenerAdded = 0;
            let listenerRemoved = 0;
            let timersDuringFetch = -1;
            let removedDuringFetch = -1;
            let signalAbortedDuringFetch = false;
            let abortListener = null;

            const { GeminiLiveAPI: API } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
                setTimeout: (fn, ms) => {
                    activeTimers.set(timerId, { fn, ms });
                    // Caller aborts synchronously before setTimeout() returns timerId.
                    customSignal.aborted = true;
                    customSignal.reason = "aborted during setTimeout";
                    if (abortListener) abortListener();
                    return timerId;
                },
                clearTimeout: (id) => {
                    cleared.push(id);
                    activeTimers.delete(id);
                },
            });

            const customSignal = {
                aborted: false,
                reason: undefined,
                addEventListener(event, fn) {
                    if (event === "abort") {
                        listenerAdded++;
                        abortListener = fn;
                    }
                },
                removeEventListener(event, fn) {
                    if (event === "abort" && fn === abortListener) {
                        listenerRemoved++;
                        abortListener = null;
                    }
                },
            };

            const api = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
            let resolveFetch;
            api.fetchJson = (_url, _data, sig) => {
                timersDuringFetch = activeTimers.size;
                removedDuringFetch = listenerRemoved;
                signalAbortedDuringFetch = Boolean(sig && sig.aborted);
                return new Promise((res) => {
                    resolveFetch = res;
                });
            };

            const req = api.sendPostRequest("/api/control", { a: 1 }, { signal: customSignal, timeoutMs: 5000 });
            await new Promise((r) => setImmediate(r));
            assert.equal(listenerAdded, 1, `timerId=${timerId}`);
            assert.equal(timersDuringFetch, 0, `timerId=${timerId}: timer must be cleared before fetchJson()`);
            assert.equal(removedDuringFetch, 1, `timerId=${timerId}: abort listener must be detached before fetchJson()`);
            assert.equal(signalAbortedDuringFetch, true, `timerId=${timerId}`);
            assert.equal(activeTimers.size, 0, `timerId=${timerId}`);
            assert.deepEqual(cleared, [timerId], `timerId=${timerId}`);

            resolveFetch({ ok: true });
            assert.deepEqual(plain(await req), { ok: true });
            assert.deepEqual(cleared, [timerId], `timerId=${timerId}: finally must not double-clear`);
            assert.equal(listenerRemoved, 1, `timerId=${timerId}: finally must not double-remove`);
        }

        // 2. Non-EventTarget signal flips aborted=true synchronously inside setTimeout() without firing a listener:
        //    sendPostRequest() forwards signal.reason, clears the timer immediately once, and rejects with reason.
        {
            const activeTimers = new Map();
            const cleared = [];
            const plainSignal = { aborted: false, reason: "manual-stop" };
            let timersDuringFetch = -1;
            let seenSignal = null;

            const { GeminiLiveAPI: API } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
                setTimeout: (fn, ms) => {
                    activeTimers.set(9, { fn, ms });
                    plainSignal.aborted = true;
                    return 9;
                },
                clearTimeout: (id) => {
                    cleared.push(id);
                    activeTimers.delete(id);
                },
            });

            const api = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
            api.fetchJson = async (_url, _data, sig) => {
                timersDuringFetch = activeTimers.size;
                seenSignal = sig;
                throw sig.reason;
            };

            await assert.rejects(
                () => api.sendPostRequest("/api/control", { a: 1 }, { signal: plainSignal, timeoutMs: 5000 }),
                (err) => err === "manual-stop"
            );
            assert.equal(timersDuringFetch, 0);
            assert.equal(seenSignal.aborted, true);
            assert.equal(seenSignal.reason, "manual-stop");
            assert.deepEqual(cleared, [9]);
        }

        // 3. Throwing clearTimeout() during immediate post-setTimeout() abort cleanup still detaches listener
        //    and lets fetchJson() reject with the caller abort error (not timeout).
        {
            const cleared = [];
            let removed = 0;
            let abortListener = null;
            const sig = {
                aborted: false,
                reason: "caller-stop",
                addEventListener(_ev, fn) {
                    abortListener = fn;
                },
                removeEventListener() {
                    removed++;
                },
            };
            const { GeminiLiveAPI: API } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
                setTimeout: () => {
                    sig.aborted = true;
                    if (abortListener) abortListener();
                    return 13;
                },
                clearTimeout: (id) => {
                    cleared.push(id);
                    throw new Error("clearTimeout boom");
                },
            });
            const api = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
            let removedBeforeFetch = 0;
            api.fetchJson = async (_url, _data, bridgeSig) => {
                removedBeforeFetch = removed;
                throw bridgeSig.reason;
            };

            await assert.rejects(
                () => api.sendPostRequest("/api/control", { a: 1 }, { signal: sig, timeoutMs: 5000 }),
                (err) => err === "caller-stop"
            );
            assert.deepEqual(cleared, [13]);
            assert.equal(removedBeforeFetch, 1);
            assert.equal(removed, 1);
        }

        // 4. Synchronous abort inside setTimeout() where controller.abort() throws (hasAbortError):
        //    clears the returned timer once, detaches the listener, skips fetchJson(), and rethrows abortError.
        {
            const cleared = [];
            let removed = 0;
            let fetchCalls = 0;
            let abortListener = null;
            const sig = {
                aborted: false,
                reason: "stop",
                addEventListener(_ev, fn) {
                    abortListener = fn;
                },
                removeEventListener() {
                    removed++;
                },
            };
            const abortBoom = new Error("controller abort boom");
            class ThrowingAbortController {
                constructor() {
                    this.signal = { aborted: false, reason: undefined };
                }
                abort() {
                    throw abortBoom;
                }
            }
            const { GeminiLiveAPI: API } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
                AbortController: ThrowingAbortController,
                setTimeout: () => {
                    sig.aborted = true;
                    if (abortListener) abortListener();
                    return 17;
                },
                clearTimeout: (id) => cleared.push(id),
            });
            const api = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
            api.fetchJson = async () => {
                fetchCalls++;
                return { ok: true };
            };

            await assert.rejects(
                () => api.sendPostRequest("/api/control", { a: 1 }, { signal: sig, timeoutMs: 5000 }),
                (err) => err === abortBoom
            );
            assert.equal(fetchCalls, 0);
            assert.deepEqual(cleared, [17]);
            assert.equal(removed, 1);
        }

        // 5. Synchronous timeout callback inside setTimeout() (no caller abort):
        //    sets timedOut, aborts bridge controller, does not redundantly clear the already-fired timer,
        //    and throws the timeout error; if caller aborted before the sync callback, caller abort wins.
        {
            const cleared = [];
            const { GeminiLiveAPI: API } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
                setTimeout: (fn) => {
                    fn();
                    return 21;
                },
                clearTimeout: (id) => cleared.push(id),
            });
            const api = new API("ws://x/ws", "/api/control", "/api/post_endpoint");
            api.fetchJson = async (_url, _data, sig) => {
                assert.equal(sig.aborted, true);
                throw new Error("aborted");
            };
            await assert.rejects(
                () => api.sendPostRequest("/api/control", { a: 1 }, { timeoutMs: 5000 }),
                (err) => err.timeout === true && /within 5 s/.test(err.message)
            );
            assert.deepEqual(cleared, []);

            // Caller aborts first inside setTimeout(), then callback fires synchronously: caller abort wins.
            const ac = new AbortController();
            const cleared2 = [];
            const { GeminiLiveAPI: API2 } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
                setTimeout: (fn) => {
                    ac.abort("caller-won");
                    fn();
                    return 22;
                },
                clearTimeout: (id) => cleared2.push(id),
            });
            const api2 = new API2("ws://x/ws", "/api/control", "/api/post_endpoint");
            api2.fetchJson = async (_url, _data, sig) => {
                assert.equal(sig.aborted, true);
                assert.equal(sig.reason, "caller-won");
                throw sig.reason;
            };
            await assert.rejects(
                () => api2.sendPostRequest("/api/control", { a: 1 }, { signal: ac.signal, timeoutMs: 5000 }),
                (err) => err === "caller-won" && err.timeout !== true
            );
            assert.deepEqual(cleared2, []);
        }
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
    assert.deepEqual(unhandled, []);
});

test("connect(), resume(), openPreparedWebSocket(), and _startIdleTimerForSession() re-check ownership across sync-onclose, pre-prepare disconnect, and catch-path supersession", async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    const makeHarness = (opts = {}) => {
        const idleS = opts.idleS ?? 30;
        let now = 1000;
        let nextTimerId = 1;
        const activeTimers = new Map();
        const clearedTimers = [];
        const sockets = [];
        const pendingSessions = new Set();
        const abandonedSessions = [];
        const errors = [];
        const idleErrors = [];

        class MockWS {
            static CONNECTING = 0;
            static OPEN = 1;
            static CLOSING = 2;
            static CLOSED = 3;
            constructor(url) {
                this.url = String(url);
                this.readyState = MockWS.CONNECTING;
                this.onopen = null;
                this.onmessage = null;
                this.onclose = null;
                this.onerror = null;
                this.closeCalls = [];
                this.sent = [];
                sockets.push(this);
            }
            send(data) {
                this.sent.push(data);
            }
            close(code, reason) {
                this.closeCalls.push({ code, reason });
                this.readyState = MockWS.CLOSED;
                if (opts.syncCloseOnClose && typeof this.onclose === "function") {
                    this.onclose({ code: code ?? 1000, reason: reason ?? "" });
                }
            }
        }

        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: MockWS,
            URL,
            AbortController,
            performance: { now: () => now },
            setTimeout: (fn, ms) => {
                const id = nextTimerId++;
                activeTimers.set(id, { fn, ms });
                return id;
            },
            clearTimeout: (id) => {
                clearedTimers.push(id);
                activeTimers.delete(id);
            },
            setInterval: () => 999,
            clearInterval: () => {},
        });

        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.setTransportMode("websocket");
        api.setApiHost("autopush-common");
        api.setModel("live_avatar_v2_rev25_rc2");
        api.onConnectionStarted = () => {};
        api.onErrorMessage = (msg) => {
            errors.push(msg);
            if (opts.disconnectOnError) api.disconnect();
        };
        api.onIdleTimeout = (msg) => idleErrors.push(msg);
        api.sendPostRequest = async (_url, body) => {
            if (body?.command === "connect") {
                pendingSessions.add(body.session_id);
                return { project_id: "proj", idle_timeout_s: idleS };
            }
            if (body?.command === "disconnect") {
                abandonedSessions.push(body.session_id);
                pendingSessions.delete(body.session_id);
                return { ok: true };
            }
            return { ok: true };
        };

        const deliverClose = (ws, code = 1006, reason = "") => {
            ws.readyState = MockWS.CLOSED;
            if (typeof ws.onclose === "function") {
                ws.onclose({ code, reason });
            }
        };

        const flush = async () => {
            for (let i = 0; i < 6; i++) {
                await new Promise((resolve) => setImmediate(resolve));
            }
        };

        return {
            api,
            MockWS,
            sockets,
            pendingSessions,
            abandonedSessions,
            errors,
            idleErrors,
            activeTimers,
            clearedTimers,
            deliverClose,
            flush,
            advance: (ms) => {
                now += ms;
            },
        };
    };

    try {
        // 1. 636-F1: synchronous webSocket.onclose inside openPreparedWebSocket() during connect()
        //    and resume() must not arm idleTimer on the closed session for standalone callers.
        {
            const h = makeHarness({ idleS: 30 });
            let triggered = false;
            Object.defineProperty(h.api, "transportMode", {
                configurable: true,
                get() {
                    if (!triggered && h.api.webSocket) {
                        triggered = true;
                        h.deliverClose(h.api.webSocket, 1006, "");
                    }
                    return "websocket";
                },
            });
            await h.api.connect();
            await h.flush();
            assert.equal(h.api.webSocket, null);
            assert.equal(h.api.idleTimer, null);
            assert.equal(h.activeTimers.size, 0);
            assert.equal(h.errors.length, 1);
            assert.match(h.errors[0], /Lost the connection to the server/);
            assert.equal(h.abandonedSessions.length, 1);
            assert.equal(h.pendingSessions.size, 0);
            assert.deepEqual(h.idleErrors, []);
        }
        {
            const h = makeHarness({ idleS: 30 });
            await h.api.connect();
            const ws1 = h.sockets[0];
            ws1.readyState = h.MockWS.OPEN;
            ws1.onopen?.();
            await h.flush();
            ws1.onmessage?.({
                data: JSON.stringify({
                    setupComplete: {},
                    sessionResumptionUpdate: { newHandle: "h-1" },
                }),
            });
            let triggered = false;
            Object.defineProperty(h.api, "transportMode", {
                configurable: true,
                get() {
                    if (!triggered && h.sockets.length === 2 && h.api.webSocket === h.sockets[1]) {
                        triggered = true;
                        h.deliverClose(h.api.webSocket, 1006, "");
                    }
                    return "websocket";
                },
            });
            const pResume = h.api.resume("h-1");
            await h.flush();
            h.deliverClose(ws1, 1000, "");
            await pResume;
            await h.flush();
            assert.equal(h.api.webSocket, null);
            assert.equal(h.api.idleTimer, null);
            assert.equal(h.activeTimers.size, 0);
            assert.equal(h.errors.length, 1);
            assert.equal(h.abandonedSessions.length, 1);
            assert.deepEqual(h.idleErrors, []);
        }

        // 2. 636-F2: openPreparedWebSocket() catch preserves replacement setupWebSocketToService()
        //    and replacement connect(), and abandons orphaned sessionId if disconnect() ran before ws creation.
        {
            // 2a. setupTimer setter calls re-entrant setupWebSocketToService() then throws.
            const h = makeHarness({ idleS: 30 });
            let injected = false;
            let storedTimer = null;
            Object.defineProperty(h.api, "setupTimer", {
                configurable: true,
                get: () => storedTimer,
                set(v) {
                    storedTimer = v;
                    if (!injected && v !== null) {
                        injected = true;
                        h.api.setupWebSocketToService();
                        throw new Error("setupTimer setter boom");
                    }
                },
            });
            await h.api.connect();
            await h.flush();
            assert.equal(h.sockets.length, 2);
            assert.equal(h.sockets[0].closeCalls.length, 1);
            assert.equal(h.sockets[1].closeCalls.length, 0);
            assert.equal(h.api.webSocket, h.sockets[1]);
            assert.deepEqual(h.abandonedSessions, []);
            assert.deepEqual(h.errors, []);
            h.api.disconnect();
        }
        {
            // 2b. setupTimer setter calls re-entrant connect() then throws (with onErrorMessage calling disconnect()).
            const h = makeHarness({ idleS: 30, disconnectOnError: true });
            let injected = false;
            let storedTimer = null;
            Object.defineProperty(h.api, "setupTimer", {
                configurable: true,
                get: () => storedTimer,
                set(v) {
                    storedTimer = v;
                    if (!injected && v !== null) {
                        injected = true;
                        h.api.connect();
                        throw new Error("setupTimer setter boom");
                    }
                },
            });
            await h.api.connect();
            await h.flush();
            assert.equal(h.sockets.length, 2);
            assert.equal(h.sockets[0].closeCalls.length, 1);
            assert.equal(h.sockets[1].closeCalls.length, 0);
            assert.equal(h.api.webSocket, h.sockets[1]);
            assert.equal(h.abandonedSessions.length, 1);
            assert.deepEqual(h.errors, []);
            h.api.disconnect();
        }
        {
            // 2c. proxyUrl getter calls disconnect() before new WebSocket() (both returning cleanly and throwing):
            //     abandons the prepared session once without reporting an error.
            for (const shouldThrow of [false, true]) {
                const h = makeHarness({ idleS: 30 });
                let triggered = false;
                Object.defineProperty(h.api, "proxyUrl", {
                    configurable: true,
                    get() {
                        if (!triggered) {
                            triggered = true;
                            h.api.disconnect();
                            if (shouldThrow) throw new Error("proxyUrl boom");
                        }
                        return "ws://x/ws";
                    },
                });
                await h.api.connect();
                await h.flush();
                assert.equal(h.sockets.length, 0, `shouldThrow=${shouldThrow}: no socket created`);
                assert.equal(h.abandonedSessions.length, 1, `shouldThrow=${shouldThrow}: abandoned once`);
                assert.equal(h.pendingSessions.size, 0, `shouldThrow=${shouldThrow}: no leaked pending session`);
                assert.deepEqual(h.errors, [], `shouldThrow=${shouldThrow}: no error reported`);
            }
        }

        // 3. 636-F2 (_startIdleTimerForSession): re-entrant disconnect(), connect(), or nested startIdleTimer()
        //    before throwing does not tear down replacement or report an error; resume() settles cleanly on
        //    superseded throws while still rejecting genuine non-superseded throws.
        {
            // 3a. connect() + idleTimer setter calls disconnect() then throws.
            const h = makeHarness({ idleS: 30 });
            let injected = false;
            let storedTimer = null;
            Object.defineProperty(h.api, "idleTimer", {
                configurable: true,
                get: () => storedTimer,
                set(v) {
                    storedTimer = v;
                    if (!injected && v !== null) {
                        injected = true;
                        h.api.disconnect();
                        throw new Error("idleTimer setter boom");
                    }
                },
            });
            await h.api.connect();
            await h.flush();
            assert.equal(h.api.webSocket, null);
            assert.equal(h.api.idleTimer, null);
            assert.equal(h.activeTimers.size, 0);
            assert.deepEqual(h.errors, []);
        }
        {
            // 3b. connect() + idleTimer setter calls nested startIdleTimer() then throws: preserves open socket + replacement timer.
            const h = makeHarness({ idleS: 30 });
            let injected = false;
            let storedTimer = null;
            Object.defineProperty(h.api, "idleTimer", {
                configurable: true,
                get: () => storedTimer,
                set(v) {
                    storedTimer = v;
                    if (!injected && v !== null) {
                        injected = true;
                        h.api.startIdleTimer();
                        throw new Error("idleTimer nested boom");
                    }
                },
            });
            await h.api.connect();
            await h.flush();
            assert.equal(h.sockets.length, 1);
            assert.equal(h.sockets[0].closeCalls.length, 0);
            assert.equal(h.api.webSocket, h.sockets[0]);
            assert.notEqual(h.api.idleTimer, null);
            assert.deepEqual(h.errors, []);
            h.api.disconnect();
        }
        {
            // 3c. resume() + idleTimer setter calls disconnect() then throws settles cleanly with 0 errors;
            //     non-superseded idleTimer setter throw still tears down, reports error, and rejects resume().
            const h1 = makeHarness({ idleS: 30 });
            let injected = false;
            let stored1 = null;
            Object.defineProperty(h1.api, "idleTimer", {
                configurable: true,
                get: () => stored1,
                set(v) {
                    stored1 = v;
                    if (!injected && v !== null) {
                        injected = true;
                        h1.api.disconnect();
                        throw new Error("resume idleTimer disconnect boom");
                    }
                },
            });
            await h1.api.resume("h-1");
            await h1.flush();
            assert.equal(h1.api.webSocket, null);
            assert.deepEqual(h1.errors, []);

            const h2 = makeHarness({ idleS: 30 });
            const genuineErr = new Error("genuine idleTimer boom");
            let stored2 = null;
            Object.defineProperty(h2.api, "idleTimer", {
                configurable: true,
                get: () => stored2,
                set(v) {
                    if (v !== null) throw genuineErr;
                    stored2 = v;
                },
            });
            await assert.rejects(() => h2.api.resume("h-1"), (err) => err === genuineErr);
            assert.equal(h2.api.webSocket, null);
            assert.equal(h2.errors.length, 1);
            assert.match(h2.errors[0], /Could not start the session idle timer: genuine idleTimer boom/);
        }

        // 4. 636-F3: connect() and resume() pre-prepare re-entrant disconnect() / nested connect()
        //    (both returning cleanly and throwing) abort before bumping connectAttempt or calling prepare().
        {
            // 4a. connect() pre-prepare setters calling disconnect() (clean & throwing).
            for (const prop of ["sessionId", "latestResumptionHandle", "autoResumeTimes"]) {
                for (const shouldThrow of [false, true]) {
                    const h = makeHarness({ idleS: 30 });
                    let stored = h.api[prop];
                    let triggered = false;
                    let prepareCalls = 0;
                    const origPrepare = h.api.prepare.bind(h.api);
                    h.api.prepare = (...args) => {
                        prepareCalls++;
                        return origPrepare(...args);
                    };
                    Object.defineProperty(h.api, prop, {
                        configurable: true,
                        get: () => stored,
                        set(v) {
                            stored = v;
                            if (!triggered) {
                                triggered = true;
                                h.api.disconnect();
                                if (shouldThrow) throw new Error(`${prop} boom`);
                            }
                        },
                    });
                    await h.api.connect();
                    await h.flush();
                    assert.equal(prepareCalls, 0, `connect ${prop} throw=${shouldThrow}: prepare not called`);
                    assert.equal(h.api.webSocket, null, `connect ${prop} throw=${shouldThrow}: no ws`);
                    assert.equal(h.pendingSessions.size, 0, `connect ${prop} throw=${shouldThrow}: no pending`);
                    assert.deepEqual(h.errors, [], `connect ${prop} throw=${shouldThrow}: no error`);
                }
            }

            // 4b. connect() sessionId setter calls nested connect() then throws: replacement connect() succeeds.
            const hNested = makeHarness({ idleS: 30 });
            let storedId = hNested.api.sessionId;
            let nested = false;
            Object.defineProperty(hNested.api, "sessionId", {
                configurable: true,
                get: () => storedId,
                set(v) {
                    storedId = v;
                    if (!nested) {
                        nested = true;
                        hNested.api.connect();
                        throw new Error("outer sessionId boom");
                    }
                },
            });
            await hNested.api.connect();
            await hNested.flush();
            assert.equal(hNested.sockets.length, 1);
            assert.equal(hNested.api.webSocket, hNested.sockets[0]);
            assert.deepEqual(hNested.errors, []);
            hNested.api.disconnect();
        }
        {
            // 4c. resume() pre-prepare sessionId setter calls disconnect() (clean & throwing) while oldWebSocket
            //     is CONNECTING: closes oldWebSocket once, abandons old session once, skips prepare(), no error.
            for (const shouldThrow of [false, true]) {
                const h = makeHarness({ idleS: 30 });
                const oldWs = new h.MockWS("ws://x/ws?session_id=s-old");
                h.pendingSessions.add("s-old");
                h.api.webSocket = oldWs;
                let storedId = "s-old";
                let triggered = false;
                let prepareCalls = 0;
                const origPrepare = h.api.prepare.bind(h.api);
                h.api.prepare = (...args) => {
                    prepareCalls++;
                    return origPrepare(...args);
                };
                Object.defineProperty(h.api, "sessionId", {
                    configurable: true,
                    get: () => storedId,
                    set(v) {
                        storedId = v;
                        if (!triggered) {
                            triggered = true;
                            h.api.disconnect();
                            if (shouldThrow) throw new Error("resume sessionId boom");
                        }
                    },
                });
                await h.api.resume("h-1");
                await h.flush();
                assert.equal(prepareCalls, 0, `resume throw=${shouldThrow}: prepare not called`);
                assert.equal(oldWs.closeCalls.length, 1, `resume throw=${shouldThrow}: oldWs closed once`);
                assert.deepEqual(h.abandonedSessions, ["s-old"], `resume throw=${shouldThrow}: old session abandoned`);
                assert.equal(h.api.webSocket, null, `resume throw=${shouldThrow}: no new ws`);
                assert.equal(h.pendingSessions.size, 0, `resume throw=${shouldThrow}: no pending`);
                assert.deepEqual(h.errors, [], `resume throw=${shouldThrow}: no error`);
            }

            // 4d. resume() webSocket setter calls disconnect() BEFORE storing null: oldWebSocket closed once (not twice).
            const hWsSetter = makeHarness({ idleS: 30 });
            const oldWs = new hWsSetter.MockWS("ws://x/ws?session_id=s-old");
            hWsSetter.api.sessionId = "s-old";
            let storedWs = oldWs;
            let triggered = false;
            Object.defineProperty(hWsSetter.api, "webSocket", {
                configurable: true,
                get: () => storedWs,
                set(v) {
                    if (!triggered && v === null) {
                        triggered = true;
                        hWsSetter.api.disconnect();
                    }
                    storedWs = v;
                },
            });
            await hWsSetter.api.resume("h-1");
            await hWsSetter.flush();
            assert.equal(oldWs.closeCalls.length, 1);
            assert.equal(hWsSetter.api.webSocket, null);
            assert.equal(hWsSetter.pendingSessions.size, 0);
            assert.deepEqual(hWsSetter.errors, []);
        }
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
    assert.deepEqual(unhandled, []);
});

test("updateBandwidthUsage() interval tick and _setBandwidthText() re-check ownership across mid-tick stop and disconnect callbacks", () => {
    const makeHarness = (opts = {}) => {
        let nextIntervalId = 1;
        const intervals = new Map();
        const dom = {
            "upload-speed": { textContent: "0.00" },
            "download-speed": { textContent: "0.00" },
        };
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            document: {
                getElementById: (id) => {
                    if (opts.onGetById) opts.onGetById(id);
                    return dom[id] || null;
                },
            },
            setInterval: (fn, ms) => {
                const id = nextIntervalId++;
                intervals.set(id, { fn, ms });
                return id;
            },
            clearInterval: (id) => {
                intervals.delete(id);
            },
        });
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        return { api, dom, intervals };
    };

    // 1. 636-F4: stopUpdateBandwidthUsage() or disconnect() inside history getter stops the tick
    //    before mutating reset history, DOM readouts, or replacement counters.
    for (const action of ["stopUpdateBandwidthUsage", "disconnect"]) {
        const h = makeHarness();
        h.api.bytesIn = 20480;
        h.api.bytesOut = 4096;
        let historyVal = h.api.history;
        let triggered = false;
        Object.defineProperty(h.api, "history", {
            configurable: true,
            get() {
                if (!triggered) {
                    triggered = true;
                    h.api[action]();
                    h.api.bytesIn = 777;
                    h.api.bytesOut = 333;
                }
                return historyVal;
            },
            set(v) {
                historyVal = v;
            },
        });
        h.api.updateBandwidthUsage();
        const tick = [...h.intervals.values()][0].fn;
        tick();
        assert.equal(h.api.history.length, 0, `${action}: history stays reset`);
        assert.equal(h.dom["upload-speed"].textContent, "0.00", `${action}: upload stays 0.00`);
        assert.equal(h.dom["download-speed"].textContent, "0.00", `${action}: download stays 0.00`);
        assert.equal(h.api.bytesIn, 777, `${action}: post-stop bytesIn preserved`);
        assert.equal(h.api.bytesOut, 333, `${action}: post-stop bytesOut preserved`);
    }

    // 2. stopUpdateBandwidthUsage() inside bytesOut getter, Proxy history.push() (with throw),
    //    or history setter (stop-before-store) leaves history empty and DOM at "0.00".
    {
        const h = makeHarness();
        let bytesOutVal = 4096;
        let triggered = false;
        Object.defineProperty(h.api, "bytesOut", {
            configurable: true,
            get() {
                if (!triggered) {
                    triggered = true;
                    h.api.stopUpdateBandwidthUsage();
                }
                return bytesOutVal;
            },
            set(v) {
                bytesOutVal = v;
            },
        });
        h.api.bytesIn = 10240;
        h.api.updateBandwidthUsage();
        const tick = [...h.intervals.values()][0].fn;
        tick();
        assert.equal(h.api.history.length, 0);
        assert.equal(h.dom["upload-speed"].textContent, "0.00");
        assert.equal(h.dom["download-speed"].textContent, "0.00");
    }
    {
        const h = makeHarness();
        h.api.bytesIn = 10240;
        h.api.bytesOut = 2048;
        h.api.history = new Proxy([], {
            get(target, prop, receiver) {
                if (prop === "push") {
                    return () => {
                        h.api.stopUpdateBandwidthUsage();
                        throw new Error("push stop boom");
                    };
                }
                return Reflect.get(target, prop, receiver);
            },
        });
        h.api.updateBandwidthUsage();
        const tick = [...h.intervals.values()][0].fn;
        tick();
        assert.equal(h.api.history.length, 0);
        assert.equal(h.dom["upload-speed"].textContent, "0.00");
        assert.equal(h.dom["download-speed"].textContent, "0.00");
    }
    {
        const h = makeHarness();
        h.api.bytesIn = 10240;
        h.api.bytesOut = 2048;
        let storedHistory = Object.freeze([]);
        let triggered = false;
        Object.defineProperty(h.api, "history", {
            configurable: true,
            get: () => storedHistory,
            set(v) {
                if (!triggered && v.length > 0) {
                    triggered = true;
                    h.api.stopUpdateBandwidthUsage();
                }
                storedHistory = v;
            },
        });
        h.api.updateBandwidthUsage();
        const tick = [...h.intervals.values()][0].fn;
        tick();
        assert.equal(h.api.history.length, 0);
        assert.equal(h.dom["upload-speed"].textContent, "0.00");
        assert.equal(h.dom["download-speed"].textContent, "0.00");
    }

    // 3. stopUpdateBandwidthUsage() inside _setBandwidthText override or document.getElementById
    //    during "upload-speed" stops before writing stale text, updating "download-speed", or zeroing counters.
    {
        const h = makeHarness();
        h.api.bytesIn = 20480;
        h.api.bytesOut = 4096;
        const calls = [];
        const protoSet = Object.getPrototypeOf(h.api)._setBandwidthText;
        let stopped = false;
        h.api._setBandwidthText = function (id, text) {
            calls.push([id, text]);
            if (!stopped && id === "upload-speed") {
                stopped = true;
                this.stopUpdateBandwidthUsage();
                this.bytesIn = 512;
                this.bytesOut = 256;
                return;
            }
            protoSet.call(this, id, text);
        };
        h.api.updateBandwidthUsage();
        const tick = [...h.intervals.values()][0].fn;
        tick();
        assert.deepEqual(calls, [
            ["upload-speed", "2.00"],
            ["upload-speed", "0.00"],
            ["download-speed", "0.00"],
        ]);
        assert.equal(h.dom["upload-speed"].textContent, "0.00");
        assert.equal(h.dom["download-speed"].textContent, "0.00");
        assert.equal(h.api.bytesIn, 512);
        assert.equal(h.api.bytesOut, 256);
    }
    {
        let apiRef;
        let triggered = false;
        const h = makeHarness({
            onGetById: (id) => {
                if (!triggered && id === "upload-speed") {
                    triggered = true;
                    apiRef.stopUpdateBandwidthUsage();
                    apiRef.bytesIn = 900;
                    apiRef.bytesOut = 600;
                }
            },
        });
        apiRef = h.api;
        h.api.bytesIn = 20480;
        h.api.bytesOut = 4096;
        h.api.updateBandwidthUsage();
        const tick = [...h.intervals.values()][0].fn;
        tick();
        assert.equal(h.dom["upload-speed"].textContent, "0.00");
        assert.equal(h.dom["download-speed"].textContent, "0.00");
        assert.equal(h.api.bytesIn, 900);
        assert.equal(h.api.bytesOut, 600);
    }
});

test("fallBackToWebSocketMedia() re-checks teardown and replacement ownership across callbacks", async () => {
    const makeHarness = () => {
        let nextId = 1;
        const intervals = new Map();
        const timers = [];
        const dom = {
            "upload-speed": { textContent: "0.00" },
            "download-speed": { textContent: "0.00" },
        };
        const { GeminiLiveAPI } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: FakeWebSocket,
            setInterval(fn, ms) {
                const id = nextId++;
                intervals.set(id, { fn, ms });
                return id;
            },
            clearInterval(id) {
                intervals.delete(id);
            },
            setTimeout(fn, ms) {
                const timer = { fn, ms, cleared: false };
                timers.push(timer);
                return timer;
            },
            clearTimeout(timer) {
                if (timer) timer.cleared = true;
            },
            document: {
                getElementById(id) {
                    return dom[id] || null;
                },
            },
            fetch: async () => ({ ok: true, json: async () => ({}) }),
        });
        const api = new GeminiLiveAPI("ws://x/ws", "http://x/c", "http://x/fr");
        api.setTransportMode("webrtc");
        return { api, intervals, timers, dom };
    };

    // 1. webRtcManager.close() calling disconnect() skips updateBandwidthUsage() and onTransportFallback().
    {
        const h = makeHarness();
        let rtcCloses = 0;
        let fallbacks = 0;
        h.api.webRtcManager = {
            close() {
                rtcCloses++;
                if (rtcCloses === 1) h.api.disconnect();
            },
        };
        h.api.onTransportFallback = () => {
            fallbacks++;
        };
        assert.equal(h.api.fallBackToWebSocketMedia(), undefined);
        assert.equal(h.api.intervalId, null);
        assert.equal(h.intervals.size, 0);
        assert.equal(fallbacks, 0);
        assert.equal(rtcCloses, 2); // fallback's _closeWebRtcManager + disconnect()'s own _closeWebRtcManager
    }

    // 2. transportMode setter calling disconnect() without throwing does not double-close WebRTC,
    //    arm bandwidth polling, or invoke onTransportFallback().
    {
        const h = makeHarness();
        let rtcCloses = 0;
        let fallbacks = 0;
        let storedMode = "webrtc";
        let triggered = false;
        h.api.webRtcManager = {
            close() {
                rtcCloses++;
            },
        };
        h.api.onTransportFallback = () => {
            fallbacks++;
        };
        Object.defineProperty(h.api, "transportMode", {
            configurable: true,
            get: () => storedMode,
            set(v) {
                storedMode = v;
                if (!triggered) {
                    triggered = true;
                    h.api.disconnect();
                }
            },
        });
        assert.equal(h.api.fallBackToWebSocketMedia(), undefined);
        assert.equal(rtcCloses, 1);
        assert.equal(h.api.intervalId, null);
        assert.equal(h.intervals.size, 0);
        assert.equal(fallbacks, 0);
    }

    // 3. transportMode setter calling disconnect() then throwing does not double-close WebRTC,
    //    and via onReceiveMessage() SETUP COMPLETE does not report a stale error or double-teardown.
    {
        const h = makeHarness();
        let rtcCloses = 0;
        const errors = [];
        let storedMode = "webrtc";
        let triggered = false;
        h.api.webRtcManager = {
            close() {
                rtcCloses++;
            },
        };
        h.api.onErrorMessage = (msg) => errors.push(msg);
        h.api.setupWebSocketToService();
        Object.defineProperty(h.api, "transportMode", {
            configurable: true,
            get: () => storedMode,
            set(v) {
                storedMode = v;
                if (!triggered) {
                    triggered = true;
                    h.api.disconnect();
                    throw new Error("setter disconnect boom");
                }
            },
        });
        h.api.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) });
        assert.equal(rtcCloses, 1);
        assert.equal(h.intervals.size, 0);
        assert.deepEqual(errors, []);
    }

    // 4. updateBandwidthUsage getter/call or onTransportFallback getter calling disconnect()
    //    stops before invoking onTransportFallback() or leaving a live interval.
    {
        const h = makeHarness();
        let fallbacks = 0;
        h.api.webRtcManager = { close() {} };
        h.api.onTransportFallback = () => {
            fallbacks++;
        };
        Object.defineProperty(h.api, "updateBandwidthUsage", {
            configurable: true,
            get() {
                h.api.disconnect();
                return () => {
                    throw new Error("should not call stale updateBandwidthUsage");
                };
            },
        });
        assert.equal(h.api.fallBackToWebSocketMedia(), undefined);
        assert.equal(h.intervals.size, 0);
        assert.equal(fallbacks, 0);
    }
    {
        const h = makeHarness();
        let fallbacks = 0;
        h.api.webRtcManager = { close() {} };
        Object.defineProperty(h.api, "onTransportFallback", {
            configurable: true,
            get() {
                h.api.disconnect();
                return () => {
                    fallbacks++;
                };
            },
        });
        assert.equal(h.api.fallBackToWebSocketMedia(), undefined);
        assert.equal(h.intervals.size, 0);
        assert.equal(fallbacks, 0);
    }

    // 5. Normal fallback still closes WebRTC once, arms bandwidth polling, and invokes onTransportFallback().
    {
        const h = makeHarness();
        let rtcCloses = 0;
        let fallbacks = 0;
        h.api.webRtcManager = {
            close() {
                rtcCloses++;
            },
        };
        h.api.onTransportFallback = () => {
            fallbacks++;
            return "ok";
        };
        assert.equal(h.api.fallBackToWebSocketMedia(), "ok");
        assert.equal(rtcCloses, 1);
        assert.equal(h.intervals.size, 1);
        assert.equal(fallbacks, 1);
        h.api.disconnect();
        assert.equal(h.intervals.size, 0);
    }
});

test("onReceiveMessage(), webSocket handlers, and sendInitialSetupMessages() re-check lifecycle counters across frozen/non-writable instances", async () => {
    const makeHarness = () => {
        const timers = [];
        const intervals = new Map();
        let nextId = 1;
        const { GeminiLiveAPI } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: FakeWebSocket,
            setTimeout(fn, ms) {
                const timer = { fn, ms, cleared: false };
                timers.push(timer);
                return timer;
            },
            clearTimeout(timer) {
                if (timer) timer.cleared = true;
            },
            setInterval(fn, ms) {
                const id = nextId++;
                intervals.set(id, { fn, ms });
                return id;
            },
            clearInterval(id) {
                intervals.delete(id);
            },
            fetch: async () => ({ ok: true, json: async () => ({}) }),
        });
        const api = new GeminiLiveAPI("ws://x/ws", "http://x/c", "http://x/fr");
        return { api, timers, intervals };
    };

    // 1. Frozen GeminiLiveAPI: disconnect() during first event in a multi-event frame stops trailing events.
    {
        const { api } = makeHarness();
        const seen = [];
        api.setupWebSocketToService();
        api.onReceiveResponse = (msg) => {
            seen.push(msg.type);
            if (msg.type === "TEXT") api.disconnect();
        };
        Object.freeze(api);
        api.onReceiveMessage({
            data: JSON.stringify({
                serverContent: { modelTurn: { parts: [{ text: "hello" }] } },
                goAway: { timeLeft: "5s" },
            }),
        });
        assert.deepEqual(seen, ["TEXT"]);
    }

    // 2. Non-writable webSocket/connectAttempt: disconnect() inside bytesIn setter, isSetupComplete setter,
    //    onReceiveResponse, or throwing/rejecting onConnectionStarted stops trailing steps and stale errors.
    {
        const { api } = makeHarness();
        const seen = [];
        let storedBytes = 0;
        api.setupWebSocketToService();
        api.onReceiveResponse = (msg) => seen.push(msg.type);
        Object.defineProperty(api, "bytesIn", {
            configurable: true,
            get: () => storedBytes,
            set(v) {
                storedBytes = v;
                api.disconnect();
            },
        });
        Object.defineProperty(api, "webSocket", { value: api.webSocket, writable: false });
        Object.defineProperty(api, "connectAttempt", { value: api.connectAttempt, writable: false });
        api.onReceiveMessage({
            data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: "hi" }] } } }),
        });
        assert.deepEqual(seen, []);
    }
    {
        const { api } = makeHarness();
        const seen = [];
        let fallbacks = 0;
        let started = 0;
        let storedSetup = false;
        api.setTransportMode("webrtc");
        api.webRtcManager = { close() {} };
        api.setupWebSocketToService();
        api.onTransportFallback = () => fallbacks++;
        api.onReceiveResponse = (msg) => seen.push(msg.type);
        api.onConnectionStarted = () => started++;
        Object.defineProperty(api, "isSetupComplete", {
            configurable: true,
            get: () => storedSetup,
            set(v) {
                storedSetup = v;
                if (v) api.disconnect();
            },
        });
        Object.defineProperty(api, "webSocket", { value: api.webSocket, writable: false });
        Object.defineProperty(api, "connectAttempt", { value: api.connectAttempt, writable: false });
        api.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) });
        assert.equal(fallbacks, 0);
        assert.deepEqual(seen, []);
        assert.equal(started, 0);
    }
    {
        const { api } = makeHarness();
        const errors = [];
        const seen = [];
        api.setupWebSocketToService();
        api.onErrorMessage = (msg) => errors.push(msg);
        api.onReceiveResponse = (msg) => seen.push(msg.type);
        api.onConnectionStarted = () => {
            api.disconnect();
            throw new Error("stale start throw");
        };
        Object.defineProperty(api, "webSocket", { value: api.webSocket, writable: false });
        Object.defineProperty(api, "connectAttempt", { value: api.connectAttempt, writable: false });
        api.onReceiveMessage({
            data: JSON.stringify({
                setupComplete: {},
                goAway: { timeLeft: "5s" },
            }),
        });
        assert.deepEqual(seen, ["SETUP COMPLETE"]);
        assert.deepEqual(errors, []);
    }

    // 3. Non-writable webSocket: disconnect() during initiateSession() prevents sending setup on resolve
    //    and suppresses stale setup error reporting on reject.
    for (const outcome of ["resolve", "reject"]) {
        const { api } = makeHarness();
        const errors = [];
        const { promise: iceWait, resolve: resolveIce, reject: rejectIce } = Promise.withResolvers();
        api.setTransportMode("webrtc");
        api.webRtcManager = {
            initiateSession: () => iceWait,
            close() {},
        };
        api.onErrorMessage = (msg) => errors.push(msg);
        api.setupWebSocketToService();
        const ws = api.webSocket;
        Object.defineProperty(api, "webSocket", { value: ws, writable: false });
        const opening = ws.onopen();
        api.disconnect();
        if (outcome === "resolve") {
            resolveIce("v=0\r\n");
        } else {
            rejectIce(new Error("ice cancelled"));
        }
        await opening;
        assert.equal(ws.sent.length, 0, outcome);
        assert.deepEqual(errors, [], outcome);
    }

    // 4. Pre-initiateSession getter calling disconnect() skips initiateSession() and setup send.
    {
        const { api } = makeHarness();
        let initiateCalls = 0;
        api.setTransportMode("webrtc");
        api.setupWebSocketToService();
        const ws = api.webSocket;
        Object.defineProperty(api, "webSocket", { value: ws, writable: false });
        Object.defineProperty(api, "webRtcManager", {
            configurable: true,
            get() {
                api.disconnect();
                return {
                    initiateSession: async () => {
                        initiateCalls++;
                        return "v=0\r\n";
                    },
                    close() {},
                };
            },
        });
        await ws.onopen();
        assert.equal(initiateCalls, 0);
        assert.equal(ws.sent.length, 0);
    }

    // 5. Frozen instance after setupWebSocketToService(): saved onopen, onmessage, and onclose
    //    handlers are ignored after disconnect(), and duplicate onclose reports only once.
    {
        const { api } = makeHarness();
        const seen = [];
        const errors = [];
        api.onReceiveResponse = (msg) => seen.push(msg.type);
        api.onErrorMessage = (msg) => errors.push(msg);
        api.setupWebSocketToService();
        const ws = api.webSocket;
        const savedOnOpen = ws.onopen;
        const savedOnMessage = ws.onmessage;
        const savedOnClose = ws.onclose;
        Object.freeze(api);
        api.disconnect();
        await savedOnOpen();
        savedOnMessage({ data: JSON.stringify({ setupComplete: {} }) });
        savedOnClose({ code: 1006, reason: "" });
        assert.equal(ws.sent.length, 0);
        assert.deepEqual(seen, []);
        assert.deepEqual(errors, []);
    }
    {
        const { api } = makeHarness();
        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        api.setupWebSocketToService();
        const ws = api.webSocket;
        const savedOnClose = ws.onclose;
        Object.freeze(api);
        savedOnClose({ code: 1006, reason: "" });
        savedOnClose({ code: 1006, reason: "" });
        assert.equal(errors.length, 1);
    }
});

test("webSocket.onclose re-checks post-bump supersession across teardown, resumption, and onReconnectNeeded errors", async () => {
    function makeHarness() {
        const sockets = [];
        const timers = [];
        let nextTimerId = 1;
        let now = 1000;
        class FakeWebSocket {
            static CONNECTING = 0;
            static OPEN = 1;
            static CLOSING = 2;
            static CLOSED = 3;
            constructor(url) {
                this.url = String(url);
                this.readyState = FakeWebSocket.OPEN;
                this.sent = [];
                this.closed = 0;
                sockets.push(this);
            }
            send(data) {
                this.sent.push(data);
            }
            close() {
                this.closed++;
                this.readyState = FakeWebSocket.CLOSED;
            }
        }
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: FakeWebSocket,
            setTimeout: (fn, ms) => {
                const id = nextTimerId++;
                timers.push({ id, fn, ms, cleared: false });
                return id;
            },
            clearTimeout: (id) => {
                const entry = timers.find((t) => t.id === id);
                if (entry) entry.cleared = true;
            },
            setInterval: () => 99,
            clearInterval: () => {},
            performance: { now: () => now },
            fetch: async () => ({
                ok: true,
                status: 200,
                headers: { get: () => "application/json" },
                json: async () => ({ project_id: "p-1", idle_timeout_s: 30 }),
            }),
        });
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.setTransportMode("websocket");
        api.setApiHost("prod-us-rep");
        api.setLocation("us-central1");
        api.setModel("gemini-3.8-live");
        api.setResumption(true);
        return { api, sockets, timers, advance: (ms) => { now += ms; } };
    }

    // 1. Non-resumable 1006 onclose where webRtcManager.close() starts a replacement connect()
    //    must not report a stale close error onto the replacement session.
    {
        const { api, sockets } = makeHarness();
        const errors = [];
        api.setTransportMode("webrtc");
        api.onErrorMessage = (msg) => errors.push(msg);
        api.onConnectionStarted = () => {};
        api.sessionId = "s-1";
        let reconnected = false;
        let connectPromise = null;
        api.webRtcManager = {
            close() {
                if (!reconnected) {
                    reconnected = true;
                    connectPromise = api.connect();
                }
            },
        };
        api.setupWebSocketToService();
        const ws1 = sockets[0];
        ws1.onclose({ code: 1006, reason: "" });
        await connectPromise;
        assert.deepEqual(errors, []);
        assert.equal(sockets.length, 2);
        assert.equal(api.webSocket, sockets[1]);
        api.disconnect();
    }

    // 2. Resumable 1001 onclose where canResume() starts a replacement connect() and returns false
    //    must not clear the replacement idleTimer, re-close replacement webRtcManager, or report error.
    {
        const { api, sockets } = makeHarness();
        const errors = [];
        api.setTransportMode("webrtc");
        api.onErrorMessage = (msg) => errors.push(msg);
        api.onConnectionStarted = () => {};
        await api.connect();
        const ws1 = sockets[0];
        await ws1.onopen();
        ws1.onmessage({
            data: JSON.stringify({
                setupComplete: {},
                sessionResumptionUpdate: { newHandle: "h-1" },
            }),
        });

        let replacementCloses = 0;
        let connectPromise = null;
        api.canResume = () => {
            api.webRtcManager = { close() { replacementCloses++; } };
            connectPromise = api.connect();
            return false;
        };
        ws1.onclose({ code: 1001, reason: "" });
        await connectPromise;
        // connect() closed the replacement manager once at entry; stale onclose must not close it again.
        assert.equal(replacementCloses, 1);
        assert.deepEqual(errors, []);
        assert.ok(api.idleTimer !== null);
        api.disconnect();
    }

    // 3. Resumable 1001 onclose where canResume() returns true after calling connect() must not
    //    call takeAutoResume() on the replacement session.
    {
        const { api, sockets } = makeHarness();
        const errors = [];
        let takeCalls = 0;
        api.onErrorMessage = (msg) => errors.push(msg);
        api.onConnectionStarted = () => {};
        await api.connect();
        const ws1 = sockets[0];
        await ws1.onopen();
        ws1.onmessage({
            data: JSON.stringify({
                setupComplete: {},
                sessionResumptionUpdate: { newHandle: "h-1" },
            }),
        });
        let connectPromise = null;
        api.canResume = () => {
            connectPromise = api.connect();
            return true;
        };
        api.takeAutoResume = () => {
            takeCalls++;
            return true;
        };
        ws1.onclose({ code: 1001, reason: "" });
        await connectPromise;
        assert.equal(takeCalls, 0);
        assert.deepEqual(errors, []);
        api.disconnect();
    }

    // 4. Resumable 1001 onclose on a frozen instance where onReconnectNeeded calls disconnect()
    //    and throws must not run teardown or report a stale resume error.
    {
        const { api, sockets } = makeHarness();
        const errors = [];
        let rtcCloses = 0;
        api.onErrorMessage = (msg) => errors.push(msg);
        api.webRtcManager = { close() { rtcCloses++; } };
        api.sessionId = "s-1";
        api.setupWebSocketToService();
        const ws1 = sockets[0];
        await ws1.onopen();
        ws1.onmessage({
            data: JSON.stringify({
                setupComplete: {},
                sessionResumptionUpdate: { newHandle: "h-1" },
            }),
        });
        api.stopUpdateBandwidthUsage();
        api.onReconnectNeeded = () => {
            Object.freeze(api);
            api.disconnect();
            throw new Error("reconnect failed");
        };
        ws1.onclose({ code: 1001, reason: "" });
        assert.deepEqual(errors, []);
        // 1 from onclose before onReconnectNeeded + 1 from disconnect(); none from catch handler.
        assert.equal(rtcCloses, 2);
    }

    // 5. Resumable 1001 onclose where onReconnectNeeded's error handler triggers connect()
    //    inside webRtcManager.close() must not report a stale error onto the replacement session.
    {
        const { api, sockets } = makeHarness();
        const errors = [];
        let phase = "pre-reconnect";
        let connectPromise = null;
        api.onErrorMessage = (msg) => errors.push(msg);
        api.onConnectionStarted = () => {};
        api.webRtcManager = {
            close() {
                if (phase === "in-error") {
                    phase = "reconnected";
                    connectPromise = api.connect();
                }
            },
        };
        api.sessionId = "s-1";
        api.setupWebSocketToService();
        const ws1 = sockets[0];
        await ws1.onopen();
        ws1.onmessage({
            data: JSON.stringify({
                setupComplete: {},
                sessionResumptionUpdate: { newHandle: "h-1" },
            }),
        });
        api.onReconnectNeeded = () => {
            phase = "in-error";
            throw new Error("reconnect boom");
        };
        ws1.onclose({ code: 1001, reason: "" });
        await connectPromise;
        assert.deepEqual(errors, []);
        api.disconnect();
    }
});

test("error and idle-timeout teardown pairs skip stale notifications when teardown triggers replacement or disconnect", async () => {
    function makeHarness() {
        const sockets = [];
        const timers = [];
        let nextTimerId = 1;
        let now = 1000;
        let fetchReply = async () => ({
            ok: true,
            status: 200,
            headers: { get: () => "application/json" },
            json: async () => ({ project_id: "p-1", idle_timeout_s: 10 }),
        });
        class FakeWebSocket {
            static CONNECTING = 0;
            static OPEN = 1;
            static CLOSING = 2;
            static CLOSED = 3;
            constructor(url) {
                this.url = String(url);
                this.readyState = FakeWebSocket.OPEN;
                this.sent = [];
                this.closed = 0;
                sockets.push(this);
            }
            send(data) {
                this.sent.push(data);
            }
            close() {
                this.closed++;
                this.readyState = FakeWebSocket.CLOSED;
            }
        }
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: FakeWebSocket,
            setTimeout: (fn, ms) => {
                const id = nextTimerId++;
                timers.push({ id, fn, ms, cleared: false });
                return id;
            },
            clearTimeout: (id) => {
                const entry = timers.find((t) => t.id === id);
                if (entry) entry.cleared = true;
            },
            setInterval: () => 99,
            clearInterval: () => {},
            performance: { now: () => now },
            fetch: (...args) => fetchReply(...args),
        });
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.setTransportMode("websocket");
        api.setApiHost("prod-us-rep");
        api.setLocation("us-central1");
        api.setModel("gemini-3.8-live");
        return {
            api,
            sockets,
            timers,
            advance: (ms) => { now += ms; },
            setFetch: (fn) => { fetchReply = fn; },
        };
    }

    // 1. openPreparedWebSocket() catch: abandonSession() starting replacement connect()
    //    must not tear down the replacement session or report a stale open error.
    {
        const { api, sockets } = makeHarness();
        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        let injected = false;
        let replacementPromise = null;
        api.abandonSession = () => {
            if (!injected) {
                injected = true;
                api.proxyUrl = "ws://x/ws";
                replacementPromise = api.connect();
            }
        };
        api.proxyUrl = "not-a-valid-url";
        assert.throws(() => api.openPreparedWebSocket("s-1"));
        await replacementPromise;
        assert.deepEqual(errors, []);
        assert.equal(sockets.length, 1);
        assert.equal(api.webSocket, sockets[0]);
        api.disconnect();
    }

    // 2. _startIdleTimerForSession() catch: abandonSession() starting replacement connect()
    //    must not tear down the replacement session or report a stale idle-timer error.
    {
        const { api } = makeHarness();
        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        let failFirst = true;
        const origStartIdle = api.startIdleTimer.bind(api);
        api.startIdleTimer = (opts) => {
            if (failFirst) {
                failFirst = false;
                throw new Error("idle arm boom");
            }
            return origStartIdle(opts);
        };
        let injected = false;
        let replacementPromise = null;
        api.abandonSession = () => {
            if (!injected) {
                injected = true;
                replacementPromise = api.connect();
            }
        };
        assert.throws(() => api._startIdleTimerForSession("s-1"), /idle arm boom/);
        await replacementPromise;
        assert.deepEqual(errors, []);
        assert.ok(api.idleTimer !== null);
        api.disconnect();
    }

    // 3. startIdleTimer() check() expiry and catch: stopSession() (via webRtcManager.close())
    //    starting replacement connect() or re-entrant disconnect() suppresses _reportIdleTimeout / _reportError.
    for (const mode of ["expiry-connect", "expiry-disconnect", "catch-connect"]) {
        const { api, timers, advance } = makeHarness();
        const errors = [];
        const idleMsgs = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        api.onIdleTimeout = (msg) => idleMsgs.push(msg);
        let injected = false;
        let replacementPromise = null;
        api.webRtcManager = {
            close() {
                if (!injected) {
                    injected = true;
                    if (mode === "expiry-disconnect") {
                        api.disconnect();
                    } else {
                        replacementPromise = api.connect();
                    }
                }
            },
        };
        api.idleTimeoutMs = 10000;
        api.startIdleTimer();
        if (mode === "catch-connect") {
            let failOnce = true;
            let storedIdle = 10000;
            Object.defineProperty(api, "idleTimeoutMs", {
                configurable: true,
                get() {
                    if (failOnce) {
                        failOnce = false;
                        throw new Error("idleTimeoutMs boom");
                    }
                    return storedIdle;
                },
                set(v) {
                    storedIdle = v;
                },
            });
        } else {
            advance(15000);
        }
        timers[0].fn();
        await replacementPromise;
        assert.deepEqual(idleMsgs, [], mode);
        assert.deepEqual(errors, [], mode);
        api.disconnect();
    }

    // 4. prepare() catch, connect() catch, resume() catch, setupTimer, webSocket.onopen catch,
    //    and onReceiveMessage() error handlers suppress _reportError when teardown starts connect().
    {
        // 4a. prepare() catch
        const { api, setFetch } = makeHarness();
        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        let firstCall = true;
        setFetch(async () => {
            if (firstCall) {
                firstCall = false;
                throw new Error("prepare boom");
            }
            return {
                ok: true,
                status: 200,
                headers: { get: () => "application/json" },
                json: async () => ({ project_id: "p-1", idle_timeout_s: 0 }),
            };
        });
        let injected = false;
        let replacementPromise = null;
        api.webRtcManager = {
            close() {
                if (!injected) {
                    injected = true;
                    replacementPromise = api.connect();
                }
            },
        };
        const ready = await api.prepare();
        await replacementPromise;
        assert.equal(ready, false);
        assert.deepEqual(errors, []);
        api.disconnect();
    }
    {
        // 4b. connect() pre-prepare catch
        const { api } = makeHarness();
        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        let failFirst = true;
        let injected = false;
        let replacementPromise = null;
        let storedResumption = "";
        Object.defineProperty(api, "latestResumptionHandle", {
            configurable: true,
            get: () => storedResumption,
            set(v) {
                if (failFirst) {
                    failFirst = false;
                    throw new Error("resumption write boom");
                }
                storedResumption = v;
            },
        });
        api.webRtcManager = {
            close() {
                if (!failFirst && !injected) {
                    injected = true;
                    replacementPromise = api.connect();
                }
            },
        };
        await api.connect();
        await replacementPromise;
        assert.deepEqual(errors, []);
        api.disconnect();
    }
    {
        // 4c. resume() pre-prepare catch
        const { api } = makeHarness();
        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        let injected = false;
        let replacementPromise = null;
        let failFirst = true;
        const origSetResumption = api.setResumption.bind(api);
        api.setResumption = (...args) => {
            if (failFirst) {
                failFirst = false;
                throw new Error("setResumption boom");
            }
            return origSetResumption(...args);
        };
        api.webRtcManager = {
            close() {
                if (!failFirst && !injected) {
                    injected = true;
                    replacementPromise = api.connect();
                }
            },
        };
        await api.resume("h-1");
        await replacementPromise;
        assert.deepEqual(errors, []);
        api.disconnect();
    }
    {
        // 4d. webSocket.onopen catch
        const { api, sockets } = makeHarness();
        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        let failFirst = true;
        const origSendSetup = api.sendInitialSetupMessages.bind(api);
        api.sendInitialSetupMessages = (ws) => {
            if (failFirst) {
                failFirst = false;
                throw new Error("setup send boom");
            }
            return origSendSetup(ws);
        };
        let injected = false;
        let replacementPromise = null;
        api.webRtcManager = {
            close() {
                if (!injected) {
                    injected = true;
                    replacementPromise = api.connect();
                }
            },
        };
        api.setupWebSocketToService();
        await sockets[0].onopen();
        await replacementPromise;
        assert.deepEqual(errors, []);
        api.disconnect();
    }
    {
        // 4e. onReceiveMessage() error handlers (isSetupComplete, fallback, completeSession, onConnectionStarted)
        for (const variant of ["isSetupComplete", "fallback", "completeSession", "onConnectionStarted"]) {
            const { api, sockets } = makeHarness();
            const errors = [];
            api.onErrorMessage = (msg) => errors.push(msg);
            let injected = false;
            let replacementPromise = null;
            let armConnectOnClose = false;
            api.webRtcManager = {
                completeSession() {
                    if (variant === "completeSession") {
                        armConnectOnClose = true;
                        throw new Error("sdp boom");
                    }
                },
                close() {
                    if (armConnectOnClose && !injected) {
                        injected = true;
                        replacementPromise = api.connect();
                    }
                },
            };
            if (variant === "fallback" || variant === "completeSession") {
                api.setTransportMode("webrtc");
            }
            api.setupWebSocketToService();
            if (variant === "isSetupComplete") {
                let failSet = true;
                let stored = false;
                Object.defineProperty(api, "isSetupComplete", {
                    configurable: true,
                    get: () => stored,
                    set(v) {
                        if (v && failSet) {
                            failSet = false;
                            armConnectOnClose = true;
                            throw new Error("isSetupComplete boom");
                        }
                        stored = v;
                    },
                });
            } else if (variant === "fallback") {
                api.fallBackToWebSocketMedia = () => {
                    armConnectOnClose = true;
                    throw new Error("fallback boom");
                };
            } else if (variant === "onConnectionStarted") {
                api.onConnectionStarted = () => {
                    armConnectOnClose = true;
                    throw new Error("start boom");
                };
            }
            const payload =
                variant === "completeSession"
                    ? { setupComplete: {}, rtcSetupComplete: { answerSdp: "v=0\r\n" } }
                    : { setupComplete: {} };
            sockets[0].onmessage({ data: JSON.stringify(payload) });
            await replacementPromise;
            assert.deepEqual(errors, [], variant);
            api.disconnect();
        }
    }

    // 5. constructor webRtcManager.onConnectionFailed suppresses _reportError when disconnect()
    //    triggers a replacement connect() or re-entrant disconnect().
    for (const mode of ["connect", "disconnect"]) {
        const rtcInstances = [];
        class FakeRtc {
            constructor() {
                this.onConnectionFailed = null;
                rtcInstances.push(this);
            }
            close() {}
        }
        let injected = false;
        let replacementPromise = null;
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            G3RtcWebRtcManager: FakeRtc,
            WebSocket: class {
                static CONNECTING = 0;
                static OPEN = 1;
                static CLOSING = 2;
                static CLOSED = 3;
                constructor() {
                    this.readyState = 1;
                }
                send() {}
                close() {}
            },
            setTimeout: () => 1,
            clearTimeout: () => {},
            setInterval: () => 2,
            clearInterval: () => {},
            fetch: async () => ({
                ok: true,
                status: 200,
                headers: { get: () => "application/json" },
                json: async () => ({ project_id: "p-1", idle_timeout_s: 0 }),
            }),
        });
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        api.setTransportMode("webrtc");
        api.setApiHost("prod-us-rep");
        api.setLocation("us-central1");
        api.setModel("gemini-3.8-live");
        rtcInstances[0].close = () => {
            if (!injected) {
                injected = true;
                if (mode === "connect") {
                    replacementPromise = api.connect();
                } else {
                    api.disconnect();
                }
            }
        };
        rtcInstances[0].onConnectionFailed();
        await replacementPromise;
        assert.deepEqual(errors, [], mode);
        api.disconnect();
    }
});

test("setupTimer callback re-checks isSetupTimerSuperseded() after clearing setupTimer and reading properties", async () => {
    function makeHarness() {
        const sockets = [];
        const timers = [];
        let nextTimerId = 1;
        class FakeWebSocket {
            static CONNECTING = 0;
            static OPEN = 1;
            static CLOSING = 2;
            static CLOSED = 3;
            constructor(url) {
                this.url = String(url);
                this.readyState = FakeWebSocket.OPEN;
                this.sent = [];
                sockets.push(this);
            }
            send(data) {
                this.sent.push(data);
            }
            close() {
                this.readyState = FakeWebSocket.CLOSED;
            }
        }
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: FakeWebSocket,
            setTimeout: (fn, ms) => {
                const id = nextTimerId++;
                timers.push({ id, fn, ms, cleared: false });
                return id;
            },
            clearTimeout: (id) => {
                const entry = timers.find((t) => t.id === id);
                if (entry) entry.cleared = true;
            },
            setInterval: () => 99,
            clearInterval: () => {},
            fetch: async () => ({
                ok: true,
                status: 200,
                headers: { get: () => "application/json" },
                json: async () => ({ project_id: "p-1", idle_timeout_s: 0 }),
            }),
        });
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.setTransportMode("websocket");
        api.setApiHost("prod-us-rep");
        api.setLocation("us-central1");
        api.setModel("gemini-3.8-live");
        return { api, sockets, timers };
    }

    // 1. Non-writable webSocket + disconnect() inside setupTimer = null setter suppresses timeout error.
    {
        const { api, sockets, timers } = makeHarness();
        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        api.sessionId = "s-1";
        let backingTimer = null;
        let armDisconnect = false;
        let didDisconnect = false;
        Object.defineProperty(api, "setupTimer", {
            configurable: true,
            get: () => backingTimer,
            set(v) {
                backingTimer = v;
                if (armDisconnect && !didDisconnect && v === null) {
                    didDisconnect = true;
                    api.disconnect();
                }
            },
        });
        api.setupWebSocketToService();
        api.stopUpdateBandwidthUsage();
        const ws = sockets[0];
        Object.defineProperty(api, "webSocket", { configurable: true, value: ws, writable: false });
        armDisconnect = true;
        timers[0].fn();
        assert.deepEqual(errors, []);
    }

    // 2. disconnect() inside webSocket or isSetupComplete getter during setupTimer callback suppresses timeout error.
    for (const prop of ["webSocket", "isSetupComplete"]) {
        const { api, sockets, timers } = makeHarness();
        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        api.sessionId = "s-1";
        api.setupWebSocketToService();
        api.stopUpdateBandwidthUsage();
        const ws = sockets[0];
        let armed = false;
        if (prop === "webSocket") {
            Object.defineProperty(api, "webSocket", {
                configurable: true,
                get() {
                    if (armed) {
                        armed = false;
                        api.disconnect();
                    }
                    return ws;
                },
                set() {},
            });
        } else {
            Object.defineProperty(api, "isSetupComplete", {
                configurable: true,
                get() {
                    if (armed) {
                        armed = false;
                        api.disconnect();
                    }
                    return false;
                },
                set() {},
            });
        }
        armed = true;
        timers[0].fn();
        assert.deepEqual(errors, [], prop);
    }

    // 3. Re-entrant connect() inside _teardownSessionQuietly() (via webRtcManager.close()) during
    //    setupTimer timeout suppresses stale timeout error onto the replacement session.
    {
        const { api, timers } = makeHarness();
        const errors = [];
        api.onErrorMessage = (msg) => errors.push(msg);
        let injected = false;
        let replacementPromise = null;
        api.webRtcManager = {
            close() {
                if (!injected) {
                    injected = true;
                    replacementPromise = api.connect();
                }
            },
        };
        api.sessionId = "s-1";
        api.setupWebSocketToService();
        timers[0].fn();
        await replacementPromise;
        assert.deepEqual(errors, []);
        api.disconnect();
    }
});

test("cancelPrepare(), clearSetupTimer(), and clearIdleTimer() re-check replacement ownership across re-entrant callbacks", () => {
    const makeApi = (extraGlobals = {}) => {
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            console: { log() {}, warn() {}, error() {} },
            performance: { now: () => 1000 },
            setTimeout,
            clearTimeout,
            setInterval,
            clearInterval,
            ...extraGlobals,
        });
        return new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    };

    // 1a. cancelPrepare(): re-entrant prepare() inside prepareController getter preserves new
    //     prepareController (even if returned by getter) and new cancelResumeClose.
    for (const returnNew of [false, true]) {
        const api = makeApi();
        let newControllerAborted = false;
        let newCancelCloseCalls = 0;
        const newController = {
            abort() {
                newControllerAborted = true;
            },
        };
        const newCancelClose = () => {
            newCancelCloseCalls++;
        };
        let reentered = false;
        let ctrlSlot = null;
        Object.defineProperty(api, "prepareController", {
            configurable: true,
            get() {
                if (!reentered) {
                    reentered = true;
                    api.connectAttempt++;
                    api.prepare(api.connectAttempt).catch(() => {});
                    ctrlSlot = newController;
                    api.cancelResumeClose = newCancelClose;
                    return returnNew ? ctrlSlot : null;
                }
                return ctrlSlot;
            },
            set(v) {
                ctrlSlot = v;
            },
        });
        api.cancelPrepare();
        assert.equal(reentered, true, `returnNew=${returnNew}`);
        assert.equal(ctrlSlot, newController, `returnNew=${returnNew}: new controller preserved`);
        assert.equal(newControllerAborted, false, `returnNew=${returnNew}: new controller not aborted`);
        assert.equal(api.cancelResumeClose, newCancelClose, `returnNew=${returnNew}: new cancelClose preserved`);
        assert.equal(newCancelCloseCalls, 0, `returnNew=${returnNew}: new cancelClose not called`);
    }

    // 1b. cancelPrepare(): re-entrant replacement inside prepareController = null setter or
    //     oldController.abort() still aborts the captured old controller without wiping/calling new cancelResumeClose.
    for (const trigger of ["setter", "abort"]) {
        const api = makeApi();
        let oldAborted = 0;
        let newAborted = 0;
        let newCancelCalls = 0;
        const newController = {
            abort() {
                newAborted++;
            },
        };
        const newCancelClose = () => {
            newCancelCalls++;
        };
        const startReplacement = () => {
            api.connectAttempt++;
            api.prepare(api.connectAttempt).catch(() => {});
            ctrlSlot = newController;
            api.cancelResumeClose = newCancelClose;
        };
        const oldController = {
            abort() {
                oldAborted++;
                if (trigger === "abort") startReplacement();
            },
        };
        let ctrlSlot = oldController;
        let setterTriggered = false;
        Object.defineProperty(api, "prepareController", {
            configurable: true,
            get() {
                return ctrlSlot;
            },
            set(v) {
                ctrlSlot = v;
                if (trigger === "setter" && !setterTriggered && v === null) {
                    setterTriggered = true;
                    startReplacement();
                }
            },
        });
        api.cancelPrepare();
        assert.equal(oldAborted, 1, `${trigger}: old controller aborted`);
        assert.equal(newAborted, 0, `${trigger}: new controller not aborted`);
        assert.equal(ctrlSlot, newController, `${trigger}: new controller preserved`);
        assert.equal(api.cancelResumeClose, newCancelClose, `${trigger}: new cancelResumeClose preserved`);
        assert.equal(newCancelCalls, 0, `${trigger}: new cancelResumeClose not called`);
    }

    // 1c. cancelPrepare(): re-entrant replacement inside cancelResumeClose getter preserves new cancelResumeClose;
    //     replacement inside cancelResumeClose = null setter still invokes the already-captured old cancelResumeClose.
    for (const trigger of ["getter", "setter"]) {
        const api = makeApi();
        let oldCalls = 0;
        let newCalls = 0;
        const oldCancelClose = () => {
            oldCalls++;
        };
        const newCancelClose = () => {
            newCalls++;
        };
        let slot = oldCancelClose;
        let reentered = false;
        Object.defineProperty(api, "cancelResumeClose", {
            configurable: true,
            get() {
                if (trigger === "getter" && !reentered) {
                    reentered = true;
                    api.connectAttempt++;
                    api.prepare(api.connectAttempt).catch(() => {});
                    slot = newCancelClose;
                    return slot;
                }
                return slot;
            },
            set(v) {
                slot = v;
                if (trigger === "setter" && !reentered && v === null) {
                    reentered = true;
                    api.connectAttempt++;
                    api.prepare(api.connectAttempt).catch(() => {});
                    slot = newCancelClose;
                }
            },
        });
        api.cancelPrepare();
        assert.equal(reentered, true, trigger);
        assert.equal(slot, newCancelClose, `${trigger}: new cancelResumeClose preserved`);
        assert.equal(newCalls, 0, `${trigger}: new cancelResumeClose not invoked`);
        assert.equal(oldCalls, trigger === "setter" ? 1 : 0, `${trigger}: old cancelResumeClose call count`);
    }

    // 2. clearSetupTimer(): re-entrant setupWebSocketToService() inside setupTimer getter or setter
    //    preserves newly armed setupTimer while cancelling the old timer; timer ID 0 still clears.
    for (const mode of ["getter-old", "getter-new", "setter"]) {
        let nextTimer = 10;
        const timers = new Map();
        const cleared = [];
        class SimpleSocket {
            constructor() {
                this.readyState = 0;
            }
            send() {}
            close() {}
        }
        const api = makeApi({
            setTimeout: (fn) => {
                const id = ++nextTimer;
                timers.set(id, fn);
                return id;
            },
            clearTimeout: (id) => {
                cleared.push(id);
                timers.delete(id);
            },
            setInterval: () => 99,
            clearInterval: () => {},
            WebSocket: SimpleSocket,
        });
        api.sessionId = "s-setup";
        let timerSlot = 1;
        timers.set(1, () => {});
        let reentered = false;
        Object.defineProperty(api, "setupTimer", {
            configurable: true,
            get() {
                if (mode.startsWith("getter") && !reentered) {
                    reentered = true;
                    api.setupWebSocketToService();
                    return mode === "getter-new" ? timerSlot : 1;
                }
                return timerSlot;
            },
            set(v) {
                timerSlot = v;
                if (mode === "setter" && !reentered && v === null) {
                    reentered = true;
                    api.setupWebSocketToService();
                }
            },
        });
        api.clearSetupTimer();
        assert.equal(reentered, true, mode);
        assert.equal(timerSlot, 11, `${mode}: new setupTimer preserved`);
        assert.equal(timers.has(11), true, `${mode}: new setupTimer not cleared`);
        assert.equal(cleared.includes(1), true, `${mode}: old setupTimer cleared`);
        assert.equal(cleared.includes(11), false, `${mode}: new setupTimer never passed to clearTimeout`);
    }
    {
        const cleared = [];
        const api = makeApi({ clearTimeout: (id) => cleared.push(id) });
        api.setupTimer = 0;
        api.clearSetupTimer();
        assert.equal(api.setupTimer, null);
        assert.deepEqual(cleared, [0]);
    }

    // 3. clearIdleTimer(): re-entrant startIdleTimer() inside idleTimer getter or setter
    //    preserves newly armed idleTimer while cancelling any captured old timer; timer ID 0 still clears.
    for (const mode of ["getter-old", "getter-new", "setter"]) {
        let nextTimer = 20;
        const timers = new Map();
        const cleared = [];
        const api = makeApi({
            setTimeout: (fn) => {
                const id = ++nextTimer;
                timers.set(id, fn);
                return id;
            },
            clearTimeout: (id) => {
                cleared.push(id);
                timers.delete(id);
            },
        });
        api.idleTimeoutMs = 60_000;
        let timerSlot = 2;
        timers.set(2, () => {});
        let reentered = false;
        Object.defineProperty(api, "idleTimer", {
            configurable: true,
            get() {
                if (mode.startsWith("getter") && !reentered) {
                    reentered = true;
                    api.startIdleTimer();
                    return mode === "getter-new" ? timerSlot : 2;
                }
                return timerSlot;
            },
            set(v) {
                timerSlot = v;
                if (mode === "setter" && !reentered && v === null) {
                    reentered = true;
                    api.startIdleTimer();
                }
            },
        });
        api.clearIdleTimer();
        assert.equal(reentered, true, mode);
        assert.equal(timerSlot, 21, `${mode}: new idleTimer preserved`);
        assert.equal(timers.has(21), true, `${mode}: new idleTimer not cleared`);
        assert.equal(cleared.includes(2), true, `${mode}: old idleTimer cleared`);
        assert.equal(cleared.includes(21), false, `${mode}: new idleTimer never passed to clearTimeout`);
    }
    {
        const cleared = [];
        const api = makeApi({ clearTimeout: (id) => cleared.push(id) });
        api.idleTimer = 0;
        api.clearIdleTimer();
        assert.equal(api.idleTimer, null);
        assert.deepEqual(cleared, [0]);
    }
});

test("stopUpdateBandwidthUsage() and _setBandwidthText() re-check replacement and per-ID ownership across re-entrant callbacks", () => {
    // 1. stopUpdateBandwidthUsage(): re-entrant updateBandwidthUsage() inside intervalId getter/setter,
    //    clearInterval(), bytesIn setter, or _setBandwidthText getter/throwing override preserves the new session's state.
    for (const mode of [
        "getter-old",
        "getter-new",
        "setter",
        "clearInterval",
        "bytesIn-setter",
        "setText-getter",
        "setText-throw",
    ]) {
        let nextInt = 30;
        const cleared = [];
        const uploadEl = { textContent: "old-up" };
        const downloadEl = { textContent: "old-down" };
        let api;
        let intSlot = 3;
        let reentered = false;
        const startNewBandwidth = () => {
            intSlot = null;
            api.updateBandwidthUsage();
            api.bytesIn = 4096;
            api.bytesOut = 2048;
            api.history = [{ uploadKbps: 2, downloadKbps: 4, totalKbps: 6 }];
            uploadEl.textContent = "2.00";
            downloadEl.textContent = "4.00";
        };
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            console: { log() {}, warn() {}, error() {} },
            performance: { now: () => 1000 },
            setInterval: () => ++nextInt,
            clearInterval: (id) => {
                cleared.push(id);
                if (mode === "clearInterval" && !reentered) {
                    reentered = true;
                    startNewBandwidth();
                }
            },
            document: {
                getElementById: (id) =>
                    id === "upload-speed" ? uploadEl : id === "download-speed" ? downloadEl : null,
            },
        });
        api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        Object.defineProperty(api, "intervalId", {
            configurable: true,
            get() {
                if (mode.startsWith("getter") && !reentered) {
                    reentered = true;
                    startNewBandwidth();
                    return mode === "getter-new" ? intSlot : 3;
                }
                return intSlot;
            },
            set(v) {
                intSlot = v;
                if (mode === "setter" && !reentered && v === null) {
                    reentered = true;
                    startNewBandwidth();
                }
            },
        });
        if (mode === "bytesIn-setter") {
            let bytesInSlot = 100;
            Object.defineProperty(api, "bytesIn", {
                configurable: true,
                get: () => bytesInSlot,
                set(v) {
                    bytesInSlot = v;
                    if (!reentered && v === 0) {
                        reentered = true;
                        startNewBandwidth();
                    }
                },
            });
        } else if (mode === "setText-getter") {
            const protoSetText = ctx.GeminiLiveAPI.prototype._setBandwidthText;
            Object.defineProperty(api, "_setBandwidthText", {
                configurable: true,
                get() {
                    if (!reentered) {
                        reentered = true;
                        startNewBandwidth();
                    }
                    return protoSetText;
                },
            });
        } else if (mode === "setText-throw") {
            api._setBandwidthText = () => {
                if (!reentered) {
                    reentered = true;
                    startNewBandwidth();
                }
                throw new Error("override boom after re-entry");
            };
        }
        api.stopUpdateBandwidthUsage();
        assert.equal(reentered, true, mode);
        assert.equal(intSlot, 31, `${mode}: new intervalId preserved`);
        assert.equal(cleared.includes(31), false, `${mode}: new interval never cancelled`);
        if (!mode.startsWith("getter")) {
            assert.equal(cleared.includes(3), true, `${mode}: old interval cancelled`);
        }
        assert.equal(api.bytesIn, 4096, `${mode}: bytesIn preserved`);
        assert.equal(api.bytesOut, 2048, `${mode}: bytesOut preserved`);
        assert.equal(api.history.length, 1, `${mode}: history preserved`);
        assert.equal(uploadEl.textContent, "2.00", `${mode}: upload-speed preserved`);
        assert.equal(downloadEl.textContent, "4.00", `${mode}: download-speed preserved`);
    }

    // 2. _setBandwidthText(): re-entrant _setBandwidthText() inside globalThis.document,
    //    doc.getElementById getter, getElementById() call (same ID or aliased element), or
    //    re-entrant updateBandwidthUsage() preserves the newer write.
    for (const mode of ["document-getter", "getById-getter", "getById-sameId", "getById-aliasEl", "rearm"]) {
        const uploadEl = { textContent: "init" };
        let reentered = false;
        let api;
        const ctx = loadScript("gemini-live-api.js", ["globalThis", "GeminiLiveAPI"], {
            console: { log() {}, warn() {}, error() {} },
            performance: { now: () => 1000 },
            setInterval: () => 77,
            clearInterval: () => {},
        });
        api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        const fakeDoc = {};
        const getByIdFn = (id) => {
            if (!reentered && mode === "getById-sameId" && id === "upload-speed") {
                reentered = true;
                api._setBandwidthText("upload-speed", "12.34");
            } else if (!reentered && mode === "getById-aliasEl" && id === "upload-speed") {
                reentered = true;
                api._setBandwidthText("alias-upload", "9.99");
            } else if (!reentered && mode === "rearm" && id === "upload-speed") {
                reentered = true;
                api.updateBandwidthUsage();
                uploadEl.textContent = "7.77";
            }
            return id === "upload-speed" || id === "alias-upload" ? uploadEl : null;
        };
        Object.defineProperty(fakeDoc, "getElementById", {
            configurable: true,
            get() {
                if (!reentered && mode === "getById-getter") {
                    reentered = true;
                    api._setBandwidthText("upload-speed", "12.34");
                }
                return getByIdFn;
            },
        });
        Object.defineProperty(ctx.globalThis, "document", {
            configurable: true,
            get() {
                if (!reentered && mode === "document-getter") {
                    reentered = true;
                    api._setBandwidthText("upload-speed", "12.34");
                }
                return fakeDoc;
            },
        });
        api._setBandwidthText("upload-speed", "0.00");
        assert.equal(reentered, true, mode);
        const expected =
            mode === "getById-aliasEl" ? "9.99" : mode === "rearm" ? "7.77" : "12.34";
        assert.equal(uploadEl.textContent, expected, `${mode}: newer write preserved`);

        // Subsequent non-re-entrant update still works cleanly (no leaked active ID lock).
        api._setBandwidthText("upload-speed", "1.23");
        assert.equal(uploadEl.textContent, "1.23", `${mode}: sequential update still works`);
    }

    // 3. _setBandwidthText(): throwing textContent setter that re-entrantly updates the same ID
    //    suppresses the superseded outer warning, while a normal throw still warns.
    {
        const warnings = [];
        let reentered = false;
        let textSlot = "";
        let api;
        const uploadEl = {
            get textContent() {
                return textSlot;
            },
            set textContent(v) {
                if (!reentered && v === "0.00") {
                    reentered = true;
                    api._setBandwidthText("upload-speed", "5.55");
                    throw new Error("stale outer throw");
                }
                textSlot = v;
            },
        };
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            console: { log() {}, warn: (...args) => warnings.push(args.join(" ")), error() {} },
            document: { getElementById: (id) => (id === "upload-speed" ? uploadEl : null) },
        });
        api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        api._setBandwidthText("upload-speed", "0.00");
        assert.equal(reentered, true);
        assert.equal(textSlot, "5.55");
        assert.deepEqual(warnings, []);
    }
});

test("_closeWebRtcManager(), noteActivity(), and takeAutoResume() re-check lifecycle ownership across re-entrant callbacks", () => {
    // 1. _closeWebRtcManager(): re-entrant setupWebSocketToService(), connect(), resume(),
    //    _closeWebRtcManager(), or disconnect() inside this.webRtcManager or manager.close getter
    //    never closes a replacement manager or double-closes.
    for (const hook of ["manager-getter", "close-getter"]) {
        for (const trigger of ["setupWs", "connect", "closeAgain", "disconnect"]) {
            let newClosed = 0;
            let innerClosed = 0;
            let reentered = false;
            const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
                WebSocket: class {
                    static OPEN = 1;
                    static CONNECTING = 0;
                    constructor() {
                        this.readyState = 1;
                    }
                    close() {}
                    send() {}
                },
                fetch: () => new Promise(() => {}),
                AbortController,
                setTimeout: () => 1,
                clearTimeout() {},
                setInterval: () => 1,
                clearInterval() {},
                document: { getElementById: () => null },
                console: { log() {}, warn() {}, error() {} },
            });
            const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
            const innerMgr = { close() { innerClosed++; } };
            const targetMgr = {};
            const doTrigger = () => {
                if (trigger === "setupWs") {
                    api.setupWebSocketToService("replacement-session");
                } else if (trigger === "connect") {
                    api.connect().catch(() => {});
                } else if (trigger === "closeAgain") {
                    api._closeWebRtcManager({ markClosed: true });
                } else if (trigger === "disconnect") {
                    api.disconnect();
                }
            };
            Object.defineProperty(targetMgr, "close", {
                configurable: true,
                get() {
                    if (!reentered && hook === "close-getter") {
                        reentered = true;
                        doTrigger();
                    }
                    return function () {
                        newClosed++;
                    };
                },
            });
            Object.defineProperty(api, "webRtcManager", {
                configurable: true,
                get() {
                    if (!reentered && hook === "manager-getter") {
                        reentered = true;
                        doTrigger();
                        return targetMgr;
                    }
                    return reentered ? innerMgr : targetMgr;
                },
                set() {},
            });
            api._closeWebRtcManager({ markClosed: false });
            assert.equal(reentered, true, `${hook}/${trigger}: reentered`);
            assert.equal(newClosed, 0, `${hook}/${trigger}: superseded manager not closed`);
            if (trigger === "closeAgain" || trigger === "disconnect" || trigger === "connect") {
                assert.equal(innerClosed, 1, `${hook}/${trigger}: inner teardown ran once`);
            }
        }
    }

    // 2. noteActivity() and _noteActivityQuietly(): re-entrant disconnect(), noteActivity(),
    //    setupWebSocketToService(), or clearIdleTimer() inside performance.now() or
    //    this.noteActivity getter does not resurrect or overwrite lastActivityAt.
    for (const trigger of ["disconnect", "noteAgain", "setupWs", "clearIdle", "quietGetter"]) {
        let nowVal = 12345;
        let reentered = false;
        let api;
        let noteBodyCalls = 0;
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: class {
                static OPEN = 1;
                static CONNECTING = 0;
                constructor() {
                    this.readyState = 1;
                }
                close() {}
                send() {}
            },
            performance: {
                now() {
                    if (!reentered && api && trigger !== "quietGetter") {
                        reentered = true;
                        if (trigger === "disconnect") {
                            api.disconnect();
                        } else if (trigger === "noteAgain") {
                            nowVal = 99999;
                            api.noteActivity();
                        } else if (trigger === "setupWs") {
                            api.setupWebSocketToService("new-sid");
                            api.lastActivityAt = null;
                        } else if (trigger === "clearIdle") {
                            api.clearIdleTimer();
                            api.lastActivityAt = null;
                        }
                    }
                    return nowVal;
                },
            },
            setTimeout: () => 1,
            clearTimeout() {},
            setInterval: () => 1,
            clearInterval() {},
            document: { getElementById: () => null },
            console: { log() {}, warn() {}, error() {} },
        });
        api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.lastActivityAt = 500;
        if (trigger === "quietGetter") {
            Object.defineProperty(api, "noteActivity", {
                configurable: true,
                get() {
                    if (!reentered) {
                        reentered = true;
                        api.disconnect();
                    }
                    return function () {
                        noteBodyCalls++;
                        this.lastActivityAt = 77777;
                    };
                },
            });
            api._noteActivityQuietly();
            assert.equal(reentered, true, trigger);
            assert.equal(noteBodyCalls, 0, `${trigger}: stale noteActivity not invoked`);
            assert.equal(api.lastActivityAt, null, `${trigger}: lastActivityAt stays null`);
        } else {
            api.noteActivity();
            assert.equal(reentered, true, trigger);
            if (trigger === "noteAgain") {
                assert.equal(api.lastActivityAt, 99999, `${trigger}: newer inner timestamp preserved`);
            } else {
                assert.equal(api.lastActivityAt, null, `${trigger}: lastActivityAt not resurrected`);
            }
        }
    }

    // 3. takeAutoResume(): re-entrant takeAutoResume(), connect(), disconnect(), or setupWs
    //    inside performance.now(), autoResumeTimes getter, array Proxy item getter, or setter
    //    returns false from the outer call and preserves newer autoResumeTimes.
    for (const mode of ["perf-nested", "getter-nested", "getter-connect", "getter-disconnect", "proxy-nested", "setter-disconnect"]) {
        let nowVal = 1000;
        let stored = [];
        let reentered = false;
        let api;
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            performance: {
                now() {
                    if (!reentered && api && mode === "perf-nested") {
                        reentered = true;
                        nowVal = 2000;
                        api.takeAutoResume();
                        return 1000;
                    }
                    return nowVal;
                },
            },
            fetch: () => new Promise(() => {}),
            AbortController,
            setTimeout: () => 1,
            clearTimeout() {},
            setInterval: () => 1,
            clearInterval() {},
            document: { getElementById: () => null },
            console: { log() {}, warn() {}, error() {} },
        });
        api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        const proxyArr = new Proxy([500], {
            get(target, prop, receiver) {
                if (prop === "0" && !reentered && mode === "proxy-nested") {
                    reentered = true;
                    nowVal = 2000;
                    api.takeAutoResume();
                }
                return Reflect.get(target, prop, receiver);
            },
        });
        Object.defineProperty(api, "autoResumeTimes", {
            configurable: true,
            get() {
                if (!reentered && mode === "getter-nested") {
                    reentered = true;
                    nowVal = 2000;
                    api.takeAutoResume();
                    return [];
                }
                if (!reentered && mode === "getter-connect") {
                    reentered = true;
                    api.connect().catch(() => {});
                    return [900];
                }
                if (!reentered && mode === "getter-disconnect") {
                    reentered = true;
                    api.disconnect();
                    return [];
                }
                if (!reentered && mode === "proxy-nested") {
                    return proxyArr;
                }
                return stored;
            },
            set(v) {
                if (!reentered && mode === "setter-disconnect") {
                    reentered = true;
                    api.disconnect();
                    stored = [];
                    return;
                }
                stored = v;
            },
        });
        const allowed = api.takeAutoResume();
        assert.equal(reentered, true, mode);
        assert.equal(allowed, false, `${mode}: superseded outer takeAutoResume returns false`);
        if (mode === "perf-nested" || mode === "getter-nested" || mode === "proxy-nested") {
            assert.deepEqual(plain(stored), [2000], `${mode}: inner autoResumeTimes preserved`);
        } else {
            assert.deepEqual(plain(stored), [], `${mode}: reset/disconnected autoResumeTimes preserved`);
        }
    }
});

test("sendMessage(), sendTextMessage(), and sendVoiceActivityMessage() re-check lifecycle ownership across re-entrant callbacks", () => {
    // 1. sendMessage(): re-entrant disconnect() or setupWebSocketToService() inside
    //    this.webSocket getter, WebSocket.OPEN getter, webSocket.readyState getter,
    //    message toJSON(), or webSocket.send getter aborts before calling send() and returns false.
    for (const hook of ["ws-getter", "open-getter", "readyState-getter", "toJSON", "send-getter"]) {
        for (const trigger of ["disconnect", "setupWs"]) {
            let sendCalls = 0;
            let reentered = false;
            let api;
            let openVal = 1;
            class FakeWs {
                constructor() {
                    this.readyState = 1;
                }
                close() {}
                send() {}
            }
            Object.defineProperty(FakeWs, "OPEN", {
                configurable: true,
                get() {
                    if (!reentered && api && hook === "open-getter") {
                        reentered = true;
                        if (trigger === "disconnect") api.disconnect();
                        else api.setupWebSocketToService("new-sid");
                    }
                    return openVal;
                },
            });
            Object.defineProperty(FakeWs, "CONNECTING", { configurable: true, value: 0 });
            const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
                WebSocket: FakeWs,
                setTimeout: () => 1,
                clearTimeout() {},
                setInterval: () => 1,
                clearInterval() {},
                document: { getElementById: () => null },
                console: { log() {}, warn() {}, error() {} },
            });
            api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
            const doTrigger = () => {
                if (trigger === "disconnect") api.disconnect();
                else api.setupWebSocketToService("new-sid");
            };
            const ws = {
                close() {},
                get readyState() {
                    if (!reentered && hook === "readyState-getter") {
                        reentered = true;
                        doTrigger();
                    }
                    return 1;
                },
                get send() {
                    if (!reentered && hook === "send-getter") {
                        reentered = true;
                        doTrigger();
                    }
                    return function () {
                        sendCalls++;
                    };
                },
            };
            if (hook === "ws-getter") {
                Object.defineProperty(api, "webSocket", {
                    configurable: true,
                    get() {
                        if (!reentered) {
                            reentered = true;
                            doTrigger();
                        }
                        return ws;
                    },
                    set() {},
                });
            } else {
                api.webSocket = ws;
            }
            const msg =
                hook === "toJSON"
                    ? {
                          toJSON() {
                              if (!reentered) {
                                  reentered = true;
                                  doTrigger();
                              }
                              return { ok: true };
                          },
                      }
                    : { ok: true };
            const sent = api.sendMessage(msg);
            assert.equal(reentered, true, `${hook}/${trigger}: reentered`);
            assert.equal(sent, false, `${hook}/${trigger}: returns false`);
            assert.equal(sendCalls, 0, `${hook}/${trigger}: send not called`);
        }
    }

    // 2. sendTextMessage() and sendVoiceActivityMessage(): re-entrant disconnect() or
    //    setupWebSocketToService() inside this.isSetupComplete or this.sendMessage getter aborts
    //    without sending; re-entrant disconnect(), clearIdleTimer(), or noteActivity() inside
    //    sendMessage() preserves the inner lastActivityAt without resurrecting or clobbering it.
    for (const method of ["sendTextMessage", "sendVoiceActivityMessage"]) {
        for (const mode of [
            "setupComplete-disconnect",
            "sendMessage-getter-disconnect",
            "send-disconnect",
            "send-clearIdle",
            "send-noteActivity",
        ]) {
            let nowVal = 9999;
            let sendCalls = 0;
            let reentered = false;
            const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
                WebSocket: class {
                    static OPEN = 1;
                    static CONNECTING = 0;
                    constructor() {
                        this.readyState = 1;
                    }
                    close() {}
                    send() {}
                },
                performance: { now: () => nowVal },
                setTimeout: () => 1,
                clearTimeout() {},
                setInterval: () => 1,
                clearInterval() {},
                document: { getElementById: () => null },
                console: { log() {}, warn() {}, error() {} },
            });
            const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
            api.isSetupComplete = true;
            api.webSocket = {
                readyState: 1,
                close() {},
                send() {
                    sendCalls++;
                    if (!reentered && mode === "send-disconnect") {
                        reentered = true;
                        api.disconnect();
                    } else if (!reentered && mode === "send-clearIdle") {
                        reentered = true;
                        api.clearIdleTimer();
                        api.lastActivityAt = null;
                    } else if (!reentered && mode === "send-noteActivity") {
                        reentered = true;
                        nowVal = 54321;
                        api.noteActivity();
                        nowVal = 9999;
                    }
                },
            };
            if (mode === "setupComplete-disconnect") {
                Object.defineProperty(api, "isSetupComplete", {
                    configurable: true,
                    get() {
                        if (!reentered) {
                            reentered = true;
                            api.disconnect();
                        }
                        return true;
                    },
                    set() {},
                });
            } else if (mode === "sendMessage-getter-disconnect") {
                const origSendMessage = api.sendMessage;
                Object.defineProperty(api, "sendMessage", {
                    configurable: true,
                    get() {
                        if (!reentered) {
                            reentered = true;
                            api.disconnect();
                        }
                        return origSendMessage;
                    },
                });
            }
            const ok = method === "sendTextMessage" ? api.sendTextMessage("hello") : api.sendVoiceActivityMessage(true);
            assert.equal(reentered, true, `${method}/${mode}: reentered`);
            if (mode.startsWith("send-")) {
                assert.equal(ok, true, `${method}/${mode}: returns true after send`);
                assert.equal(sendCalls, 1, `${method}/${mode}: sent once`);
                assert.equal(
                    api.lastActivityAt,
                    mode === "send-noteActivity" ? 54321 : null,
                    `${method}/${mode}: lastActivityAt preserved`
                );
            } else {
                assert.equal(ok, false, `${method}/${mode}: aborted before send`);
                assert.equal(sendCalls, 0, `${method}/${mode}: never sent`);
                assert.equal(api.lastActivityAt, null, `${method}/${mode}: lastActivityAt stays null`);
            }
        }
    }
});

test("sendAudioStreamEnd(), sendRealtimeInputMessage(), _reportError(), and _reportIdleTimeout() re-check lifecycle ownership across re-entrant getters", () => {
    // 1. sendAudioStreamEnd() and sendRealtimeInputMessage() (audio & video): re-entrant
    //    disconnect() or setupWebSocketToService() inside isSetupComplete or sendMessage getter
    //    aborts without sending onto a replacement unready socket.
    for (const method of ["sendAudioStreamEnd", "sendRealtimeAudio", "sendRealtimeVideo"]) {
        for (const hook of ["isSetupComplete", "sendMessage"]) {
            for (const trigger of ["disconnect", "setupWs"]) {
                const sent = [];
                let reentered = false;
                const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
                    WebSocket: class {
                        static OPEN = 1;
                        static CONNECTING = 0;
                        constructor() {
                            this.readyState = 1;
                        }
                        close() {}
                        send(payload) {
                            sent.push(payload);
                        }
                    },
                    setTimeout: () => 1,
                    clearTimeout() {},
                    setInterval: () => 1,
                    clearInterval() {},
                    document: { getElementById: () => null },
                    console: { log() {}, warn() {}, error() {} },
                });
                const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
                const newWs = {
                    readyState: 1,
                    close() {},
                    send(payload) {
                        sent.push(payload);
                    },
                };
                api.webSocket = {
                    readyState: 1,
                    close() {},
                    send(payload) {
                        sent.push(payload);
                    },
                };
                let setupVal = true;
                const runTrigger = () => {
                    reentered = true;
                    if (trigger === "disconnect") {
                        api.disconnect();
                        api.webSocket = newWs;
                        setupVal = false;
                    } else {
                        api.setupWebSocketToService();
                    }
                };
                if (hook === "isSetupComplete") {
                    Object.defineProperty(api, "isSetupComplete", {
                        configurable: true,
                        get() {
                            if (!reentered) {
                                runTrigger();
                                return true;
                            }
                            return setupVal;
                        },
                        set(v) {
                            setupVal = v;
                        },
                    });
                } else {
                    api.isSetupComplete = true;
                    const origSendMessage = api.sendMessage;
                    Object.defineProperty(api, "sendMessage", {
                        configurable: true,
                        get() {
                            if (!reentered) {
                                runTrigger();
                            }
                            return origSendMessage;
                        },
                    });
                }
                const ok =
                    method === "sendAudioStreamEnd"
                        ? api.sendAudioStreamEnd()
                        : method === "sendRealtimeAudio"
                          ? api.sendRealtimeInputMessage("AAAA", "audio/pcm;rate=16000")
                          : api.sendRealtimeInputMessage("AAAA", "image/jpeg", true);
                assert.equal(reentered, true, `${method}/${hook}/${trigger}: reentered`);
                assert.equal(ok, false, `${method}/${hook}/${trigger}: returns false`);
                assert.equal(sent.length, 0, `${method}/${hook}/${trigger}: never sent`);
            }
        }
    }

    // 2. _reportError() and _reportIdleTimeout(): re-entrant lifecycle changes inside the
    //    onErrorMessage / onIdleTimeout getter skip invoking the stale callback, while normal
    //    non-reentrant calls still invoke it once.
    for (const [method, prop, triggers] of [
        ["_reportError", "onErrorMessage", ["disconnect", "teardown", "setupWs"]],
        ["_reportIdleTimeout", "onIdleTimeout", ["disconnect", "teardown", "setupWs", "startIdle", "clearIdle"]],
    ]) {
        for (const trigger of triggers) {
            let reentered = false;
            let calls = 0;
            const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
                WebSocket: class {
                    static OPEN = 1;
                    static CONNECTING = 0;
                    constructor() {
                        this.readyState = 1;
                    }
                    close() {}
                    send() {}
                },
                performance: { now: () => 1000 },
                setTimeout: () => 1,
                clearTimeout() {},
                setInterval: () => 1,
                clearInterval() {},
                document: { getElementById: () => null },
                console: { log() {}, warn() {}, error() {} },
            });
            const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
            api.idleTimeoutMs = 60000;
            Object.defineProperty(api, prop, {
                configurable: true,
                get() {
                    if (!reentered) {
                        reentered = true;
                        if (trigger === "disconnect") api.disconnect();
                        else if (trigger === "teardown") api._teardownSession();
                        else if (trigger === "setupWs") api.setupWebSocketToService();
                        else if (trigger === "startIdle") api.startIdleTimer();
                        else if (trigger === "clearIdle") api.clearIdleTimer();
                    }
                    return () => {
                        calls++;
                    };
                },
            });
            api[method]("stale-notice");
            assert.equal(reentered, true, `${method}/${trigger}: reentered`);
            assert.equal(calls, 0, `${method}/${trigger}: stale callback skipped`);
        }

        // Normal non-reentrant call still delivers once.
        const delivered = [];
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            console: { log() {}, warn() {}, error() {} },
        });
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        api[prop] = (msg) => delivered.push(msg);
        api[method]("real-notice");
        assert.deepEqual(delivered, ["real-notice"], `${method}: normal call still delivered`);
    }
});

test("initBackendService(), setupFuncDeclarationToService(), and connect() re-check lifecycle ownership across re-entrant getters and randomId()", async () => {
    // 1. initBackendService(): re-entrant disconnect(), abort, or !isCurrent() inside getters
    //    rejects as cancelled without clobbering location/endPoint, logging console.error, or
    //    calling postWithRetry(); prepare() sees created=false and skips abandonSession().
    for (const hook of ["endPoint", "environment", "setApiHost", "model", "location", "controlUrl", "postWithRetry"]) {
        const errors = [];
        const postCalls = [];
        const abandoned = [];
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            console: {
                log() {},
                warn() {},
                error(...args) {
                    errors.push(args.join(" "));
                },
            },
        });
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.abandonSession = (sid) => abandoned.push(sid);
        api.postWithRetry = async (url, body) => {
            postCalls.push({ url, body });
            return { project_id: "p1" };
        };
        let reentered = false;
        const trigger = () => {
            reentered = true;
            api.disconnect();
            api.location = "asia-northeast1";
        };
        if (hook === "endPoint") {
            api.setModel("gemini-3.5-live-early-exp");
            api.location = "europe-west4";
            let epVal = "prod";
            Object.defineProperty(api, "endPoint", {
                configurable: true,
                get() {
                    if (!reentered) trigger();
                    return epVal;
                },
                set(v) {
                    epVal = v;
                },
            });
        } else if (hook === "environment") {
            api.endPoint = "";
            api.setModel("gemini-3.5-live-early-exp");
            Object.defineProperty(api, "environment", {
                configurable: true,
                get() {
                    if (!reentered) trigger();
                    return "prod";
                },
            });
        } else if (hook === "setApiHost") {
            api.endPoint = "";
            api.setModel("gemini-3.5-live-early-exp");
            const origSetApiHost = api.setApiHost;
            Object.defineProperty(api, "setApiHost", {
                configurable: true,
                get() {
                    if (!reentered) trigger();
                    return origSetApiHost;
                },
            });
        } else if (hook === "model") {
            api.location = "europe-west4";
            Object.defineProperty(api, "model", {
                configurable: true,
                get() {
                    if (!reentered) trigger();
                    return "gemini-3.5-live-early-exp";
                },
            });
        } else if (hook === "location") {
            let locVal = "europe-west4";
            Object.defineProperty(api, "location", {
                configurable: true,
                get() {
                    if (!reentered) trigger();
                    return locVal;
                },
                set(v) {
                    locVal = v;
                },
            });
        } else if (hook === "controlUrl") {
            Object.defineProperty(api, "controlUrl", {
                configurable: true,
                get() {
                    if (!reentered) trigger();
                    return "/api/control";
                },
            });
        } else if (hook === "postWithRetry") {
            const origPost = api.postWithRetry;
            Object.defineProperty(api, "postWithRetry", {
                configurable: true,
                get() {
                    if (!reentered) trigger();
                    return origPost;
                },
            });
        }
        await assert.rejects(
            () => api.initBackendService("old-sid", () => !reentered),
            /Could not start the session: cancelled/,
            `initBackendService/${hook}: rejects cancelled`
        );
        assert.equal(reentered, true, `initBackendService/${hook}: reentered`);
        assert.equal(api.location, "asia-northeast1", `initBackendService/${hook}: location preserved`);
        assert.equal(postCalls.length, 0, `initBackendService/${hook}: postWithRetry not called`);
        assert.equal(errors.length, 0, `initBackendService/${hook}: no console.error`);
        assert.equal(abandoned.length, 0, `initBackendService/${hook}: no abandonSession`);
    }

    // 1b. prepare() cancels cleanly without abandoning when initBackendService() is superseded
    //     inside this.endPoint getter.
    {
        const abandoned = [];
        const postCalls = [];
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            console: { log() {}, warn() {}, error() {} },
        });
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.abandonSession = (sid) => abandoned.push(sid);
        api.postWithRetry = async () => {
            postCalls.push(1);
            return { project_id: "p1" };
        };
        let reentered = false;
        Object.defineProperty(api, "endPoint", {
            configurable: true,
            get() {
                if (!reentered) {
                    reentered = true;
                    api.disconnect();
                }
                return "prod";
            },
            set() {},
        });
        const ok = await api.prepare();
        assert.equal(reentered, true);
        assert.equal(ok, false);
        assert.equal(postCalls.length, 0);
        assert.equal(abandoned.length, 0);
    }

    // 2. setupFuncDeclarationToService(): re-entrant abort/disconnect inside sessionId,
    //    _functionDeclarations, declarations.length, frUrl, or sendPostRequest rejects cancelled
    //    without calling sendPostRequest() or logging console.error.
    for (const hook of ["sessionId", "_functionDeclarations", "length", "frUrl", "sendPostRequest"]) {
        const errors = [];
        const postCalls = [];
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            console: {
                log() {},
                warn() {},
                error(...args) {
                    errors.push(args.join(" "));
                },
            },
        });
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        const controller = new AbortController();
        let reentered = false;
        const trigger = () => {
            reentered = true;
            controller.abort();
            api.disconnect();
        };
        api._functionDeclarations = () => [{ name: "fn" }];
        api.sendPostRequest = async (url, body) => {
            postCalls.push({ url, body });
            return {};
        };
        if (hook === "sessionId") {
            Object.defineProperty(api, "sessionId", {
                configurable: true,
                get() {
                    if (!reentered) trigger();
                    return "old-sid";
                },
            });
        } else if (hook === "_functionDeclarations") {
            api._functionDeclarations = () => {
                if (!reentered) trigger();
                return [{ name: "fn" }];
            };
        } else if (hook === "length") {
            api._functionDeclarations = () =>
                new Proxy([{ name: "fn" }], {
                    get(target, prop, receiver) {
                        if (prop === "length" && !reentered) trigger();
                        return Reflect.get(target, prop, receiver);
                    },
                });
        } else if (hook === "frUrl") {
            Object.defineProperty(api, "frUrl", {
                configurable: true,
                get() {
                    if (!reentered) trigger();
                    return "/api/post_endpoint";
                },
            });
        } else if (hook === "sendPostRequest") {
            const origSendPost = api.sendPostRequest;
            Object.defineProperty(api, "sendPostRequest", {
                configurable: true,
                get() {
                    if (!reentered) trigger();
                    return origSendPost;
                },
            });
        }
        await assert.rejects(
            () => api.setupFuncDeclarationToService(hook === "sessionId" ? undefined : "old-sid", controller.signal),
            /Could not set up function declarations: cancelled/,
            `setupFuncDeclarationToService/${hook}: rejects cancelled`
        );
        assert.equal(reentered, true, `setupFuncDeclarationToService/${hook}: reentered`);
        assert.equal(postCalls.length, 0, `setupFuncDeclarationToService/${hook}: sendPostRequest not called`);
        assert.equal(errors.length, 0, `setupFuncDeclarationToService/${hook}: no console.error`);
    }

    // 3. connect(): re-entrant disconnect() (including with no-op cancelPrepare/_teardownSession)
    //    or replacement inside randomId() or connectAttempt getter preserves the replacement
    //    sessionId / connectAttempt and stops before prepare().
    for (const mode of ["randomId-disconnect", "randomId-disconnect-noop-helpers", "connectAttempt-disconnect"]) {
        let api;
        let reentered = false;
        let nextId = 0;
        let prepareCalls = 0;
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            crypto: {
                randomUUID() {
                    const id = `sid-${++nextId}`;
                    if (api && !reentered && mode.startsWith("randomId-")) {
                        reentered = true;
                        api.disconnect();
                        api.sessionId = "newer-sid";
                    }
                    return id;
                },
            },
            console: { log() {}, warn() {}, error() {} },
        });
        api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.prepare = async () => {
            prepareCalls++;
            return false;
        };
        if (mode === "randomId-disconnect-noop-helpers") {
            api.cancelPrepare = () => {};
            api._teardownSession = () => {};
        }
        let attemptVal = 1;
        if (mode === "connectAttempt-disconnect") {
            Object.defineProperty(api, "connectAttempt", {
                configurable: true,
                get() {
                    if (!reentered) {
                        reentered = true;
                        api.disconnect();
                        attemptVal = 99;
                    }
                    return attemptVal;
                },
                set(v) {
                    attemptVal = v;
                },
            });
        }
        await api.connect();
        assert.equal(reentered, true, `connect/${mode}: reentered`);
        assert.equal(prepareCalls, 0, `connect/${mode}: prepare not called`);
        if (mode.startsWith("randomId-")) {
            assert.equal(api.sessionId, "newer-sid", `connect/${mode}: replacement sessionId preserved`);
        } else {
            assert.equal(attemptVal, 99, `connect/${mode}: replacement connectAttempt preserved`);
        }
    }
});

test("resume() and prepare() re-check lifecycle ownership across randomId(), transportMode/connectAttempt, and control getters", async () => {
    // 1. resume(): re-entrant setupWebSocketToService() or disconnect() inside randomId(),
    //    transportMode getter, or connectAttempt getter preserves the replacement socket/attempt,
    //    closes the old WebSocket, and stops before prepare().
    for (const mode of [
        "randomId-setupWs",
        "randomId-disconnect-noop",
        "transportMode-disconnect",
        "connectAttempt-disconnect",
    ]) {
        let api;
        let reentered = false;
        let prepareCalls = 0;
        let oldWsClosed = 0;
        let rtcCloseCalls = 0;
        const fakeNewWs = { readyState: 1, close() {}, send() {} };
        class FakeWS {
            constructor() {
                return fakeNewWs;
            }
        }
        FakeWS.CONNECTING = 0;
        FakeWS.OPEN = 1;
        FakeWS.CLOSING = 2;
        FakeWS.CLOSED = 3;
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: FakeWS,
            setTimeout: () => 1,
            clearTimeout() {},
            setInterval: () => 2,
            clearInterval() {},
            crypto: {
                randomUUID() {
                    if (api && !reentered && mode.startsWith("randomId-")) {
                        reentered = true;
                        if (mode === "randomId-setupWs") {
                            api.setupWebSocketToService();
                        } else {
                            api.disconnect();
                            api.webSocket = fakeNewWs;
                        }
                    }
                    return "uuid-outer";
                },
            },
            console: { log() {}, warn() {}, error() {} },
        });
        api = new ctx.GeminiLiveAPI("ws://localhost:18731/ws", "/api/control", "/api/post_endpoint");
        api.webSocket = {
            readyState: 3,
            close() {
                oldWsClosed++;
            },
        };
        api.prepare = async () => {
            prepareCalls++;
            return false;
        };
        if (mode === "randomId-disconnect-noop") {
            api.cancelPrepare = () => {};
            api._teardownSession = () => {};
        }
        if (mode === "transportMode-disconnect") {
            api._closeWebRtcManager = (opts) => {
                if (opts && opts.keepLocalMedia) {
                    rtcCloseCalls++;
                }
            };
            Object.defineProperty(api, "transportMode", {
                configurable: true,
                get() {
                    if (!reentered) {
                        reentered = true;
                        api.disconnect();
                    }
                    return "webrtc";
                },
            });
        }
        let attemptVal = 2;
        if (mode === "connectAttempt-disconnect") {
            Object.defineProperty(api, "connectAttempt", {
                configurable: true,
                get() {
                    if (!reentered) {
                        reentered = true;
                        api.disconnect();
                        attemptVal = 77;
                    }
                    return attemptVal;
                },
                set(v) {
                    attemptVal = v;
                },
            });
        }
        await api.resume("handle-1");
        assert.equal(reentered, true, `resume/${mode}: reentered`);
        assert.equal(prepareCalls, 0, `resume/${mode}: prepare not called`);
        assert.equal(oldWsClosed, 1, `resume/${mode}: oldWebSocket closed`);
        if (mode.startsWith("randomId-")) {
            assert.equal(api.webSocket, fakeNewWs, `resume/${mode}: replacement webSocket preserved`);
        } else if (mode === "transportMode-disconnect") {
            assert.equal(rtcCloseCalls, 0, `resume/${mode}: _closeWebRtcManager skipped`);
        } else {
            assert.equal(attemptVal, 77, `resume/${mode}: replacement connectAttempt preserved`);
        }
    }

    // 2. prepare(): re-entrant disconnect() inside control.project_id, setProjectId(), or
    //    control.idle_timeout_s stops before mutating projectId/idleTimeoutMs or posting FC.
    for (const mode of ["project_id-getter", "setProjectId", "idle_timeout_s-getter"]) {
        const abandoned = [];
        let fcCalls = 0;
        let setProjectCalls = 0;
        let reentered = false;
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            console: { log() {}, warn() {}, error() {} },
        });
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.projectId = "orig-proj";
        api.idleTimeoutMs = 0;
        api.abandonSession = (sid) => abandoned.push(sid);
        api.setupFuncDeclarationToService = async () => {
            fcCalls++;
        };
        const origSetProjectId = api.setProjectId.bind(api);
        api.setProjectId = (p) => {
            setProjectCalls++;
            if (mode === "setProjectId" && !reentered) {
                reentered = true;
                api.disconnect();
                api.idleTimeoutMs = 45000;
            }
            origSetProjectId(p);
        };
        api.initBackendService = async () => ({
            get project_id() {
                if (mode === "project_id-getter" && !reentered) {
                    reentered = true;
                    api.disconnect();
                }
                return "stale-proj";
            },
            get idle_timeout_s() {
                if (mode === "idle_timeout_s-getter" && !reentered) {
                    reentered = true;
                    api.disconnect();
                    api.idleTimeoutMs = 30000;
                }
                return 120;
            },
        });
        const ok = await api.prepare(api.connectAttempt);
        assert.equal(reentered, true, `prepare/${mode}: reentered`);
        assert.equal(ok, false, `prepare/${mode}: returns false`);
        assert.equal(fcCalls, 0, `prepare/${mode}: setupFuncDeclarationToService skipped`);
        assert.equal(abandoned.length, 1, `prepare/${mode}: abandons created session`);
        if (mode === "project_id-getter") {
            assert.equal(setProjectCalls, 0, `prepare/${mode}: setProjectId skipped`);
            assert.equal(api.projectId, "orig-proj", `prepare/${mode}: projectId preserved`);
            assert.equal(api.idleTimeoutMs, 0, `prepare/${mode}: idleTimeoutMs preserved`);
        } else if (mode === "setProjectId") {
            assert.equal(api.idleTimeoutMs, 45000, `prepare/${mode}: idleTimeoutMs preserved`);
        } else {
            assert.equal(api.idleTimeoutMs, 30000, `prepare/${mode}: idleTimeoutMs preserved`);
        }
    }
});

test("sendInitialSetupMessages(), startIdleTimer(), and onReceiveMessage() re-check lifecycle ownership across getters and bytesIn accounting", async () => {
    // 1. sendInitialSetupMessages(): re-entrant disconnect() inside default webSocket, endPoint,
    //    environment, model, resolvedModel setter, or transportMode getter aborts without
    //    clobbering resolvedModel, initiating WebRTC, or sending a setup frame.
    for (const hook of [
        "default-webSocket",
        "endPoint",
        "environment",
        "model",
        "resolvedModel-setter",
        "transportMode",
    ]) {
        let reentered = false;
        let sendCalls = 0;
        let rtcInitCalls = 0;
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            console: { log() {}, warn() {}, error() {} },
        });
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        const ws = { readyState: 1, send() {} };
        api.webSocket = ws;
        api.resolvedModel = "replacement-model";
        api.webRtcManager = {
            initiateSession: async () => {
                rtcInitCalls++;
                return "offer-sdp";
            },
        };
        api.sendMessage = () => {
            sendCalls++;
            return true;
        };
        if (hook === "default-webSocket") {
            Object.defineProperty(api, "webSocket", {
                configurable: true,
                get() {
                    if (!reentered) {
                        reentered = true;
                        api.disconnect();
                        api.resolvedModel = "replacement-model";
                    }
                    return ws;
                },
                set() {},
            });
        } else if (hook === "endPoint") {
            Object.defineProperty(api, "endPoint", {
                configurable: true,
                get() {
                    if (!reentered) {
                        reentered = true;
                        api.disconnect();
                        api.resolvedModel = "replacement-model";
                    }
                    return "prod";
                },
            });
        } else if (hook === "environment") {
            api.endPoint = "";
            Object.defineProperty(api, "environment", {
                configurable: true,
                get() {
                    if (!reentered) {
                        reentered = true;
                        api.disconnect();
                        api.resolvedModel = "replacement-model";
                    }
                    return "prod";
                },
            });
        } else if (hook === "model") {
            Object.defineProperty(api, "model", {
                configurable: true,
                get() {
                    if (!reentered) {
                        reentered = true;
                        api.disconnect();
                        api.resolvedModel = "replacement-model";
                    }
                    return "stale-model";
                },
            });
        } else if (hook === "resolvedModel-setter") {
            let stored = "replacement-model";
            api.transportMode = "webrtc";
            Object.defineProperty(api, "resolvedModel", {
                configurable: true,
                get() {
                    return stored;
                },
                set(v) {
                    stored = v;
                    if (!reentered) {
                        reentered = true;
                        api.disconnect();
                    }
                },
            });
        } else if (hook === "transportMode") {
            Object.defineProperty(api, "transportMode", {
                configurable: true,
                get() {
                    if (!reentered) {
                        reentered = true;
                        api.disconnect();
                    }
                    return "webrtc";
                },
            });
        }
        await (hook === "default-webSocket" ? api.sendInitialSetupMessages() : api.sendInitialSetupMessages(ws));
        assert.equal(reentered, true, `sendInitialSetupMessages/${hook}: reentered`);
        assert.equal(rtcInitCalls, 0, `sendInitialSetupMessages/${hook}: initiateSession skipped`);
        assert.equal(sendCalls, 0, `sendInitialSetupMessages/${hook}: sendMessage skipped`);
        if (hook !== "resolvedModel-setter" && hook !== "transportMode") {
            assert.equal(
                api.resolvedModel,
                "replacement-model",
                `sendInitialSetupMessages/${hook}: resolvedModel preserved`
            );
        }
    }

    // 2. startIdleTimer(): re-entrant startIdleTimer(), clearIdleTimer(), disconnect(), or
    //    setupWebSocketToService() inside options.keepActivity getter (or re-entrant
    //    startIdleTimer() inside a throwing clearIdleTimer override) preserves replacement
    //    state without clearing the replacement timer or arming a stale timer.
    for (const mode of [
        "keepActivity-startIdle",
        "keepActivity-clearIdle",
        "keepActivity-disconnect",
        "keepActivity-setupWs",
        "throwing-clearIdle-startIdle",
    ]) {
        let nextTimerId = 10;
        const cleared = [];
        class FakeWS {
            constructor() {
                this.readyState = 1;
            }
            close() {}
            send() {}
        }
        FakeWS.CONNECTING = 0;
        FakeWS.OPEN = 1;
        FakeWS.CLOSING = 2;
        FakeWS.CLOSED = 3;
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            WebSocket: FakeWS,
            setTimeout: () => ++nextTimerId,
            clearTimeout: (id) => cleared.push(id),
            setInterval: () => 99,
            clearInterval() {},
            performance: { now: () => 1000 },
            console: { log() {}, warn() {}, error() {} },
        });
        const api = new ctx.GeminiLiveAPI("ws://localhost:18731/ws", "/api/control", "/api/post_endpoint");
        api.idleTimeoutMs = 5000;
        let reentered = false;
        if (mode === "throwing-clearIdle-startIdle") {
            const origClear = ctx.GeminiLiveAPI.prototype.clearIdleTimer;
            api.clearIdleTimer = function () {
                if (!reentered) {
                    reentered = true;
                    api.clearIdleTimer = origClear;
                    api.startIdleTimer({ keepActivity: false });
                    throw new Error("clearIdleTimer boom");
                }
                return origClear.call(this);
            };
            api.startIdleTimer({ keepActivity: false });
        } else {
            api.startIdleTimer({
                get keepActivity() {
                    if (!reentered) {
                        reentered = true;
                        if (mode === "keepActivity-startIdle") {
                            api.startIdleTimer({ keepActivity: false });
                        } else if (mode === "keepActivity-clearIdle") {
                            api.clearIdleTimer();
                        } else if (mode === "keepActivity-disconnect") {
                            api.disconnect();
                        } else if (mode === "keepActivity-setupWs") {
                            api.setupWebSocketToService();
                        }
                    }
                    return false;
                },
            });
        }
        assert.equal(reentered, true, `startIdleTimer/${mode}: reentered`);
        if (mode === "keepActivity-startIdle" || mode === "throwing-clearIdle-startIdle") {
            assert.equal(api.idleTimer, 11, `startIdleTimer/${mode}: replacement idleTimer preserved`);
            assert.deepEqual(cleared, [], `startIdleTimer/${mode}: replacement timer not cleared`);
        } else {
            assert.equal(api.idleTimer, null, `startIdleTimer/${mode}: stale timer not armed`);
        }
    }

    // 2b. Regression check: an armed idleTimer still fires mid-resume() before _startIdleTimerForSession().
    {
        let now = 1000;
        let timerCb = null;
        let idleMessages = 0;
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            setTimeout: (cb) => {
                timerCb = cb;
                return 55;
            },
            clearTimeout() {},
            performance: { now: () => now },
            console: { log() {}, warn() {}, error() {} },
        });
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.idleTimeoutMs = 5000;
        api.onIdleTimeout = () => {
            idleMessages++;
        };
        let resolvePrepare;
        api.prepare = () =>
            new Promise((resolve) => {
                resolvePrepare = resolve;
            });
        api.startIdleTimer();
        assert.equal(typeof timerCb, "function");
        const resumePromise = api.resume("handle-mid");
        now = 7000;
        timerCb();
        assert.equal(idleMessages, 1, "idleTimer still fires during in-flight resume()");
        resolvePrepare(false);
        await resumePromise;
    }

    // 3. onReceiveMessage(): re-entrant disconnect() or stopUpdateBandwidthUsage() inside
    //    calculateByteSize getter, calculateByteSize(data), or bytesIn getter never writes
    //    stale bytesIn onto the disconnected/reset session.
    for (const mode of [
        "calcGetter-disconnect",
        "calcCall-disconnect",
        "bytesInGetter-disconnect",
        "calcCall-stopBandwidth",
        "bytesInGetter-stopBandwidth",
    ]) {
        let reentered = false;
        let startedCalls = 0;
        const ctx = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
            console: { log() {}, warn() {}, error() {} },
        });
        const api = new ctx.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
        api.webSocket = { readyState: 1, close() {} };
        api.onConnectionStarted = () => {
            startedCalls++;
        };
        const trigger = () => {
            reentered = true;
            if (mode.endsWith("-disconnect")) {
                api.disconnect();
            } else {
                api.stopUpdateBandwidthUsage();
            }
        };
        if (mode === "calcGetter-disconnect") {
            const origCalc = ctx.GeminiLiveAPI.prototype.calculateByteSize;
            Object.defineProperty(api, "calculateByteSize", {
                configurable: true,
                get() {
                    if (!reentered) trigger();
                    return origCalc;
                },
            });
        } else if (mode.startsWith("calcCall-")) {
            api.calculateByteSize = (d) => {
                if (!reentered) trigger();
                return String(d).length;
            };
        } else {
            let storedBytesIn = 0;
            Object.defineProperty(api, "bytesIn", {
                configurable: true,
                get() {
                    if (!reentered) trigger();
                    return storedBytesIn;
                },
                set(v) {
                    storedBytesIn = v;
                },
            });
        }
        api.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) });
        assert.equal(reentered, true, `onReceiveMessage/${mode}: reentered`);
        assert.equal(api.bytesIn, 0, `onReceiveMessage/${mode}: stale bytesIn not written`);
        if (mode.endsWith("-disconnect")) {
            assert.equal(api.isSetupComplete, false, `onReceiveMessage/${mode}: frame aborted`);
            assert.equal(startedCalls, 0, `onReceiveMessage/${mode}: onConnectionStarted skipped`);
        } else {
            assert.equal(api.isSetupComplete, true, `onReceiveMessage/${mode}: frame still processed`);
            assert.equal(startedCalls, 1, `onReceiveMessage/${mode}: onConnectionStarted still ran`);
        }
    }
});
