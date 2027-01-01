// script.js: Response latency, "hearing you" and "Start speaking".
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadApp, loadSession, reconnect, recordChat, sessionWithBufferedAudio } = require("./script-helpers");

/** A session whose clock the test sets, and a way to deliver server events at a time. */
function loadLatencySession(globals = {}) {
    const clock = { now: 0 };
    const session = loadSession({ performance: { now: () => clock.now }, ...globals });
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
    at(1200, "AUDIO", "");
    assert.equal(latency(), "200 ms after end of speech");
    // With interruption off, the user talks over the answer, which goes on.
    at(2000, "VOICE_ACTIVITY", "ACTIVITY_START");
    at(2500, "INPUT_TRANSCRIPTION", "wait");
    at(3000, "VOICE_ACTIVITY", "ACTIVITY_END");
    at(3100, "INPUT_TRANSCRIPTION", ", stop"); // A trailing transcript.
    at(3200, "AUDIO", ""); // Still the first answer.
    assert.equal(latency(), "200 ms after end of speech");
    at(4000, "END_OF_TURN");
    at(4700, "AUDIO", "");
    assert.equal(latency(), "1,700 ms after end of speech");
    // Its own trailing transcripts don't start a turn.
    at(4800, "INPUT_TRANSCRIPTION", " please");
    at(5000, "END_OF_TURN");
    at(5500, "TEXT", "Anything else?");
    assert.equal(latency(), "1,700 ms after end of speech");
});

test("an interruption drops the sound and the avatar's video that haven't played yet", () => {
    const { context, at } = loadLatencySession();
    const dropped = [];
    context.AppState.liveAudioOutputManager.clear = () => dropped.push("sound");
    context.AppState.liveVideoOutputManager.interrupt = () => dropped.push("video");
    at(0, "OUTPUT_TRANSCRIPTION", "Once upon a time");
    at(500, "INTERRUPT");
    assert.deepEqual(dropped, ["sound", "video"]);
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

test("the rest of a transcript that comes after the whole turn starts no new one", () => {
    const { context, at, latency } = loadLatencySession();
    at(0, "VOICE_ACTIVITY", "ACTIVITY_START");
    at(1000, "VOICE_ACTIVITY", "ACTIVITY_END");
    at(1300, "TEXT", "Hi.");
    at(1400, "END_OF_TURN");
    at(1500, "INPUT_TRANSCRIPTION", "lo there");
    assert.ok(!context.isTurnUnfinished());
    at(2000, "VOICE_ACTIVITY", "ACTIVITY_START");
    at(2500, "INPUT_TRANSCRIPTION", "Bye");
    assert.ok(context.isTurnUnfinished());
    at(2600, "TEXT", "Bye."); // Before its ACTIVITY_END, which may never come.
    assert.equal(latency(), "100 ms after last transcript");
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
    at(800, "AUDIO", "");
    assert.equal(latency(), "300 ms after end of speech");
    typeAt(session, 1000, "wait, what about X?");
    at(1050, "AUDIO", ""); // Still the old answer.
    assert.equal(latency(), "300 ms after end of speech");
    at(1100, "INTERRUPT");
    at(1600, "AUDIO", "");
    assert.equal(latency(), "600 ms after text");
});

test("the end of an interrupted turn doesn't end the turn that interrupted it", () => {
    const session = loadLatencySession();
    const { context, element, at, latency } = session;
    context.AppState.liveAudioOutputManager.clear = () => {};
    element("hearing").hidden = true;
    at(0, "TEXT", "Once upon a time");
    typeAt(session, 1000, "wait, what about X?");
    at(1100, "INTERRUPT");
    at(1110, "END_OF_TURN"); // The Live API sends both.
    assert.ok(context.isTurnUnfinished());
    at(1600, "TEXT", "X is fine.");
    assert.equal(latency(), "600 ms after text");
    at(2000, "END_OF_TURN");
    assert.ok(!context.isTurnUnfinished());

    // The second message interrupts the answer to the first before any of it came.
    typeAt(session, 3000, "and Y?");
    typeAt(session, 3500, "no, Z");
    at(3600, "INTERRUPT");
    at(3610, "END_OF_TURN");
    at(4300, "TEXT", "Z too.");
    assert.equal(latency(), "800 ms after text");
    at(4500, "END_OF_TURN");
    typeAt(session, 5000, "thanks");
    at(5500, "END_OF_TURN"); // A turn that the model ends without an answer.
    assert.ok(!context.isTurnUnfinished());
});

test("text typed over the model's answer is timed when the model answers it after the old answer ends", () => {
    const session = loadLatencySession();
    const { context, at, latency } = session;
    context.AppState.liveAudioOutputManager.playAudioChunk = () => {};
    at(0, "TEXT", "Once upon a time");
    typeAt(session, 1000, "and X?");
    at(1500, "TEXT", " there was"); // With interruption off, the answer goes on.
    at(2000, "END_OF_TURN");
    at(2600, "AUDIO", ""); // The answer to the text.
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

test("a resume says that the turn in progress may be lost, if there is one", () => {
    const type = (session) => typeAt(session, 0, "What about X?");
    const answer = ({ at }) => at(500, "TEXT", "X is");
    const speak = ({ at }) => at(1000, "VOICE_ACTIVITY", "ACTIVITY_START");
    const end = ({ at }) => at(1500, "END_OF_TURN");
    for (const [how, lost, ...steps] of [
        ["nothing said", false],
        ["answered", false, type, answer, end],
        ["not answered yet", true, type],
        ["being answered", true, type, answer],
        ["the user speaking", true, type, answer, end, speak],
        ["a translation, which has no answers", false, ({ api }) => (api.enableS2ST = true), type],
    ]) {
        for (const resume of [
            ({ at }) => at(2000, "GO_AWAY", "10s"),
            ({ api }) => api.onReconnectNeeded(1006),
        ]) {
            const session = loadLatencySession();
            const { context, element, api } = session;
            context.initApplicationManagers();
            context.AppState.liveVideoOutputManager.initMediaSource = () => {};
            api.goAwayAction = () => "resume";
            api.resume = async () => {};
            element("hearing").hidden = true;
            element("micBtn").hidden = false; // The mic is on.
            const { lines } = recordChat(element);
            for (const step of steps) step(session);
            resume(session);
            assert.equal(lines.some(({ textContent }) => textContent.includes("may be lost")), lost, how);
        }
    }
});

test("a GoAway during a turn resumes once it has ended, or shortly before the connection does", () => {
    const type = (session) => typeAt(session, 0, "What about X?");
    const answer = ({ at }) => at(500, "TEXT", "X is");
    const startSpeaking = ({ context }) => context.setUserTurnActive(true);
    const noTurn = () => {};
    for (const [how, start, end, resumedAt, lost] of [
        ["no turn", noTurn, null, 1000, false],
        ["the answer ends", answer, ({ at }) => at(20000, "END_OF_TURN"), 20750, false],
        ["the user interrupts it", answer, ({ at }) => at(20000, "INTERRUPT"), 20750, false],
        ["the answer never ends", answer, null, 51000, true],
        ["the question isn't answered", type, null, 51000, true],
        ["Done speaking isn't clicked", startSpeaking, null, 51000, true],
        ["Disconnect", answer, reconnect, null, false],
        ["the connection drops", answer, ({ api }) => api.onReconnectNeeded(1006), 20000, true],
    ]) {
        const intervals = new Map();
        const session = loadLatencySession({
            setInterval: (tick) => intervals.set(intervals.size + 1, tick).size,
            clearInterval: (id) => intervals.delete(id),
        });
        const { context, element, api, at, clock } = session;
        context.initApplicationManagers();
        context.AppState.liveVideoOutputManager.initMediaSource = () => {};
        context.AppState.liveAudioOutputManager.clear = () => {};
        const resumes = [];
        api.enableSessionResumption = true;
        api.goAwayAction = () => "resume";
        api.resume = async () => resumes.push(clock.now);
        element("hearing").hidden = true;
        const { lines } = recordChat(element);
        start(session);
        at(1000, "GO_AWAY", "60s");
        for (let now = 1250; now <= 65000; now += 250) {
            clock.now = now;
            if (now === 20000) end?.(session);
            if (now === 30000 && resumedAt === 51000) at(now, "GO_AWAY", "31s"); // Said twice, resumed once.
            for (const tick of intervals.values()) tick();
        }
        assert.deepEqual(resumes, resumedAt === null ? [] : [resumedAt], how);
        assert.equal(intervals.size, 0, how);
        assert.equal(lines.some(({ textContent }) => textContent.includes("may be lost")), lost, how);
    }
});

test("a GoAway during the first turn waits for its handle, unless resumption is off", () => {
    for (const [enableSessionResumption, resumedAt, endsAt] of [
        [true, 20750, null],
        [false, null, 1000],
    ]) {
        const intervals = new Map();
        const session = loadLatencySession({
            setInterval: (tick) => intervals.set(1, tick).size,
            clearInterval: (id) => intervals.delete(id),
        });
        const { context, element, api, at, clock } = session;
        context.AppState.liveVideoOutputManager.initMediaSource = () => {};
        element("hearing").hidden = true;
        let resumed = null;
        let handle = "";
        Object.assign(api, {
            enableSessionResumption,
            goAwayAction: () => (handle ? "resume" : "unavailable"),
            resume: async () => (resumed = clock.now),
        });
        const { lines } = recordChat(element);
        const saysItEnds = () => lines.some(({ textContent }) => textContent.includes("ends the session"));
        at(500, "TEXT", "X is");
        at(1000, "GO_AWAY", "60s");
        assert.equal(saysItEnds(), endsAt === 1000);
        for (let now = 1250; now <= 65000; now += 250) {
            clock.now = now;
            if (now === 20000) {
                at(now, "END_OF_TURN");
                if (enableSessionResumption) handle = "h-1";
            }
            intervals.get(1)?.();
        }
        assert.equal(resumed, resumedAt);
        assert.equal(saysItEnds(), endsAt === 1000);
    }
});

test("a function's result is an unfinished turn until the model has answered it, if it will", async () => {
    const unfinished = async (behavior, scheduling, { before = [], after = [], inFile } = {}) => {
        const { context, element, api, at, latency } = loadLatencySession();
        element("hearing").hidden = true;
        api.webSocket = {};
        api.toolBehavior = behavior;
        api.fcScheduling = scheduling;
        api.functionCallDefinition = [{ name: "lookup", ...(inFile && { behavior: inFile }) }];
        api.sendPostRequest = async () => ({ response: "ok" });
        api.sendMessage = () => {};
        for (const type of before) at(500, type, "Let me check.");
        await context.handleFunctionCallRequest([{ id: "c1", name: "lookup", args: {} }]);
        for (const type of after) at(1500, type, "Done.");
        return [context.isTurnUnfinished(), latency()];
    };
    const ended = { before: ["TEXT", "END_OF_TURN"] };
    for (const scheduling of ["WHEN_IDLE", "INTERRUPT"]) {
        assert.equal((await unfinished("NON_BLOCKING", scheduling, ended))[0], true);
    }
    assert.equal((await unfinished("NON_BLOCKING", "SILENT", ended))[0], false);
    assert.equal((await unfinished("BLOCKING", "WHEN_IDLE", ended))[0], true);
    assert.deepEqual(await unfinished("NON_BLOCKING", "WHEN_IDLE", { ...ended, after: ["TEXT", "END_OF_TURN"] }), [
        false,
        "1,000 ms after function result",
    ]);
    // It came while the model was speaking: the next turn answers it, or with BLOCKING this one.
    const speaking = { before: ["TEXT"], after: ["END_OF_TURN"] };
    assert.equal((await unfinished("NON_BLOCKING", "WHEN_IDLE", speaking))[0], true);
    assert.equal((await unfinished("BLOCKING", "WHEN_IDLE", speaking))[0], false);
    // The function's own `behavior` in the file counts, whatever the menu says.
    assert.equal((await unfinished("NON_BLOCKING", "WHEN_IDLE", { ...speaking, inFile: "BLOCKING" }))[0], false);
    assert.equal((await unfinished("BLOCKING", "SILENT", { ...speaking, inFile: "NON_BLOCKING" }))[0], true);
});

test("the chat names the files that take long to upload, until a reload", () => {
    const { context, element, api } = loadLatencySession();
    context.initApplicationManagers();
    const { lines } = recordChat(element);
    api.onSlowUpload(["voice sample", "avatar image"]);
    api.onSlowUpload(["avatar image"]);
    assert.deepEqual(
        lines.map(({ textContent, dataset }) => [textContent, dataset.passing]),
        [
            ["The connection is slow: still sending the voice sample and the avatar image...", ""],
            ["The connection is slow: still sending the avatar image...", ""],
        ]
    );
});

test("an error during a turn says that Connect continues without it, if it continues", () => {
    const type = (session) => typeAt(session, 0, "What about X?");
    const speak = ({ at }) => at(1000, "VOICE_ACTIVITY", "ACTIVITY_START");
    const end = ({ at }) => at(1500, "END_OF_TURN");
    for (const [how, handle, lost, ...steps] of [
        ["not answered yet", "handle-1", true, type],
        ["the user speaking", "handle-1", true, speak],
        ["answered", "handle-1", false, type, end],
        ["a new conversation next", "", false, type],
    ]) {
        const session = loadLatencySession();
        const { element, api } = session;
        reconnect(session);
        element("resumption").checked = true;
        element("handle").value = handle;
        element("hearing").hidden = true;
        element("micBtn").hidden = false; // The mic is on.
        const { lines } = recordChat(element);
        for (const step of steps) step(session);
        api.onErrorMessage("It ended.");
        const said = lines.map(({ textContent }) => textContent);
        const next = said.slice(said.indexOf("It ended.") + 1).map((text) => text.split(" ", 3).join(" "));
        assert.deepEqual(next, [...(lost ? ["The model hadn't"] : []), ...(handle ? ["Connect will continue"] : [])], how);
    }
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

test("Start speaking is disabled from the start of a resume until the session is connected again", async () => {
    const { context, element, api } = loadSession();
    const button = element("turnBtn");
    api.isSetupComplete = true;
    context.setAppStatus("connected");
    assert.equal(button.softDisabled, false);
    context.AppState.liveVideoOutputManager.initMediaSource = () => {};
    let duringResume;
    api.resume = async () => {
        duringResume = button.softDisabled;
    };
    await context.handleSessionResumptionReconnect();
    assert.equal(duringResume, true);
    assert.equal(button.softDisabled, true); // Until setup completes.
    context.setAppStatus("connected");
    assert.equal(button.softDisabled, false);
});

test("Start speaking on a connection that closes during the microphone prompt doesn't start a turn", async () => {
    const { context, element, api, mic, dialogText } = loadSession();
    api.isSetupComplete = true;
    element("micBtn").hidden = true; // The mic is off, so the click starts it.
    const click = context.turnBtnClick();
    assert.equal(mic.starts.length, 1);
    api.sendVoiceActivityMessage = () => false; // The close event hasn't arrived yet.
    mic.starts[0]();
    await click;
    assert.deepEqual(api.sent, []);
    assert.equal(context.AppState.userTurnActive, false);
    assert.equal(context.AppState.turnStarting, false);
    assert.equal(dialogText(), "The session is still connecting. Try speaking again once it's connected.");
});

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

test("Start speaking with the mic on sends the audio captured before the click ahead of activity_start", async () => {
    const { context, api } = sessionWithBufferedAudio();
    api.disableDetection = true; // "Start speaking" is only shown then.
    await context.turnBtnClick();
    assert.deepEqual(api.sent, [["audio", "buffered"], ["activity", true]]);
    assert.equal(context.AppState.userTurnActive, true);
});

test("Start speaking over WebRTC flushes nothing ahead of the turn", async () => {
    // The mic's audio is on the peer connection, with nothing buffered here.
    const { context, api } = sessionWithBufferedAudio();
    api.transportMode = "webrtc";
    await context.turnBtnClick();
    assert.deepEqual(api.sent, [["activity", true]]);
});

test("a streamed reply adds each fragment to its chat line once", () => {
    const { element, at } = loadLatencySession();
    const chat = recordChat(element);
    at(0, "INPUT_TRANSCRIPTION", "Tell me about");
    at(100, "INPUT_TRANSCRIPTION", " your dog.");
    at(500, "OUTPUT_TRANSCRIPTION", "I have a dog.");
    at(600, "OUTPUT_TRANSCRIPTION", "She is 3"); // The space after a sentence is sometimes missing.
    at(700, "OUTPUT_TRANSCRIPTION", ".5.");
    at(800, "END_OF_TURN");
    at(900, "OUTPUT_TRANSCRIPTION", "Anything else?");
    assert.deepEqual(
        chat.text(),
        ["You: Tell me about your dog.", "Gemini: I have a dog. She is 3.5.", "Gemini: Anything else?"]
    );
    assert.deepEqual(chat.lines[1].added, ["I have a dog.", " She is 3", ".5."]);
});

test("a screen reader gets a text answer once, when it's complete, and no transcripts of speech", () => {
    for (const textAnswers of [false, true]) {
        const { api, context, element, at } = loadLatencySession();
        recordChat(element);
        context.AppState.liveAudioOutputManager.clear = () => {};
        const announced = [];
        context.announce = (text) => announced.push(text);
        api.textAnswers = textAnswers;
        const answer = "OUTPUT_TRANSCRIPTION";
        at(0, "INPUT_TRANSCRIPTION", "Tell me about your dog.");
        at(500, answer, "She is ");
        at(600, answer, "three. ");
        assert.deepEqual(announced.splice(0), ["Connected."]); // The session's state, not the answer.
        context.newErrorMessage("Function f failed.");
        at(700, answer, "And small."); // Goes to a new line, below the error.
        at(800, "END_OF_TURN");
        at(900, answer, "And small.");
        at(1000, "INTERRUPT");
        const said = textAnswers ? ["She is three. ", "And small.", "And small."] : [];
        const expected = ["Function f failed.", ...said, "Interrupted."];
        assert.deepEqual(announced, expected, `textAnswers: ${textAnswers}`);
    }
});

test("the sound of a text answer isn't played, and its latency ends at the first words", () => {
    const { api, context, at, latency } = loadLatencySession();
    const played = [];
    context.AppState.liveAudioOutputManager.playAudioChunk = (chunk) => played.push(chunk);
    api.textAnswers = true;
    at(0, "INPUT_TRANSCRIPTION", "What is two plus two?");
    at(500, "AUDIO", "AAAA");
    at(900, "OUTPUT_TRANSCRIPTION", "Four.");
    assert.equal(latency(), "900 ms after last transcript");
    assert.deepEqual(played, []);
});

test("the sources of an answer are listed once after it, as links", () => {
    const { context, element } = loadSession();
    const chat = recordChat(element);
    element("speaking").hidden = true;
    element("connected").hidden = false;
    const receive = (type, data) => context.handleReceiveResponse({ type, data });
    const page = { uri: "https://example.com/a", title: "example.com" };
    receive("OUTPUT_TRANSCRIPTION", "It is ");
    receive("SOURCES", { pages: [page], queries: ["weather & wind"] });
    receive("OUTPUT_TRANSCRIPTION", "sunny.");
    receive("SOURCES", { pages: [page, { uri: "https://example.org/b", title: "" }], queries: [] });
    receive("END_OF_TURN");
    const answer = ["Gemini: It is sunny.", "Sources: example.com, https://example.org/b", "Google searches: weather & wind"];
    assert.deepEqual(chat.text(), answer);
    assert.equal(chat.lines[2].links[0].href, "https://www.google.com/search?q=weather%20%26%20wind");

    receive("SOURCES", { pages: [page], queries: [] }); // After the end of the turn.
    receive("OUTPUT_TRANSCRIPTION", "Anything else?");
    receive("END_OF_TURN");
    assert.deepEqual(chat.text().slice(3), ["Sources: example.com", "Gemini: Anything else?"]);
});

test("a turn that ends without its answer says why, unless the model chose to stay silent", () => {
    const { element, at } = loadLatencySession();
    const chat = recordChat(element);
    at(0, "INPUT_TRANSCRIPTION", "First question.");
    at(100, "END_OF_TURN", "", { reason: "PROHIBITED_INPUT_CONTENT" });
    at(200, "INPUT_TRANSCRIPTION", "Second question.");
    at(300, "OUTPUT_TRANSCRIPTION", "Well,");
    at(400, "END_OF_TURN", "", { reason: "GENERATED_AUDIO_SAFETY" });
    const lines = [
        "You: First question.",
        "The model's answer is missing or cut short (PROHIBITED_INPUT_CONTENT).",
        "You: Second question.",
        "Gemini: Well,",
        "The model's answer is missing or cut short (GENERATED_AUDIO_SAFETY).",
    ];
    assert.deepEqual(chat.text(), lines);
    assert.equal(chat.lines[1].className, "chat-line chat-error");
    for (const reason of ["", "TURN_COMPLETE_REASON_UNSPECIFIED", "RESPONSE_REJECTED", "NEED_MORE_INPUT"]) {
        at(500, "END_OF_TURN", "", { reason });
    }
    assert.deepEqual(chat.text(), lines);
});

test("a translation that streams while the user talks gets a line per sentence, and so does the user", () => {
    const { context, element, at } = loadLatencySession();
    Object.assign(context.AppState.geminiLiveApi, { enableS2ST: true, s2stTargetLanguage: "es" });
    const chat = recordChat(element);
    at(0, "INPUT_TRANSCRIPTION", "Good morning. It is 3");
    at(1, "OUTPUT_TRANSCRIPTION", "Buenos días.");
    at(2, "INPUT_TRANSCRIPTION", ".5 degrees. Today I");
    at(3, "OUTPUT_TRANSCRIPTION", "Hace 3,5"); // The space after a sentence is sometimes missing.
    at(4, "INPUT_TRANSCRIPTION", " want to talk.");
    at(5, "OUTPUT_TRANSCRIPTION", " grados. Hoy quiero hablar.");
    assert.deepEqual(chat.text(), [
        "You: Good morning. It is 3.5 degrees. ",
        "Gemini: Buenos días. ",
        "You: Today I want to talk.",
        "Gemini: Hace 3,5 grados. Hoy quiero hablar.", // Nothing came after it yet.
    ]);
});

test("a translation that waits for the end of the user's turn gets one line per turn", () => {
    for (const end of ["END_OF_TURN", "INTERRUPT"]) {
        const { context, element, at } = loadLatencySession();
        Object.assign(context.AppState.geminiLiveApi, { enableS2ST: true, s2stTargetLanguage: "es" });
        context.AppState.liveAudioOutputManager.clear = () => {};
        const chat = recordChat(element);
        at(0, "INPUT_TRANSCRIPTION", "Good morning. How");
        at(1, "INPUT_TRANSCRIPTION", " are you");
        at(2, "GENERATION_STARTED");
        at(3, "OUTPUT_TRANSCRIPTION", "Buenos días.");
        at(4, "OUTPUT_TRANSCRIPTION", " ¿Cómo está?");
        at(5, end);
        at(6, "INPUT_TRANSCRIPTION", "fine");
        const lines = chat.text().filter((line) => line !== "Interrupted.");
        assert.deepEqual(lines, ["You: Good morning. How are you", "Gemini: Buenos días. ¿Cómo está?", "You: fine"], end);
    }
});

test("a translator's badge goes off after a pause, and it has no latency", () => {
    const timers = new Map();
    const { context, element, api } = loadSession({
        setTimeout: (callback, ms) => timers.set(timers.size + 1, { callback, ms }).size,
        clearTimeout: (id) => timers.delete(id),
    });
    Object.assign(api, { model: "gemini-4-live-translate", s2stTargetLanguage: "es", isSetupComplete: true });
    context.setAppStatus("connected");
    timers.clear();
    element("response-latency").textContent = "--";
    context.handleReceiveResponse({ type: "INPUT_TRANSCRIPTION", data: "Good morning." });
    for (const data of ["Buenos", " días."]) context.handleReceiveResponse({ type: "OUTPUT_TRANSCRIPTION", data });
    assert.equal(element("speaking").hidden, false);
    assert.equal(element("response-latency").textContent, "--");
    assert.equal(timers.size, 1); // Each piece of the translation starts the pause again.
    [...timers.values()][0].callback();
    assert.equal(element("speaking").hidden, true);
    assert.equal(element("connected").hidden, false);
});

test("a typed message isn't sent to a translator, and stays in the box", () => {
    const { context, element, api, dialogText } = loadSession();
    Object.assign(api, { model: "gemini-4-live-translate", isSetupComplete: true });
    element("text-message").value = "hello";
    context.newUserMessage();
    assert.match(dialogText(), /translates only speech/);
    assert.deepEqual(api.sent, []);
    assert.equal(element("text-message").value, "hello");
});

test("a translation of speech without punctuation still moves on to new lines", () => {
    const { context, element, at } = loadLatencySession();
    Object.assign(context.AppState.geminiLiveApi, { enableS2ST: true, s2stTargetLanguage: "en" });
    const chat = recordChat(element);
    for (let i = 0; i < 30; i++) {
        at(i, "INPUT_TRANSCRIPTION", "สวัสดีตอนเช้า ");
        at(i, "OUTPUT_TRANSCRIPTION", "good morning ");
    }
    assert.deepEqual(chat.lines.map((line) => line.textContent), ["You: ", "Gemini: ", "You: ", "Gemini: "]);
});

test("only a translation's chat lines are marked with its language", () => {
    for (const [enableS2ST, target, lang] of [
        [true, "ar", "ar"],
        [true, "cmn", "zh"],
        [false, "ar", undefined],
    ]) {
        const { context, element, at } = loadLatencySession();
        Object.assign(context.AppState.geminiLiveApi, { enableS2ST, s2stTargetLanguage: target });
        const chat = recordChat(element);
        at(0, "INPUT_TRANSCRIPTION", "Good morning.");
        at(500, "OUTPUT_TRANSCRIPTION", "...");
        assert.deepEqual(chat.lines.map((line) => line.words.lang), [undefined, lang]);
    }
});

test("Save chat is available from the first message and saves every line, with the addresses of its web links", () => {
    const blobs = [];
    const { context, element, document } = loadApp({
        Blob: class {
            constructor(parts) {
                blobs.push(parts.join(""));
            }
        },
        URL: { createObjectURL: () => "blob:chat", revokeObjectURL() {} },
    });
    context.window.URL = context.URL;
    element("saveChatBtn").softDisabled = true;
    const lines = [];
    element("text-chat").appendChild = (line) => {
        lines.push({ childNodes: [{ textContent: line.textContent }, ...line.links] });
    };
    context.addMessageToChat("You: Hi.\nBye.", "user");
    assert.equal(element("saveChatBtn").softDisabled, false);
    context.addMessageToChat("Disconnected.", "system");
    const link = (textContent, href, target = "") => ({ textContent, href, target });
    const page = "https://example.org/b";
    lines.push({
        childNodes: [
            { textContent: "Sources: " },
            link("example.com", "https://example.com/a", "_blank"),
            { textContent: ", " },
            link(page, page, "_blank"), // Without a title, the address is the text.
        ],
    });
    lines.push({ childNodes: [{ textContent: "Download the avatar video: " }, link("part 1", "blob:video")] });

    const links = [];
    document.body = { appendChild: (link) => links.push(link), removeChild() {} };
    document.createElement = () => ({ style: {}, click() {} });
    document.querySelectorAll = (selector) => (selector === "#text-chat > .chat-line" ? lines : []);
    context.saveChat();
    assert.deepEqual(blobs, [
        "You: Hi.\nBye.\nDisconnected.\n" +
            "Sources: example.com <https://example.com/a>, https://example.org/b\n" +
            "Download the avatar video: part 1\n",
    ]);
    assert.match(links[0].download, /^chat_\d+\.txt$/);
});

test("Ctrl+D clicks the microphone button and Ctrl+Shift+D the turn button, on a Mac with Command", async () => {
    for (const [platform, modifier, other, title, ariaKeys] of [
        ["Linux x86_64", "ctrlKey", "metaKey", "Ctrl+D", ["Control+D", "Control+D", "Control+Shift+D"]],
        ["MacIntel", "metaKey", "ctrlKey", "⌘D", ["Meta+D", "Meta+D", "Meta+Shift+D"]],
    ]) {
        const { context, element, document } = loadSession({ navigator: { platform } });
        const clicked = [];
        const announced = [];
        for (const id of ["micBtn", "micOffBtn", "turnBtnWrap"]) {
            // Material's button renders the one that takes the focus later, in its shadow root.
            const button = { title: id, click: () => clicked.push(id), shadowRoot: { querySelector: () => null } };
            button.updateComplete = Promise.resolve().then(() => {
                const inner = { setAttribute: (name, value) => announced.push(`${name}=${value}`) };
                button.shadowRoot.querySelector = () => inner;
            });
            element(id).querySelector = () => button;
        }
        element("micBtn").hidden = true; // The mic is off.
        context.initDOMEventListeners();
        assert.equal(element("micBtn").querySelector().title, `micBtn (${title})`);
        await new Promise(setImmediate);
        assert.deepEqual(announced, ariaKeys.map((keys) => `aria-keyshortcuts=${keys}`));

        /** Presses a key; returns whether the page kept it from the browser and the focused control. */
        const press = (event) => {
            const did = [];
            const key = { key: "d", code: "KeyD", [modifier]: true, ...event };
            key.preventDefault = () => did.push("prevented");
            key.stopPropagation = () => did.push("stopped");
            for (const listener of document.listeners.keydown) listener(key);
            return did.join() === "prevented,stopped";
        };
        assert.equal(press({}), true);
        assert.equal(press({ repeat: true }), true); // Held down: no second click.
        assert.equal(press({ key: "D", shiftKey: true }), true);
        assert.equal(press({ key: "в" }), true); // A Russian layout.
        assert.deepEqual(clicked, ["micOffBtn", "turnBtnWrap", "micOffBtn"]);

        clicked.length = 0;
        element("turnBtnWrap").hidden = true; // Speech detection is on.
        assert.equal(press({ shiftKey: true }), false);
        assert.equal(press({ [modifier]: false }), false); // Typing.
        assert.equal(press({ [modifier]: false, [other]: true }), false);
        assert.equal(press({ altKey: true }), false);
        assert.equal(press({ key: "e" }), false); // The D key's place on a Dvorak layout.
        element("disconnected").hidden = false; // No session.
        assert.equal(press({}), false);
        assert.deepEqual(clicked, []);
    }
});
