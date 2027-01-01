// script.js: Function calls, their simulator and function declaration files.
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadScript } = require("./load-script");
const {
    FakeGeminiLiveAPI,
    fakeStorage,
    loadApp,
    loadFunctionCalls,
    plainJson,
    recordChat,
    recordDialogs,
} = require("./script-helpers");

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
    assert.ok(chat.includes("Function calls cancelled: first, third"));

    // Once every call is cancelled, nothing is sent.
    const all = context.handleFunctionCallRequest([{ id: "c4", name: "fourth" }]);
    context.handleReceiveResponse({ type: "FUNCTION_CALL_CANCELLATION", data: ["c4"] });
    await all;
    assert.equal(api.sent.length, 1);
});

test("a call repeated while the first is still running is ignored", async () => {
    const { context, api, posts, chat } = loadFunctionCalls();
    const book = (id, time) => ({ id, name: "book", args: { time } });
    const answeredIds = () =>
        plainJson(api.sent.map((m) => m.toolResponse.functionResponses.map((r) => r.id)));

    const first = context.handleFunctionCallRequest([book("c1", "14:00")]);
    const repeated = context.handleFunctionCallRequest([book("c2", "14:00")]);
    assert.equal(posts.length, 1);
    assert.ok(
        chat.includes('Ignored a repeated function call, as the first one is still running: book({"time":"14:00"})')
    );
    // Other arguments make it another call.
    const other = context.handleFunctionCallRequest([book("c3", "15:00")]);
    assert.equal(posts.length, 2);
    posts[0].resolve({ response: "ok" });
    posts[1].resolve({ response: "ok" });
    await Promise.all([first, repeated, other]);
    assert.deepEqual(answeredIds(), [["c1"], ["c3"]]);

    // The model has the result now, so the same call is a new one, also twice in one message.
    const twice = context.handleFunctionCallRequest([book("c4", "14:00"), book("c5", "14:00")]);
    posts[2].resolve({ response: "ok" });
    await settle();
    posts[3].resolve({ response: "ok" });
    await twice;
    assert.deepEqual(answeredIds().slice(2), [["c4", "c5"]]);

    // A cancelled call gets no result, so the next one has to run.
    const cancelled = context.handleFunctionCallRequest([book("c6", "14:00")]);
    context.handleReceiveResponse({ type: "FUNCTION_CALL_CANCELLATION", data: ["c6"] });
    const again = context.handleFunctionCallRequest([book("c7", "14:00")]);
    posts[5].resolve({ response: "ok" });
    await Promise.all([cancelled, again]);
    assert.deepEqual(answeredIds().slice(3), [["c7"]]);
});

test("a cancellation names only the calls that were running, not the ignored repeats", async () => {
    const { context, posts, chat } = loadFunctionCalls();
    const book = (id) => context.handleFunctionCallRequest([{ id, name: "book", args: {} }]);
    const cancel = (...data) => context.handleReceiveResponse({ type: "FUNCTION_CALL_CANCELLATION", data });
    const cancellations = () => plainJson(chat.filter((line) => line.startsWith("Function calls cancelled")));

    const running = [book("c1"), book("c2")];
    cancel("c1", "c2");
    await Promise.all(running);
    assert.deepEqual(cancellations(), ["Function calls cancelled: book"]);

    // The server still waits for the repeated call's result after the first one's.
    const answered = [book("c3"), book("c4")];
    posts[1].resolve({ response: "ok" });
    await Promise.all(answered);
    cancel("c4");
    assert.equal(cancellations().length, 1);
});

test("a repeated call is recognized with its arguments in another order", async () => {
    const { context, api, posts } = loadFunctionCalls();
    const book = (id, args) => context.handleFunctionCallRequest([{ id, name: "book", args }]);
    const calls = [
        book("c1", { who: "Ann", at: { hour: 14, minute: 30 }, tags: ["a", "b"] }),
        book("c2", { tags: ["a", "b"], at: { minute: 30, hour: 14 }, who: "Ann" }),
        book("c3", { who: "Ann", at: { hour: 14, minute: 30 }, tags: ["b", "a"] }), // A list's order counts.
    ];
    assert.equal(posts.length, 2);
    for (const post of posts) post.resolve({ response: "ok" });
    await Promise.all(calls);
    assert.deepEqual(plainJson(api.sent.map((m) => m.toolResponse.functionResponses[0].id)), ["c1", "c3"]);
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
                    {
                        id: "c1",
                        name: "hung",
                        response: {
                            status: "error",
                            retryable: false,
                            message: "Function hung failed: the simulator didn't answer within 30 s",
                        },
                    },
                ],
            },
        },
    ]);
    assert.ok(chat.includes("Function hung failed: the simulator didn't answer within 30 s"));
});

test("with ?mock, a call on the mock gets a fixed result without the simulator", async () => {
    const call = async (search, environment) => {
        const { context, api, posts, chat } = loadFunctionCalls();
        context.window.location.search = search;
        api.environment = environment;
        const done = context.handleFunctionCallRequest([{ id: "c1", name: "book" }]);
        posts[0]?.resolve({ response: "simulated" });
        await done;
        const [{ response }] = api.sent[0].toolResponse.functionResponses;
        assert.equal(`${response.status} ${response.retryable}`, "ok false");
        const text = response.message ?? response.result;
        assert.ok(chat.includes(`Simulated result of book: ${text}`));
        return `${posts.length} ${text}`;
    };
    assert.match(await call("?mock", "autopush-common"), /^0 book succeeded/);
    // A real endpoint picked on that page, and a real gateway on the plain page.
    assert.equal(await call("?mock", "prod-us-rep"), "1 simulated");
    assert.equal(await call("", "autopush-common"), "1 simulated");
});

test("an answered call clears its timeout", async () => {
    const { context, api, posts, timers } = loadFunctionCalls();
    const done = context.handleFunctionCallRequest([{ id: "c1", name: "quick" }]);
    posts[0].resolve({ response: "ok" });
    await done;
    assert.equal(timers[0].cleared, true);
    assert.deepEqual(plainJson(api.sent[0].toolResponse.functionResponses[0].response), {
        status: "ok",
        retryable: false,
        result: "ok",
    });
});

test("the model gets the simulator's JSON object itself, and any other answer as `result`", async () => {
    const refusal = { status: "invalid_argument", retryable: false, message: "Ask for the date." };
    for (const [text, expected] of [
        [JSON.stringify(refusal), refusal],
        ['["a", "b"]', { status: "ok", retryable: false, result: ["a", "b"] }],
        ['"booked"', { status: "ok", retryable: false, result: "booked" }],
        ["null", { status: "ok", retryable: false, result: null }],
        ["It's booked.", { status: "ok", retryable: false, result: "It's booked." }],
    ]) {
        const { context, api, posts } = loadFunctionCalls();
        const done = context.handleFunctionCallRequest([{ id: "c1", name: "book" }]);
        posts[0].resolve({ response: text });
        await done;
        assert.deepEqual(plainJson(api.sent[0].toolResponse.functionResponses[0].response), expected);
    }
});

test("the chat shows the simulated results that are sent, on one line and cut to 300 characters", async () => {
    const { context, api, posts, chat } = loadFunctionCalls();
    const done = context.handleFunctionCallRequest([
        { id: "c1", name: "book" },
        { id: "c2", name: "cancelled" },
        { id: "c3", name: "broken" },
        { id: "c4", name: "long" },
    ]);
    const pretty = '{\n  "id": "APT-1",\n  "ok": true\n}\n';
    posts[0].resolve({ response: pretty });
    await settle();
    posts[1].resolve({ response: "unused" });
    await settle();
    posts[2].reject(new Error("HTTP 502: no answer"));
    await settle();
    context.handleReceiveResponse({ type: "FUNCTION_CALL_CANCELLATION", data: ["c2"] });
    posts[3].resolve({ response: "x".repeat(301) });
    await done;
    assert.deepEqual(
        chat.filter((line) => line.startsWith("Simulated result")),
        ['Simulated result of book: { "id": "APT-1", "ok": true }', `Simulated result of long: ${"x".repeat(300)}…`]
    );
    // The model gets the whole response.
    const sent = plainJson(api.sent[0].toolResponse.functionResponses);
    assert.deepEqual(sent[0].response, { id: "APT-1", ok: true });
    assert.equal(sent[2].response.result.length, 301);
});

test("what the model says before a function call and its answer are separate chat lines", async () => {
    for (const [text, before, after] of [
        ["OUTPUT_TRANSCRIPTION", "Let me check", " It is sunny."],
        ["TEXT", "Let me check.", "It is sunny."],
    ]) {
        const { context, element, posts } = loadFunctionCalls();
        const chat = recordChat(element);
        context.handleReceiveResponse({ type: text, data: before });
        const done = context.handleFunctionCallRequest([{ id: "c1", name: "weather" }]);
        posts[0].resolve({ response: "sunny" });
        await done;
        context.handleReceiveResponse({ type: text, data: after });
        assert.deepEqual(chat.text(), [
            `Gemini: ${before}`,
            "Function call: weather({})",
            "Simulated result of weather: sunny",
            `Gemini: ${after}`,
        ]);
    }
});

test("an answer that goes on during a NON_BLOCKING call moves below its result after the sentence", async () => {
    const { context, api, element, posts } = loadFunctionCalls();
    api.toolBehavior = "NON_BLOCKING";
    const chat = recordChat(element);
    const say = (data) => context.handleReceiveResponse({ type: "OUTPUT_TRANSCRIPTION", data });
    const story = `Here is a story. ${"It goes on. ".repeat(20)}`; // Over 200 characters, all in whole sentences.
    say(`${story}Once upon`);
    const done = context.handleFunctionCallRequest([{ id: "c1", name: "weather" }]);
    say(" a time");
    posts[0].resolve({ response: "sunny" });
    await done;
    say(" there was a cat.");
    say(" It slept.");
    say(" The end.");
    assert.deepEqual(chat.text(), [
        `Gemini: ${story}Once upon a time there was a cat. `,
        "Function call: weather({})",
        "Simulated result of weather: sunny",
        "Gemini: It slept. The end.",
    ]);
});

test("scheduling goes with the results of the functions that are NON_BLOCKING, by the file or else by the menu", async () => {
    const { context, api, posts } = loadFunctionCalls();
    api.functionCallDefinition = [
        { name: "book", behavior: "BLOCKING" },
        { name: "search", behavior: "NON_BLOCKING" },
        { name: "log" },
    ];
    const sentWith = async (toolBehavior) => {
        Object.assign(api, { toolBehavior, fcScheduling: "INTERRUPT" });
        posts.length = 0;
        const done = context.handleFunctionCallRequest(["book", "search", "log"].map((name) => ({ id: name, name })));
        for (const i of [0, 1, 2]) {
            posts[i].resolve({ response: "ok" });
            await settle();
        }
        await done;
        return api.sent.pop().toolResponse.functionResponses.map(({ scheduling }) => scheduling);
    };
    assert.deepEqual([...(await sentWith("NON_BLOCKING"))], [undefined, "INTERRUPT", "INTERRUPT"]);
    assert.deepEqual([...(await sentWith("BLOCKING"))], [undefined, undefined, undefined]); // The menu is disabled.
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
        chat.filter((line) => /failed:/i.test(line)),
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
        chat.filter((line) => /failed:/i.test(line)),
        []
    );
    assert.deepEqual(errors, []);
});

test("reconnecting right after endSession() posts nothing about old calls", async () => {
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
        chat.filter((line) => /failed:/i.test(line)),
        []
    );
    assert.deepEqual(errors, []);
});

test("a resume aborts in-flight simulator calls and says once what it loses", async () => {
    const noResults = "Function calls were still running, so the model won't get their results";
    const askAgain = "Ask again once you're connected.";
    const turnLost = "The model hadn't finished answering, so what you said last may be lost. Repeat it once you're connected.";
    for (const [how, asking, cancelled, expected] of [
        ["the model waits for them", true, [], `${noResults}, and what you said last may be lost. ${askAgain}`],
        ["the turn has ended (NON_BLOCKING)", false, [], `${noResults}. ${askAgain}`],
        ["one is cancelled", false, ["c1"], `${noResults}. ${askAgain}`],
        ["all are cancelled", true, ["c1", "c2"], turnLost],
        ["all are cancelled and the turn has ended", false, ["c1", "c2"], undefined],
    ]) {
        for (const resume of [
            ({ context }) => context.handleReceiveResponse({ type: "GO_AWAY", data: "10s" }),
            ({ api }) => api.onReconnectNeeded(1006),
        ]) {
            const app = loadFunctionCalls();
            const { context, element, api, posts, timers, chat, errors } = app;
            context.initApplicationManagers();
            api.goAwayAction = () => "resume";
            element("hearing").hidden = true;
            if (asking) context.markUserTurnEnd("text", { force: true });
            const done = context.handleFunctionCallRequest([
                { id: "c1", name: "slow", args: {} },
                { id: "c2", name: "next", args: {} },
            ]);
            if (cancelled.length) {
                context.handleReceiveResponse({ type: "FUNCTION_CALL_CANCELLATION", data: cancelled });
                await settle();
            }
            const started = posts.length;
            const before = chat.length;
            resume(app);
            await done;
            await settle();

            assert.equal(posts.length, started, "a call started after the resume");
            assert.ok(posts.every(({ signal }) => signal.aborted));
            if (!cancelled.length) assert.equal(posts[0].signal.reason, "replaced");
            assert.ok(timers.every(({ cleared }) => cleared));
            assert.deepEqual(api.sent, []);
            // The first line says why the page resumes.
            assert.deepEqual(chat.slice(before + 1), expected ? [expected] : [], how);
            assert.deepEqual(errors, []);
        }
    }
});

test("endSession() after a simulator timeout still suppresses the stale chat error", async () => {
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
        chat.filter((line) => /failed:/i.test(line)),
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

test("cancelling every call after an earlier call timed out sends no toolResponse", async () => {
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

    assert.ok(chat.includes("Function calls cancelled: hung, next"));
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
    api.functionCallDefinition = null;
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
    assert.deepEqual(plainJson(api.sent[0].toolResponse.functionResponses[0]), {
        id: "c1",
        name: "lookup",
        response: { status: "ok", retryable: false, result: "ok" },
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
    assert.deepEqual(plainJson(api.sent[1].toolResponse.functionResponses[0]), {
        id: "c2",
        name: "lookup",
        response: { status: "ok", retryable: false, result: "ok2" },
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
    assert.deepEqual(plainJson(api.sent[2].toolResponse.functionResponses[0]), {
        id: "c3",
        name: "lookup",
        response: { status: "ok", retryable: false, result: "ok3" },
    });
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

test("uploaded function declarations come back after a reload, until Remove", async () => {
    const items = new Map();
    const load = async () => {
        const app = loadApp({
            GeminiLiveAPI: class extends FakeGeminiLiveAPI {
                static toFunctionDeclarations = (json) => json;
            },
            sessionStorage: fakeStorage(items),
        });
        await app.context.restoreSettings();
        return app;
    };
    const first = await load();
    assert.equal(first.context.AppState.functionCallDefinition, null);
    const file = { name: "tools.json", text: async () => '[{"name": "get_weather"}]' };
    await first.context.handleFcFileInputChange({ target: { value: file.name, files: [file] } });

    const second = await load();
    assert.deepEqual(plainJson(second.context.AppState.functionCallDefinition), [{ name: "get_weather" }]);
    assert.equal(second.element("fcFileName").textContent, "File: tools.json (get_weather)");
    assert.equal(second.element("fcRemove").hidden, false);
    second.context.removeFunctionDeclarations();

    assert.equal((await load()).context.AppState.functionCallDefinition, null);
});

test("function declarations uploaded or removed during a session go to the model, if it takes them", async () => {
    const { context, element } = loadApp({
        GeminiLiveAPI: class extends FakeGeminiLiveAPI {
            static toFunctionDeclarations = (json) => json;
        },
    });
    const api = context.AppState.geminiLiveApi;
    const chat = recordChat(element);
    const dialogs = recordDialogs(context);
    element("disconnected").hidden = true;
    const file = { name: "tools.json", text: async () => '[{"name": "get_weather"}]' };
    const upload = () => context.handleFcFileInputChange({ target: { value: file.name, files: [file] } });

    api.isSetupComplete = true;
    await upload();
    assert.match(dialogs.at(-1), /The model can use them now\.$/);
    assert.match(chat.text().at(-1), /Sent the new function declarations to the model\./);
    context.removeFunctionDeclarations();
    assert.match(chat.text().at(-1), /Removed the model's functions\./);
    assert.deepEqual(plainJson(api.sent), [["functions", [{ name: "get_weather" }]], ["functions", null]]);

    api.isSetupComplete = false; // Stands for a model that can't.
    await upload();
    assert.match(dialogs.at(-1), /They apply from the next connection\.$/);
    context.removeFunctionDeclarations();
    assert.match(chat.text().at(-1), /applies from the next connection/);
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

test("tool files load by name; empty or whitespace-only names are refused and keep prior declarations", async () => {
    const { GeminiLiveAPI } = loadScript("gemini-live-api.js", ["GeminiLiveAPI"]);
    const { context, element } = loadApp({
        GeminiLiveAPI: class extends FakeGeminiLiveAPI {
            static toFunctionDeclarations = GeminiLiveAPI.toFunctionDeclarations;
        },
    });
    const pick = async (name, body) => {
        const input = { value: name, files: [{ name, size: body.length, text: async () => body }] };
        await context.handleFcFileInputChange({ target: input });
        return element("dialogMessage").textContent;
    };

    const gemini = await pick("gemini.json", '{"tools": [{"functionDeclarations": [{"name": "a"}, {"name": "b"}]}]}');
    assert.match(gemini, /^Loaded 2 function declaration\(s\) from "gemini.json"/);
    assert.equal(element("fcFileName").textContent, "File: gemini.json (a, b)");

    // Seed a valid declaration so we verify rejections leave it intact.
    await pick("valid.json", '[{"name": " get_weather "}]');
    assert.equal(element("fcFileName").textContent, "File: valid.json (get_weather)");

    for (const [filename, body] of [
        ["empty_name.json", '[{"name": ""}]'],
        ["spaces_name.json", '[{"name": "   "}]'],
        ["tabs_name.json", '[{"name": "\\t\\n"}]'],
        ["mixed.json", '[{"name": "good_fn"}, {"name": "   "}]'],
        ["no_functions.json", '{"functionDeclarations": []}'],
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

test("handleReceiveResponse catches unexpected rejections from handleFunctionCallRequest and cleans up", async () => {
    const { context, api, posts, errors, element, controllers } = loadFunctionCalls();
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

        // If chat rendering throws mid-batch, already-registered calls are still cleaned up.
        let calls = 0;
        element("text-chat").appendChild = () => {
            if (++calls === 2) throw new Error("dom boom");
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
            errors.some((line) => line.includes("Failed to handle function call request:") && line.includes("dom boom")),
            `expected logged dom boom error, got ${JSON.stringify(errors)}`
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
