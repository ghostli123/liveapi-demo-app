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
    close() {
        this.readyState = FakeWebSocket.CLOSED;
        queueMicrotask(() => this.onclose?.({ code: 1000, reason: "" }));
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

test("parseAll reads what an answer found with Google Search, before the end of its turn", () => {
    const web = { uri: "https://example.com/a", title: "example.com", domain: "example.com" };
    const events = GeminiLiveResponseMessage.parseAll({
        serverContent: {
            groundingMetadata: {
                searchEntryPoint: { renderedContent: "<div></div>" },
                groundingChunks: [{ web }, { web: { uri: "javascript:alert(1)", title: "x" } }, { retrievedContext: {} }],
                webSearchQueries: ["weather in Paris"],
            },
            turnComplete: true,
        },
    });
    assert.deepEqual(types(events), ["SOURCES", "END_OF_TURN"]);
    assert.deepEqual(plain(events[0].data), {
        pages: [{ title: "example.com", uri: "https://example.com/a" }],
        queries: ["weather in Paris"],
    });
    // Sent without results when the model didn't search.
    assert.deepEqual(types(GeminiLiveResponseMessage.parseAll({ server_content: { grounding_metadata: {} } })), []);
});

test("parseAll says why a turn ended, if the server does", () => {
    const reason = (serverContent) => GeminiLiveResponseMessage.parseAll({ serverContent })[0].reason;
    assert.equal(reason({ turnComplete: true, turnCompleteReason: "BLOCKLIST" }), "BLOCKLIST");
    assert.equal(reason({ turn_complete: true, turn_complete_reason: "BLOCKLIST" }), "BLOCKLIST");
    assert.equal(reason({ turnComplete: true }), "");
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
    assert.equal(events[1].mimeType, " Video/MP4 ; codecs=avc1");
    assert.equal(events[2].mimeType, "VIDEO/JPEG2000; rate=30");
    assert.equal(events[3].mimeType, "AUDIO/PCM; rate=24000");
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

test("tools put behavior on each function declaration, unless the file sets one", () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    api.setFunctionCall([{ name: "f" }, { name: "g" }]);
    api.toolBehavior = "BLOCKING";
    assert.deepEqual(plain(api._buildToolsConfig()), [
        { function_declarations: [{ behavior: "BLOCKING", name: "f" }, { behavior: "BLOCKING", name: "g" }] },
    ]);

    api.setFunctionCall([{ name: "f" }, { name: "g", behavior: "BLOCKING" }]);
    api.toolBehavior = "NON_BLOCKING";
    api.googleSearchEnabled = true;
    const tools = plain(api._buildToolsConfig());
    assert.deepEqual(Object.keys(tools[0]), ["googleSearch"]);
    assert.deepEqual(
        tools[1].function_declarations.map((d) => d.behavior),
        ["NON_BLOCKING", "BLOCKING"]
    );
    assert.equal(tools[1].behavior, undefined);
});

test("function declarations go in the setup message and to the simulator, or nowhere without a tools file", async () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    api.setFunctionCall(null);
    assert.equal(api._buildToolsConfig(), null);

    api.googleSearchEnabled = true;
    assert.deepEqual(plain(api._buildToolsConfig()), [{ googleSearch: {} }]);

    const posted = [];
    api.sendPostRequest = async (_url, body) => {
        posted.push(body);
        return {};
    };
    await api.setupFuncDeclarationToService("s1");
    assert.equal(posted.length, 0);

    api.setFunctionCall([{ name: "f" }]);
    assert.deepEqual(plain(api._buildToolsConfig()), [
        { googleSearch: {} },
        { function_declarations: [{ behavior: "BLOCKING", name: "f" }] },
    ]);
    await api.setupFuncDeclarationToService("s1");
    assert.deepEqual(plain(posted), [
        { objective: "fc_definition", session_id: "s1", functionDefinition: [{ name: "f" }] },
    ]);
});

test("the translation model, which has no tools, connects without uploading the function declarations", async () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    api.onErrorMessage = () => {};
    const uploads = [];
    api.sendPostRequest = async (url, body) => {
        if (url !== "/api/post_endpoint") return {};
        uploads.push(body.objective);
        throw Object.assign(new Error("HTTP 400: refused"), { status: 400 });
    };
    api.setFunctionCall([{ name: "f" }]);
    api.setModel("gemini-4-live-translate");
    assert.equal(await api.prepare(), true);
    assert.deepEqual(uploads, []);

    api.setModel("gemini-3.8-live");
    await assert.rejects(api.prepare(), /Could not set up function declarations: HTTP 400: refused/);
    assert.deepEqual(uploads, ["fc_definition"]);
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

// A session whose server takes frames in parts, unless `control` is {}. sent() lists the parts and frames.
function frameSession(control = { frame_parts: true }) {
    const clock = { now: 1000 };
    const { GeminiLiveAPI: TimedAPI } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
        WebSocket: FakeWebSocket,
        document: { getElementById: element },
        performance: { now: () => clock.now },
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: () => 1,
        clearTimeout: () => {},
    });
    const api = new TimedAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    api.takesFrameParts = control.frame_parts === true;
    api.isSetupComplete = true;
    const messages = [];
    api.webSocket = { readyState: FakeWebSocket.OPEN, send: (data) => messages.push(data) };
    const reply = (message) => api.onReceiveMessage({ data: JSON.stringify(message) });
    return { api, clock, reply, messages };
}
const FRAME = "A".repeat(50000);
// What the backend makes of the parts.
const joined = (messages) => messages.map((m) => m.replace(/^frame_(part|end):/, "")).join("");

test("a frame goes out in parts as the server gets them, with speech in between", () => {
    const { api, reply, messages } = frameSession();
    api.sendImageMessage(FRAME);
    assert.equal(messages.length, 2);
    api.sendAudioMessage("BBB=");
    assert.match(messages[2], /BBB=/);
    messages.splice(2, 1);
    for (let i = 1; i < 10 && !messages.at(-1).startsWith("frame_end:"); i++) reply({ frame_progress: i * 8192 });
    assert.equal(messages.filter((m) => m.startsWith("frame_end:")).length, 1);
    // The backend recognizes a frame by how its JSON starts.
    assert.ok(joined(messages).startsWith('{"realtime_input":{"video":'));
    assert.equal(JSON.parse(joined(messages)).realtime_input.video.data, FRAME);

    // The next frame waits until the server has all of this one.
    const sent = messages.length;
    api.sendImageMessage("AAA=");
    assert.equal(messages.length, sent);
    api.onFrameReceived = () => api.sendImageMessage("AAA=");
    reply({ frame_received: {} });
    assert.equal(messages.length, sent + 1);
    assert.ok(messages.at(-1).startsWith("frame_end:"));
    // A resume starts over: the lost connection's frame is never acknowledged.
    reply({ setupComplete: {} });
    api.sendImageMessage("AAA=");
    assert.equal(messages.length, sent + 2);
});

test("more parts go out at once on a fast link, fewer once they wait for each other", () => {
    const { api, clock, reply, messages } = frameSession();
    api.sendImageMessage("A".repeat(400000));
    let chars = 0;
    // The next part arrives after `ms`; returns how many are on their way then.
    const arrive = (ms) => {
        clock.now += ms;
        reply({ frame_progress: (chars += 8192) });
        return messages.length - chars / 8192;
    };
    assert.equal(arrive(50), 3);
    assert.equal(arrive(0), 4);
    for (let i = 0; i < 6; i++) arrive(5);
    const fast = arrive(5);
    assert.ok(fast > 8, `${fast} parts in flight`);
    for (let i = 0; i < 15; i++) arrive(200);
    assert.equal(arrive(200), 1);

    // If the round trip itself takes longer now, the next frame isn't held up by it.
    reply({ frame_received: {} });
    messages.length = chars = 0;
    api.sendImageMessage("A".repeat(400000));
    for (let i = 0; i < 9; i++) {
        clock.now += 200;
        const arrived = messages.length; // All that are on their way arrive together.
        while (chars < arrived * 8192) arrive(0);
    }
    assert.ok(messages.at(-1).startsWith("frame_end:"), `only ${messages.length} parts went out`);
});

test("frames go out whole to a server that doesn't take parts", () => {
    const { api, messages } = frameSession({});
    api.sendImageMessage(FRAME);
    api.sendImageMessage(FRAME);
    assert.equal(messages.length, 2);
    assert.equal(JSON.parse(messages[0]).realtime_input.video.data, FRAME);
});

// An API in a session that takes a context_update, unless `settings` say otherwise.
function updatableSession(settings = {}) {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    api.webSocket = new FakeWebSocket();
    return Object.assign(api, { model: "gemini-3.8-live", isSetupComplete: true, systemInstructions: "Old" }, settings);
}

test("new system instructions reach a session that can take them, and its resumes", () => {
    const api = updatableSession();
    assert.equal(api.updateSystemInstructions("New"), true);
    const instruction = { parts: [{ text: "New" }] };
    assert.deepEqual(plain(api.webSocket.sent), [{ context_update: { system_instruction: instruction } }]);
    assert.deepEqual(plain(api._buildSystemInstructionConfig()), instruction); // For a resume's setup.

    for (const [settings, text] of [
        [{ isSetupComplete: false }, "New"],
        [{ model: "gemini-3.1-flash-live-preview" }, "New"],
        [{ enableS2ST: true }, "New"],
        [{}, " "],
    ]) {
        const other = updatableSession(settings);
        assert.equal(other.updateSystemInstructions(text), false);
        assert.equal(other.webSocket.sent.length, 0);
        assert.equal(other.systemInstructions, "Old");
    }
});

test("new function declarations reach a session that can take them, its simulator and its resumes", async () => {
    const posted = [];
    const sendPostRequest = async (_url, body) => {
        posted.push(body);
        throw new Error("no simulator"); // The model gets the declarations anyway.
    };
    const api = updatableSession({ sessionId: "s1", googleSearchEnabled: true, sendPostRequest });
    const tools = [{ googleSearch: {} }, { function_declarations: [{ behavior: "BLOCKING", name: "f" }] }];
    assert.equal(api.updateFunctionCall([{ name: "f" }]), true);
    assert.deepEqual(plain(api.webSocket.sent), [{ context_update: { tools: { tools } } }]);
    assert.deepEqual(plain(api._buildToolsConfig()), tools); // For a resume's setup.
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(plain(posted), [
        { objective: "fc_definition", session_id: "s1", functionDefinition: [{ name: "f" }] },
    ]);

    // Google Search stays when the functions go; without it, an empty list clears the tools.
    for (const [googleSearchEnabled, left] of [[true, [{ googleSearch: {} }]], [false, []]]) {
        api.googleSearchEnabled = googleSearchEnabled;
        assert.equal(api.updateFunctionCall(null), true);
        assert.deepEqual(plain(api.webSocket.sent.at(-1)), { context_update: { tools: { tools: left } } });
    }

    for (const settings of [
        { isSetupComplete: false },
        { model: "gemini-3.1-flash-live-preview" },
        { enableS2ST: true },
    ]) {
        const other = updatableSession({ sendPostRequest, ...settings });
        assert.equal(other.updateFunctionCall([{ name: "f" }]), false);
        assert.equal(other.webSocket.sent.length, 0);
        assert.equal(other.functionCallDefinition, null);
    }
    assert.equal(posted.length, 1);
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

test("a dropped connection (1006, or 4014 for the server's) resumes when the session has a handle", () => {
    for (const code of [1006, 4014]) {
        const api = connectedApi();
        const codes = [];
        api.onReconnectNeeded = (code) => codes.push(code);
        api.setResumption(true, "");
        api.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) });
        api.onReceiveMessage({ data: JSON.stringify({ sessionResumptionUpdate: { newHandle: "h1" } }) });
        api.webSocket.onclose({ code, reason: "" });
        assert.deepEqual(plain(codes), [code]);
        assert.deepEqual(plain(api.errors), []);
    }
});

test("a WebRTC connection that fails after connecting resumes the session, or ends it without a handle", () => {
    for (const handle of ["h1", ""]) {
        const api = connectedApi();
        const { webSocket, sessionId } = api;
        api.setResumption(true, "");
        api.isSetupComplete = true;
        api.latestResumptionHandle = handle;
        api.webRtcManager.onConnectionFailed(true);
        assert.equal(api.reconnects, handle ? 1 : 0);
        assert.deepEqual(plain(api.errors), handle ? [] : ["Lost the connection to the server."]);
        // The backend may still hold the session, whose WebSocket was open.
        assert.equal(api.lostSessionId, sessionId);
        assert.equal(webSocket.readyState, FakeWebSocket.CLOSED);
    }
});

test("a WebRTC connection that never connects moves media to the WebSocket, on a new connection", async () => {
    // [resumption on, handle at Connect, latest handle, handle to go on from]
    const cases = [
        [true, "", "h1", "h1"],
        [true, "h0", "", "h0"],
        [true, "", "", ""],
        [false, "", "h1", ""], // The server may send one anyway.
    ];
    for (const [resumption, startedFrom, latest, expected] of cases) {
        const api = connectedApi();
        api.transportMode = "webrtc";
        api.setResumption(resumption, startedFrom);
        api.isSetupComplete = true;
        api.latestResumptionHandle = latest;
        const fallbacks = [];
        api.onTransportFallback = (handle) => fallbacks.push(handle);
        api.webRtcManager.onConnectionFailed(false);
        assert.deepEqual(plain(fallbacks), [expected]);
        assert.equal(api.transportMode, "websocket");
        await api.resume(fallbacks[0]);
        assert.equal(api.enableSessionResumption, resumption);
        assert.equal(api.resumptionHandle, expected);
        assert.deepEqual(plain(api.errors), []);
        api.disconnect();
    }
});

// A session set up with a server that sends a heartbeat every `heartbeatS`, and
// the function its page runs at that interval (undefined if none).
async function heartbeatSession(heartbeatS) {
    const api = connectingApi();
    api.sendPostRequest = async () => ({ heartbeat_s: heartbeatS });
    api.setResumption(true, "");
    api.sendInitialSetupMessages = async () => {};
    const before = intervals.length;
    await api.connect();
    // With no heartbeat, the only interval is the bandwidth meter's.
    const tick = intervals.length - before > 1 ? intervals[before] : undefined;
    await api.webSocket.onopen();
    api.webSocket.onmessage({ data: '{"setupComplete": {}, "sessionResumptionUpdate": {"newHandle": "h1"}}' });
    return { api, tick };
}

test("a connection with no heartbeats is treated as dropped, though no close arrived", async () => {
    const { api, tick } = await heartbeatSession(10);
    assert.equal(api.heartbeatMs, 10000);
    const { webSocket, sessionId } = api;
    let closed = 0;
    webSocket.close = () => closed++;
    // Quiet, but the server is there.
    for (let i = 0; i < 10; i++) {
        tick();
        tick();
        webSocket.onmessage({ data: '{"heartbeat": {}}' });
    }
    assert.equal(api.reconnects, 0);
    for (let i = 0; i < 3; i++) tick();
    assert.equal(api.reconnects, 1);
    assert.equal(closed, 1);
    assert.equal(api.lostSessionId, sessionId);
    // The real close, much later, and further ticks change nothing.
    webSocket.onclose({ code: 1006, reason: "" });
    for (let i = 0; i < 3; i++) tick();
    assert.equal(api.reconnects, 1);
    assert.deepEqual(plain(api.errors), []);
});

test("when the network is back, a connection that no longer answers resumes soon", async () => {
    for (const answered of [true, false]) {
        const { api, waits } = await openedResume();
        api.onReconnectNeeded = () => (api.reconnects = (api.reconnects ?? 0) + 1);
        const { webSocket } = api;
        const sent = [];
        webSocket.readyState = 1;
        webSocket.send = (data) => sent.push(data);
        const count = waits.length;
        api.heartbeatMs = 10000;
        api.latestResumptionHandle = "h1";
        api.checkConnection(); // Not set up yet: the resume has its own limits.
        api.latestResumptionHandle = "";
        webSocket.onmessage({ data: '{"setupComplete": {}}' });
        api.checkConnection(); // Without a handle, a loss would end the session.
        webSocket.onmessage({ data: '{"sessionResumptionUpdate": {"newHandle": "h2"}}' });
        api.heartbeatMs = 0;
        api.checkConnection(); // The server doesn't send heartbeats.
        assert.deepEqual(sent, []);

        api.heartbeatMs = 10000;
        api.checkConnection();
        assert.deepEqual(sent, ['{"ping":{}}']); // What the backend looks for.
        const wait = waits.at(-1);
        assert.ok(waits.length > count);
        assert.equal(wait.ms, 4000);
        if (answered) {
            webSocket.onmessage({ data: '{"heartbeat": {}}' });
            assert.equal(wait.cleared, true);
        } else {
            assert.ok(!wait.cleared);
            wait.fn();
        }
        assert.equal(api.reconnects, answered ? undefined : 1);
        assert.deepEqual(plain(api.errors), []);
    }
});

test("a server that sends no heartbeats isn't expected to", async () => {
    const { api, tick } = await heartbeatSession(0);
    assert.equal(api.heartbeatMs, 0);
    assert.equal(tick, undefined);
});

// A resume whose WebSocket has opened, but not set up. `fake.now` is the page's
// clock; `failToReach()` closes it as the backend does without a network.
async function openedResume() {
    const fake = { now: 0 };
    const waits = [];
    const { GeminiLiveAPI } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"], {
        WebSocket: FakeWebSocket,
        document: { getElementById: element },
        performance: { now: () => fake.now },
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: (fn, ms) => {
            waits.push({ fn, ms });
            return waits.at(-1);
        },
        clearTimeout: (timer) => {
            if (timer) timer.cleared = true;
        },
    });
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    api.transportMode = "websocket";
    api.errors = [];
    api.onErrorMessage = (message) => api.errors.push(message);
    api.sendPostRequest = async () => ({});
    api.sendInitialSetupMessages = async () => {};
    await api.resume("h1");
    await api.webSocket.onopen();
    const failToReach = () => api.webSocket.onclose({ code: 4014, reason: "Could not connect" });
    const wait = async () => {
        const { fn, ms } = waits.at(-1);
        assert.equal(ms, 1000);
        fake.now += ms;
        fn();
        await new Promise((resolve) => setImmediate(resolve));
    };
    return { api, fake, waits, failToReach, wait };
}

test("a resume tries again for 30 s while the backend can't reach the Live API", async () => {
    const { api, fake, failToReach, wait } = await openedResume();
    const ids = new Set([api.sessionId]);
    while (fake.now < 30000) {
        failToReach();
        assert.deepEqual(plain(api.errors), []);
        await wait();
        assert.equal(api.resumptionHandle, "h1");
        ids.add(api.sessionId);
        await api.webSocket.onopen();
    }
    assert.equal(ids.size, 31); // Each try is a session of its own.
    assert.equal(api.autoResumeTimes.length, 0);
    failToReach();
    assert.deepEqual(plain(api.errors), ["Connection closed (code 4014): Could not connect"]);
});

test("a resume tries again when its own connection is lost", async () => {
    // Before the WebSocket opens, before setup, or because the backend restarts.
    for (const [opened, code] of [[false, 1006], [true, 1006], [true, 1001]]) {
        const { api, fake, wait } = await openedResume();
        const connects = [];
        api.sendPostRequest = async (url, body) => {
            if (body.command === "connect") connects.push(body);
            return {};
        };
        api.webSocket.onclose({ code: 1006, reason: "" });
        await wait();
        if (opened) await api.webSocket.onopen();
        const lostId = api.sessionId;
        api.webSocket.onclose({ code, reason: "" });
        assert.deepEqual(plain(api.errors), []);
        await wait();
        assert.notEqual(api.sessionId, lostId);
        assert.equal(api.resumptionHandle, "h1");
        // The backend may still hold the lost one's record.
        assert.equal(connects.at(-1).replaces, code === 1006 ? lostId : undefined);
        fake.now = 30000;
        api.webSocket.onclose({ code: 1006, reason: "" });
        assert.deepEqual(plain(api.errors), ["Lost the connection to the server."]);
    }
});

test("a resume tries again when its own connection goes silent", async () => {
    for (const opened of [false, true]) {
        const { api, waits, wait } = await openedResume();
        api.sendPostRequest = async () => ({ heartbeat_s: 10 });
        api.webSocket.onclose({ code: 1006, reason: "" });
        await wait();
        const { webSocket, sessionId } = api;
        let closed = 0;
        webSocket.close = () => closed++;
        if (opened) {
            await webSocket.onopen();
            // A slow upload: the server is there, so it gets the whole setup timeout.
            const quiet = waits.at(-1);
            webSocket.onmessage({ data: '{"heartbeat": {}}' });
            assert.equal(quiet.cleared, true);
        }
        assert.equal(waits.at(-1).ms, opened ? 15000 : 4000);
        waits.at(-1).fn();
        assert.equal(closed, 1);
        await wait();
        assert.notEqual(api.sessionId, sessionId);
        assert.equal(api.lostSessionId, ""); // Named in the new connect's "replaces".
        assert.deepEqual(plain(api.errors), []);
        // Once it is set up, only the heartbeat watch counts.
        await api.webSocket.onopen();
        const quiet = waits.at(-1);
        api.webSocket.onmessage({ data: '{"setupComplete": {}}' });
        assert.equal(quiet.cleared, true);
        assert.equal(waits.at(-1), quiet);
    }
});

test("a Connect that hears nothing waits for the setup timeout", async () => {
    const { api, waits } = await openedResume();
    api.sendPostRequest = async () => ({ heartbeat_s: 10 });
    api.webSocket.close = () => {};
    await api.connect();
    await api.webSocket.onopen();
    assert.equal(waits.at(-1).ms, 30000);
});

test("Disconnect stops a resume that waits to try again", async () => {
    const { api, failToReach, wait } = await openedResume();
    failToReach();
    const { sessionId } = api;
    api.disconnect();
    await wait();
    assert.equal(api.webSocket, null);
    assert.equal(api.sessionId, sessionId);
    assert.deepEqual(plain(api.errors), []);
});

test("a Connect that can't reach the Live API says so at once", async () => {
    const { api, failToReach } = await openedResume();
    api.webSocket.close = () => {};
    await api.connect();
    await api.webSocket.onopen();
    failToReach();
    assert.deepEqual(plain(api.errors), ["Connection closed (code 4014): Could not connect"]);
});

test("the connect after a dropped connection names the lost session until one succeeds", async () => {
    const api = connectedApi();
    api.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) });
    const bodies = [];
    let up = false;
    api.sendPostRequest = async (url, body) => {
        bodies.push(body);
        if (!up) throw Object.assign(new Error("HTTP 500"), { status: 500 });
        return {};
    };
    api.setupWebSocketToService = () => {};
    api.webSocket.onclose({ code: 1006, reason: "" });
    await api.connect();
    up = true;
    await api.connect();
    await api.connect();
    assert.deepEqual(plain(bodies.map((b) => [b.command, b.replaces ?? null])), [
        ["connect", "s-1"],
        ["connect", "s-1"],
        ["connect", null],
    ]);
});

test("a resume tells the backend which open connection it replaces", async () => {
    const api = connectedApi();
    const bodies = [];
    api.sendPostRequest = async (url, body) => {
        bodies.push(body);
        return {};
    };
    api.setupWebSocketToService = () => {};
    const { webSocket } = api;
    webSocket.close = () => webSocket.onclose({ code: 1000, reason: "" });
    await api.resume("h1");
    await api.connect(); // The backend knows by now.
    assert.deepEqual(plain(bodies.map((b) => [b.command, b.replaces ?? null])), [
        ["connect", "s-1"],
        ["connect", null],
    ]);
});

test("a dropped connection without a handle, or before setup, is reported as an error", () => {
    const noHandle = connectedApi();
    noHandle.setResumption(true, "");
    noHandle.onReceiveMessage({ data: JSON.stringify({ setupComplete: {} }) });
    const notSetUp = connectedApi();
    notSetUp.setResumption(true, "");
    notSetUp.latestResumptionHandle = "h";
    for (const api of [noHandle, notSetUp]) {
        api.webSocket.onclose({ code: 1006, reason: "" });
        assert.equal(api.reconnects, 0);
        assert.deepEqual(plain(api.errors), ["Lost the connection to the server."]);
    }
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
    assert.deepEqual(plain(api.errors), [
        "Could not open a WebSocket to the server. If the server is behind a proxy, " +
            "the proxy has to forward WebSocket upgrades.",
    ]);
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

test("the setup timeout allows for a slow upload of the voice sample and avatar image", async () => {
    const api = connectingApi();
    api.webSocket.readyState = FakeWebSocket.OPEN;
    const opening = timers[timers.length - 1];
    api.setCustomVoice("v".repeat(1_300_000));
    api.setCustomizedAvatar("a".repeat(2_700_000), "image/jpeg");
    api.responseModalities = ["VIDEO"];
    await api.webSocket.onopen();
    const timer = timers[timers.length - 1];
    assert.equal(opening.cleared, true);
    // 4 MB at 250 kbit/s take 128 s.
    assert.ok(timer.ms > 158000 && timer.ms < 159000, `${timer.ms} ms`);
    timer.fn();
    assert.deepEqual(plain(api.errors), ["Timed out waiting for the server to set up the session."]);
});

test("a slow upload of the voice sample and avatar image is reported once", async () => {
    for (const [voice, avatar, modality, expected, model = "gemini-3.8-live"] of [
        ["v", "a", "VIDEO", [["voice sample", "avatar image"]]],
        ["", "a", "VIDEO", [["avatar image"]]],
        ["v", "a", "AUDIO", [["voice sample"]]], // The image isn't sent without video.
        ["v", "", "AUDIO", [], "gemini-4-live-translate"], // Nor the sample to this model.
        ["", "", "VIDEO", []],
    ]) {
        const api = connectingApi();
        api.setModel(model);
        const reports = [];
        api.onSlowUpload = (files) => reports.push(files);
        api.webSocket.readyState = FakeWebSocket.OPEN;
        api.setCustomVoice(voice);
        api.setCustomizedAvatar(avatar, "image/jpeg");
        api.responseModalities = [modality];
        const awaiting = { data: '{"heartbeat": {"awaiting_setup": true}}' };
        api.webSocket.onmessage(awaiting); // Nothing is being sent yet.
        await api.webSocket.onopen();
        api.webSocket.onmessage({ data: '{"heartbeat": {}}' }); // It has arrived.
        assert.deepEqual(plain(reports), []);
        api.webSocket.onmessage(awaiting);
        api.webSocket.onmessage(awaiting);
        assert.deepEqual(plain(reports), expected);
    }
});

test("a setup message without uploads gets about 30 s", async () => {
    const api = connectingApi();
    api.webSocket.readyState = FakeWebSocket.OPEN;
    api.setCustomizedAvatar("a".repeat(2_700_000), "image/jpeg"); // Not sent without video.
    api.responseModalities = ["AUDIO"];
    await api.webSocket.onopen();
    const { ms } = timers[timers.length - 1];
    assert.ok(ms >= 30000 && ms < 30500, `${ms} ms`);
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

const UNREACHABLE = "the server can't be reached. Check that it is running and that you are online.";

// GeminiLiveAPI whose fetch() answers every POST with `reply(body)`:
// {status, type, text, redirected}, never if it returns "hang" (until the request is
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
        const { status = 200, statusText = "", type = null, text = "", redirected = false, cut = false } = answer;
        if (redirected) {
            // To another site, which a fetch that follows redirects can't read.
            if (init.redirect !== "manual") throw new TypeError("Failed to fetch");
            return { type: "opaqueredirect", ok: false, status: 0, statusText: "", headers: { get: () => null } };
        }
        return {
            ok: status >= 200 && status < 300,
            status,
            statusText,
            headers: { get: (name) => (name.toLowerCase() === "content-type" ? type : null) },
            json: async () => {
                if (cut) throw new TypeError("Failed to fetch"); // The connection was lost after the headers.
                return JSON.parse(text);
            },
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

test("disconnect() during a connect retry's backoff stops the retries and clears the timer", async () => {
    for (const [first, expected] of [
        // A timed-out attempt may still create the record, so it's released.
        ["hang", ["connect", "connect", "disconnect"]],
        ["network", ["connect"]],
    ]) {
        let connects = 0;
        const { api, posts, timers } = apiWithFetch((body) =>
            body.command === "disconnect"
                ? { type: "application/json", text: "{}" }
                : ++connects === 1
                  ? first
                  : "network"
        );
        const errors = [];
        api.onErrorMessage = (message) => errors.push(message);
        let opened = 0;
        api.setupWebSocketToService = () => opened++;
        const connecting = api.connect();
        if (first === "hang") {
            await new Promise((resolve) => setImmediate(resolve));
            const next = timers.find((t) => t.ms === 1000); // Starts the second try.
            next.fired = true;
            next.fn();
        }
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

test("function declarations that get no answer are sent again, a large file less often", async () => {
    // Each case: the length of the declarations, which try is answered (0: none), and the second each one starts.
    for (const [length, answered, expected] of [
        [100, 3, [0, 1, 2]],
        [100, 0, Array.from({ length: 16 }, (_, i) => i)],
        [512 * 1024, 2, [0, 18]], // After the first has had its 15 s: they share the uplink.
        [512 * 1024, 0, [0, 18]],
    ]) {
        let now = 0;
        const starts = [];
        const { api, posts, timers } = apiWithFetch((body) => {
            if (body.objective === "fc_definition") {
                starts.push(Math.round(now / 1000));
                if (starts.length !== answered) return "hang";
            }
            return { type: "application/json", text: "{}" };
        });
        const push = timers.push.bind(timers);
        timers.push = (timer) => push({ ...timer, due: now + timer.ms });
        api.setFunctionCall([{ name: "f", description: "x".repeat(length) }]);
        const errors = [];
        api.onErrorMessage = (message) => errors.push(message);
        let opened = 0;
        api.setupWebSocketToService = () => opened++;
        const connecting = api.connect();
        for (;;) {
            await new Promise((resolve) => setImmediate(resolve));
            const next = timers.filter((t) => !t.cleared && !t.fired).sort((x, y) => x.due - y.due)[0];
            if (!next || opened) break;
            now = next.due;
            next.fired = true;
            next.fn();
        }
        await connecting;
        const label = `${length} characters, answer to try ${answered}`;
        assert.deepEqual(starts, expected, label);
        assert.equal(opened, answered ? 1 : 0, label);
        assert.deepEqual(
            errors,
            answered ? [] : ["Could not set up function declarations: the server didn't answer within 15 s"],
            label
        );
        assert.equal(posts.at(-1).command, answered ? undefined : "disconnect", label);
        assert.ok(now < 33000, label);
    }
});

test("a resume keeps trying to reach the server for 30 s, a Connect for 6 s", async () => {
    const run = async (start, connectsBeforeRecovery) => {
        let connects = 0;
        const { api, timers } = apiWithFetch(() =>
            ++connects > connectsBeforeRecovery ? { type: "application/json", text: "{}" } : "network"
        );
        const errors = [];
        api.onErrorMessage = (message) => errors.push(message);
        let opened = 0;
        api.setupWebSocketToService = () => opened++;
        let settled = false;
        const done = start(api).catch(() => {}).finally(() => (settled = true));
        let waited = 0;
        for (;;) {
            await new Promise((resolve) => setImmediate(resolve));
            if (settled) break;
            waited += await fireNextTimer(timers);
        }
        await done;
        return { waited, opened, errors };
    };
    const connect = (api) => api.connect();
    const resume = (api) => api.resume("h1");
    assert.deepEqual(await run(connect, Infinity), {
        waited: 6000,
        opened: 0,
        errors: [`Could not start the session: ${UNREACHABLE}`],
    });
    assert.deepEqual(await run(resume, Infinity), {
        waited: 30000,
        opened: 0,
        errors: [`Could not resume the session: ${UNREACHABLE}`],
    });
    // Back after about 20 s.
    assert.deepEqual(await run(resume, 8), { waited: 21000, opened: 1, errors: [] });
});

// Runs the live timers in the order they would fire until `done` settles.
// Returns how long that took, in ms, and the most POSTs open at once.
async function runTimers(timers, done, openPosts = () => 0) {
    let settled = false;
    done.catch(() => {}).finally(() => (settled = true));
    const due = new Map(); // Timer -> when it fires.
    let now = 0;
    let mostOpen = 0;
    for (;;) {
        await new Promise((resolve) => setImmediate(resolve));
        mostOpen = Math.max(mostOpen, openPosts());
        if (settled) return { now, mostOpen };
        for (const timer of timers) if (!due.has(timer)) due.set(timer, now + timer.ms);
        const live = timers.filter((t) => !t.cleared && !t.fired);
        assert.ok(live.length, "no pending timer");
        const next = live.reduce((a, b) => (due.get(b) < due.get(a) ? b : a));
        now = due.get(next);
        next.fired = true;
        next.fn();
    }
}

test("a Connect or resume gets past idle connections that died with the link in a second each", async () => {
    // The browser reuses its idle connections (up to 6 per host) first.
    for (const start of [(api) => api.connect(), (api) => api.resume("h1")]) {
        let connects = 0;
        const { api, posts, timers } = apiWithFetch(() =>
            ++connects > 6 ? { type: "application/json", text: "{}" } : "hang"
        );
        let opened = 0;
        api.setupWebSocketToService = () => opened++;
        const { now } = await runTimers(timers, start(api));
        assert.equal(now, 6000);
        assert.equal(opened, 1);
        // One session, not released, and nothing left running.
        assert.deepEqual(plain(posts.map((b) => b.command)), Array(7).fill("connect"));
        assert.equal(new Set(posts.map((b) => b.session_id)).size, 1);
        assert.ok(timers.every((t) => t.cleared || t.fired));
    }
});

test("a Connect gives a slow server 15 s to answer", async () => {
    // E.g. one that is just starting: every try is answered 14 s after it was sent.
    const { api, timers } = apiWithFetch(() => "hang");
    api.fetchJson = (url, data, signal) =>
        new Promise((resolve, reject) => {
            timers.push({ fn: () => resolve({}), ms: 14000, cleared: false, fired: false });
            const reply = timers.at(-1);
            signal.addEventListener("abort", () => {
                reply.cleared = true;
                reject(signal.reason);
            });
        });
    let opened = 0;
    api.setupWebSocketToService = () => opened++;
    const { now } = await runTimers(timers, api.connect());
    assert.equal(now, 14000);
    assert.equal(opened, 1);
    assert.ok(timers.every((t) => t.cleared || t.fired));
});

test("a slow reply to a resume's first try still counts", async () => {
    let answer;
    const { api, timers } = apiWithFetch(() => "hang");
    const { fetchJson } = api;
    let tries = 0;
    api.fetchJson = (...args) =>
        ++tries === 1 ? new Promise((resolve) => (answer = resolve)) : fetchJson.apply(api, args);
    let opened = 0;
    api.setupWebSocketToService = () => opened++;
    const resuming = api.resume("h1");
    await new Promise((resolve) => setImmediate(resolve));
    const overlap = timers.find((t) => t.ms === 1000);
    overlap.fired = true;
    overlap.fn();
    assert.equal(tries, 2);
    answer({});
    await resuming;
    assert.equal(opened, 1);
    assert.ok(timers.every((t) => t.cleared || t.fired));
});

test("a Connect or resume the server never answers ends after 30 s, with a few tries at a time", async () => {
    for (const [start, error] of [
        [(api) => api.connect(), "Could not start the session: the server didn't answer within 15 s"],
        [(api) => api.resume("h1"), "Could not resume the session: the server didn't answer within 4 s"],
    ]) {
        const { api, posts, timers } = apiWithFetch((body) => (body.command === "connect" ? "hang" : { text: "{}" }));
        const errors = [];
        api.onErrorMessage = (message) => errors.push(message);
        let opened = 0;
        api.setupWebSocketToService = () => opened++;
        // Each open try has a live timeout.
        const openPosts = () => timers.filter((t) => t.ms >= 4000 && !t.cleared && !t.fired).length;
        const { now, mostOpen } = await runTimers(timers, start(api), openPosts);
        assert.equal(now, 30000);
        assert.ok(mostOpen > 1 && mostOpen < 6, `${mostOpen} at once`); // Browsers allow 6 per host.
        assert.equal(opened, 0);
        assert.deepEqual(errors, [error]);
        // The server may have created the record after all; release it.
        assert.equal(posts.at(-1).command, "disconnect");
        await new Promise((resolve) => setImmediate(resolve)); // The release's reply.
        assert.ok(timers.every((t) => t.cleared || t.fired));
    }
});

test("a Connect or resume whose tries hang and then fail is released", async () => {
    // The server may still act on the ones that got no answer.
    for (const [start, error] of [
        [(api) => api.connect(), `Could not start the session: ${UNREACHABLE}`],
        [(api) => api.resume("h1"), `Could not resume the session: ${UNREACHABLE}`],
    ]) {
        let connects = 0;
        const { api, posts, timers } = apiWithFetch((body) =>
            body.command === "disconnect"
                ? { type: "application/json", text: "{}" }
                : ++connects <= 2
                  ? "hang"
                  : "network"
        );
        const errors = [];
        api.onErrorMessage = (message) => errors.push(message);
        await runTimers(timers, start(api));
        assert.deepEqual(errors, [error]);
        assert.equal(posts.at(-1).command, "disconnect");
        await new Promise((resolve) => setImmediate(resolve)); // The release's reply.
        assert.ok(timers.every((t) => t.cleared || t.fired));
    }
});

test("a connect that fails without a timeout isn't released", async () => {
    const { api, posts, timers } = apiWithFetch(() => "network");
    const connecting = api.connect();
    for (let i = 0; i < 3; i++) await fireNextTimer(timers);
    await connecting;
    assert.deepEqual(plain(posts.map((b) => b.command)), ["connect", "connect", "connect", "connect"]);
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

test("a connection lost in the middle of a reply is retried, not taken for a proxy's page", async () => {
    const replies = [{ type: "application/json", cut: true }, { type: "application/json", text: "{}" }];
    const { api, posts, timers } = apiWithFetch(() => replies.shift());
    const errors = [];
    api.onErrorMessage = (message) => errors.push(message);
    const prepared = api.prepare();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(errors, []);
    await fireNextTimer(timers); // The wait before the second try.
    assert.equal(await prepared, true);
    assert.deepEqual(plain(posts.map((b) => b.command)), ["connect", "connect"]);
});

test("an expired sign-in at a login proxy is named, and not retried", async () => {
    // IAP redirects to its login, or answers 401 if it takes the request for a script's.
    for (const answer of [{ redirected: true }, { status: 401, statusText: "Unauthorized" }]) {
        const { api, posts } = apiWithFetch(() => answer);
        await assert.rejects(api.sendPostRequest("/api/control", {}), { message: /^your sign-in has expired/ });
        posts.length = 0;
        const errors = [];
        api.onErrorMessage = (message) => errors.push(message);
        await api.connect();
        assert.deepEqual(errors, [
            "Could not start the session: your sign-in has expired. Reload the page to sign in again.",
        ]);
        assert.equal(posts.length, 1);
    }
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

test("an HTTP error from a proxy reports the status text, if there is any", async () => {
    const html = { type: "text/html", text: "<h1>502 Bad Gateway</h1>" };
    const cases = [
        [{ ...html, status: 502, statusText: "Bad Gateway" }, "HTTP 502: Bad Gateway"],
        [{ ...html, status: 502, statusText: "" }, "HTTP 502"], // HTTP/2 has no status text.
        [{ type: "application/json", text: '{"message": "nope"}', status: 404, statusText: "Not Found" }, "HTTP 404: Not Found"],
        [{ type: "application/json", text: '{"error": {"code": 500}}', status: 500, statusText: "Server Error" }, "HTTP 500: Server Error"],
    ];
    for (const [reply, message] of cases) {
        const { api } = apiWithFetch(() => reply);
        await assert.rejects(api.sendPostRequest("/api/control", {}), { message, status: reply.status });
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

test("connect() keeps the page's \"negotiating\" state while it clears the previous session", async () => {
    const api = connectedApi();
    api.transportMode = "webrtc";
    const closes = [];
    api.webRtcManager = { close: (options) => closes.push(options) };
    api.webSocket.close = () => {};
    api.prepare = async () => false;
    await api.connect();
    assert.deepEqual(plain(closes), [{ markClosed: false }]);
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
    }
});

test("the WebRTC offer is told whether the answers are heard", async () => {
    for (const textAnswers of [false, true]) {
        const api = connectedApi();
        api.transportMode = "webrtc";
        api.responseModalities = ["AUDIO"];
        api.textAnswers = textAnswers;
        let options;
        api.webRtcManager = { initiateSession: async (given) => ((options = given), "v=0"), close() {} };
        await api.webSocket.onopen();
        assert.deepEqual(plain(options), { wantsVideo: false, silent: textAnswers });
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
    const cases = [
        [[decl], [decl]],
        [decl, [decl]],
        [[{ type: "function", function: decl }], [decl]],
        [{ tools: [{ type: "function", function: decl }] }, [decl]],
        // OpenAI's own fields, which the Live API refuses: Chat Completions, then Responses.
        [[{ type: "function", function: { ...decl, strict: true } }], [decl]],
        [[{ type: "function", ...decl, strict: true }], [decl]],
        [{ functionDeclarations: [decl, decl] }, [decl, decl]],
        [[{ function_declarations: [decl] }], [decl]],
        [{ tools: [{ functionDeclarations: [decl] }, { function_declarations: [decl] }] }, [decl, decl]],
    ];
    for (const [input, expected] of cases) {
        assert.deepEqual(plain(GeminiLiveAPI.toFunctionDeclarations(input)), expected);
    }
});

test("an optional parameter in an OpenAI-style tool becomes a nullable one", () => {
    const withCity = (city) => ({
        name: "f",
        parameters: { type: "object", properties: { city, type: { type: "string" } }, required: ["city", "type"] },
    });
    const tool = { type: "function", ...withCity({ type: ["string", "null"], description: "d" }) };
    assert.deepEqual(plain(GeminiLiveAPI.toFunctionDeclarations([tool])), [
        withCity({ type: "string", description: "d", nullable: true }),
    ]);
});

test("realtime input config sends only what the user chose", () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    api.setVad(false, false, "", "");
    assert.equal(api._buildRealtimeInputConfig(), null);

    api.setVad(false, false, "high", "");
    assert.deepEqual(plain(api._buildRealtimeInputConfig()), {
        automatic_activity_detection: { start_of_speech_sensitivity: "START_SENSITIVITY_HIGH" },
    });

    api.setVad(true, false, "", "low");
    assert.deepEqual(plain(api._buildRealtimeInputConfig()), {
        automatic_activity_detection: { end_of_speech_sensitivity: "END_SENSITIVITY_LOW" },
        activity_handling: "NO_INTERRUPTION",
    });

    api.setVad(false, false, "", "", 800);
    assert.deepEqual(plain(api._buildRealtimeInputConfig()), {
        automatic_activity_detection: { silence_duration_ms: 800 },
    });

    // Without detection the rest has no effect, and a server may refuse it.
    api.setVad(false, true, "high", "low", 800);
    assert.deepEqual(plain(api._buildRealtimeInputConfig()), {
        automatic_activity_detection: { disabled: true },
    });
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
        autopush: "autopush-aiplatform.sandbox.googleapis.com",
        "prod-us-rep": "aiplatform.us.rep.googleapis.com",
        "staging-us-rep": "staging-aiplatform.us.rep.sandbox.googleapis.com",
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

test("context window compression is sent only when enabled, also in a resume", async () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    api.transportMode = "websocket";
    const sentCompression = async () => {
        api.webSocket = new FakeWebSocket();
        await api.sendInitialSetupMessages();
        return plain(api.webSocket.sent[0].setup).context_window_compression;
    };
    assert.equal(await sentCompression(), undefined);
    api.setContextCompression(true);
    assert.deepEqual(await sentCompression(), { sliding_window: {} });
    api.setResumption(true, "h1");
    assert.deepEqual(await sentCompression(), { sliding_window: {} });
});

test("proactive video is sent with the proactive audio it requires, or not at all", async () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    api.transportMode = "websocket";
    const sentProactivity = async () => {
        api.webSocket = new FakeWebSocket();
        await api.sendInitialSetupMessages();
        return plain(api.webSocket.sent[0].setup).proactivity;
    };
    assert.equal(await sentProactivity(), undefined);
    api.setProactiveVideo(true);
    assert.deepEqual(await sentProactivity(), { proactive_audio: true, proactive_video: true });
});

test("affective dialog is sent only when enabled, and only to the model that takes it", async () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    api.transportMode = "websocket";
    const sentAffectiveDialog = async () => {
        api.webSocket = new FakeWebSocket();
        await api.sendInitialSetupMessages();
        return plain(api.webSocket.sent[0].setup).generation_config.enable_affective_dialog;
    };
    api.setModel("gemini-live-2.5-flash-native-audio");
    assert.equal(await sentAffectiveDialog(), undefined);
    api.setAffectiveDialog(true);
    assert.equal(await sentAffectiveDialog(), true);
    api.setModel("gemini-3.8-live");
    assert.equal(await sentAffectiveDialog(), undefined);
});

test("the translation model gets only what it takes, whatever else is set", async () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    Object.assign(api, { transportMode: "websocket", projectId: "p", location: "global", responseModalities: ["AUDIO"] });
    api.setModel("gemini-4-live-translate");
    api.setCustomVoice("UklGRg==");
    api.setResumption(true, "h1");
    api.setContextCompression(true);
    api.setVad(true, true, "low", "low", 500);
    api.setProactiveVideo(true);
    api.setAffectiveDialog(true);
    api.setFunctionCall([{ name: "f" }]);
    api.googleSearchEnabled = true;
    api.setTranscript(true, true);
    api.systemInstructions = "Keep product names.";
    const kore = { speech_config: { voice_config: { prebuilt_voice_config: { voice_name: "Kore" } } } };
    for (const [language, echo, extra, voice, speech] of [
        ["es", false, {}, "", {}],
        ["zh-Hans", true, { echo_target_language: true }, "Kore", kore],
    ]) {
        api.webSocket = new FakeWebSocket();
        api.setS2ST(true, language, echo);
        api.setVoice(voice, "en-US");
        await api.sendInitialSetupMessages();
        assert.deepEqual(plain(api.webSocket.sent), [{
            setup: {
                model: "projects/p/locations/global/publishers/google/models/gemini-4-live-translate",
                generation_config: {
                    response_modalities: ["AUDIO"],
                    translation_config: { target_language_code: language, ...extra },
                    ...speech,
                },
                input_audio_transcription: {},
                output_audio_transcription: {},
                system_instruction: { parts: [{ text: "Keep product names." }] },
            },
        }]);
    }

    api.isSetupComplete = true;
    api.sendAudioMessage("AAAA");
    assert.deepEqual(plain(api.webSocket.sent.at(-1)), {
        realtime_input: { audio: { mime_type: "audio/pcm;rate=16000", data: "AAAA" } },
    });
});

test("a translation goes on over a new connection without a handle, a conversation doesn't", () => {
    const api = new GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    api.setModel("gemini-3.8-live");
    assert.equal(api.goAwayAction(), "unavailable");
    api.setModel("gemini-4-live-translate");
    assert.deepEqual([1, 2, 3, 4].map(() => api.goAwayAction()), ["resume", "resume", "resume", "limited"]);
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
        document: { getElementById: () => null },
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

test("prepare() failure during resume() clears idleTimer even if onErrorMessage does not call disconnect()", async () => {
    const api = await idleApi(120);
    const oldTimer = timers[api.idleTimer - 1];
    api.webSocket.close = () => {};
    api.webSocket.readyState = FakeWebSocket.CLOSED;
    api.sendPostRequest = () => Promise.reject(Object.assign(new Error("HTTP 400: bad"), { status: 400 }));
    const errors = [];
    api.onErrorMessage = (message) => errors.push(message); // Standalone caller: no disconnect().

    await assert.rejects(() => api.resume("h"), /Could not resume the session/);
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

test("postWithRetry() names an error without a message in its retry warning", async () => {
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

    const api = new context.GeminiLiveAPI("ws://x/ws", "/api/control", "/api/post_endpoint");
    let calls = 0;
    api.sendPostRequest = () => (++calls === 1 ? Promise.reject(new TypeError("")) : Promise.resolve({ ok: true }));
    const p = api.postWithRetry("/api/control", {}, { attempts: 2 });
    await new Promise((resolve) => setImmediate(resolve));
    await fireNextTimer(retryTimers);
    assert.deepEqual(plain(await p), { ok: true });
    assert.deepEqual(plain(warnings), ["POST /api/control failed (TypeError); retrying..."]);
});
