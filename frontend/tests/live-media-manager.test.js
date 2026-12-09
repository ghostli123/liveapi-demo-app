const test = require("node:test");
const assert = require("node:assert/strict");
const { loadScript } = require("./load-script");

const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"]);

test("fixAnswerSdp gives candidates with an empty foundation one", () => {
    const sdp = [
        "a=ice-lite",
        "a=candidate: 1 udp 2113932031 74.125.247.233 19305 typ host generation 0",
        "a=candidate:7 1 udp 2113932031 74.125.247.233 19306 typ host generation 0",
        "",
    ].join("\r\n");
    assert.equal(
        G3RtcWebRtcManager.fixAnswerSdp(sdp),
        [
            "a=ice-lite",
            "a=candidate:0 1 udp 2113932031 74.125.247.233 19305 typ host generation 0",
            "a=candidate:7 1 udp 2113932031 74.125.247.233 19306 typ host generation 0",
            "",
        ].join("\r\n")
    );
});

test("applyG3rtcAttributesToSdp tags each grouped m-section", () => {
    const sdp = ["m=audio 9 UDP/TLS/RTP/SAVPF 111", "a=mid:0", "m=video 9 UDP/TLS/RTP/SAVPF 96", "a=mid:1"].join("\r\n");
    const out = G3RtcWebRtcManager.applyG3rtcAttributesToSdp(sdp, new Map([["0", "g1"]]));
    assert.equal(
        out,
        ["m=audio 9 UDP/TLS/RTP/SAVPF 111", "a=mid:0", "a=g3rtc-attrs group-id:g1", "m=video 9 UDP/TLS/RTP/SAVPF 96", "a=mid:1"].join("\r\n")
    );
});

// A MediaStreamTrack stand-in. Like a real one, stop() doesn't fire "ended";
// end() is the device being unplugged or the browser ending it.
function fakeTrack() {
    const listeners = [];
    return {
        readyState: "live",
        stop() { this.readyState = "ended"; },
        addEventListener: (type, listener) => listeners.push(listener),
        end() { this.readyState = "ended"; listeners.forEach((l) => l()); },
    };
}

// A fake getUserMedia whose calls stay pending until the test resolves them,
// like a permission prompt the user hasn't answered yet.
function pendingMediaDevices() {
    const requests = [];
    const getUserMedia = (constraints) =>
        new Promise((resolve, reject) => {
            const track = fakeTrack();
            const stream = { getTracks: () => [track], getAudioTracks: () => [track], getVideoTracks: () => [track] };
            const deny = (name = "NotAllowedError") => reject(Object.assign(new Error(name), { name }));
            requests.push({ constraints, track, stream, grant: () => resolve(stream), deny });
        });
    return { requests, mediaDevices: { getUserMedia } };
}

function webRtcManagerWithPendingMic() {
    const devices = pendingMediaDevices();
    const context = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
        navigator: { mediaDevices: devices.mediaDevices },
        document: { getElementById: () => null },
        clearTimeout,
        clearInterval,
    });
    const manager = new context.G3RtcWebRtcManager(null);
    const sent = [];
    manager.audioSender = { replaceTrack: async (track) => sent.push(track) };
    return { manager, requests: devices.requests, sent };
}

test("startMicrophone sends the granted microphone", async () => {
    const { manager, requests, sent } = webRtcManagerWithPendingMic();
    const starting = manager.startMicrophone();
    requests[0].grant();
    await starting;
    assert.equal(manager.micStream.getAudioTracks()[0], requests[0].track);
    assert.equal(sent.at(-1), requests[0].track);
    assert.equal(requests[0].track.readyState, "live");
    assert.equal(manager.onSendersDropped.size, 0); // Nothing left for close() to call.
});

test("a microphone granted after stopMicrophone() is stopped, not sent", async () => {
    const { manager, requests, sent } = webRtcManagerWithPendingMic();
    const starting = manager.startMicrophone();
    manager.stopMicrophone(); // Mic turned off while the prompt is open.
    requests[0].grant();
    await starting;
    assert.equal(manager.micStream, null);
    assert.equal(requests[0].track.readyState, "ended");
    assert.ok(!sent.includes(requests[0].track));
});

test("a microphone granted after close() is stopped", async () => {
    const { manager, requests } = webRtcManagerWithPendingMic();
    const starting = manager.startMicrophone();
    manager.close(); // Disconnect while the prompt is open.
    requests[0].grant();
    await starting;
    assert.equal(manager.micStream, null);
    assert.equal(requests[0].track.readyState, "ended");
});

test("only the newest of two overlapping startMicrophone() calls keeps its stream", async () => {
    const { manager, requests, sent } = webRtcManagerWithPendingMic();
    const first = manager.startMicrophone("a");
    const second = manager.startMicrophone("b"); // e.g. a device change.
    requests[1].grant();
    await second;
    requests[0].grant();
    await first;
    assert.equal(manager.micStream.getAudioTracks()[0], requests[1].track);
    assert.equal(requests[0].track.readyState, "ended");
    assert.equal(requests[1].track.readyState, "live");
    assert.equal(sent.at(-1), requests[1].track);
});

test("a microphone refused after a newer start doesn't throw or touch the newer one", async () => {
    const { manager, requests, sent } = webRtcManagerWithPendingMic();
    const first = manager.startMicrophone("a");
    const second = manager.startMicrophone("b");
    requests[1].grant();
    await second;
    requests[0].deny("NotFoundError"); // e.g. the first device was unplugged.
    await first; // A rejection here made script.js turn the working mic off.
    assert.equal(manager.micStream.getAudioTracks()[0], requests[1].track);
    assert.equal(requests[1].track.readyState, "live");
    assert.equal(sent.at(-1), requests[1].track);

    const third = manager.startMicrophone();
    requests[2].deny();
    await assert.rejects(third, { name: "NotAllowedError" }); // Still reported when current.
});

test("startMicrophone returns when the connection closes during its replaceTrack()", async () => {
    const { manager, requests } = webRtcManagerWithPendingMic();
    // Firefox never settles a replaceTrack() that is pending when pc.close() runs.
    manager.audioSender = { replaceTrack: () => new Promise(() => {}) };
    const starting = manager.startMicrophone();
    requests[0].grant();
    await settle();
    manager.close({ keepLocalMedia: true }); // A resume renegotiating.
    const outcome = await Promise.race([starting.then(() => "returned"), settle().then(() => "pending")]);
    assert.equal(outcome, "returned"); // Pending left "Start speaking" waiting for good.
    assert.equal(manager.micStream.getAudioTracks()[0], requests[0].track); // The next connection sends it.
    assert.equal(requests[0].track.readyState, "live");
});

test("startMicrophone stops micStream if replaceTrack() rejects and stays quiet if superseded", async () => {
    const { manager, requests } = webRtcManagerWithPendingMic();
    manager.audioSender = { replaceTrack: () => Promise.reject(new Error("InvalidModificationError")) };
    const direct = manager.startMicrophone("a");
    requests[0].grant();
    await assert.rejects(direct, /InvalidModificationError/);
    assert.equal(manager.micStream, null);
    assert.equal(requests[0].track.readyState, "ended");

    // If a newer start replaces a pending replaceTrack() that then rejects,
    // the superseded call must not throw or stop the newer microphone.
    let rejectFirst;
    let calls = 0;
    manager.audioSender = {
        replaceTrack: (track) => {
            if (track === null) return Promise.resolve();
            calls++;
            if (calls === 1) {
                return new Promise((_, reject) => {
                    rejectFirst = reject;
                });
            }
            return Promise.resolve();
        },
    };
    const first = manager.startMicrophone("a");
    requests[1].grant();
    await settle();
    const second = manager.startMicrophone("b");
    requests[2].grant();
    await second;
    rejectFirst(new Error("InvalidModificationError"));
    await first;
    assert.equal(manager.micStream.getAudioTracks()[0], requests[2].track);
    assert.equal(requests[1].track.readyState, "ended");
    assert.equal(requests[2].track.readyState, "live");
});

test("attachVideoStream returns when the connection closes during its replaceTrack()", async () => {
    const { manager } = webRtcManagerWithPendingMic();
    // Firefox never settles a videoSender.replaceTrack() that is pending when pc.close() runs.
    manager.videoSender = { replaceTrack: () => new Promise(() => {}) };
    const track = fakeTrack();
    const attaching = manager.attachVideoStream({ getVideoTracks: () => [track] });
    await settle();
    manager.close({ keepLocalMedia: true }); // A resume renegotiating.
    const outcome = await Promise.race([attaching.then(() => "returned"), settle().then(() => "pending")]);
    assert.equal(outcome, "returned");
    assert.equal(manager.videoTrack, track); // The next connection sends it.
    assert.equal(track.readyState, "live");
});

test("attachVideoStream clears videoTrack if replaceTrack() rejects and stays quiet if superseded", async () => {
    const { manager } = webRtcManagerWithPendingMic();
    manager.videoSender = {
        replaceTrack: () => Promise.reject(new Error("InvalidModificationError")),
    };
    const track1 = fakeTrack();
    await assert.rejects(
        () => manager.attachVideoStream({ getVideoTracks: () => [track1] }),
        /InvalidModificationError/
    );
    assert.equal(manager.videoTrack, null);
    assert.equal(track1.readyState, "live"); // Owned by the caller's camera/screen manager.

    // If superseded by a newer attachVideoStream(), a late rejection from the first
    // stays quiet and leaves the newer videoTrack untouched.
    let rejectFirst;
    let calls = 0;
    manager.videoSender = {
        replaceTrack() {
            calls++;
            if (calls === 1) {
                return new Promise((_, reject) => {
                    rejectFirst = reject;
                });
            }
            return Promise.resolve();
        },
    };
    const trackA = fakeTrack();
    const trackB = fakeTrack();
    const first = manager.attachVideoStream({ getVideoTracks: () => [trackA] });
    await settle();
    const second = manager.attachVideoStream({ getVideoTracks: () => [trackB] });
    await second;
    rejectFirst(new Error("InvalidModificationError"));
    await first;
    assert.equal(manager.videoTrack, trackB);

    // If superseded by detachVideoStream(), a late rejection also stays quiet.
    let rejectDetached;
    manager.videoSender = {
        replaceTrack(t) {
            if (t === null) return Promise.resolve();
            return new Promise((_, reject) => {
                rejectDetached = reject;
            });
        },
    };
    const trackC = fakeTrack();
    const third = manager.attachVideoStream({ getVideoTracks: () => [trackC] });
    await settle();
    manager.detachVideoStream();
    rejectDetached(new Error("InvalidModificationError"));
    await third;
    assert.equal(manager.videoTrack, null);
});

test("a microphone that ends on its own is reported; a replaced one isn't", async () => {
    const { manager, requests } = webRtcManagerWithPendingMic();
    let ended = 0;
    manager.onMicrophoneEnded = () => ended++;
    const first = manager.startMicrophone("a");
    requests[0].grant();
    await first;
    const second = manager.startMicrophone("b"); // A device change.
    requests[1].grant();
    await second;
    requests[0].track.end(); // Ending the replaced device changes nothing.
    assert.equal(ended, 0);
    requests[1].track.end(); // The microphone in use is unplugged.
    assert.equal(ended, 1);
});

test("startMicrophone reports an already-ended track without sending it to audioSender", async () => {
    const { manager, requests, sent } = webRtcManagerWithPendingMic();
    let ended = 0;
    manager.onMicrophoneEnded = () => {
        ended++;
        manager.stopMicrophone();
    };
    const starting = manager.startMicrophone("a");
    requests[0].track.readyState = "ended";
    requests[0].grant();
    await starting;
    assert.equal(ended, 1);
    assert.equal(manager.micStream, null);
    assert.ok(!sent.includes(requests[0].track));
});

/**
 * A LiveAudioInputManager (WebSocket mic) on fake audio nodes.
 * @param {{
 *   addModule?: () => Promise<void>,
 *   createMediaStreamSource?: () => { connect: (dest: unknown) => void },
 *   onWorkletNode?: () => void,
 *   onConnect?: () => void,
 *   onClose?: () => unknown,
 * }} [options]
 */
function audioInputWithPendingMic({
    addModule = async () => {},
    createMediaStreamSource,
    onWorkletNode,
    onConnect,
    onClose,
} = {}) {
    const devices = pendingMediaDevices();
    const intervals = new Set();
    const contexts = [];
    class FakeAudioContext {
        constructor() {
            this.state = "running";
            this.closeCalls = 0;
            this.audioWorklet = { addModule };
            contexts.push(this);
        }
        createMediaStreamSource() {
            if (createMediaStreamSource) return createMediaStreamSource();
            return {
                connect() {
                    if (onConnect) onConnect();
                },
            };
        }
        close() {
            this.closeCalls++;
            const result = onClose ? onClose() : undefined;
            this.state = "closed";
            return result;
        }
    }
    class FakeWorkletNode {
        constructor(context, name, options) {
            if (onWorkletNode) onWorkletNode();
            this.context = context;
            this.name = name;
            this.options = options;
            this.port = {};
            this.disconnected = false;
        }
        disconnect() {
            this.disconnected = true;
        }
    }
    const context = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
        btoa,
        navigator: { mediaDevices: devices.mediaDevices },
        AudioContext: FakeAudioContext,
        AudioWorkletNode: FakeWorkletNode,
        setInterval: (callback, ms) => {
            const id = { ms, callback };
            intervals.add(id);
            return id;
        },
        clearInterval: (id) => intervals.delete(id),
    });
    return { manager: new context.LiveAudioInputManager(), requests: devices.requests, intervals, contexts };
}

/** Switches a LiveAudioInputManager to another device the way script.js's startAudioInput does. */
function switchMicrophone(manager, deviceId) {
    manager.deviceId = deviceId;
    return manager.updateAudioInterval("1000"); // Disconnects, then connects.
}

test("WebSocket microphone worklet forces an explicit mono downmix", async () => {
    const { manager, requests } = audioInputWithPendingMic();
    const connecting = manager.connectMicrophone();
    requests[0].grant();
    await connecting;
    assert.equal(manager.processor.name, "input-processor");
    assert.equal(manager.processor.options?.channelCount, 1);
    assert.equal(manager.processor.options?.channelCountMode, "explicit");
    manager.disconnectMicrophone();
});

test("a WebSocket microphone that ends on its own is reported; one turned off isn't", async () => {
    const { manager, requests, intervals } = audioInputWithPendingMic();
    let ended = 0;
    manager.onMicrophoneEnded = () => ended++;
    let connecting = manager.connectMicrophone();
    requests[0].grant();
    await connecting;
    assert.equal(intervals.size, 1);
    manager.disconnectMicrophone();
    requests[0].track.end();
    assert.equal(ended, 0);

    connecting = manager.connectMicrophone();
    requests[1].grant();
    await connecting;
    requests[1].track.end();
    assert.equal(ended, 1);
});

test("a WebSocket microphone that ends while the worklet loads is reported", async () => {
    let finishLoad;
    const { manager, requests, intervals } = audioInputWithPendingMic({
        addModule: () => new Promise((resolve) => (finishLoad = resolve)),
    });
    let ended = 0;
    // Like script.js, which turns the mic off and shows a dialog.
    manager.onMicrophoneEnded = () => {
        ended++;
        manager.disconnectMicrophone();
    };
    const connecting = manager.connectMicrophone();
    requests[0].grant();
    await new Promise((resolve) => setImmediate(resolve)); // Now inside addModule().
    requests[0].track.end(); // Unplugged before the "ended" listener exists.
    finishLoad();
    await connecting;
    assert.equal(ended, 1);
    assert.equal(manager.stream, null);
    assert.equal(intervals.size, 0);
});

test("a WebSocket microphone turned off while the worklet loads is released at once", async () => {
    const loads = [];
    const { manager, requests, intervals } = audioInputWithPendingMic({
        addModule: () => new Promise((resolve, reject) => loads.push({ resolve, reject })),
    });
    const connecting = manager.connectMicrophone();
    requests[0].grant();
    await new Promise((resolve) => setImmediate(resolve)); // Now inside addModule().
    const context = manager.audioContext;
    manager.disconnectMicrophone();
    // The browser's mic indicator stayed on until the module load settled.
    assert.equal(requests[0].track.readyState, "ended");
    assert.equal(context.state, "closed");
    loads[0].resolve();
    await connecting;
    assert.equal(manager.stream, null);
    assert.equal(manager.processor, null);
    assert.equal(intervals.size, 0);
});

test("a superseded worklet load that ends late doesn't touch the newer WebSocket microphone", async () => {
    for (const outcome of ["resolve", "reject"]) {
        const loads = [];
        const { manager, requests, intervals } = audioInputWithPendingMic({
            addModule: () => new Promise((resolve, reject) => loads.push({ resolve, reject })),
        });
        const first = manager.connectMicrophone();
        requests[0].grant();
        await new Promise((resolve) => setImmediate(resolve));
        const second = switchMicrophone(manager, "b");
        assert.equal(requests[0].track.readyState, "ended");
        requests[1].grant();
        await new Promise((resolve) => setImmediate(resolve));
        loads[1].resolve();
        await second;
        loads[0][outcome](new Error("load failed"));
        await first; // Settles quietly either way.
        assert.equal(manager.stream, requests[1].stream, outcome);
        assert.equal(manager.audioContext.state, "running", outcome);
        assert.equal(requests[1].track.readyState, "live", outcome);
        assert.equal(intervals.size, 1, outcome);
    }
});

test("a WebSocket microphone whose worklet fails to load is released and the error thrown", async () => {
    const loads = [];
    const { manager, requests, intervals } = audioInputWithPendingMic({
        addModule: () => new Promise((resolve, reject) => loads.push({ resolve, reject })),
    });
    const connecting = manager.connectMicrophone();
    requests[0].grant();
    await new Promise((resolve) => setImmediate(resolve));
    const context = manager.audioContext;
    loads[0].reject(new Error("module fetch failed"));
    await assert.rejects(connecting, /module fetch failed/);
    assert.equal(requests[0].track.readyState, "ended");
    assert.equal(context.state, "closed");
    assert.equal(manager.stream, null);
    assert.equal(manager.audioContext, null);
    assert.equal(intervals.size, 0);
});

test("connectMicrophone releases stream, context, and processor if node wiring throws", async () => {
    const cases = [
        {
            name: "createMediaStreamSource",
            options: {
                createMediaStreamSource() {
                    throw new Error("no audio tracks");
                },
            },
            pattern: /no audio tracks/,
        },
        {
            name: "AudioWorkletNode",
            options: {
                onWorkletNode() {
                    throw Object.assign(new Error("InvalidStateError"), { name: "InvalidStateError" });
                },
            },
            pattern: /InvalidStateError/,
        },
        {
            name: "source.connect",
            options: {
                onConnect() {
                    throw new Error("connect failed");
                },
            },
            pattern: /connect failed/,
        },
    ];
    for (const { name, options, pattern } of cases) {
        const { manager, requests, intervals, contexts } = audioInputWithPendingMic(options);
        const connecting = manager.connectMicrophone();
        requests[0].grant();
        await assert.rejects(connecting, pattern, name);
        assert.equal(requests[0].track.readyState, "ended", name);
        assert.equal(contexts[0].state, "closed", name);
        assert.equal(manager.stream, null, name);
        assert.equal(manager.audioContext, null, name);
        assert.equal(manager.processor, null, name);
        assert.equal(intervals.size, 0, name);
    }
});

test("connectMicrophone called twice without disconnectMicrophone releases the first mic and timer", async () => {
    const { manager, requests, intervals, contexts } = audioInputWithPendingMic();
    const first = manager.connectMicrophone();
    requests[0].grant();
    await first;
    assert.equal(intervals.size, 1);

    const second = manager.connectMicrophone();
    assert.equal(requests[0].track.readyState, "ended");
    assert.equal(contexts[0].state, "closed");
    assert.equal(intervals.size, 0);
    requests[1].grant();
    await second;
    assert.equal(manager.stream, requests[1].stream);
    assert.equal(intervals.size, 1);
    manager.disconnectMicrophone();
    assert.equal(intervals.size, 0);
});

test("a rejecting AudioContext.close() in LiveAudioInputManager does not cause unhandled rejections", async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
        const { manager, requests } = audioInputWithPendingMic({
            onClose: () => Promise.reject(new Error("close failed")),
        });
        // 1. getUserMedia rejection path
        const denied = manager.connectMicrophone();
        requests[0].deny("NotAllowedError");
        await assert.rejects(denied, { name: "NotAllowedError" });

        // 2. Superseded getUserMedia resolution path
        const superseded = manager.connectMicrophone();
        manager.disconnectMicrophone();
        requests[1].grant();
        await superseded;

        // 3. disconnectMicrophone() on an active context
        const active = manager.connectMicrophone();
        requests[2].grant();
        await active;
        manager.disconnectMicrophone();

        // Wait a turn so any unhandled rejection would fire.
        await new Promise((resolve) => setImmediate(resolve));
        assert.deepEqual(unhandled, []);
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
});

test("disconnectMicrophone() closes the pre-prompt AudioContext immediately before getUserMedia settles", async () => {
    const { manager, requests, contexts } = audioInputWithPendingMic();

    // 1. Disconnected while permission prompt is pending, then granted late.
    const first = manager.connectMicrophone();
    assert.equal(contexts.length, 1);
    assert.equal(manager.audioContext, contexts[0]);
    manager.disconnectMicrophone();
    assert.equal(contexts[0].state, "closed");
    assert.equal(contexts[0].closeCalls, 1);
    assert.equal(manager.audioContext, null);
    requests[0].grant();
    await first;
    assert.equal(requests[0].track.readyState, "ended");
    assert.equal(contexts[0].closeCalls, 1);

    // 2. Disconnected while permission prompt is pending, then denied late.
    const second = manager.connectMicrophone();
    assert.equal(contexts.length, 2);
    manager.disconnectMicrophone();
    assert.equal(contexts[1].state, "closed");
    assert.equal(contexts[1].closeCalls, 1);
    assert.equal(manager.audioContext, null);
    requests[1].deny("NotAllowedError");
    await second;
    assert.equal(contexts[1].closeCalls, 1);

    // 3. Second connectMicrophone() while first prompt is pending closes the first context immediately.
    const third = manager.connectMicrophone();
    const fourth = manager.connectMicrophone();
    assert.equal(contexts.length, 4);
    assert.equal(contexts[2].state, "closed");
    assert.equal(contexts[2].closeCalls, 1);
    assert.equal(contexts[3].state, "running");
    assert.equal(manager.audioContext, contexts[3]);
    requests[3].grant();
    await fourth;
    requests[2].grant();
    await third;
    assert.equal(requests[2].track.readyState, "ended");
    assert.equal(contexts[3].state, "running");
    assert.equal(manager.audioContext, contexts[3]);
    manager.disconnectMicrophone();
});

test("a synchronously throwing AudioContext.close() in LiveAudioInputManager does not mask errors or reject superseded connects", async () => {
    const { manager, requests, contexts } = audioInputWithPendingMic({
        onClose: () => {
            throw new Error("sync close failure");
        },
    });

    // 1. getUserMedia rejection still surfaces the original error and clears audioContext.
    const denied = manager.connectMicrophone();
    requests[0].deny("NotAllowedError");
    await assert.rejects(denied, { name: "NotAllowedError" });
    assert.equal(manager.audioContext, null);
    assert.equal(contexts[0].closeCalls, 1);

    // 2. Superseded getUserMedia resolution settles quietly and stops the track.
    const supersededGrant = manager.connectMicrophone();
    manager.disconnectMicrophone();
    assert.equal(manager.audioContext, null);
    requests[1].grant();
    await supersededGrant;
    assert.equal(requests[1].track.readyState, "ended");

    // 3. Superseded getUserMedia rejection settles quietly.
    const supersededDeny = manager.connectMicrophone();
    manager.disconnectMicrophone();
    assert.equal(manager.audioContext, null);
    requests[2].deny("NotAllowedError");
    await supersededDeny;
});

test("disconnectMicrophone() still closes the audio context and cleans up if processor.disconnect() or track.stop() throws", async () => {
    const { manager, requests, contexts, intervals } = audioInputWithPendingMic();
    const first = manager.connectMicrophone();
    requests[0].grant();
    await first;
    const oldPort = manager.processor.port;
    manager.processor.disconnect = () => {
        throw new Error("InvalidStateError");
    };
    manager.disconnectMicrophone();
    assert.equal(requests[0].track.readyState, "ended");
    assert.equal(oldPort.onmessage, null);
    assert.equal(contexts[0].state, "closed");
    assert.equal(manager.stream, null);
    assert.equal(manager.processor, null);
    assert.equal(manager.audioContext, null);
    assert.equal(intervals.size, 0);

    // A throwing track.stop() must still stop remaining tracks, disconnect the processor, and close the context.
    const second = manager.connectMicrophone();
    requests[1].grant();
    await second;
    let secondTrackStopped = false;
    let processorDisconnected = false;
    const throwingTrack = {
        stop() {
            throw new Error("track stop failed");
        },
    };
    const otherTrack = {
        stop() {
            secondTrackStopped = true;
        },
    };
    manager.stream = { getTracks: () => [throwingTrack, otherTrack] };
    const port2 = manager.processor.port;
    manager.processor.disconnect = () => {
        processorDisconnected = true;
    };
    manager.disconnectMicrophone();
    assert.equal(secondTrackStopped, true);
    assert.equal(port2.onmessage, null);
    assert.equal(processorDisconnected, true);
    assert.equal(contexts[1].state, "closed");
    assert.equal(intervals.size, 0);
});

test("a WebSocket microphone refused after it was superseded doesn't throw or touch the newer one", async () => {
    const { manager, requests, intervals } = audioInputWithPendingMic();
    const first = manager.connectMicrophone();
    const second = switchMicrophone(manager, "b");
    assert.deepEqual(JSON.parse(JSON.stringify(requests[1].constraints.audio.deviceId)), { exact: "b" });
    requests[1].grant();
    await second;
    requests[0].deny("NotFoundError");
    await first; // A rejection here made script.js turn the working mic off.
    assert.equal(manager.stream, requests[1].stream);
    assert.equal(requests[1].track.readyState, "live");
    assert.equal(intervals.size, 1);

    manager.disconnectMicrophone();
    const third = manager.connectMicrophone();
    requests[2].deny();
    await assert.rejects(third, { name: "NotAllowedError" });
});

test("WebSocket microphone audio is still sent when the browser throttles the send timer", async () => {
    const { manager, requests, intervals } = audioInputWithPendingMic();
    const updating = manager.updateAudioInterval("200"); // 3,200 samples at 16 kHz.
    requests[0].grant();
    await updating;
    const sentSamples = [];
    manager.onNewAudioRecordingChunk = (b64) => sentSamples.push(Buffer.from(b64, "base64").length / 2);
    const quantum = (n) => manager.processor.port.onmessage({ data: new Int16Array(128).fill(n) });

    // On time: the timer sends each interval's audio; the worklet sends nothing.
    const [timer] = intervals;
    for (let i = 0; i < 25; i++) quantum(1);
    timer.callback();
    assert.deepEqual(sentSamples, [3200]);

    // Throttled (a hidden tab): a minute without the timer. Audio leaves in
    // two-interval chunks instead of piling up for the next timer run.
    sentSamples.length = 0;
    for (let i = 0; i < (60 * 16000) / 128; i++) quantum(i % 2);
    assert.equal(sentSamples.length, 150);
    assert.ok(sentSamples.every((n) => n === 6400), String(new Set(sentSamples)));
    assert.equal(manager.pcmData.length, 0);
});

test("audio the old capture worklet queued doesn't reach the next microphone", async () => {
    const { manager, requests, intervals } = audioInputWithPendingMic();
    let connecting = manager.connectMicrophone();
    requests[0].grant();
    await connecting;
    const sentSamples = [];
    manager.onNewAudioRecordingChunk = (b64) => sentSamples.push(Buffer.from(b64, "base64").length / 2);
    // A browser dispatches queued messages to whatever handler the port has then.
    const deliverQueued = (port) => port.onmessage?.({ data: new Int16Array(128).fill(7) });

    // A device switch: messages the old worklet posted before it was disconnected.
    const oldPort = manager.processor.port;
    connecting = switchMicrophone(manager, "b");
    deliverQueued(oldPort);
    requests[1].grant();
    await connecting;
    deliverQueued(oldPort);
    assert.equal(manager.pcmData.length, 0);
    [...intervals][0].callback();
    assert.deepEqual(sentSamples, []);

    // Mic off: they'd otherwise wait in pcmData and go out at the next Mic on.
    const lastPort = manager.processor.port;
    manager.disconnectMicrophone();
    deliverQueued(lastPort);
    assert.equal(manager.pcmData.length, 0);
});

test("a WebSocket microphone whose capture worklet throws is reported once; an old one isn't", async () => {
    const { manager, requests } = audioInputWithPendingMic();
    let failed = 0;
    manager.onMicrophoneFailed = () => failed++;
    let connecting = manager.connectMicrophone();
    requests[0].grant();
    await connecting;
    // The browser stopped the processor; before, nothing noticed and no audio was sent.
    manager.processor.onprocessorerror(new Event("processorerror"));
    assert.equal(failed, 1);

    // A processor from before a device switch or Mic off doesn't touch the current one.
    const oldProcessor = manager.processor;
    connecting = switchMicrophone(manager, "b");
    requests[1].grant();
    await connecting;
    oldProcessor.onprocessorerror(new Event("processorerror"));
    const lastProcessor = manager.processor;
    manager.disconnectMicrophone();
    lastProcessor.onprocessorerror(new Event("processorerror"));
    assert.equal(failed, 1);
});

test("parseIntervalMs clamps typed intervals and falls back on unusable ones", () => {
    const context = loadScript("live-media-manager.js", ["parseIntervalMs", "AUDIO_INTERVAL_MS", "VIDEO_INTERVAL_MS"]);
    const audio = (value) => context.parseIntervalMs(value, context.AUDIO_INTERVAL_MS);
    const video = (value) => context.parseIntervalMs(value, context.VIDEO_INTERVAL_MS);
    // parseInt read "1e3" as 1 and "-5" as -5: an audio frame per render quantum.
    assert.equal(audio("1e3"), 1000);
    assert.equal(audio("1"), 20);
    assert.equal(audio("-5"), 200);
    assert.equal(audio("0"), 200);
    assert.equal(audio(""), 200);
    assert.equal(audio(null), 200);
    assert.equal(audio(undefined), 200);
    assert.equal(audio("abc"), 200);
    assert.equal(audio("Infinity"), 200);
    assert.equal(audio("2147483647"), 1000); // Never fired while the mic showed on.
    assert.equal(audio("99.6"), 100);
    assert.equal(audio(" 300 "), 300);
    assert.equal(video("-5"), 400);
    assert.equal(video("3"), 100);
    assert.equal(video("1500"), 1500);
    assert.equal(video("1e9"), 60000);
    assert.equal(audio(500), 500);
    assert.equal(audio("   "), 200);
    for (const bad of [
        true,
        false,
        [500],
        { valueOf: () => 500 },
        Symbol("ms"),
        Object.create(null),
        500n,
        NaN,
        Infinity,
    ]) {
        assert.equal(audio(bad), 200);
        assert.equal(video(bad), 400);
    }
});

test("updateAudioInterval sends audio at the clamped interval", async () => {
    const { manager, requests, intervals } = audioInputWithPendingMic();
    const cases = [
        ["1e3", 1000],
        ["1", 20],
        ["-5", 200],
        ["2147483647", 1000],
    ];
    for (const [i, [typed, ms]] of cases.entries()) {
        const updating = manager.updateAudioInterval(typed);
        requests[i].grant();
        await updating;
        assert.deepEqual(
            [...intervals].map((id) => id.ms),
            [ms],
            `typed ${typed}`
        );
    }
});

/** A LiveVideoManager whose getUserMedia() calls wait for the test. */
function cameraManagerWithPendingCamera() {
    const devices = pendingMediaDevices();
    const intervals = new Set();
    const context = loadScript("live-media-manager.js", ["LiveVideoManager"], {
        navigator: { mediaDevices: devices.mediaDevices },
        setInterval: () => {
            const id = {};
            intervals.add(id);
            return id;
        },
        clearInterval: (id) => intervals.delete(id),
    });
    const video = { srcObject: null };
    const manager = new context.LiveVideoManager(video, { getContext: () => ({}) });
    return { manager, requests: devices.requests, intervals, video };
}

test("a camera that ends on its own is detached and reported with its track", async () => {
    const { manager, requests, intervals, video } = cameraManagerWithPendingCamera();
    const ended = [];
    manager.onEnded = (track) => ended.push(track);
    const starting = manager.startWebcam({ sendFrames: true });
    requests[0].grant();
    await starting;
    assert.equal(video.srcObject, requests[0].stream);
    assert.equal(intervals.size, 1);
    requests[0].track.end(); // Unplugged, or access revoked.
    assert.deepEqual(ended, [requests[0].track]);
    assert.equal(manager.stream, null);
    assert.equal(video.srcObject, null);
    assert.equal(intervals.size, 0);
});

test("a camera stopped by the app isn't reported when its track ends later", async () => {
    const { manager, requests } = cameraManagerWithPendingCamera();
    const ended = [];
    manager.onEnded = (track) => ended.push(track);
    let starting = manager.startWebcam();
    requests[0].grant();
    await starting;
    manager.stopWebcam();
    starting = manager.startWebcam();
    requests[1].grant();
    await starting;
    requests[0].track.end();
    assert.deepEqual(ended, []);
    assert.equal(manager.stream.getVideoTracks()[0], requests[1].track);
});

test("a camera opened for WebRTC starts sending frames once media moves to the WebSocket", async () => {
    const { manager, requests, intervals } = cameraManagerWithPendingCamera();
    manager.startSendingFrames(); // Not started: nothing to send.
    assert.equal(intervals.size, 0);
    const starting = manager.startWebcam({ sendFrames: false });
    requests[0].grant();
    await starting;
    assert.equal(intervals.size, 0);
    manager.startSendingFrames();
    manager.startSendingFrames(); // Already sending: no second timer.
    assert.equal(intervals.size, 1);
    manager.stopWebcam();
    assert.equal(intervals.size, 0);
});

test("a camera refused after stopWebcam() doesn't throw or touch the newer one", async () => {
    const { manager, requests, intervals } = cameraManagerWithPendingCamera();
    const first = manager.startWebcam();
    manager.stopWebcam(); // A device change: startCameraCapture() stops, then starts.
    const second = manager.startWebcam();
    requests[1].grant();
    await second;
    requests[0].deny("NotFoundError");
    await first; // A rejection here made script.js stop the working camera.
    assert.equal(manager.stream.getVideoTracks()[0], requests[1].track);
    assert.equal(requests[1].track.readyState, "live");
    assert.equal(intervals.size, 1);

    manager.stopWebcam();
    const third = manager.startWebcam();
    requests[2].deny();
    await assert.rejects(third, { name: "NotAllowedError" });
});

test("completeSession after close() starts no stats polling or connect timer", async () => {
    let finishSetRemote;
    const timers = new Set();
    const context = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
        document: { getElementById: () => null },
        setInterval: () => {
            const id = {};
            timers.add(id);
            return id;
        },
        clearInterval: (id) => timers.delete(id),
        setTimeout: () => {
            const id = {};
            timers.add(id);
            return id;
        },
        clearTimeout: (id) => timers.delete(id),
        performance: { now: () => 0 },
    });
    const manager = new context.G3RtcWebRtcManager(null);
    manager.pc = {
        connectionState: "new",
        setRemoteDescription: () => new Promise((resolve) => (finishSetRemote = resolve)),
        close() {},
    };
    const completing = manager.completeSession("v=0\r\n");
    manager.close(); // Disconnect while the answer is being applied.
    finishSetRemote();
    await completing;
    assert.equal(timers.size, 0);
});

test("a WebRTC renegotiation keeps the avatar muted if the user muted it", async () => {
    class FakePeerConnection {
        constructor() {
            this.iceGatheringState = "complete";
            this.connectionState = "new";
            this.localDescription = { sdp: "v=0\r\n" };
        }
        createDataChannel() { return { close() {} }; }
        addTransceiver() { return { sender: { replaceTrack: async () => {} }, receiver: { track: {} }, mid: null }; }
        async setLocalDescription() {}
        async setRemoteDescription() {}
        close() {}
    }
    const context = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
        document: { getElementById: () => null },
        RTCPeerConnection: FakePeerConnection,
        MediaStream: class { addTrack() {} },
        randomId: () => "id",
        setTimeout: () => ({}),
        clearTimeout: () => {},
        setInterval: () => ({}),
        clearInterval: () => {},
        performance: { now: () => 0 },
    });
    const video = {
        muted: false,
        srcObject: null,
        plays: 0,
        removeAttribute() {},
        play() {
            this.plays++;
            return Promise.resolve();
        },
    };
    const manager = new context.G3RtcWebRtcManager(video);
    await manager.initiateSession();
    await manager.completeSession("v=0\r\n");
    assert.equal(video.muted, false);
    video.muted = true; // The user mutes from the player's controls.
    await manager.initiateSession(); // A GoAway or 1001 resume renegotiates.
    await manager.completeSession("v=0\r\n");
    assert.equal(video.muted, true);
    assert.equal(video.plays, 2);
    assert.equal(video.srcObject, manager.remoteStream);
});

// A WebRTC manager with a negotiated session whose timers the test fires.
async function webRtcSessionWithManualTimers({ onSetRemote } = {}) {
    const timeouts = new Map();
    let pc;
    class FakePeerConnection {
        constructor() {
            pc = this;
            this.iceGatheringState = "complete";
            this.connectionState = "new";
            this.localDescription = { sdp: "v=0\r\n" };
        }
        createDataChannel() { return { close() {} }; }
        addTransceiver() { return { sender: { replaceTrack: async () => {} }, receiver: { track: {} }, mid: null }; }
        async setLocalDescription() {}
        async setRemoteDescription() {
            if (onSetRemote) onSetRemote(this);
        }
        close() {}
    }
    const stateEl = { textContent: "idle" };
    const context = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
        document: { getElementById: (id) => (id === "webrtc-state" ? stateEl : null) },
        RTCPeerConnection: FakePeerConnection,
        MediaStream: class { addTrack() {} },
        randomId: () => "id",
        setTimeout: (fn, ms) => {
            const id = {};
            timeouts.set(id, { fn, ms });
            return id;
        },
        clearTimeout: (id) => timeouts.delete(id),
        setInterval: () => ({}),
        clearInterval: () => {},
        performance: { now: () => 0 },
    });
    const manager = new context.G3RtcWebRtcManager(null);
    const failures = [];
    manager.onConnectionFailed = () => failures.push(pc.connectionState);
    await manager.initiateSession();
    await manager.completeSession("v=0\r\n");
    const setState = (state) => {
        pc.connectionState = state;
        pc.onconnectionstatechange();
    };
    const connectTimers = () => [...timeouts.values()].filter((t) => t.ms === 15000);
    const fireConnectTimeout = () => {
        for (const [id, { fn, ms }] of timeouts) {
            if (ms === 15000) {
                timeouts.delete(id);
                fn();
            }
        }
    };
    return { manager, stateEl, failures, setState, connectTimers, fireConnectTimeout };
}

test("a WebRTC session that never connects is reported after the connect timeout", async () => {
    const { failures, setState, fireConnectTimeout } = await webRtcSessionWithManualTimers();
    setState("connecting");
    fireConnectTimeout();
    assert.deepEqual(failures, ["connecting"]);
});

test("a WebRTC session that connected isn't failed by the connect timeout while disconnected", async () => {
    const { failures, setState, fireConnectTimeout } = await webRtcSessionWithManualTimers();
    setState("connecting");
    setState("connected");
    // A network blip at the 15 s mark; ICE may still recover.
    setState("disconnected");
    fireConnectTimeout();
    assert.deepEqual(failures, []);
    setState("failed"); // It didn't recover.
    assert.deepEqual(failures, ["failed"]);
});

test("completeSession doesn't arm connectTimer if connected already fired during setRemoteDescription", async () => {
    const { failures, setState, connectTimers, fireConnectTimeout } = await webRtcSessionWithManualTimers({
        onSetRemote(pc) {
            pc.connectionState = "connected";
            pc.onconnectionstatechange();
        },
    });
    assert.equal(connectTimers().length, 0);
    setState("disconnected");
    fireConnectTimeout();
    assert.deepEqual(failures, []);
    setState("failed");
    assert.deepEqual(failures, ["failed"]);
});

test("completeSession doesn't arm connectTimer if connected then disconnected fired during setRemoteDescription", async () => {
    const { failures, connectTimers, fireConnectTimeout } = await webRtcSessionWithManualTimers({
        onSetRemote(pc) {
            pc.connectionState = "connected";
            pc.onconnectionstatechange();
            pc.connectionState = "disconnected";
            pc.onconnectionstatechange();
        },
    });
    assert.equal(connectTimers().length, 0);
    fireConnectTimeout();
    assert.deepEqual(failures, []);
});

test("completeSession doesn't arm connectTimer if failed already fired during setRemoteDescription", async () => {
    const { failures, connectTimers, fireConnectTimeout } = await webRtcSessionWithManualTimers({
        onSetRemote(pc) {
            pc.connectionState = "failed";
            pc.onconnectionstatechange();
        },
    });
    assert.deepEqual(failures, ["failed"]);
    assert.equal(connectTimers().length, 0);
    fireConnectTimeout();
    assert.deepEqual(failures, ["failed"]);
});

test("connectTimer clears itself before onConnectionFailed and keeps 'failed' shown across teardown close()", async () => {
    const { manager, stateEl, setState, fireConnectTimeout } = await webRtcSessionWithManualTimers();
    let timerInsideCallback = "unset";
    let stateInsideCallback = null;
    manager.onConnectionFailed = () => {
        timerInsideCallback = manager.connectTimer;
        stateInsideCallback = stateEl.textContent;
        // Mirrors GeminiLiveAPI.disconnect() followed by script.js endSession() -> disconnect().
        manager.close({ markClosed: true });
        manager.close({ markClosed: true });
    };
    setState("connecting");
    assert.notEqual(manager.connectTimer, null);
    fireConnectTimeout();
    assert.equal(timerInsideCallback, null);
    assert.equal(manager.connectTimer, null);
    assert.equal(stateInsideCallback, "failed");
    assert.equal(stateEl.textContent, "failed");

    // A later normal session close still shows "closed".
    await manager.initiateSession();
    assert.equal(stateEl.textContent, "negotiating");
    manager.close({ markClosed: true });
    assert.equal(stateEl.textContent, "closed");
});

test("onconnectionstatechange 'failed' keeps 'failed' shown across teardown close() and recovers if callback throws", async () => {
    const { manager, stateEl, setState } = await webRtcSessionWithManualTimers();
    const transitions = [];
    const origDesc = Object.getOwnPropertyDescriptor(stateEl, "textContent");
    let current = stateEl.textContent;
    Object.defineProperty(stateEl, "textContent", {
        get: () => current,
        set: (v) => {
            current = v;
            transitions.push(v);
        },
        configurable: true,
    });
    manager.onConnectionFailed = () => {
        manager.close({ markClosed: true });
        manager.close({ markClosed: true });
    };
    setState("connecting");
    setState("connected");
    setState("disconnected");
    setState("failed");
    assert.equal(stateEl.textContent, "failed");
    assert.deepEqual(transitions, ["connecting", "connected", "disconnected", "failed"]);

    // Even if onConnectionFailed throws synchronously, the throw is suppressed
    // and inConnectionFailed resets so subsequent normal closes still mark "closed".
    await manager.initiateSession();
    await manager.completeSession("v=0\r\n");
    manager.onConnectionFailed = () => {
        manager.close({ markClosed: true });
        throw new Error("boom");
    };
    assert.doesNotThrow(() => setState("failed"));
    assert.equal(stateEl.textContent, "failed");
    assert.equal(manager.inConnectionFailed, false);
    manager.close({ markClosed: true });
    assert.equal(stateEl.textContent, "closed");
    if (origDesc) Object.defineProperty(stateEl, "textContent", origDesc);
});

// A LiveScreenManager whose getDisplayMedia() calls stay pending until the
// test resolves them, like a screen picker the user hasn't answered yet.
function screenManagerWithPendingPicker() {
    const requests = [];
    const intervals = new Set();
    const getDisplayMedia = () =>
        new Promise((resolve, reject) => {
            const track = fakeTrack();
            const stream = { getTracks: () => [track], getVideoTracks: () => [track] };
            const cancel = () => reject(Object.assign(new Error("cancelled"), { name: "NotAllowedError" }));
            requests.push({ track, stream, pick: () => resolve(stream), cancel });
        });
    const context = loadScript("live-media-manager.js", ["LiveScreenManager"], {
        navigator: { mediaDevices: { getDisplayMedia } },
        setInterval: () => {
            const id = {};
            intervals.add(id);
            return id;
        },
        clearInterval: (id) => intervals.delete(id),
    });
    const video = { srcObject: null };
    const canvas = { getContext: () => ({}) };
    const manager = new context.LiveScreenManager(video, canvas);
    return { manager, requests, intervals, video };
}

test("startCapture shares the picked screen and sends frames", async () => {
    const { manager, requests, intervals, video } = screenManagerWithPendingPicker();
    const starting = manager.startCapture({ sendFrames: true });
    requests[0].pick();
    assert.equal(await starting, true);
    assert.equal(manager.stream, requests[0].stream);
    assert.equal(video.srcObject, requests[0].stream);
    assert.equal(intervals.size, 1);
});

test("a screen picked after stopCapture() is stopped, not shared", async () => {
    const { manager, requests, intervals, video } = screenManagerWithPendingPicker();
    const starting = manager.startCapture({ sendFrames: true });
    manager.stopCapture(); // Disconnect while the picker is open.
    requests[0].pick();
    assert.equal(await starting, false);
    assert.equal(manager.stream, null);
    assert.equal(video.srcObject, null);
    assert.equal(intervals.size, 0);
    assert.equal(requests[0].track.readyState, "ended");
});

test("a new pick replaces a running share; cancelling keeps it", async () => {
    const { manager, requests, intervals } = screenManagerWithPendingPicker();
    const first = manager.startCapture();
    requests[0].pick();
    await first;
    const cancelled = manager.startCapture();
    requests[1].cancel();
    await assert.rejects(cancelled, { name: "NotAllowedError" });
    assert.equal(manager.stream, requests[0].stream);
    assert.equal(requests[0].track.readyState, "live");
    const second = manager.startCapture();
    assert.equal(requests[0].track.readyState, "live"); // Shared until the pick.
    requests[2].pick();
    assert.equal(await second, true);
    assert.equal(manager.stream, requests[2].stream);
    assert.equal(requests[0].track.readyState, "ended");
    assert.equal(intervals.size, 1);
});

test("a picker that fails after stopCapture() reports false, not an error", async () => {
    const { manager, requests } = screenManagerWithPendingPicker();
    const starting = manager.startCapture();
    manager.stopCapture(); // Disconnect while the picker is open.
    requests[0].cancel();
    assert.equal(await starting, false);
    assert.equal(manager.stream, null);
});

test("ending a share from the browser doesn't drop a pick in progress", async () => {
    const { manager, requests } = screenManagerWithPendingPicker();
    const first = manager.startCapture();
    requests[0].pick();
    await first;
    const ended = [];
    manager.onEnded = (track) => ended.push(track);
    const second = manager.startCapture();
    requests[0].track.end(); // The browser's "Stop sharing" on the old share.
    assert.equal(manager.stream, null);
    assert.deepEqual(ended, [requests[0].track]);
    requests[1].pick();
    assert.equal(await second, true);
    assert.equal(manager.stream, requests[1].stream);
});

// A LiveVideoOutputManager on a fake MediaSource. `buffered` is one range the
// test sets; appendBuffer() throws `appendError` when it's set. With `removed`
// set, both throw, as Chrome does once the SourceBuffer leaves its MediaSource.
function videoOutputWithFakeMediaSource({ codecSupported = true, addSourceBufferError = null } = {}) {
    const fake = { mediaSources: [], appendError: null, buffered: null, removed: false };
    const removedError = () => Object.assign(new Error("removed"), { name: "InvalidStateError" });
    class FakeMediaSource {
        static isTypeSupported() { return codecSupported; }
        constructor() {
            this.readyState = "closed";
            this.listeners = {};
            fake.mediaSources.push(this);
        }
        addEventListener(type, listener) { (this.listeners[type] ||= []).push(listener); }
        open() {
            this.readyState = "open";
            (this.listeners.sourceopen || []).forEach((l) => l());
        }
        addSourceBuffer() {
            if (addSourceBufferError) throw addSourceBufferError;
            const listeners = [];
            this.sourceBuffer = {
                updating: false,
                appended: [],
                removed: [],
                get buffered() {
                    if (fake.removed) throw removedError();
                    const range = fake.buffered;
                    return range
                        ? { length: 1, start: () => range[0], end: () => range[1] }
                        : { length: 0 };
                },
                addEventListener: (type, listener) => listeners.push(listener),
                appendBuffer(chunk) {
                    if (fake.removed) throw removedError();
                    if (fake.appendError) throw fake.appendError;
                    this.appended.push(chunk);
                },
                remove(start, end) {
                    this.removed.push([start, end]);
                    this.updating = true;
                },
                // Finishes a pending remove(), as the browser does later.
                finishUpdate() {
                    this.updating = false;
                    listeners.forEach((l) => l());
                },
            };
            return this.sourceBuffer;
        }
        endOfStream() { this.readyState = "ended"; }
    }
    // `src` stands in for the attribute; `paused` follows play() and pause().
    const video = {
        style: {},
        currentTime: 0,
        src: null,
        paused: true,
        loads: 0,
        listeners: {},
        addEventListener(type, listener) { (this.listeners[type] ||= []).push(listener); },
        emit(type) { (this.listeners[type] || []).forEach((listener) => listener()); },
        play() {
            this.paused = false;
            return Promise.resolve();
        },
        pause() { this.paused = true; },
        load() { this.loads++; },
        getAttribute(name) { return name === "src" ? this.src : null; },
        removeAttribute(name) { if (name === "src") this.src = null; },
    };
    fake.revoked = [];
    fake.bitrate = { textContent: "--" }; // The recommended bitrate readout.
    let urls = 0;
    const elementsById = { video_player: video, "recommended-video-bitrate": fake.bitrate };
    video.parentElement = {
        appendChild(child) {
            if (child.id) elementsById[child.id] = child;
            return child;
        },
    };
    const context = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
        window: { MediaSource: FakeMediaSource, atob },
        document: {
            getElementById: (id) => elementsById[id] ?? null,
            createElement: (tag) => ({
                tagName: tag.toUpperCase(),
                id: "",
                style: {},
                src: null,
                removeAttribute(name) { if (name === "src") this.src = null; },
            }),
        },
        URL: { createObjectURL: () => `blob:${++urls}`, revokeObjectURL: (url) => fake.revoked.push(url) },
    });
    const manager = new context.LiveVideoOutputManager();
    const errors = [];
    manager.onPlaybackError = (message) => errors.push(message);
    return { manager, fake, video, elementsById, errors };
}

const VIDEO_CHUNK = Buffer.from("fake mp4 fragment").toString("base64");

test("an unsupported codec is reported once and chunks aren't queued", () => {
    const { manager, fake, errors } = videoOutputWithFakeMediaSource({ codecSupported: false });
    manager.recordingEnabled = true;
    manager.initMediaSource();
    for (let i = 0; i < 100; i++) manager.playVideoChunk(VIDEO_CHUNK, "video/mp4");
    assert.equal(fake.mediaSources.length, 0);
    assert.equal(manager.chunkQueue.length, 0);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /can't play the avatar video/);
    // Recording doesn't need the player, so it still works.
    assert.equal(manager.recordedChunks.length, 100);
});

test("saving the avatar video stops at maxRecordedBytes and keeps what was recorded", async () => {
    const { manager, fake } = videoOutputWithFakeMediaSource();
    const chunkBytes = Buffer.from(VIDEO_CHUNK, "base64").length;
    const limits = [];
    manager.onRecordingLimit = (message) => limits.push(message);
    manager.recordingEnabled = true;
    manager.maxRecordedBytes = 3 * chunkBytes;
    manager.initMediaSource();
    fake.mediaSources[0].open();
    for (let i = 0; i < 3; i++) manager.playVideoChunk(VIDEO_CHUNK, "video/mp4");
    assert.deepEqual(limits, []);
    assert.equal(manager.recordedChunks.length, 3);

    // The chunk that would pass the cap ends the recording; later ones aren't kept.
    for (let i = 0; i < 5; i++) manager.playVideoChunk(VIDEO_CHUNK, "video/mp4");
    assert.equal(limits.length, 1);
    assert.match(limits[0], /Stopped saving the avatar video at 0 MB/);
    assert.equal(manager.recordedChunks.length, 0);
    assert.equal(manager.recordedBytes, 3 * chunkBytes);
    // Playback isn't affected.
    assert.equal(fake.mediaSources[0].sourceBuffer.appended.length, 8);

    // A resume starts a new stream; the cap counts the whole session, so it stays stopped.
    manager.initMediaSource();
    manager.playVideoChunk(VIDEO_CHUNK, "video/mp4");
    assert.equal(manager.recordedChunks.length, 0);
    assert.equal(limits.length, 1);
    const recordings = manager.getRecordings();
    assert.equal(recordings.length, 1);
    assert.equal(recordings[0].size, 3 * chunkBytes);
    assert.equal(await recordings[0].text(), "fake mp4 fragment".repeat(3));

    // Disconnect saves and clears the recordings; the next session records again.
    manager.clearRecordedChunks();
    manager.initMediaSource();
    manager.playVideoChunk(VIDEO_CHUNK, "video/mp4");
    assert.equal(manager.recordedChunks.length, 1);
    assert.equal(manager.recordedBytes, chunkBytes);
});

test("the recording cap counts streams finished earlier in the session", () => {
    const { manager } = videoOutputWithFakeMediaSource({ codecSupported: false });
    const chunkBytes = Buffer.from(VIDEO_CHUNK, "base64").length;
    const limits = [];
    manager.onRecordingLimit = (message) => limits.push(message);
    manager.recordingEnabled = true;
    manager.maxRecordedBytes = 3 * chunkBytes;
    manager.initMediaSource();
    for (let i = 0; i < 2; i++) manager.playVideoChunk(VIDEO_CHUNK, "video/mp4");
    manager.initMediaSource(); // A resume finishes the first part.
    for (let i = 0; i < 2; i++) manager.playVideoChunk(VIDEO_CHUNK, "video/mp4");
    assert.equal(limits.length, 1);
    assert.deepEqual(Array.from(manager.getRecordings(), (blob) => blob.size), [2 * chunkBytes, chunkBytes]);
});

test("the recording cap defaults to 512 MiB", () => {
    const { manager } = videoOutputWithFakeMediaSource();
    assert.equal(manager.maxRecordedBytes, 512 * 1024 * 1024);
});

test("an unsupported codec isn't reported for streams without MP4 chunks", () => {
    const { manager, video, errors } = videoOutputWithFakeMediaSource({ codecSupported: false });
    manager.initMediaSource(); // Every WebSocket session, avatar or not.
    assert.deepEqual(errors, []);
    // JPEG frames are drawn in an <img>, without MSE.
    for (const mimeType of ["image/jpeg", "video/jpeg"]) manager.playVideoChunk(VIDEO_CHUNK, mimeType);
    assert.deepEqual(errors, []);
    assert.equal(video.style.display, "none");
    assert.equal(manager.chunkQueue.length, 0);

    manager.playVideoChunk(VIDEO_CHUNK, "video/mp4");
    assert.equal(errors.length, 1);
    assert.match(errors[0], /can't play the avatar video/);
});

test("a failed addSourceBuffer() is reported at the first MP4 chunk, not at sourceopen", () => {
    const error = Object.assign(new Error("unsupported"), { name: "NotSupportedError" });
    const { manager, fake, errors } = videoOutputWithFakeMediaSource({ addSourceBufferError: error });
    manager.initMediaSource();
    fake.mediaSources[0].open();
    manager.playVideoChunk(VIDEO_CHUNK, "image/jpeg");
    assert.deepEqual(errors, []);
    for (let i = 0; i < 100; i++) manager.playVideoChunk(VIDEO_CHUNK, "video/mp4");
    assert.equal(manager.chunkQueue.length, 0);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /can't play the avatar video/);

    manager.resetPlayer(); // Disconnect; the next stream starts unreported.
    manager.playVideoChunk(VIDEO_CHUNK, "video/mp4");
    assert.equal(manager.chunkQueue.length, 1);
    assert.equal(errors.length, 1);
});

test("resetPlayer() stops the stream's playback and revokes its URL; a new stream plays", () => {
    const { manager, fake, video } = videoOutputWithFakeMediaSource();
    manager.initMediaSource();
    fake.mediaSources[0].open();
    manager.playVideoChunk(VIDEO_CHUNK, "video/mp4");
    assert.equal(video.src, "blob:1");
    assert.equal(video.paused, false);
    fake.bitrate.textContent = "81920.00"; // From a stall in this stream.

    manager.resetPlayer(); // Disconnect.
    assert.equal(fake.bitrate.textContent, "--");
    assert.equal(video.paused, true); // The buffered tail would keep playing.
    assert.equal(video.src, null);
    assert.equal(video.loads, 1);
    assert.deepEqual(fake.revoked, ["blob:1"]);
    assert.equal(manager.objectUrl, null);

    manager.initMediaSource(); // Connect again.
    fake.mediaSources[1].open();
    manager.playVideoChunk(VIDEO_CHUNK, "video/mp4");
    assert.equal(video.src, "blob:2");
    assert.equal(video.paused, false);
    assert.equal(fake.mediaSources[1].sourceBuffer.appended.length, 1);
    assert.deepEqual(fake.revoked, ["blob:1"]);
});

test("resetPlayer() leaves a video that isn't playing its stream alone", () => {
    const { manager, video } = videoOutputWithFakeMediaSource();
    manager.initMediaSource();
    video.removeAttribute("src"); // WebRTC took over the element (srcObject).
    video.paused = false;
    manager.resetPlayer();
    assert.equal(video.paused, false);
    assert.equal(video.loads, 0);
    assert.equal(manager.objectUrl, null);
});

test("initMediaSource() hides and clears the JPEG avatar frame on resume", () => {
    const { manager, video, elementsById } = videoOutputWithFakeMediaSource();
    manager.initMediaSource();
    manager.playVideoChunk(VIDEO_CHUNK, "image/jpeg");
    const img = elementsById.avatar_frame_img;
    assert.ok(img);
    assert.equal(video.style.display, "none");
    assert.equal(img.style.display, "block");
    assert.equal(img.src, `data:image/jpeg;base64,${VIDEO_CHUNK}`);

    // A WebSocket resume starts a fresh stream; the stale JPEG frame must not stay beside <video>.
    manager.initMediaSource();
    assert.equal(video.style.display, "block");
    assert.equal(img.style.display, "none");
    assert.equal(img.src, null);

    // Later JPEG frames on the resumed connection show the image again; Disconnect hides and clears it.
    manager.playVideoChunk(VIDEO_CHUNK, "video/jpeg");
    assert.equal(video.style.display, "none");
    assert.equal(img.style.display, "block");
    assert.equal(img.src, `data:image/jpeg;base64,${VIDEO_CHUNK}`);

    manager.resetPlayer();
    assert.equal(video.style.display, "block");
    assert.equal(img.style.display, "none");
    assert.equal(img.src, null);
});

test("initMediaSource() still hides the JPEG avatar frame when MSE is unsupported", () => {
    const { manager, elementsById, errors } = videoOutputWithFakeMediaSource({ codecSupported: false });
    manager.initMediaSource();
    manager.playVideoChunk(VIDEO_CHUNK, "image/jpeg");
    const img = elementsById.avatar_frame_img;
    assert.equal(img.style.display, "block");

    manager.initMediaSource();
    assert.equal(img.style.display, "none");
    assert.equal(img.src, null);
    assert.deepEqual(errors, []);
});

test("a failed addSourceBuffer() is reported once and chunks aren't queued", () => {
    const error = Object.assign(new Error("unsupported"), { name: "NotSupportedError" });
    const { manager, fake, errors } = videoOutputWithFakeMediaSource({ addSourceBufferError: error });
    manager.initMediaSource();
    manager.playVideoChunk(VIDEO_CHUNK, "video/mp4"); // Queued until sourceopen.
    fake.mediaSources[0].open();
    for (let i = 0; i < 100; i++) manager.playVideoChunk(VIDEO_CHUNK, "video/mp4");
    assert.equal(manager.chunkQueue.length, 0);
    assert.equal(errors.length, 1);
});

test("a MediaSource that ends mid-stream is reported and stops queuing; a new stream plays", () => {
    const { manager, fake, errors } = videoOutputWithFakeMediaSource();
    manager.initMediaSource();
    fake.mediaSources[0].open();
    manager.playVideoChunk(VIDEO_CHUNK, "video/mp4");
    assert.equal(fake.mediaSources[0].sourceBuffer.appended.length, 1);
    fake.mediaSources[0].readyState = "ended"; // What a decode error does.
    for (let i = 0; i < 100; i++) manager.playVideoChunk(VIDEO_CHUNK, "video/mp4");
    assert.equal(manager.chunkQueue.length, 0);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /stopped after a playback error/);

    manager.initMediaSource(); // A resume streams a new MP4.
    fake.mediaSources[1].open();
    manager.playVideoChunk(VIDEO_CHUNK, "video/mp4");
    assert.equal(fake.mediaSources[1].sourceBuffer.appended.length, 1);
    assert.equal(errors.length, 1);
});

test("a non-quota append error is reported once and stops queuing; a new stream plays", () => {
    const { manager, fake, errors } = videoOutputWithFakeMediaSource();
    manager.initMediaSource();
    fake.mediaSources[0].open();
    const sourceBuffer = fake.mediaSources[0].sourceBuffer;
    manager.playVideoChunk(VIDEO_CHUNK, "video/mp4");
    fake.appendError = Object.assign(new Error("bad state"), { name: "InvalidStateError" });
    for (let i = 0; i < 100; i++) manager.playVideoChunk(VIDEO_CHUNK, "video/mp4");
    assert.equal(sourceBuffer.appended.length, 1);
    assert.equal(manager.chunkQueue.length, 0);
    assert.equal(manager.playbackFailed, true);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /stopped after a playback error/);

    fake.appendError = null;
    manager.initMediaSource();
    fake.mediaSources[1].open();
    manager.playVideoChunk(VIDEO_CHUNK, "video/mp4");
    assert.equal(fake.mediaSources[1].sourceBuffer.appended.length, 1);
    assert.equal(errors.length, 1);
});

test("a SourceBuffer removed from an open MediaSource is reported once without throwing", () => {
    const { manager, fake, video, errors } = videoOutputWithFakeMediaSource();
    manager.initMediaSource();
    fake.mediaSources[0].open();
    fake.buffered = [0, 5];
    video.currentTime = 4;
    manager.playVideoChunk(VIDEO_CHUNK, "video/mp4");
    fake.removed = true; // readyState stays "open"; buffered and appendBuffer throw.
    assert.doesNotThrow(() => video.emit("play"));
    for (let i = 0; i < 100; i++) {
        assert.doesNotThrow(() => manager.playVideoChunk(VIDEO_CHUNK, "video/mp4"));
    }
    assert.equal(manager.chunkQueue.length, 0);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /stopped after a playback error/);
});

test("a full buffer with the playhead stopped drops stale video and keeps the live chunk", () => {
    const { manager, fake, video, errors } = videoOutputWithFakeMediaSource();
    manager.initMediaSource();
    fake.mediaSources[0].open();
    const sourceBuffer = fake.mediaSources[0].sourceBuffer;
    // 150 s buffered while paused (or autoplay blocked) at 0, so nothing is
    // behind the playhead to trim.
    fake.buffered = [0, 150];
    fake.appendError = Object.assign(new Error("full"), { name: "QuotaExceededError" });
    manager.playVideoChunk(VIDEO_CHUNK, "video/mp4");
    assert.deepEqual(sourceBuffer.removed, [[0, 140]]);
    assert.ok(video.currentTime > 149, `playhead at ${video.currentTime}, not the live edge`);
    assert.equal(manager.chunkQueue.length, 1); // Retried after the removal.

    fake.appendError = null;
    fake.buffered = [140, 150];
    sourceBuffer.finishUpdate();
    assert.equal(sourceBuffer.appended.length, 1);
    assert.equal(manager.chunkQueue.length, 0);
    assert.equal(errors.length, 0);
});

test("a full buffer while playing trims behind the playhead and leaves it alone", () => {
    const { manager, fake, video } = videoOutputWithFakeMediaSource();
    manager.initMediaSource();
    fake.mediaSources[0].open();
    const sourceBuffer = fake.mediaSources[0].sourceBuffer;
    fake.buffered = [0, 15];
    video.currentTime = 12;
    fake.appendError = Object.assign(new Error("full"), { name: "QuotaExceededError" });
    manager.playVideoChunk(VIDEO_CHUNK, "video/mp4");
    assert.deepEqual(sourceBuffer.removed, [[0, 11]]);
    assert.equal(video.currentTime, 12);
    assert.equal(manager.chunkQueue.length, 1);
});

test("playVideoChunk handles null or non-string mimeType without throwing", () => {
    const { manager, fake } = videoOutputWithFakeMediaSource();
    manager.initMediaSource();
    fake.mediaSources[0].open();
    const sourceBuffer = fake.mediaSources[0].sourceBuffer;
    assert.doesNotThrow(() => manager.playVideoChunk(VIDEO_CHUNK, null));
    sourceBuffer.finishUpdate();
    assert.doesNotThrow(() => manager.playVideoChunk(VIDEO_CHUNK, undefined));
    sourceBuffer.finishUpdate();
    assert.equal(sourceBuffer.appended.length, 2);
});

test("playVideoChunk routes JPEG and image MIME types case-insensitively and preserves normalized image/* types", () => {
    const { manager, fake, errors, elementsById } = videoOutputWithFakeMediaSource();
    manager.initMediaSource();
    fake.mediaSources[0].open();
    const sourceBuffer = fake.mediaSources[0].sourceBuffer;

    for (const [mimeType, expectedMime] of [
        ["Image/JPEG", "image/jpeg"],
        ["image/jpeg; charset=binary", "image/jpeg"],
        [" video/jpeg ; q=1 ", "image/jpeg"],
        ["VIDEO/JPEG2000; rate=30", "image/jpeg"],
        ["IMAGE/WEBP; quality=80", "image/webp"],
        ["image/png; charset=binary", "image/png"],
        ["image/", "image/jpeg"],
        ["image/bad,type", "image/jpeg"],
    ]) {
        manager.playVideoChunk(` ${VIDEO_CHUNK}\n`, mimeType);
        const img = elementsById.avatar_frame_img;
        assert.ok(img, `expected avatar frame element for ${mimeType}`);
        assert.equal(img.src, `data:${expectedMime};base64,${VIDEO_CHUNK}`);
        assert.equal(img.style.display, "block");
    }

    assert.equal(sourceBuffer.appended.length, 0);
    assert.equal(manager.chunkQueue.length, 0);
    assert.deepEqual(errors, []);

    // Parameterized MP4 video still routes to the MSE SourceBuffer.
    manager.playVideoChunk(VIDEO_CHUNK, "Video/MP4; codecs=avc1");
    assert.equal(sourceBuffer.appended.length, 1);
});

test("playVideoChunk ignores empty and whitespace-only chunks for both image and MP4 streams", () => {
    const { manager, fake, video, elementsById, errors } = videoOutputWithFakeMediaSource();
    manager.recordingEnabled = true;
    manager.initMediaSource();
    fake.mediaSources[0].open();
    const sourceBuffer = fake.mediaSources[0].sourceBuffer;

    for (const empty of ["", "   ", "\t\r\n"]) {
        manager.playVideoChunk(empty, "image/jpeg");
        manager.playVideoChunk(empty, "image/png");
        manager.playVideoChunk(empty, "video/jpeg");
        manager.playVideoChunk(empty, "video/mp4");
    }

    assert.equal(video.style.display, "block");
    assert.equal(elementsById.avatar_frame_img, undefined);
    assert.equal(sourceBuffer.appended.length, 0);
    assert.equal(manager.chunkQueue.length, 0);
    assert.equal(manager.queuedBytes, 0);
    assert.equal(manager.recordedChunks.length, 0);
    assert.equal(manager.playbackFailed, false);
    assert.deepEqual(errors, []);

    // A later non-empty chunk still renders/appends normally.
    manager.playVideoChunk(VIDEO_CHUNK, "video/mp4");
    assert.equal(sourceBuffer.appended.length, 1);
    assert.equal(manager.recordedChunks.length, 1);
});

test("playVideoChunk catches invalid base64 without throwing or breaking later chunks", () => {
    const { manager, fake, errors } = videoOutputWithFakeMediaSource();
    manager.recordingEnabled = true;
    manager.initMediaSource();
    fake.mediaSources[0].open();
    const sourceBuffer = fake.mediaSources[0].sourceBuffer;
    assert.doesNotThrow(() => manager.playVideoChunk("***not base64***", "video/mp4"));
    assert.doesNotThrow(() => manager.playVideoChunk(undefined, "video/mp4"));
    assert.equal(sourceBuffer.appended.length, 0);
    assert.equal(manager.chunkQueue.length, 0);
    assert.equal(manager.queuedBytes, 0);
    assert.equal(manager.recordedChunks.length, 0);
    assert.equal(manager.playbackFailed, false);
    assert.deepEqual(errors, []);

    manager.playVideoChunk(VIDEO_CHUNK, "video/mp4");
    assert.equal(sourceBuffer.appended.length, 1);
    assert.equal(manager.recordedChunks.length, 1);
});

test("playVideoChunk drops non-string chunks without coercing null or numbers to base64", () => {
    const { manager, fake, video, elementsById, errors } = videoOutputWithFakeMediaSource();
    manager.recordingEnabled = true;
    manager.initMediaSource();
    fake.mediaSources[0].open();
    const sourceBuffer = fake.mediaSources[0].sourceBuffer;

    // atob(null) / atob(1234) / atob(true) coerce to valid 4-char base64 strings if unguarded.
    for (const bad of [null, undefined, 1234, true, {}]) {
        assert.doesNotThrow(() => manager.playVideoChunk(bad, "video/mp4"));
        assert.doesNotThrow(() => manager.playVideoChunk(bad, "image/jpeg"));
    }
    assert.equal(sourceBuffer.appended.length, 0);
    assert.equal(manager.chunkQueue.length, 0);
    assert.equal(manager.queuedBytes, 0);
    assert.equal(manager.recordedChunks.length, 0);
    assert.equal(manager.playbackFailed, false);
    assert.equal(video.style.display, "block");
    assert.equal(elementsById.avatar_frame_img, undefined);
    assert.deepEqual(errors, []);

    const { LiveVideoOutputManager } = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
        window: { atob },
    });
    assert.throws(() => LiveVideoOutputManager.base64ToArrayBuffer(null), /Base64 data must be a string/);
});

test("chunkQueue is capped before sourceopen and reports playback failure once", () => {
    const { manager, fake, errors } = videoOutputWithFakeMediaSource();
    const chunkBytes = Buffer.from(VIDEO_CHUNK, "base64").length;
    manager.recordingEnabled = true;
    manager.maxQueuedBytes = 3 * chunkBytes;
    manager.initMediaSource();
    for (let i = 0; i < 3; i++) manager.playVideoChunk(VIDEO_CHUNK, "video/mp4");
    assert.equal(manager.chunkQueue.length, 3);
    assert.equal(manager.queuedBytes, 3 * chunkBytes);
    assert.deepEqual(errors, []);

    // The next chunk pushes the queue over the cap and fails playback once.
    for (let i = 0; i < 5; i++) manager.playVideoChunk(VIDEO_CHUNK, "video/mp4");
    assert.equal(manager.playbackFailed, true);
    assert.equal(manager.chunkQueue.length, 0);
    assert.equal(manager.queuedBytes, 0);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /can't play the avatar video/);
    // Recording doesn't depend on MSE playback.
    assert.equal(manager.recordedChunks.length, 8);

    // A late sourceopen after failure does not attach a SourceBuffer or revive the failed stream.
    let addSourceBufferCalls = 0;
    const ms = fake.mediaSources[0];
    const origAdd = ms.addSourceBuffer.bind(ms);
    ms.addSourceBuffer = (...args) => {
        addSourceBufferCalls++;
        return origAdd(...args);
    };
    ms.open();
    assert.equal(addSourceBufferCalls, 0);
    assert.equal(manager.sourceBuffer, null);
    assert.equal(manager.initialized, false);
});

test("chunkQueue is capped when SourceBuffer stays busy and resets on next stream", () => {
    const { manager, fake, errors } = videoOutputWithFakeMediaSource();
    const chunkBytes = Buffer.from(VIDEO_CHUNK, "base64").length;
    manager.maxQueuedBytes = 2 * chunkBytes;
    manager.initMediaSource();
    fake.mediaSources[0].open();
    const sb = fake.mediaSources[0].sourceBuffer;
    sb.updating = true;

    manager.playVideoChunk(VIDEO_CHUNK, "video/mp4");
    manager.playVideoChunk(VIDEO_CHUNK, "video/mp4");
    assert.equal(manager.chunkQueue.length, 2);
    assert.equal(manager.queuedBytes, 2 * chunkBytes);
    assert.equal(errors.length, 0);

    // Overflowing while initialized reports the playback-stopped message and drops queued chunks.
    manager.playVideoChunk(VIDEO_CHUNK, "video/mp4");
    assert.equal(manager.playbackFailed, true);
    assert.equal(manager.chunkQueue.length, 0);
    assert.equal(manager.queuedBytes, 0);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /stopped after a playback error/);

    // A new stream resets queuedBytes and plays normally.
    manager.initMediaSource();
    fake.mediaSources[1].open();
    manager.playVideoChunk(VIDEO_CHUNK, "video/mp4");
    assert.equal(fake.mediaSources[1].sourceBuffer.appended.length, 1);
    assert.equal(manager.queuedBytes, 0);
});

test("the video queue cap defaults to 16 MiB and drains queuedBytes as chunks append", () => {
    const { manager, fake } = videoOutputWithFakeMediaSource();
    const chunkBytes = Buffer.from(VIDEO_CHUNK, "base64").length;
    assert.equal(manager.maxQueuedBytes, 16 * 1024 * 1024);
    manager.initMediaSource();
    manager.playVideoChunk(VIDEO_CHUNK, "video/mp4");
    manager.playVideoChunk(VIDEO_CHUNK, "video/mp4");
    assert.equal(manager.queuedBytes, 2 * chunkBytes);

    fake.mediaSources[0].open();
    assert.equal(fake.mediaSources[0].sourceBuffer.appended.length, 1);
    assert.equal(manager.queuedBytes, chunkBytes);
    fake.mediaSources[0].sourceBuffer.finishUpdate();
    assert.equal(fake.mediaSources[0].sourceBuffer.appended.length, 2);
    assert.equal(manager.queuedBytes, 0);
});

test("sourceopen is idempotent and ignores a second firing on the same MediaSource", () => {
    const { manager, fake, errors } = videoOutputWithFakeMediaSource();
    let addSourceBufferCalls = 0;
    manager.initMediaSource();
    const ms = fake.mediaSources[0];
    const origAdd = ms.addSourceBuffer.bind(ms);
    ms.addSourceBuffer = (...args) => {
        addSourceBufferCalls++;
        return origAdd(...args);
    };
    ms.open();
    const firstBuffer = manager.sourceBuffer;
    assert.equal(addSourceBufferCalls, 1);

    // Seeking after ended re-opens the MediaSource and fires sourceopen again.
    ms.open();
    assert.equal(addSourceBufferCalls, 1);
    assert.equal(manager.sourceBuffer, firstBuffer);
    assert.deepEqual(errors, []);

    manager.playVideoChunk(VIDEO_CHUNK, "video/mp4");
    assert.equal(firstBuffer.appended.length, 1);
});

test("sourceopen does not retry addSourceBuffer after unplayableDetail was already recorded", () => {
    const error = Object.assign(new Error("unsupported"), { name: "NotSupportedError" });
    const { manager, fake } = videoOutputWithFakeMediaSource({ addSourceBufferError: error });
    let addSourceBufferCalls = 0;
    manager.initMediaSource();
    const ms = fake.mediaSources[0];
    const origAdd = ms.addSourceBuffer.bind(ms);
    ms.addSourceBuffer = (...args) => {
        addSourceBufferCalls++;
        return origAdd(...args);
    };
    ms.open();
    ms.open();
    assert.equal(addSourceBufferCalls, 1);
});

// A LiveAudioOutputManager on fake AudioContexts. `fake.failNextLoad` makes the
// next addModule() reject (`fake.failAllLoads` every one); like Chrome and
// Firefox, a context whose load failed keeps rejecting. `fake.noWorklet` leaves
// out `audioWorklet`, as on an insecure page. `fake.now` is the script's
// performance.now(), `fake.wallNow` its Date.now().
function audioOutputWithFakeContexts({ holdAddModule = false } = {}) {
    const fake = {
        contexts: [],
        loads: 0,
        pendingLoads: [],
        failNextLoad: false,
        failAllLoads: false,
        syncThrowAddModule: false,
        refuseContexts: false,
        noWorklet: false,
        deadPosts: 0,
        deadNodes: 0,
        errors: [],
        warnings: [],
        now: 0,
        wallNow: 0,
    };
    class FakeAudioContext {
        constructor() {
            if (fake.refuseContexts) throw new Error("NotSupportedError");
            this.state = "suspended";
            this.destination = {};
            let failed = false;
            this.audioWorklet = fake.noWorklet
                ? undefined
                : {
                      addModule: () => {
                          fake.loads++;
                          if (fake.syncThrowAddModule) {
                              throw new Error("sync addModule error");
                          }
                          if (holdAddModule) {
                              return new Promise((resolve, reject) => {
                                  fake.pendingLoads.push({ resolve, reject });
                              });
                          }
                          if (fake.failNextLoad || fake.failAllLoads) {
                              fake.failNextLoad = false;
                              failed = true;
                          }
                          if (failed) return Promise.reject(new Error("503"));
                          return Promise.resolve();
                      },
                  };
            fake.contexts.push(this);
        }
        resume() {
            this.state = "running";
            return Promise.resolve();
        }
        close() {
            this.state = "closed";
            return Promise.resolve();
        }
    }
    class FakeWorkletNode {
        constructor(context) {
            this.context = context;
            if (context.state === "closed") fake.deadNodes++;
            this.posted = [];
            this.disconnected = false;
            this.port = {
                postMessage: (message) => {
                    if (this.context.state === "closed") fake.deadPosts++;
                    this.posted.push(message);
                },
            };
        }
        connect() {}
        disconnect() {
            this.disconnected = true;
        }
    }
    const context = loadScript("live-media-manager.js", ["LiveAudioOutputManager"], {
        window: { AudioContext: FakeAudioContext, atob },
        AudioWorkletNode: FakeWorkletNode,
        performance: { now: () => fake.now },
        Date: { now: () => fake.wallNow },
        console: {
            log() {},
            warn: (message) => fake.warnings.push(message),
            error: (message) => fake.errors.push(message),
        },
    });
    return { manager: new context.LiveAudioOutputManager(), fake };
}

const AUDIO_CHUNK = Buffer.alloc(8).toString("base64");
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("a failed audio worklet load is retried on a new context", async () => {
    const { manager, fake } = audioOutputWithFakeContexts();
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
        fake.failNextLoad = true;
        manager.resume(); // The Connect click.
        await settle();
        assert.equal(fake.contexts[0].state, "closed");

        // Chunks right after the failure wait for the retry delay.
        manager.playAudioChunk(AUDIO_CHUNK);
        await settle();
        assert.equal(fake.contexts.length, 1);

        fake.now = 1000;
        manager.playAudioChunk(AUDIO_CHUNK);
        await settle();
        assert.equal(fake.contexts.length, 2);
        assert.equal(manager.workletNode.context, fake.contexts[1]);
        assert.equal(manager.workletNode.posted.length, 1);
        assert.equal(fake.contexts[1].state, "running");
        assert.deepEqual(unhandled, []);
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
});

test("resume() abandons a pending worklet load so a reconnect neither inherits its backoff nor reports a stale error", async () => {
    const { manager, fake } = audioOutputWithFakeContexts({ holdAddModule: true });
    const reports = [];
    manager.onPlayerError = (message) => reports.push(message);
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
        // Connect #1 starts addModule (still in flight) and queues a chunk.
        manager.resume();
        manager.playAudioChunk(AUDIO_CHUNK);
        assert.equal(fake.loads, 1);
        assert.equal(fake.contexts[0].state, "running");

        // Disconnect + immediate Connect #2 calls resume() while load #1 is still pending.
        manager.clear();
        manager.resume();
        assert.equal(fake.contexts[0].state, "closed");
        assert.equal(fake.loads, 2);
        assert.equal(fake.contexts[1].state, "running");

        // Load #1 rejects: must not put Connect #2 into backoff, log, or report an error.
        fake.pendingLoads[0].reject(new Error("503"));
        await settle();
        assert.deepEqual(reports, []);
        assert.deepEqual(fake.errors, []);
        assert.equal(manager.failed, null);
        assert.equal(manager.retryDelayMs, 0);

        // Connect #2 queues a chunk while load #2 is pending; load #2 succeeds and plays it.
        fake.now = 100;
        manager.playAudioChunk(AUDIO_CHUNK);
        fake.pendingLoads[1].resolve();
        await settle();
        assert.equal(manager.workletNode.context, fake.contexts[1]);
        assert.equal(manager.workletNode.posted.length, 1);
        assert.deepEqual(reports, []);

        // Once loaded, a later resume() reuses the working context/worklet without rebuilding.
        manager.resume();
        assert.equal(fake.loads, 2);
        assert.equal(manager.workletNode.context, fake.contexts[1]);

        // Also test a superseded load that resolves late (not rejects): must not overwrite the newer one.
        manager.workletNode.onprocessorerror(new Event("processorerror"));
        manager.resume(); // Load #3 (pending).
        assert.equal(fake.loads, 3);
        manager.resume(); // Load #4 (supersedes #3).
        assert.equal(fake.contexts[2].state, "closed");
        assert.equal(fake.loads, 4);
        fake.pendingLoads[2].resolve();
        await settle();
        assert.equal(manager.workletNode, null);
        assert.equal(manager.audioContext, fake.contexts[3]);
        fake.pendingLoads[3].resolve();
        await settle();
        assert.equal(manager.workletNode.context, fake.contexts[3]);
        manager.playAudioChunk(AUDIO_CHUNK);
        await settle();
        assert.equal(manager.workletNode.posted.length, 1);
        assert.deepEqual(unhandled, []);
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
});

test("a page without AudioWorklet rejects instead of throwing, and closes the context", async () => {
    const { manager, fake } = audioOutputWithFakeContexts();
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
        // Plain http from another machine: browsers leave out audioWorklet.
        fake.noWorklet = true;
        manager.resume(); // The Connect click; a throw here stopped Connect.
        manager.playAudioChunk(AUDIO_CHUNK);
        await settle();
        assert.equal(fake.contexts[0].state, "closed");
        assert.equal(manager.ready, null);
        assert.ok(fake.errors.includes("Could not load the audio player:"));
        await assert.rejects(manager.initializeAudioContext(), /AudioWorklet is unavailable/);
        assert.equal(fake.contexts.length, 1); // Backing off, not a context per chunk.
        assert.deepEqual(unhandled, []);
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
});

test("a refused AudioContext rejects instead of throwing, and is retried later", async () => {
    const { manager, fake } = audioOutputWithFakeContexts();
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
        fake.refuseContexts = true;
        manager.resume(); // The Connect click; a throw here left Connect stuck.
        manager.playAudioChunk(AUDIO_CHUNK);
        await assert.rejects(manager.initializeAudioContext(), /NotSupportedError/);
        manager.clear();
        await settle();
        assert.equal(manager.ready, null);
        assert.equal(manager.audioContext, null);
        assert.ok(fake.errors.includes("Could not create the audio player:"));

        fake.refuseContexts = false;
        manager.playAudioChunk(AUDIO_CHUNK); // Within the retry delay: dropped.
        await settle();
        assert.equal(fake.contexts.length, 0);
        assert.equal(fake.errors.filter((e) => e === "Could not create the audio player:").length, 1);

        fake.now = 1000;
        manager.playAudioChunk(AUDIO_CHUNK);
        await settle();
        assert.equal(fake.contexts.length, 1);
        assert.equal(manager.workletNode.posted.length, 1);
        assert.deepEqual(unhandled, []);
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
});

test("a worklet that keeps failing is retried with a growing delay, and at once on Connect", async () => {
    const { manager, fake } = audioOutputWithFakeContexts();
    fake.failAllLoads = true;
    manager.resume(); // The Connect click.
    await settle();
    for (let i = 0; i < 20; i++) manager.playAudioChunk(AUDIO_CHUNK);
    await settle();
    // Before, each chunk built a context, refetched the worklet and logged twice.
    assert.equal(fake.contexts.length, 1);
    assert.equal(fake.loads, 1);
    assert.deepEqual(fake.errors, ["Could not load the audio player:"]);

    const loadsAt = async (now) => {
        fake.now = now;
        manager.playAudioChunk(AUDIO_CHUNK);
        await settle();
        return fake.loads;
    };
    assert.equal(await loadsAt(999), 1);
    assert.equal(await loadsAt(1000), 2); // Then wait 2 s.
    assert.equal(await loadsAt(2999), 2);
    assert.equal(await loadsAt(3000), 3); // 4 s.
    assert.equal(await loadsAt(7000), 4); // 8 s.
    assert.equal(await loadsAt(15000), 5); // 16 s.
    assert.equal(await loadsAt(31000), 6); // 30 s from here on.
    assert.equal(await loadsAt(60999), 6);
    assert.equal(await loadsAt(61000), 7);
    assert.ok(fake.contexts.slice(0, -1).every((context) => context.state === "closed"));

    manager.resume(); // A new Connect doesn't wait.
    await settle();
    assert.equal(fake.loads, 8);

    fake.failAllLoads = false;
    fake.now += 1000;
    manager.playAudioChunk(AUDIO_CHUNK);
    await settle();
    assert.equal(fake.loads, 9);
    assert.equal(manager.workletNode.posted.length, 1);
    assert.equal(manager.workletNode.context.state, "running");
    // A later failure (after a success) starts again at 1 s.
    assert.equal(manager.retryDelayMs, 0);
});

test("a player that can't start is reported once per Connect, when a chunk is dropped", async () => {
    const { manager, fake } = audioOutputWithFakeContexts();
    const reports = [];
    manager.onPlayerError = (message) => reports.push(message);
    fake.failAllLoads = true;
    manager.resume(); // The Connect click. WebRTC sessions stop here: no chunk, no report.
    await settle();
    assert.deepEqual(reports, []);

    manager.playAudioChunk(AUDIO_CHUNK); // Within the retry delay: dropped.
    manager.playAudioChunk(AUDIO_CHUNK);
    fake.now = 1000;
    manager.playAudioChunk(AUDIO_CHUNK); // A new attempt that fails too.
    await settle();
    assert.equal(fake.loads, 2);
    assert.equal(reports.length, 1);
    assert.match(reports[0], /couldn't start, so the model's speech isn't playing/);

    // A refused context is reported the same way.
    fake.refuseContexts = true;
    manager.resume(); // The next Connect.
    manager.playAudioChunk(AUDIO_CHUNK);
    await settle();
    assert.equal(reports.length, 2);

    // A crash after a failed start in the same Connect isn't reported again.
    fake.refuseContexts = false;
    fake.failAllLoads = false;
    fake.now = 2000;
    manager.playAudioChunk(AUDIO_CHUNK);
    await settle();
    manager.workletNode.onprocessorerror(new Event("processorerror"));
    assert.equal(reports.length, 2);
});

test("a wall clock stepped back doesn't extend the playback retry delay", async () => {
    const { manager, fake } = audioOutputWithFakeContexts();
    manager.resume(); // The Connect click.
    await settle();
    manager.workletNode.onprocessorerror(new Event("processorerror"));
    fake.wallNow = -3600000; // E.g. NTP sets the system clock back an hour.
    fake.now = 1000;
    manager.playAudioChunk(AUDIO_CHUNK);
    await settle();
    assert.equal(fake.contexts.length, 2);
    assert.equal(manager.workletNode.posted.length, 1);
});

test("audio chunks share one context and worklet", async () => {
    const { manager, fake } = audioOutputWithFakeContexts();
    manager.playAudioChunk(AUDIO_CHUNK);
    manager.playAudioChunk(AUDIO_CHUNK);
    await settle();
    manager.clear();
    await settle();
    assert.equal(fake.contexts.length, 1);
    assert.equal(manager.workletNode.posted.length, 3);
    assert.equal(manager.workletNode.posted[2], "clear");
});

test("a playback worklet that throws is rebuilt after a growing delay and reported once per Connect", async () => {
    const { manager, fake } = audioOutputWithFakeContexts();
    const reports = [];
    manager.onPlayerError = (message) => reports.push(message);
    const crash = (node) => node.onprocessorerror(new Event("processorerror"));
    manager.resume(); // The Connect click.
    await settle();
    const first = manager.workletNode;
    crash(first);
    assert.equal(fake.contexts[0].state, "closed");
    assert.equal(manager.workletNode, null);
    assert.equal(reports.length, 1);
    assert.match(reports[0], /audio player stopped/);
    assert.ok(fake.errors.includes("The audio player stopped:"));

    manager.playAudioChunk(AUDIO_CHUNK); // Within 1 s: dropped.
    await settle();
    assert.equal(fake.contexts.length, 1);
    fake.now = 1000;
    manager.playAudioChunk(AUDIO_CHUNK);
    await settle();
    assert.equal(fake.contexts.length, 2);
    assert.equal(manager.workletNode.posted.length, 1);

    // A late event from the old node doesn't drop the new player.
    crash(first);
    assert.equal(manager.workletNode.context, fake.contexts[1]);

    // A worklet that throws on every chunk isn't rebuilt per chunk.
    crash(manager.workletNode);
    fake.now = 2999;
    manager.playAudioChunk(AUDIO_CHUNK);
    await settle();
    assert.equal(fake.contexts.length, 2);
    fake.now = 3000;
    manager.playAudioChunk(AUDIO_CHUNK);
    await settle();
    assert.equal(fake.contexts.length, 3);
    assert.equal(reports.length, 1);

    // The next Connect rebuilds at once and reports again.
    crash(manager.workletNode);
    manager.resume();
    await settle();
    assert.equal(fake.contexts.length, 4);
    crash(manager.workletNode);
    assert.equal(reports.length, 2);
    assert.equal(manager.crashDelayMs, 1000);
});

test("a playback worklet crash long after the last start waits 1 s again", async () => {
    const { manager, fake } = audioOutputWithFakeContexts();
    const crash = () => manager.workletNode.onprocessorerror(new Event("processorerror"));
    // Whether a chunk at `now` builds a new player.
    const rebuildsAt = async (now) => {
        const contexts = fake.contexts.length;
        fake.now = now;
        manager.playAudioChunk(AUDIO_CHUNK);
        await settle();
        return fake.contexts.length > contexts;
    };
    manager.resume(); // The Connect click, at 0.
    await settle();
    crash(); // Waits 1 s, then 2 s, then 4 s while it keeps crashing at once.
    assert.ok(await rebuildsAt(1000));
    crash();
    assert.ok(await rebuildsAt(3000));
    crash();
    assert.ok(await rebuildsAt(7000));

    // Just under a minute of playing is still the same problem: 8 s.
    fake.now = 7000 + 59999;
    crash();
    assert.equal(await rebuildsAt(66999 + 7999), false);
    assert.ok(await rebuildsAt(66999 + 8000));

    // A minute of playing: 1 s, not 16 s (before, the delay only reset at
    // the next Connect, so a long session's rare crashes reached 30 s each).
    fake.now = 74999 + 60000;
    crash();
    assert.equal(manager.crashDelayMs, 1000);
    assert.equal(await rebuildsAt(134999 + 999), false);
    assert.ok(await rebuildsAt(134999 + 1000));
});

test("close() tears down the playback context, suppresses late crashes, and abandons in-flight worklet loads", async () => {
    const { manager, fake } = audioOutputWithFakeContexts({ holdAddModule: true });
    const reports = [];
    manager.onPlayerError = (message) => reports.push(message);
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
        // Connect #1: worklet finishes loading and plays a chunk.
        manager.resume();
        manager.playAudioChunk(AUDIO_CHUNK);
        fake.pendingLoads[0].resolve();
        await settle();
        const firstCtx = fake.contexts[0];
        const firstNode = manager.workletNode;
        const firstCrashHandler = firstNode.onprocessorerror;
        assert.equal(firstCtx.state, "running");
        assert.equal(firstNode.posted.length, 1);

        // Disconnect closes the context, disconnects the node, clears pending audio, and nulls references.
        manager.close();
        assert.equal(firstCtx.state, "closed");
        assert.equal(firstNode.disconnected, true);
        assert.equal(firstNode.onprocessorerror, null);
        assert.equal(firstNode.posted.at(-1), "clear");
        assert.equal(manager.audioContext, null);
        assert.equal(manager.workletNode, null);
        assert.equal(manager.ready, null);
        // Calling close() again is a safe no-op.
        manager.close();

        // A late processorerror from the old node after close() does not report or set backoff.
        firstCrashHandler(new Event("processorerror"));
        assert.deepEqual(reports, []);
        assert.equal(manager.failed, null);
        assert.equal(manager.crashDelayMs, 0);

        // Connect #2 starts an addModule(), queues a chunk, and Disconnect runs while it is in flight.
        manager.resume();
        manager.playAudioChunk(AUDIO_CHUNK);
        assert.equal(fake.loads, 2);
        const secondCtx = fake.contexts[1];
        manager.close();
        assert.equal(secondCtx.state, "closed");
        assert.equal(manager.audioContext, null);
        assert.equal(manager.ready, null);

        // Whether that superseded load rejects or resolves, it must not report, log, or install a node.
        fake.pendingLoads[1].reject(new Error("503"));
        await settle();
        assert.deepEqual(reports, []);
        assert.deepEqual(fake.errors, []);
        assert.equal(manager.failed, null);
        assert.equal(manager.workletNode, null);

        // Same for an in-flight load that resolves after close(): still torn down cleanly.
        manager.resume();
        manager.playAudioChunk(AUDIO_CHUNK);
        assert.equal(fake.loads, 3);
        const thirdCtx = fake.contexts[2];
        manager.close();
        fake.pendingLoads[2].resolve();
        await settle();
        assert.equal(thirdCtx.state, "closed");
        assert.equal(manager.workletNode, null);
        assert.equal(manager.audioContext, null);

        // Connect #3 starts cleanly on a brand-new context and plays audio.
        manager.resume();
        manager.playAudioChunk(AUDIO_CHUNK);
        fake.pendingLoads[3].resolve();
        await settle();
        assert.equal(fake.contexts.length, 4);
        assert.equal(fake.contexts[3].state, "running");
        assert.equal(manager.workletNode.context, fake.contexts[3]);
        assert.equal(manager.workletNode.posted.length, 1);
        assert.deepEqual(reports, []);
        assert.deepEqual(unhandled, []);
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
});

test("close() still closes the playback context if node disconnect() throws", async () => {
    const { manager, fake } = audioOutputWithFakeContexts();
    manager.resume();
    await settle();
    manager.workletNode.disconnect = () => {
        throw new Error("InvalidStateError");
    };
    manager.close();
    assert.equal(fake.contexts[0].state, "closed");
    assert.equal(manager.audioContext, null);
    assert.equal(manager.workletNode, null);
    assert.ok(fake.errors.includes("Error disconnecting audio output node:"));
});

test("resume() handles audioContext.close() returning undefined or throwing synchronously", async () => {
    const { manager, fake } = audioOutputWithFakeContexts({ holdAddModule: true });
    manager.resume();
    assert.equal(fake.contexts.length, 1);
    let closedFirst = 0;
    fake.contexts[0].close = () => {
        closedFirst++;
        return undefined;
    };
    assert.doesNotThrow(() => manager.resume());
    assert.equal(closedFirst, 1);
    assert.equal(fake.contexts.length, 2);

    fake.contexts[1].close = () => {
        throw new Error("InvalidStateError");
    };
    assert.doesNotThrow(() => manager.resume());
    assert.equal(fake.contexts.length, 3);
    assert.ok(fake.errors.includes("Error closing audio output context:"));
    fake.pendingLoads[2].resolve();
    await settle();
    assert.equal(manager.workletNode.context, fake.contexts[2]);
});

test("resume() rebuilds the playback context when audioContext was closed externally", async () => {
    const { manager, fake } = audioOutputWithFakeContexts();
    manager.resume();
    await settle();
    const firstNode = manager.workletNode;
    assert.ok(firstNode);
    assert.equal(fake.contexts.length, 1);

    // Externally close the AudioContext without calling manager.close().
    fake.contexts[0].state = "closed";
    manager.resume();
    await settle();
    assert.equal(firstNode.disconnected, true);
    assert.equal(firstNode.onprocessorerror, null);
    assert.equal(fake.contexts.length, 2);
    assert.equal(manager.audioContext, fake.contexts[1]);
    assert.equal(manager.audioContext.state, "running");
    assert.equal(manager.workletNode.context, fake.contexts[1]);

    manager.playAudioChunk(AUDIO_CHUNK);
    await settle();
    assert.equal(firstNode.posted.length, 0);
    assert.equal(manager.workletNode.posted.length, 1);
});

test("initializeAudioContext and playAudioChunk rebuild when audioContext was closed externally", async () => {
    const { manager, fake } = audioOutputWithFakeContexts();
    manager.playAudioChunk(AUDIO_CHUNK);
    await settle();
    const firstNode = manager.workletNode;
    assert.ok(firstNode);
    assert.equal(fake.contexts.length, 1);
    assert.equal(firstNode.posted.length, 1);

    // Externally close the AudioContext mid-session without calling manager.close() or resume().
    fake.contexts[0].state = "closed";
    manager.playAudioChunk(AUDIO_CHUNK);
    await settle();
    assert.equal(firstNode.disconnected, true);
    assert.equal(firstNode.onprocessorerror, null);
    assert.equal(fake.contexts.length, 2);
    assert.equal(manager.audioContext, fake.contexts[1]);
    assert.equal(manager.audioContext.state, "running");
    assert.equal(manager.workletNode.context, fake.contexts[1]);
    assert.equal(firstNode.posted.length, 1);
    assert.equal(manager.workletNode.posted.length, 1);

    // Also rebuilds if the context closed externally while addModule() was still pending.
    const { manager: pending, fake: pendingFake } = audioOutputWithFakeContexts({ holdAddModule: true });
    pending.initializeAudioContext().catch(() => {});
    assert.equal(pendingFake.contexts.length, 1);
    pendingFake.contexts[0].state = "closed";
    const rebuilt = pending.initializeAudioContext();
    assert.equal(pendingFake.contexts.length, 2);
    pendingFake.pendingLoads[0].resolve();
    pendingFake.pendingLoads[1].resolve();
    const node = await rebuilt;
    assert.equal(node.context, pendingFake.contexts[1]);
    assert.equal(pending.workletNode, node);
});

test("initializeAudioContext closes context and backs off when addModule() throws synchronously", async () => {
    const { manager, fake } = audioOutputWithFakeContexts();
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    const reports = [];
    manager.onPlayerError = (message) => reports.push(message);
    process.on("unhandledRejection", onUnhandled);
    try {
        fake.syncThrowAddModule = true;
        const first = manager.initializeAudioContext();
        assert.equal(fake.contexts.length, 1);
        assert.equal(fake.contexts[0].state, "closed");
        assert.equal(manager.audioContext, null);
        assert.equal(manager.ready, null);
        await assert.rejects(first, /sync addModule error/);

        // Within backoff: playAudioChunk() reuses the rejection without building a new context.
        assert.doesNotThrow(() => manager.playAudioChunk(AUDIO_CHUNK));
        await settle();
        assert.equal(fake.contexts.length, 1);
        assert.equal(reports.length, 1);
        assert.equal(fake.errors.filter((e) => e === "Could not load the audio player:").length, 1);

        // Once the backoff elapses (or after resume()), recovery creates a working context.
        fake.syncThrowAddModule = false;
        fake.now = 1000;
        manager.playAudioChunk(AUDIO_CHUNK);
        await settle();
        assert.equal(fake.contexts.length, 2);
        assert.equal(manager.workletNode.context, fake.contexts[1]);
        assert.equal(manager.workletNode.posted.length, 1);
        assert.deepEqual(unhandled, []);
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
});

test("LiveAudioOutputManager skips posting when audioContext closes externally before clear or mid-load", async () => {
    // 1. clear() on an already externally closed context does not post to the dead port.
    const { manager: m1, fake: f1 } = audioOutputWithFakeContexts();
    m1.resume();
    await settle();
    assert.ok(m1.workletNode);
    f1.contexts[0].state = "closed";
    m1.clear();
    await settle();
    assert.equal(f1.deadPosts, 0);
    assert.equal(m1.workletNode.posted.length, 0);

    // 2. Context closed synchronously after clear() / playAudioChunk() queued microtasks.
    const { manager: m2, fake: f2 } = audioOutputWithFakeContexts();
    m2.resume();
    await settle();
    m2.playAudioChunk(AUDIO_CHUNK);
    m2.clear();
    f2.contexts[0].state = "closed";
    await settle();
    assert.equal(f2.deadPosts, 0);
    assert.equal(m2.workletNode.posted.length, 0);

    // 3. Context closed externally while addModule() is in flight: no node created,
    //    no dead post, no spurious error or backoff, and next chunk rebuilds cleanly.
    const { manager: m3, fake: f3 } = audioOutputWithFakeContexts({ holdAddModule: true });
    const reports = [];
    m3.onPlayerError = (message) => reports.push(message);
    m3.playAudioChunk(AUDIO_CHUNK);
    m3.clear();
    assert.equal(f3.contexts.length, 1);
    f3.contexts[0].state = "closed";
    f3.pendingLoads[0].resolve();
    await settle();
    assert.equal(f3.deadNodes, 0);
    assert.equal(f3.deadPosts, 0);
    assert.equal(m3.audioContext, null);
    assert.equal(m3.ready, null);
    assert.equal(m3.workletNode, null);
    assert.equal(m3.failed, null);
    assert.deepEqual(reports, []);
    assert.deepEqual(f3.errors, []);

    m3.playAudioChunk(AUDIO_CHUNK);
    assert.equal(f3.contexts.length, 2);
    f3.pendingLoads[1].resolve();
    await settle();
    assert.equal(f3.deadNodes, 0);
    assert.equal(f3.deadPosts, 0);
    assert.equal(m3.workletNode.context, f3.contexts[1]);
    assert.equal(m3.workletNode.posted.length, 1);
});

test("resumeContext() handles audioContext.resume() returning undefined or throwing synchronously", async () => {
    const { manager: m1, fake: f1 } = audioOutputWithFakeContexts();
    m1.initializeAudioContext();
    await settle();
    f1.contexts[0].state = "suspended";
    f1.contexts[0].resume = () => undefined;
    assert.doesNotThrow(() => m1.resume());
    assert.doesNotThrow(() => m1.playAudioChunk(AUDIO_CHUNK));
    await settle();

    const { manager: m2, fake: f2 } = audioOutputWithFakeContexts();
    m2.initializeAudioContext();
    await settle();
    f2.contexts[0].state = "suspended";
    f2.contexts[0].resume = () => {
        throw new Error("sync resume error");
    };
    assert.doesNotThrow(() => m2.resume());
    assert.ok(f2.warnings.includes("Could not resume audio playback:"));
});

test("playAudioChunk drops non-string chunks without coercing numbers or null to PCM", () => {
    const { manager, fake } = audioOutputWithFakeContexts();
    for (const bad of [null, undefined, 12345678, true, {}]) {
        assert.doesNotThrow(() => manager.playAudioChunk(bad));
    }
    assert.equal(fake.contexts.length, 0);
    assert.deepEqual(fake.errors, []);

    const { LiveAudioOutputManager } = loadScript("live-media-manager.js", ["LiveAudioOutputManager"], {
        window: { atob },
    });
    assert.throws(() => LiveAudioOutputManager.base64ToArrayBuffer(null), /Base64 data must be a string/);
});

test("playAudioChunk ignores empty, whitespace-only, and 0-byte chunks without starting audio", async () => {
    const { manager, fake } = audioOutputWithFakeContexts();
    for (const empty of ["", "   ", "\t\r\n ", "\u00a0"]) {
        assert.doesNotThrow(() => manager.playAudioChunk(empty));
    }
    await settle();
    assert.equal(fake.contexts.length, 0);
    assert.equal(fake.loads, 0);
    assert.deepEqual(fake.errors, []);
    assert.deepEqual(fake.warnings, []);

    // Padded valid base64 trims and plays, and subsequent empty chunks do not post to the worklet.
    manager.playAudioChunk(`  ${AUDIO_CHUNK}\n`);
    await settle();
    assert.equal(fake.contexts.length, 1);
    assert.equal(manager.workletNode.posted.length, 1);
    assert.equal(manager.workletNode.posted[0].length, 4);

    manager.playAudioChunk("");
    manager.playAudioChunk("   \t\n");
    await settle();
    assert.equal(manager.workletNode.posted.length, 1);
    assert.deepEqual(fake.errors, []);

    // A non-empty string that decodes to 0 bytes (e.g. via a lenient atob) is also dropped before context init.
    const contexts = [];
    const { LiveAudioOutputManager } = loadScript("live-media-manager.js", ["LiveAudioOutputManager"], {
        window: {
            AudioContext: class {
                constructor() {
                    contexts.push(this);
                }
            },
            atob: () => "",
        },
    });
    const zeroByteManager = new LiveAudioOutputManager();
    zeroByteManager.playAudioChunk("====");
    await settle();
    assert.equal(contexts.length, 0);
});

test("a mic level meter the browser refuses throws and leaves nothing running", () => {
    const contexts = [];
    let refuseContext = false;
    class FakeAudioContext {
        constructor() {
            if (refuseContext) throw new Error("no audio device");
            this.state = "running";
            this.closed = 0;
            contexts.push(this);
        }
        createAnalyser() {
            return { fftSize: 0 };
        }
        createMediaStreamSource() {
            throw new Error("stream has no audio track");
        }
        close() {
            this.closed++;
            return Promise.resolve();
        }
    }
    const frames = [];
    const { MicLevelMeter } = loadScript("live-media-manager.js", ["MicLevelMeter"], {
        window: { AudioContext: FakeAudioContext },
        requestAnimationFrame: (callback) => frames.push(callback),
        cancelAnimationFrame() {},
    });
    const levels = [];
    const meter = new MicLevelMeter((level) => levels.push(level));

    assert.throws(() => meter.start({}), /stream has no audio track/);
    assert.equal(contexts.length, 1);
    assert.equal(contexts[0].closed, 1);
    assert.equal(meter.context, null);
    assert.equal(frames.length, 0);
    assert.deepEqual(levels, [0, 0]);

    refuseContext = true;
    assert.throws(() => meter.start({}), /no audio device/);
    assert.equal(meter.context, null);
    meter.stop(); // Turning the mic off afterwards is still fine.
});

test("MicLevelMeter.stop() called re-entrantly from onLevel does not recurse or leak animation frames", () => {
    let nextId = 1;
    let queued = [];
    const contexts = [];
    class FakeAudioContext {
        constructor() {
            this.state = "running";
            this.closed = 0;
            contexts.push(this);
        }
        createAnalyser() {
            return {
                fftSize: 512,
                getFloatTimeDomainData(arr) {
                    arr.fill(0.1);
                },
            };
        }
        createMediaStreamSource() {
            return { connect() {} };
        }
        close() {
            this.closed++;
            this.state = "closed";
            return undefined;
        }
    }
    const { MicLevelMeter } = loadScript("live-media-manager.js", ["MicLevelMeter"], {
        window: { AudioContext: FakeAudioContext },
        requestAnimationFrame: (fn) => {
            const id = nextId++;
            queued.push({ id, fn });
            return id;
        },
        cancelAnimationFrame: (id) => {
            queued = queued.filter((entry) => entry.id !== id);
        },
    });

    // Direct re-entrant stop() from onLevel(0) terminates cleanly.
    const seen = [];
    const directMeter = new MicLevelMeter((level) => {
        seen.push(level);
        directMeter.stop();
    });
    assert.doesNotThrow(() => directMeter.stop());
    assert.deepEqual(seen, [0]);

    // stop() invoked from onLevel(level) inside tick() does not reschedule rAF.
    let stopOnSound = false;
    const levels = [];
    const meter = new MicLevelMeter((level) => {
        levels.push(level);
        if (stopOnSound && level > 0) meter.stop();
    });
    meter.start({});
    assert.equal(queued.length, 1);
    assert.equal(levels.length, 2); // stop() -> 0, initial tick() -> >0

    stopOnSound = true;
    const firstFrame = queued.shift();
    firstFrame.fn();
    assert.equal(meter.context, null);
    assert.equal(meter.frame, null);
    assert.equal(contexts[0].closed, 1);
    assert.equal(queued.length, 0);
    assert.equal(levels.at(-1), 0);

    // Restarting with a new stream from inside onLevel keeps only the new rAF loop.
    stopOnSound = false;
    let restarted = false;
    const restartMeter = new MicLevelMeter((level) => {
        if (!restarted && level > 0) {
            restarted = true;
            restartMeter.start({});
        }
    });
    restartMeter.start({});
    assert.equal(queued.length, 1);
    assert.equal(contexts.length, 3);
    assert.equal(contexts[1].closed, 1);
    assert.equal(contexts[2].closed, 0);
    assert.equal(restartMeter.frame, queued[0].id);
    restartMeter.stop();
    assert.equal(queued.length, 0);
});

test("MicLevelMeter.start() closes its AudioContext if onLevel throws on the initial tick", () => {
    const contexts = [];
    let queued = [];
    let nextId = 1;
    class FakeAudioContext {
        constructor() {
            this.state = "running";
            this.closed = 0;
            contexts.push(this);
        }
        createAnalyser() {
            return {
                fftSize: 512,
                getFloatTimeDomainData(arr) {
                    arr.fill(0.5);
                },
            };
        }
        createMediaStreamSource() {
            return { connect() {} };
        }
        close() {
            this.closed++;
            this.state = "closed";
            return Promise.resolve();
        }
    }
    const { MicLevelMeter } = loadScript("live-media-manager.js", ["MicLevelMeter"], {
        window: { AudioContext: FakeAudioContext },
        requestAnimationFrame: (fn) => {
            const id = nextId++;
            queued.push({ id, fn });
            return id;
        },
        cancelAnimationFrame: (id) => {
            queued = queued.filter((entry) => entry.id !== id);
        },
    });

    const levels = [];
    const meter = new MicLevelMeter((level) => {
        levels.push(level);
        if (level > 0) throw new Error("boom in onLevel");
    });
    assert.throws(() => meter.start({}), /boom in onLevel/);
    assert.equal(contexts.length, 1);
    assert.equal(contexts[0].closed, 1);
    assert.equal(contexts[0].state, "closed");
    assert.equal(meter.context, null);
    assert.equal(meter.frame, null);
    assert.equal(queued.length, 0);
    assert.equal(levels.at(-1), 0);

    // Even if rollback's onLevel(0) also throws, context is closed and the original error propagates.
    let calls = 0;
    const meter2 = new MicLevelMeter(() => {
        calls++;
        if (calls === 2) throw new Error("initial tick boom");
        if (calls === 3) throw new Error("rollback zero boom");
    });
    assert.throws(() => meter2.start({}), /initial tick boom/);
    assert.equal(contexts.length, 2);
    assert.equal(contexts[1].closed, 1);
    assert.equal(meter2.context, null);
    assert.equal(meter2.stopping, false);
});

test("MicLevelMeter.start() does not leak an AudioContext when onLevel(0) re-entrantly calls start()", () => {
    const contexts = [];
    let queued = [];
    let nextId = 1;
    class FakeAudioContext {
        constructor() {
            this.state = "running";
            this.closed = 0;
            contexts.push(this);
        }
        createAnalyser() {
            return {
                fftSize: 512,
                getFloatTimeDomainData(arr) {
                    arr.fill(0.2);
                },
            };
        }
        createMediaStreamSource(stream) {
            this.stream = stream;
            return { connect() {} };
        }
        close() {
            this.closed++;
            this.state = "closed";
            return Promise.resolve();
        }
    }
    const { MicLevelMeter } = loadScript("live-media-manager.js", ["MicLevelMeter"], {
        window: { AudioContext: FakeAudioContext },
        requestAnimationFrame: (fn) => {
            const id = nextId++;
            queued.push({ id, fn });
            return id;
        },
        cancelAnimationFrame: (id) => {
            queued = queued.filter((entry) => entry.id !== id);
        },
    });

    // Re-entrant start(streamB) inside start(streamA)'s initial stop() -> onLevel(0) wins without leaking.
    const streamA = { id: "A" };
    const streamB = { id: "B" };
    let reentered = false;
    const meter = new MicLevelMeter((level) => {
        if (!reentered && level === 0) {
            reentered = true;
            meter.start(streamB);
        }
    });
    meter.start(streamA);
    assert.equal(contexts.length, 1);
    assert.equal(contexts[0].stream, streamB);
    assert.equal(meter.context, contexts[0]);
    assert.equal(queued.length, 1);
    meter.stop();
    assert.equal(contexts[0].closed, 1);
    assert.equal(meter.context, null);
    assert.equal(queued.length, 0);

    // Re-entrant start(null) inside onLevel(0) cancels the outer start(streamA).
    let cancelled = false;
    const cancelMeter = new MicLevelMeter((level) => {
        if (!cancelled && level === 0) {
            cancelled = true;
            cancelMeter.start(null);
        }
    });
    cancelMeter.start(streamA);
    assert.equal(contexts.length, 1);
    assert.equal(cancelMeter.context, null);
    assert.equal(queued.length, 0);

    // Re-entrant start(streamB) inside initial tick's onLevel followed by a throw preserves streamB.
    let switched = false;
    const throwMeter = new MicLevelMeter((level) => {
        if (!switched && level > 0) {
            switched = true;
            throwMeter.start(streamB);
            throw new Error("after switch");
        }
    });
    assert.throws(() => throwMeter.start(streamA), /after switch/);
    assert.equal(contexts.length, 3);
    assert.equal(contexts[1].stream, streamA);
    assert.equal(contexts[1].closed, 1);
    assert.equal(contexts[2].stream, streamB);
    assert.equal(contexts[2].closed, 0);
    assert.equal(throwMeter.context, contexts[2]);
    throwMeter.stop();
    assert.equal(contexts[2].closed, 1);
    assert.equal(queued.length, 0);
});

test("MicLevelMeter guards sync resume() throws, externally closed AudioContext, and missing onLevel", async () => {
    const contexts = [];
    let queued = [];
    let nextId = 1;
    let resumeBehavior = "throw";
    let readCalls = 0;
    class FakeAudioContext {
        constructor() {
            this.state = "suspended";
            this.closed = 0;
            this.resumed = 0;
            contexts.push(this);
        }
        resume() {
            this.resumed++;
            if (resumeBehavior === "throw") throw new Error("resume blocked");
            if (resumeBehavior === "non-promise") return 42;
            if (resumeBehavior === "reject") return Promise.reject(new Error("resume rejected"));
            this.state = "running";
            return Promise.resolve();
        }
        createAnalyser() {
            return {
                fftSize: 512,
                getFloatTimeDomainData(arr) {
                    readCalls++;
                    arr.fill(0.25);
                },
            };
        }
        createMediaStreamSource() {
            return { connect() {} };
        }
        close() {
            this.closed++;
            this.state = "closed";
            return Promise.resolve();
        }
    }
    const { MicLevelMeter } = loadScript("live-media-manager.js", ["MicLevelMeter"], {
        window: { AudioContext: FakeAudioContext },
        requestAnimationFrame: (fn) => {
            const id = nextId++;
            queued.push({ id, fn });
            return id;
        },
        cancelAnimationFrame: (id) => {
            queued = queued.filter((entry) => entry.id !== id);
        },
    });

    // 1. Sync throw, non-Promise return, and async rejection from context.resume() do not abort start().
    for (const mode of ["throw", "non-promise", "reject"]) {
        resumeBehavior = mode;
        const levels = [];
        const meter = new MicLevelMeter((level) => levels.push(level));
        assert.doesNotThrow(() => meter.start({}));
        assert.equal(contexts.at(-1).resumed, 1);
        assert.equal(contexts.at(-1).closed, 0);
        assert.equal(meter.context, contexts.at(-1));
        assert.equal(queued.length, 1);
        assert.ok(levels.at(-1) > 0);
        meter.stop();
        assert.equal(contexts.at(-1).closed, 1);
        assert.equal(queued.length, 0);
    }
    await settle();

    // 2. Externally closed AudioContext stops the rAF loop instead of polling forever.
    resumeBehavior = "ok";
    readCalls = 0;
    const closedLevels = [];
    const closedMeter = new MicLevelMeter((level) => closedLevels.push(level));
    closedMeter.start({});
    assert.equal(readCalls, 1);
    assert.equal(queued.length, 1);
    const activeCtx = closedMeter.context;
    activeCtx.state = "closed";
    queued.shift().fn();
    assert.equal(readCalls, 1);
    assert.equal(closedMeter.context, null);
    assert.equal(closedMeter.frame, null);
    assert.equal(activeCtx.closed, 0);
    assert.equal(queued.length, 0);
    assert.equal(closedLevels.at(-1), 0);

    // Externally closing the AudioContext inside onLevel also stops the rAF loop immediately.
    const selfCloseLevels = [];
    const selfCloseMeter = new MicLevelMeter((level) => {
        selfCloseLevels.push(level);
        if (level > 0 && selfCloseMeter.context) {
            selfCloseMeter.context.state = "closed";
        }
    });
    selfCloseMeter.start({});
    assert.equal(selfCloseMeter.context, null);
    assert.equal(selfCloseMeter.frame, null);
    assert.equal(queued.length, 0);
    assert.equal(selfCloseLevels.at(-1), 0);

    // 3. Omitted, non-function, or cleared onLevel does not throw in start(), tick(), or stop().
    for (const badCallback of [undefined, null, "not-a-fn", 123]) {
        const noCbMeter = new MicLevelMeter(badCallback);
        assert.equal(typeof noCbMeter.onLevel, "function");
        assert.doesNotThrow(() => noCbMeter.start({}));
        assert.equal(queued.length, 1);
        assert.doesNotThrow(() => queued.shift().fn());
        assert.equal(queued.length, 1);
        noCbMeter.onLevel = null;
        assert.doesNotThrow(() => queued.shift().fn());
        assert.doesNotThrow(() => noCbMeter.stop());
        assert.equal(noCbMeter.context, null);
        assert.equal(queued.length, 0);
    }
});

test("recordChunk sends the buffered samples as base64 16-bit little-endian PCM", () => {
    const context = loadScript("live-media-manager.js", ["LiveAudioInputManager"], { btoa });
    const manager = new context.LiveAudioInputManager();
    const sent = [];
    manager.onNewAudioRecordingChunk = (b64AudioData) => sent.push(b64AudioData);
    // 10,000 bytes: more than one of recordChunk's 8 KB conversion slices.
    const samples = Array.from({ length: 5000 }, (_, i) => ((i * 37) % 65536) - 32768);
    manager.pcmData = samples.slice();
    manager.recordChunk();
    const expected = Buffer.alloc(samples.length * 2);
    samples.forEach((sample, i) => expected.writeInt16LE(sample, i * 2));
    assert.deepEqual(sent, [expected.toString("base64")]);
    assert.equal(manager.pcmData.length, 0);
});

test("recordChunk clears pcmData before invoking onNewAudioRecordingChunk so a throw does not re-send stale audio", () => {
    const errors = [];
    const context = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
        btoa,
        console: { error: (...args) => errors.push(args.join(" ")), warn() {}, log() {} },
    });
    const manager = new context.LiveAudioInputManager();
    const sent = [];
    let shouldThrow = true;
    let lengthDuringCallback = -1;
    manager.onNewAudioRecordingChunk = (b64AudioData) => {
        lengthDuringCallback = manager.pcmData.length;
        if (shouldThrow) throw new Error("send failed");
        sent.push(b64AudioData);
    };
    manager.pcmData.push(100, 200);
    assert.doesNotThrow(() => manager.recordChunk());
    assert.equal(lengthDuringCallback, 0);
    assert.equal(manager.pcmData.length, 0);
    assert.ok(errors.some((line) => line.includes("onNewAudioRecordingChunk") && line.includes("send failed")));

    shouldThrow = false;
    manager.pcmData.push(300, 400);
    manager.recordChunk();
    const expected = Buffer.alloc(4);
    expected.writeInt16LE(300, 0);
    expected.writeInt16LE(400, 2);
    assert.deepEqual(sent, [expected.toString("base64")]);
});

function fakeGatheringPeerConnection() {
    const listeners = new Set();
    return {
        iceGatheringState: "gathering",
        listeners,
        addEventListener: (type, listener) => listeners.add(listener),
        removeEventListener: (type, listener) => listeners.delete(listener),
        fireStateChange() {
            [...listeners].forEach((listener) => listener());
        },
        finishGathering() {
            this.iceGatheringState = "complete";
            this.fireStateChange();
        },
        close() {},
    };
}

function webRtcManagerWithManualTimeout() {
    const timeout = { fire: null };
    const context = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
        document: { getElementById: () => null },
        setTimeout: (fn) => {
            timeout.fire = fn;
            return 1;
        },
        clearTimeout: () => (timeout.fire = null),
    });
    return { manager: new context.G3RtcWebRtcManager(null), timeout };
}

test("waitForIceGathering resolves when gathering completes and removes its listener", async () => {
    const { manager, timeout } = webRtcManagerWithManualTimeout();
    const pc = fakeGatheringPeerConnection();
    manager.pc = pc;
    let resolved = false;
    const waiting = manager.waitForIceGathering().then(() => (resolved = true));
    await settle();
    assert.equal(resolved, false);
    pc.finishGathering();
    await waiting;
    assert.equal(pc.listeners.size, 0);
    assert.equal(timeout.fire, null);
    assert.equal(manager.onSendersDropped.size, 0);
});

test("waitForIceGathering resolves immediately on close() and cleans up timer and listener", async () => {
    const { manager, timeout } = webRtcManagerWithManualTimeout();
    const pc = fakeGatheringPeerConnection();
    manager.pc = pc;
    let resolved = false;
    const waiting = manager.waitForIceGathering().then(() => (resolved = true));
    await settle();
    assert.equal(resolved, false);
    manager.close();
    await waiting;
    assert.equal(resolved, true);
    assert.equal(pc.listeners.size, 0);
    assert.equal(timeout.fire, null);
    assert.equal(manager.onSendersDropped.size, 0);
});

test("waitForIceGathering settles if pc is replaced and fires icegatheringstatechange while still gathering", async () => {
    const { manager, timeout } = webRtcManagerWithManualTimeout();
    const pc1 = fakeGatheringPeerConnection();
    const pc2 = fakeGatheringPeerConnection();
    manager.pc = pc1;
    let resolved = false;
    const waiting = manager.waitForIceGathering().then(() => (resolved = true));
    manager.pc = pc2; // Replaced without close().
    pc1.fireStateChange();
    await waiting;
    assert.equal(resolved, true);
    assert.equal(pc1.listeners.size, 0);
    assert.equal(timeout.fire, null);
    assert.equal(manager.onSendersDropped.size, 0);
});

test("waitForIceGathering times out if gathering never completes and removes its listener", async () => {
    const { manager, timeout } = webRtcManagerWithManualTimeout();
    const pc = fakeGatheringPeerConnection();
    manager.pc = pc;
    const waiting = manager.waitForIceGathering();
    timeout.fire();
    await waiting;
    assert.equal(pc.listeners.size, 0);
    assert.equal(manager.onSendersDropped.size, 0);
});

test("the WebRTC state reads negotiating while a session is set up, not closed", async () => {
    const stateEl = { textContent: "negotiating" }; // What connectBtnClick shows.
    let finishOffer;
    let pc;
    class FakePeerConnection {
        constructor() {
            pc = this;
            this.iceGatheringState = "complete";
            this.connectionState = "new";
            this.localDescription = { sdp: "v=0\r\n" };
        }
        createDataChannel() { return { close() {} }; }
        addTransceiver() { return { sender: { replaceTrack: async () => {} }, receiver: { track: {} }, mid: null }; }
        setLocalDescription() { return new Promise((resolve) => (finishOffer = resolve)); }
        close() {}
    }
    const context = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
        document: { getElementById: (id) => (id === "webrtc-state" ? stateEl : null) },
        RTCPeerConnection: FakePeerConnection,
        MediaStream: class { addTrack() {} },
        randomId: () => "id",
        clearTimeout,
        clearInterval,
    });
    const manager = new context.G3RtcWebRtcManager(null);
    const offering = manager.initiateSession();
    assert.equal(stateEl.textContent, "negotiating"); // close() of the old session ran first.
    finishOffer();
    await settle();
    finishOffer();
    await offering;
    assert.equal(stateEl.textContent, "negotiating");
    pc.connectionState = "connecting";
    pc.onconnectionstatechange();
    assert.equal(stateEl.textContent, "connecting");
    manager.close();
    assert.equal(stateEl.textContent, "closed");
});

test("close() of a session whose media used the WebSocket leaves the WebRTC state alone", () => {
    const stateEl = { textContent: "n/a" }; // What connectBtnClick and the fallback show.
    const context = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
        document: { getElementById: (id) => (id === "webrtc-state" ? stateEl : null) },
        clearTimeout,
        clearInterval,
    });
    const manager = new context.G3RtcWebRtcManager(null);
    manager.close({ markClosed: false });
    assert.equal(stateEl.textContent, "n/a");
    manager.close();
    assert.equal(stateEl.textContent, "closed");
});

// A WebRTC manager whose peer connections hold every replaceTrack() until the
// test releases it. Chrome resolves a held one even after pc.close().
function webRtcManagerWithHeldReplaceTrack() {
    const pcs = [];
    const held = [];
    class FakePeerConnection {
        constructor() {
            pcs.push(this);
            this.transceivers = [];
            this.iceGatheringState = "complete";
            this.localDescription = { sdp: "v=0\r\n" };
        }
        createDataChannel() { return { close() {} }; }
        addTransceiver(kind, { direction }) {
            const sender = { replaceTrack: () => new Promise((resolve) => held.push(resolve)) };
            const transceiver = { kind, direction, sender, receiver: { track: {} }, mid: null };
            this.transceivers.push(transceiver);
            return transceiver;
        }
        async setLocalDescription() {}
        close() {}
    }
    const context = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
        document: { getElementById: () => null },
        RTCPeerConnection: FakePeerConnection,
        MediaStream: class { addTrack() {} },
        randomId: () => "id",
        clearTimeout,
        clearInterval,
    });
    const manager = new context.G3RtcWebRtcManager(null);
    manager.micStream = { getAudioTracks: () => [fakeTrack()], getTracks: () => [] };
    const releaseAll = () => held.splice(0).forEach((resolve) => resolve());
    return { manager, pcs, releaseAll };
}

test("close() while initiateSession sends the mic ends it with the closed error and no new stream", async () => {
    const { manager, releaseAll } = webRtcManagerWithHeldReplaceTrack();
    const offering = manager.initiateSession().catch((error) => error);
    await settle();
    manager.close({ keepLocalMedia: true }); // Disconnect while the mic is attached.
    releaseAll();
    const error = await offering;
    assert.equal(error.message, "The WebRTC session was closed.");
    assert.equal(manager.remoteStream, null);
});

test("close() while initiateSession sends media ends it even if replaceTrack() never settles", async () => {
    const { manager } = webRtcManagerWithHeldReplaceTrack();
    // Firefox leaves replaceTrack() unsettled after pc.close(); do not call releaseAll().
    const offering = manager.initiateSession().catch((error) => error);
    await settle();
    manager.close({ keepLocalMedia: true });
    const outcome = await Promise.race([
        offering.then((error) => error?.message || "resolved"),
        settle().then(() => "pending"),
    ]);
    assert.equal(outcome, "The WebRTC session was closed.");
    assert.equal(manager.remoteStream, null);
});

test("an initiateSession overtaken by a newer one leaves the newer connection alone", async () => {
    const { manager, pcs, releaseAll } = webRtcManagerWithHeldReplaceTrack();
    const first = manager.initiateSession().catch((error) => error);
    await settle();
    const second = manager.initiateSession();
    await settle();
    releaseAll();
    await settle();
    releaseAll();
    assert.equal((await first).message, "The WebRTC session was closed.");
    await second;
    assert.equal(manager.pc, pcs[1]);
    const recvonly = (pc) => pc.transceivers.filter((t) => t.direction === "recvonly").length;
    assert.equal(recvonly(pcs[0]), 0);
    assert.equal(recvonly(pcs[1]), 2); // Audio and video, once.
});

test("stats that arrive after close() aren't shown", async () => {
    const elements = new Map();
    const element = (id) => {
        if (!elements.has(id)) elements.set(id, { textContent: "--" });
        return elements.get(id);
    };
    const ticks = [];
    const context = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
        document: { getElementById: element },
        setInterval: (fn) => ticks.push(fn),
        clearInterval() {},
        clearTimeout,
        performance: { now: () => 0 },
    });
    const manager = new context.G3RtcWebRtcManager(null);
    let deliverStats;
    manager.pc = {
        getStats: () => new Promise((resolve) => (deliverStats = resolve)),
        close() {},
    };
    manager.startStatsPolling();
    const polling = ticks[0]();
    manager.close(); // Disconnect while getStats() is pending.
    deliverStats(new Map([["in", { type: "inbound-rtp", kind: "video", bytesReceived: 4096, packetsLost: 3, framesPerSecond: 30 }]]));
    await polling;
    assert.equal(element("download-speed").textContent, "--");
    assert.equal(element("webrtc-packet-loss").textContent, "0"); // As close() reset it.
    assert.equal(element("webrtc-fps").textContent, "--");
});

test("close() resets the WebRTC frame rate and packet loss readouts", async () => {
    const elements = new Map();
    const element = (id) => {
        if (!elements.has(id)) elements.set(id, { textContent: "" });
        return elements.get(id);
    };
    const ticks = [];
    let now = 0;
    const context = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
        document: { getElementById: element },
        setInterval: (fn) => ticks.push(fn),
        clearInterval() {},
        clearTimeout,
        performance: { now: () => now },
    });
    const manager = new context.G3RtcWebRtcManager(null);
    const report = { type: "inbound-rtp", kind: "video", bytesReceived: 4096, packetsLost: 3, framesPerSecond: 30 };
    manager.pc = { getStats: async () => new Map([["in", report]]), close() {} };
    manager.startStatsPolling();
    now = 2000;
    await ticks[0]();
    assert.equal(element("webrtc-fps").textContent, "30.0");
    assert.equal(element("webrtc-packet-loss").textContent, "3");
    manager.close();
    assert.equal(element("webrtc-fps").textContent, "--");
    assert.equal(element("webrtc-packet-loss").textContent, "0");
});

test("initMediaSource and completeSession handle null and non-Error video.play() rejections without unhandled rejections", async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
        const { manager: videoOut, video } = videoOutputWithFakeMediaSource();
        let mseBlocked = 0;
        videoOut.onAutoplayBlocked = () => mseBlocked++;

        for (const reason of [null, undefined, "autoplay denied", Object.create(null)]) {
            video.play = () => Promise.reject(reason);
            videoOut.initMediaSource();
            await settle();
        }
        assert.equal(mseBlocked, 0);
        // Null-prototype NotAllowedError still triggers the autoplay callback.
        video.play = () => Promise.reject(Object.assign(Object.create(null), { name: "NotAllowedError" }));
        videoOut.initMediaSource();
        await settle();
        assert.equal(mseBlocked, 1);

        // Same guards on the WebRTC video.play() path in completeSession().
        const rtcContext = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            document: { getElementById: () => null },
            setInterval: () => ({}),
            clearInterval() {},
            setTimeout: () => ({}),
            clearTimeout() {},
            performance: { now: () => 0 },
        });
        let rtcPlayReject = null;
        const rtcVideo = {
            srcObject: null,
            removeAttribute() {},
            play: () => Promise.reject(rtcPlayReject),
        };
        const rtc = new rtcContext.G3RtcWebRtcManager(rtcVideo);
        let rtcBlocked = 0;
        rtc.onAutoplayBlocked = () => rtcBlocked++;
        for (const reason of [null, undefined, "autoplay denied", Object.create(null)]) {
            rtcPlayReject = reason;
            rtc.pc = { connectionState: "connected", setRemoteDescription: async () => {}, close() {} };
            rtc.remoteStream = {};
            await rtc.completeSession("v=0\r\n");
            await settle();
        }
        assert.equal(rtcBlocked, 0);
        rtcPlayReject = Object.assign(Object.create(null), { name: "NotAllowedError" });
        rtc.pc = { connectionState: "connected", setRemoteDescription: async () => {}, close() {} };
        rtc.remoteStream = {};
        await rtc.completeSession("v=0\r\n");
        await settle();
        assert.equal(rtcBlocked, 1);
        rtc.close();

        assert.deepEqual(unhandled, []);
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
});

test("initMediaSource formats null, symbol, and null-prototype addSourceBuffer() throws safely", () => {
    const cases = [
        [null, "Error adding source buffer: unknown error"],
        [undefined, "Error adding source buffer: unknown error"],
        [Object.create(null), "Error adding source buffer: unknown error"],
        [Object.assign(Object.create(null), { message: "bad codec" }), "Error adding source buffer: bad codec"],
        [Object.assign(Object.create(null), { name: "NotSupportedError" }), "Error adding source buffer: NotSupportedError"],
        [Symbol("bad"), "Error adding source buffer: Symbol(bad)"],
        [{ toString() { throw new Error("boom"); } }, "Error adding source buffer: unknown error"],
        [{ get message() { throw new Error("getter"); }, toString() { return "fallback"; } }, "Error adding source buffer: fallback"],
    ];
    for (const [thrown, expectedDetail] of cases) {
        const { manager, fake, errors } = videoOutputWithFakeMediaSource();
        manager.initMediaSource();
        fake.mediaSources[0].addSourceBuffer = () => { throw thrown; };
        assert.doesNotThrow(() => fake.mediaSources[0].open());
        assert.equal(manager.unplayableDetail, expectedDetail);
        manager.playVideoChunk(VIDEO_CHUNK, "video/mp4");
        assert.equal(manager.playbackFailed, true);
        assert.equal(errors.length, 1);
        assert.match(errors[0], /can't play the avatar video/);
    }
});

test("appendNextChunk and processQueue handle null, symbol, and null-prototype appendBuffer() throws safely", () => {
    // appendNextChunk() must rethrow the original null/undefined value instead of TypeError.
    for (const thrown of [null, undefined]) {
        const { manager } = videoOutputWithFakeMediaSource();
        manager.chunkQueue.push(new ArrayBuffer(8));
        manager.queuedBytes = 8;
        let caught = Symbol("not-caught");
        try {
            manager.appendNextChunk({
                appendBuffer() { throw thrown; },
            });
        } catch (err) {
            caught = err;
        }
        assert.equal(caught, thrown);
    }

    // processQueue() formats non-Error / null-prototype / symbol throws without crashing.
    const cases = [
        [null, "Error appending video: unknown error"],
        [undefined, "Error appending video: unknown error"],
        [Object.create(null), "Error appending video: unknown error"],
        [Object.assign(Object.create(null), { message: "append failed" }), "Error appending video: append failed"],
        [Symbol("append"), "Error appending video: Symbol(append)"],
        [{ toString() { throw new Error("boom"); } }, "Error appending video: unknown error"],
    ];
    for (const [thrown, expectedDetail] of cases) {
        const logged = [];
        const { manager, fake, errors } = videoOutputWithFakeMediaSource();
        const origFail = manager.failPlayback.bind(manager);
        manager.failPlayback = (detail, userMessage) => {
            logged.push(detail);
            return origFail(detail, userMessage);
        };
        manager.initMediaSource();
        fake.mediaSources[0].open();
        fake.mediaSources[0].sourceBuffer.appendBuffer = () => { throw thrown; };
        assert.doesNotThrow(() => manager.playVideoChunk(VIDEO_CHUNK, "video/mp4"));
        assert.equal(manager.playbackFailed, true);
        assert.equal(manager.chunkQueue.length, 0);
        assert.equal(errors.length, 1);
        assert.match(errors[0], /stopped after a playback error/);
        assert.deepEqual(logged, [expectedDetail]);
    }

    // A null-prototype QuotaExceededError still trims and retries instead of failing playback.
    const { manager, fake, video, errors } = videoOutputWithFakeMediaSource();
    manager.initMediaSource();
    fake.mediaSources[0].open();
    const sourceBuffer = fake.mediaSources[0].sourceBuffer;
    fake.buffered = [0, 15];
    video.currentTime = 12;
    fake.appendError = Object.assign(Object.create(null), { name: "QuotaExceededError" });
    assert.doesNotThrow(() => manager.playVideoChunk(VIDEO_CHUNK, "video/mp4"));
    assert.equal(manager.playbackFailed, false);
    assert.deepEqual(sourceBuffer.removed, [[0, 11]]);
    assert.equal(manager.chunkQueue.length, 1);
    assert.deepEqual(errors, []);
});

test("initiateSession closes the partial peer connection on failure while preserving local media", async () => {
    const scenarios = [
        { name: "createDataChannel throws", failAt: "createDataChannel", thrown: new Error("dc boom") },
        { name: "sendonly addTransceiver throws", failAt: "sendVideoTransceiver", thrown: new Error("send transceiver boom") },
        { name: "mic replaceTrack rejects", failAt: "micReplaceTrack", thrown: new Error("mic replace boom") },
        { name: "video replaceTrack rejects", failAt: "videoReplaceTrack", thrown: new Error("video replace boom") },
        { name: "recvonly addTransceiver throws", failAt: "recvVideoTransceiver", thrown: new Error("recv transceiver boom") },
        { name: "first setLocalDescription rejects", failAt: "setLocalDescription1", thrown: new Error("offer boom") },
        { name: "second setLocalDescription rejects", failAt: "setLocalDescription2", thrown: new Error("post-ice boom") },
        { name: "null rejection preserves thrown value", failAt: "setLocalDescription1", thrown: null },
    ];

    for (const { name, failAt, thrown } of scenarios) {
        const stateEl = { textContent: "idle" };
        const pcs = [];
        class FakePeerConnection {
            constructor() {
                pcs.push(this);
                this.iceGatheringState = "complete";
                this.localDescription = { sdp: "v=0\r\n" };
                this.closed = 0;
                this.dcClosed = 0;
                this.transceiverCalls = 0;
                this.setLocalCalls = 0;
            }
            createDataChannel() {
                if (failAt === "createDataChannel") throw thrown;
                return { close: () => { this.dcClosed++; } };
            }
            addTransceiver(kind, { direction }) {
                this.transceiverCalls++;
                if (failAt === "sendVideoTransceiver" && kind === "video" && direction === "sendonly") {
                    throw thrown;
                }
                if (failAt === "recvVideoTransceiver" && kind === "video" && direction === "recvonly") {
                    throw thrown;
                }
                const sender = {
                    replaceTrack: async () => {
                        if (failAt === "micReplaceTrack" && kind === "audio") throw thrown;
                        if (failAt === "videoReplaceTrack" && kind === "video") throw thrown;
                    },
                };
                return { kind, direction, sender, receiver: { track: {} }, mid: String(this.transceiverCalls) };
            }
            async setLocalDescription() {
                this.setLocalCalls++;
                if (failAt === "setLocalDescription1" && this.setLocalCalls === 1) throw thrown;
                if (failAt === "setLocalDescription2" && this.setLocalCalls === 2) throw thrown;
            }
            close() {
                this.closed++;
            }
        }

        const context = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            document: { getElementById: (id) => (id === "webrtc-state" ? stateEl : null) },
            RTCPeerConnection: FakePeerConnection,
            MediaStream: class { addTrack() {} },
            randomId: () => "id",
            clearTimeout,
            clearInterval,
        });
        const manager = new context.G3RtcWebRtcManager(null);
        const micTrack = fakeTrack();
        const videoTrack = fakeTrack();
        const micStream = { getAudioTracks: () => [micTrack], getTracks: () => [micTrack] };
        manager.micStream = micStream;
        manager.videoTrack = videoTrack;

        let caught = Symbol("not-thrown");
        try {
            await manager.initiateSession({ wantsVideo: true });
        } catch (err) {
            caught = err;
        }
        assert.equal(caught, thrown, `${name}: should rethrow original error`);
        assert.equal(pcs.length, 1, `${name}: one peer connection created`);
        assert.equal(pcs[0].closed, 1, `${name}: partial peer connection closed`);
        assert.equal(pcs[0].dcClosed, failAt === "createDataChannel" ? 0 : 1, `${name}: dataChannel closed when created`);
        assert.equal(manager.pc, null, `${name}: pc cleared`);
        assert.equal(manager.dataChannel, null, `${name}: dataChannel cleared`);
        assert.equal(manager.audioSender, null, `${name}: audioSender cleared`);
        assert.equal(manager.videoSender, null, `${name}: videoSender cleared`);
        assert.equal(manager.remoteStream, null, `${name}: remoteStream cleared`);
        assert.equal(stateEl.textContent, "closed", `${name}: webrtc-state reset from negotiating`);
        assert.equal(manager.micStream, micStream, `${name}: micStream preserved`);
        assert.equal(micTrack.readyState, "live", `${name}: mic track not stopped`);
        assert.equal(manager.videoTrack, videoTrack, `${name}: videoTrack preserved`);
        assert.equal(videoTrack.readyState, "live", `${name}: video track not stopped`);
    }
});

test("a superseded initiateSession whose setLocalDescription rejects leaves the newer connection alone", async () => {
    const stateEl = { textContent: "idle" };
    const pcs = [];
    let rejectFirstOffer;
    class FakePeerConnection {
        constructor() {
            this.index = pcs.length;
            pcs.push(this);
            this.iceGatheringState = "complete";
            this.localDescription = { sdp: "v=0\r\n" };
            this.closed = 0;
        }
        createDataChannel() { return { close() {} }; }
        addTransceiver(kind, { direction }) {
            return { kind, direction, sender: { replaceTrack: async () => {} }, receiver: { track: {} }, mid: "0" };
        }
        setLocalDescription() {
            if (this.index === 0) {
                return new Promise((_, reject) => (rejectFirstOffer = reject));
            }
            return Promise.resolve();
        }
        close() {
            this.closed++;
        }
    }
    const context = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
        document: { getElementById: (id) => (id === "webrtc-state" ? stateEl : null) },
        RTCPeerConnection: FakePeerConnection,
        MediaStream: class { addTrack() {} },
        randomId: () => "id",
        clearTimeout,
        clearInterval,
    });
    const manager = new context.G3RtcWebRtcManager(null);
    const first = manager.initiateSession().catch((error) => error);
    await settle();
    const second = manager.initiateSession();
    await second;
    assert.equal(manager.pc, pcs[1]);
    assert.equal(pcs[0].closed, 1);
    assert.equal(pcs[1].closed, 0);
    assert.equal(stateEl.textContent, "negotiating");

    const offerErr = new Error("first offer failed after close");
    rejectFirstOffer(offerErr);
    assert.equal(await first, offerErr);
    assert.equal(manager.pc, pcs[1]);
    assert.equal(pcs[0].closed, 1);
    assert.equal(pcs[1].closed, 0);
    assert.equal(stateEl.textContent, "negotiating");
});

test("initiateSession does not overwrite 'failed' or double-close if onConnectionFailed already closed pc", async () => {
    const stateEl = { textContent: "idle" };
    let pc;
    class FakePeerConnection {
        constructor() {
            pc = this;
            this.connectionState = "new";
            this.iceGatheringState = "complete";
            this.localDescription = { sdp: "v=0\r\n" };
            this.closed = 0;
        }
        createDataChannel() { return { close() {} }; }
        addTransceiver(kind, { direction }) {
            return { kind, direction, sender: { replaceTrack: async () => {} }, receiver: { track: {} }, mid: "0" };
        }
        async setLocalDescription() {
            this.connectionState = "failed";
            this.onconnectionstatechange();
            throw new Error("failed mid-offer");
        }
        close() {
            this.closed++;
        }
    }
    const context = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
        document: { getElementById: (id) => (id === "webrtc-state" ? stateEl : null) },
        RTCPeerConnection: FakePeerConnection,
        MediaStream: class { addTrack() {} },
        randomId: () => "id",
        clearTimeout,
        clearInterval,
    });
    const manager = new context.G3RtcWebRtcManager(null);
    manager.onConnectionFailed = () => manager.close();

    await assert.rejects(() => manager.initiateSession(), /failed mid-offer/);
    assert.equal(pc.closed, 1);
    assert.equal(manager.pc, null);
    assert.equal(stateEl.textContent, "failed");
});

test("LiveVideoOutputManager.initMediaSource ignores stale video.play() NotAllowedError after resetPlayer, replacement, or playback failure", async () => {
    const { manager, video } = videoOutputWithFakeMediaSource();
    const pendingPlays = [];
    video.play = () => {
        const d = Promise.withResolvers();
        pendingPlays.push(d);
        return d.promise;
    };
    let blocked = 0;
    manager.onAutoplayBlocked = () => blocked++;
    const notAllowed = () => Object.assign(new Error("autoplay blocked"), { name: "NotAllowedError" });

    // 1. After resetPlayer(), a late NotAllowedError must not trigger onAutoplayBlocked.
    manager.initMediaSource();
    const first = pendingPlays.shift();
    manager.resetPlayer();
    first.reject(notAllowed());
    await settle();
    assert.equal(blocked, 0);

    // 2. After a replacement initMediaSource(), the older play() rejection is ignored,
    // while the replacement stream's own NotAllowedError still triggers onAutoplayBlocked.
    manager.initMediaSource();
    const superseded = pendingPlays.shift();
    manager.initMediaSource();
    const current = pendingPlays.shift();
    superseded.reject(notAllowed());
    await settle();
    assert.equal(blocked, 0);
    current.reject(notAllowed());
    await settle();
    assert.equal(blocked, 1);

    // 3. After failPlayback(), a late NotAllowedError for the failed stream is ignored.
    manager.initMediaSource();
    const failedStreamPlay = pendingPlays.shift();
    manager.failPlayback("decode failed", "Video stopped");
    failedStreamPlay.reject(notAllowed());
    await settle();
    assert.equal(blocked, 1);
});

test("G3RtcWebRtcManager.completeSession ignores stale video.play() rejections after close or replacement initiateSession", async () => {
    const warnings = [];
    const pendingPlays = [];
    const rtcVideo = {
        srcObject: null,
        removeAttribute() {},
        play() {
            const d = Promise.withResolvers();
            pendingPlays.push(d);
            return d.promise;
        },
    };
    class FakePeerConnection {
        constructor() {
            this.connectionState = "connected";
            this.iceGatheringState = "complete";
            this.localDescription = { sdp: "v=0\r\n" };
        }
        createDataChannel() {
            return { close() {} };
        }
        addTransceiver(kind, { direction }) {
            return { kind, direction, sender: { replaceTrack: async () => {} }, receiver: { track: {} }, mid: "0" };
        }
        async setLocalDescription() {}
        async setRemoteDescription() {}
        async getStats() {
            return new Map();
        }
        close() {}
    }
    const context = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
        document: { getElementById: () => null },
        RTCPeerConnection: FakePeerConnection,
        MediaStream: class {
            addTrack() {}
        },
        randomId: () => "id",
        console: { log() {}, warn: (...args) => warnings.push(args), error() {} },
        setInterval: () => ({}),
        clearInterval() {},
        setTimeout: () => ({}),
        clearTimeout() {},
        performance: { now: () => 0 },
    });
    const rtc = new context.G3RtcWebRtcManager(rtcVideo);
    let blocked = 0;
    rtc.onAutoplayBlocked = () => blocked++;
    const notAllowed = () => Object.assign(new Error("autoplay blocked"), { name: "NotAllowedError" });

    // 1. After close(), a late NotAllowedError neither warns nor triggers onAutoplayBlocked.
    await rtc.initiateSession();
    rtc.remoteStream = {};
    await rtc.completeSession("v=0\r\n");
    const first = pendingPlays.shift();
    rtc.close();
    first.reject(notAllowed());
    await settle();
    assert.equal(blocked, 0);
    assert.equal(warnings.length, 0);

    // 2. After a replacement initiateSession(), the older play() rejection is ignored,
    // while the replacement session's own NotAllowedError still warns and triggers onAutoplayBlocked.
    await rtc.initiateSession();
    rtc.remoteStream = {};
    await rtc.completeSession("v=0\r\n");
    const superseded = pendingPlays.shift();
    await rtc.initiateSession();
    rtc.remoteStream = {};
    await rtc.completeSession("v=0\r\n");
    const current = pendingPlays.shift();
    superseded.reject(notAllowed());
    await settle();
    assert.equal(blocked, 0);
    assert.equal(warnings.length, 0);

    current.reject(notAllowed());
    await settle();
    assert.equal(blocked, 1);
    assert.equal(warnings.length, 1);
    rtc.close();
});

test("already-ended video tracks in LiveFrameSource._attach() are detached without arming an interval and reported once", async () => {
    const intervals = new Set();
    let setIntervalCalls = 0;
    const camEndedVideo = fakeTrack();
    camEndedVideo.readyState = "ended";
    const camLiveSibling = fakeTrack();
    const camStream = {
        getTracks: () => [camEndedVideo, camLiveSibling],
        getVideoTracks: () => [camEndedVideo],
    };

    const screenLiveTrack = fakeTrack();
    const screenLiveStream = {
        getTracks: () => [screenLiveTrack],
        getVideoTracks: () => [screenLiveTrack],
    };
    const screenEndedVideo = fakeTrack();
    screenEndedVideo.readyState = "ended";
    const screenLiveSibling = fakeTrack();
    const screenEndedStream = {
        getTracks: () => [screenEndedVideo, screenLiveSibling],
        getVideoTracks: () => [screenEndedVideo],
    };
    const screenStreams = [screenLiveStream, screenEndedStream];

    const context = loadScript("live-media-manager.js", ["LiveVideoManager", "LiveScreenManager"], {
        navigator: {
            mediaDevices: {
                getUserMedia: async () => camStream,
                getDisplayMedia: async () => screenStreams.shift(),
            },
        },
        setInterval: () => {
            setIntervalCalls++;
            const id = {};
            intervals.add(id);
            return id;
        },
        clearInterval: (id) => intervals.delete(id),
    });

    // 1. LiveVideoManager: already-ended camera track never attaches or arms an interval.
    const camVideo = { srcObject: null };
    const camera = new context.LiveVideoManager(camVideo, { getContext: () => ({}) });
    const camEnded = [];
    camera.onEnded = (track) => camEnded.push(track);
    await camera.startWebcam({ sendFrames: true });
    assert.equal(camera.stream, null);
    assert.equal(camVideo.srcObject, null);
    assert.equal(intervals.size, 0);
    assert.equal(setIntervalCalls, 0);
    assert.equal(camLiveSibling.readyState, "ended");
    assert.deepEqual(camEnded, [camEndedVideo]);
    camEndedVideo.end(); // No listener registered; must not double-report.
    assert.deepEqual(camEnded, [camEndedVideo]);

    // 2. LiveScreenManager: replacing a live share with an already-ended pick detaches both and returns false.
    const screenVideo = { srcObject: null };
    const screen = new context.LiveScreenManager(screenVideo, { getContext: () => ({}) });
    const screenEnded = [];
    screen.onEnded = (track) => screenEnded.push(track);
    assert.equal(await screen.startCapture({ sendFrames: true }), true);
    assert.equal(intervals.size, 1);
    assert.equal(setIntervalCalls, 1);

    assert.equal(await screen.startCapture({ sendFrames: true }), false);
    assert.equal(screen.stream, null);
    assert.equal(screenVideo.srcObject, null);
    assert.equal(intervals.size, 0);
    assert.equal(setIntervalCalls, 1); // No new interval armed for the already-ended pick.
    assert.equal(screenLiveTrack.readyState, "ended");
    assert.equal(screenLiveSibling.readyState, "ended");
    assert.deepEqual(screenEnded, [screenEndedVideo]);
    screenEndedVideo.end();
    assert.deepEqual(screenEnded, [screenEndedVideo]);

    // 3. Direct _attach() with an already-ended track cleans up any previously attached live stream.
    const priorTrack = fakeTrack();
    const priorStream = { getTracks: () => [priorTrack], getVideoTracks: () => [priorTrack] };
    assert.equal(camera._attach(priorStream, true), true);
    assert.equal(intervals.size, 1);
    const directEnded = fakeTrack();
    directEnded.readyState = "ended";
    const directSibling = fakeTrack();
    const directStream = {
        getTracks: () => [directSibling, directEnded],
        getVideoTracks: () => [directSibling, directEnded],
    };
    assert.equal(camera._attach(directStream, true), false);
    assert.equal(camera.stream, null);
    assert.equal(camVideo.srcObject, null);
    assert.equal(intervals.size, 0);
    assert.equal(priorTrack.readyState, "ended");
    assert.equal(directSibling.readyState, "ended");
    assert.deepEqual(camEnded, [camEndedVideo, directEnded]);
});

test("LiveFrameSource.captureFrameB64() returns empty string when 2D canvas context is unavailable", () => {
    const track = fakeTrack();
    const stream = { getTracks: () => [track], getVideoTracks: () => [track] };
    const videoEl = { srcObject: null, videoWidth: 640, videoHeight: 480 };
    const nullCtxCanvas = { getContext: () => null, width: 0, height: 0, toDataURL: () => "" };

    const context = loadScript("live-media-manager.js", ["LiveVideoManager"], {});
    const camera = new context.LiveVideoManager(videoEl, nullCtxCanvas);
    let sentFrames = 0;
    camera.onNewFrame = () => sentFrames++;
    assert.equal(camera._attach(stream, false), true);

    assert.equal(camera.captureFrameB64(), "");
    camera.newFrame();
    assert.equal(sentFrames, 0);
    camera.stopWebcam();

    const emptyDataUrlCanvas = {
        getContext: () => ({ drawImage() {} }),
        width: 0,
        height: 0,
        toDataURL: () => "data:,",
    };
    const track2 = fakeTrack();
    const stream2 = { getTracks: () => [track2], getVideoTracks: () => [track2] };
    const camera2 = new context.LiveVideoManager(videoEl, emptyDataUrlCanvas);
    assert.equal(camera2._attach(stream2, false), true);
    assert.equal(camera2.captureFrameB64(), "");
    camera2.stopWebcam();
});

test("formatMediaError() falls back to error.name when error.message getter throws", () => {
    const context = loadScript("live-media-manager.js", ["formatMediaError"], {});

    const throwingMessage = {
        get message() {
            throw new Error("message getter boom");
        },
        name: "QuotaExceededError",
    };
    assert.equal(context.formatMediaError(throwingMessage), "QuotaExceededError");

    const throwingName = {
        message: "append failed",
        get name() {
            throw new Error("name getter boom");
        },
    };
    assert.equal(context.formatMediaError(throwingName), "append failed");

    const bothThrowing = {
        get message() {
            throw new Error("message boom");
        },
        get name() {
            throw new Error("name boom");
        },
        toString() {
            return "custom fallback";
        },
    };
    assert.equal(context.formatMediaError(bothThrowing), "custom fallback");
});

test("LiveAudioInputManager.connectMicrophone() and G3RtcWebRtcManager.startMicrophone() tear down already-ended tracks even if onMicrophoneEnded is a no-op", async () => {
    // 1. LiveAudioInputManager: track already ended on getUserMedia() resolve.
    const intervals = new Set();
    let setIntervalCalls = 0;
    let addModuleCalls = 0;
    let workletCreated = 0;
    const contexts = [];
    let pendingAddModule = null;

    class FakeAudioContext {
        constructor() {
            this.state = "running";
            this.closed = 0;
            this.audioWorklet = {
                addModule: () => {
                    addModuleCalls++;
                    if (pendingAddModule) return pendingAddModule;
                    return Promise.resolve();
                },
            };
            contexts.push(this);
        }
        createMediaStreamSource() {
            return { connect() {} };
        }
        close() {
            this.closed++;
            this.state = "closed";
            return Promise.resolve();
        }
    }
    class FakeWorkletNode {
        constructor() {
            workletCreated++;
            this.port = { onmessage: null };
        }
        disconnect() {}
    }

    const ended1 = fakeTrack();
    ended1.readyState = "ended";
    const sibling1 = fakeTrack();
    const stream1 = {
        getTracks: () => [ended1, sibling1],
        getAudioTracks: () => [ended1, sibling1],
    };

    const track2 = fakeTrack();
    const sibling2 = fakeTrack();
    const stream2 = {
        getTracks: () => [track2, sibling2],
        getAudioTracks: () => [track2, sibling2],
    };

    const wsStreams = [stream1, stream2];
    const wsCtx = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
        AudioContext: FakeAudioContext,
        AudioWorkletNode: FakeWorkletNode,
        navigator: { mediaDevices: { getUserMedia: async () => wsStreams.shift() } },
        setInterval: () => {
            setIntervalCalls++;
            const id = {};
            intervals.add(id);
            return id;
        },
        clearInterval: (id) => intervals.delete(id),
    });

    const input = new wsCtx.LiveAudioInputManager();
    let wsEnded = 0;
    input.onMicrophoneEnded = () => wsEnded++; // Deliberately does NOT call disconnectMicrophone().

    await input.connectMicrophone();
    assert.equal(wsEnded, 1);
    assert.equal(addModuleCalls, 0);
    assert.equal(workletCreated, 0);
    assert.equal(setIntervalCalls, 0);
    assert.equal(intervals.size, 0);
    assert.equal(contexts[0].closed, 1);
    assert.equal(sibling1.readyState, "ended");
    assert.equal(input.stream, null);
    assert.equal(input.audioContext, null);
    assert.equal(input.processor, null);

    // 2. LiveAudioInputManager: track ends while addModule() is pending.
    let finishLoad;
    pendingAddModule = new Promise((resolve) => (finishLoad = resolve));
    const connecting2 = input.connectMicrophone();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(addModuleCalls, 1);
    track2.end();
    finishLoad();
    await connecting2;
    assert.equal(wsEnded, 2);
    assert.equal(workletCreated, 0);
    assert.equal(setIntervalCalls, 0);
    assert.equal(intervals.size, 0);
    assert.equal(contexts[1].closed, 1);
    assert.equal(sibling2.readyState, "ended");
    assert.equal(input.stream, null);
    assert.equal(input.audioContext, null);
    assert.equal(input.processor, null);

    // 3. G3RtcWebRtcManager: already-ended track on getUserMedia() resolve.
    const rtcEndedTrack = fakeTrack();
    rtcEndedTrack.readyState = "ended";
    const rtcSibling = fakeTrack();
    const rtcStream = {
        getTracks: () => [rtcEndedTrack, rtcSibling],
        getAudioTracks: () => [rtcEndedTrack, rtcSibling],
    };
    const sentTracks = [];
    const rtcCtx = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
        navigator: { mediaDevices: { getUserMedia: async () => rtcStream } },
        document: { getElementById: () => null },
    });
    const rtc = new rtcCtx.G3RtcWebRtcManager(null);
    rtc.audioSender = {
        replaceTrack: async (track) => {
            sentTracks.push(track);
        },
    };
    let rtcEnded = 0;
    rtc.onMicrophoneEnded = () => rtcEnded++; // Deliberately does NOT call stopMicrophone().
    await rtc.startMicrophone();
    assert.equal(rtcEnded, 1);
    assert.equal(rtc.micStream, null);
    assert.equal(rtcSibling.readyState, "ended");
    assert.deepEqual(sentTracks, [null]); // Only the initial stopMicrophone() reset, never the ended track.
});

test("LiveVideoOutputManager.initMediaSource() revokes and clears prior objectUrl on early returns and constructor/URL throws", () => {
    const revoked = [];
    let nextUrl = 0;
    let videoExists = true;
    let mseSupported = true;
    let throwInCtor = false;
    let throwInCreateObjectUrl = false;
    const videoEl = {
        style: {},
        src: "",
        removeAttribute() {},
        addEventListener() {},
        play: () => Promise.resolve(),
    };
    class FakeMediaSource {
        constructor() {
            if (throwInCtor) throw new Error("ctor failed");
            this.readyState = "open";
        }
        static isTypeSupported() {
            return mseSupported;
        }
        addEventListener() {}
    }

    const context = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
        window: { MediaSource: FakeMediaSource, atob },
        document: { getElementById: (id) => (id === "video_player" && videoExists ? videoEl : null) },
        URL: {
            createObjectURL: () => {
                if (throwInCreateObjectUrl) throw new Error("createObjectURL failed");
                return `blob:u${++nextUrl}`;
            },
            revokeObjectURL: (url) => revoked.push(url),
        },
    });

    const mgr = new context.LiveVideoOutputManager();

    // Missing video element revokes and nulls prior objectUrl.
    mgr.initMediaSource();
    assert.equal(mgr.objectUrl, "blob:u1");
    videoExists = false;
    mgr.initMediaSource();
    assert.equal(mgr.objectUrl, null);
    assert.deepEqual(revoked, ["blob:u1"]);

    // Unsupported MSE revokes and nulls prior objectUrl.
    videoExists = true;
    mgr.initMediaSource();
    assert.equal(mgr.objectUrl, "blob:u2");
    mseSupported = false;
    mgr.initMediaSource();
    assert.equal(mgr.objectUrl, null);
    assert.deepEqual(revoked, ["blob:u1", "blob:u2"]);

    // Throwing MediaSource constructor still revokes and nulls prior objectUrl.
    mseSupported = true;
    mgr.initMediaSource();
    assert.equal(mgr.objectUrl, "blob:u3");
    throwInCtor = true;
    assert.throws(() => mgr.initMediaSource(), /ctor failed/);
    assert.equal(mgr.objectUrl, null);
    assert.equal(mgr.mediaSource, null);
    assert.deepEqual(revoked, ["blob:u1", "blob:u2", "blob:u3"]);

    // Throwing URL.createObjectURL revokes and nulls prior objectUrl and leaves mediaSource null.
    throwInCtor = false;
    mgr.initMediaSource();
    assert.equal(mgr.objectUrl, "blob:u4");
    throwInCreateObjectUrl = true;
    assert.throws(() => mgr.initMediaSource(), /createObjectURL failed/);
    assert.equal(mgr.objectUrl, null);
    assert.equal(mgr.mediaSource, null);
    assert.deepEqual(revoked, ["blob:u1", "blob:u2", "blob:u3", "blob:u4"]);
});

test("G3RtcWebRtcManager.initiateSession() handles null options and preserves 'failed' state if onConnectionFailed leaves pc open", async () => {
    const stateEl = { textContent: "" };
    const createdPcs = [];
    let failOnSetLocalDescription = false;

    class FakePC {
        constructor() {
            this.connectionState = "new";
            this.iceGatheringState = "complete";
            this.localDescription = { sdp: "v=0\r\n" };
            this.transceivers = [];
            this.closed = false;
            this.onconnectionstatechange = null;
            createdPcs.push(this);
        }
        createDataChannel() {
            return { close() {} };
        }
        addTransceiver(kind, { direction }) {
            const t = {
                kind,
                direction,
                mid: String(this.transceivers.length),
                receiver: { track: fakeTrack() },
                sender: { replaceTrack: async () => {} },
            };
            this.transceivers.push(t);
            return t;
        }
        async setLocalDescription() {
            if (failOnSetLocalDescription) {
                this.connectionState = "failed";
                this.onconnectionstatechange?.();
                throw new Error("setLocalDescription failed after connection failed");
            }
        }
        close() {
            this.closed = true;
        }
    }

    const context = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
        RTCPeerConnection: FakePC,
        MediaStream: class {
            constructor() {
                this.id = "ms";
            }
            addTrack() {}
        },
        randomId: () => "id",
        document: { getElementById: (id) => (id === "webrtc-state" ? stateEl : null) },
    });

    const rtc = new context.G3RtcWebRtcManager(null);
    const micTrack = fakeTrack();
    rtc.micStream = { getAudioTracks: () => [micTrack], getTracks: () => [micTrack] };

    // 1. initiateSession(null) closes prior pc, defaults wantsVideo=true, and preserves local media.
    await rtc.initiateSession();
    assert.equal(createdPcs.length, 1);
    await rtc.initiateSession(null);
    assert.equal(createdPcs.length, 2);
    assert.equal(createdPcs[0].closed, true);
    assert.equal(micTrack.readyState, "live");
    assert.equal(
        createdPcs[1].transceivers.filter((t) => t.direction === "recvonly" && t.kind === "video").length,
        1
    );

    // 2. close(null) handles null options cleanly.
    rtc.close(null);
    assert.equal(createdPcs[1].closed, true);
    assert.equal(stateEl.textContent, "closed");

    // 3. Direct-API onConnectionFailed that leaves this.pc === pc must not have 'failed' overwritten with 'closed'.
    let failedCallbacks = 0;
    rtc.onConnectionFailed = () => {
        failedCallbacks++;
        // Deliberately do NOT call rtc.close().
    };
    failOnSetLocalDescription = true;
    await assert.rejects(() => rtc.initiateSession(), /setLocalDescription failed after connection failed/);
    assert.equal(failedCallbacks, 1);
    assert.equal(createdPcs[2].closed, true);
    assert.equal(rtc.pc, null);
    assert.equal(stateEl.textContent, "failed");
});

test("mediaErrorName() safely reads string error.name values and returns '' on throwing getters or non-objects", () => {
    const context = loadScript("live-media-manager.js", ["mediaErrorName"], {});
    assert.equal(context.mediaErrorName(new Error("boom")), "Error");
    assert.equal(context.mediaErrorName({ name: "NotAllowedError" }), "NotAllowedError");
    assert.equal(
        context.mediaErrorName(Object.assign(Object.create(null), { name: "QuotaExceededError" })),
        "QuotaExceededError"
    );
    assert.equal(context.mediaErrorName({ name: 123 }), "");
    assert.equal(context.mediaErrorName(null), "");
    assert.equal(context.mediaErrorName(undefined), "");
    assert.equal(context.mediaErrorName("NotAllowedError"), "");
    assert.equal(context.mediaErrorName(Symbol("err")), "");
    assert.equal(
        context.mediaErrorName({
            get name() {
                throw new Error("name getter boom");
            },
        }),
        ""
    );
});

test("initMediaSource, appendNextChunk, and completeSession handle throwing error.name getters", async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
        const throwingName = (message) => ({
            message,
            get name() {
                throw new Error("name getter boom");
            },
        });

        // 1. LiveVideoOutputManager.initMediaSource() play() rejection with throwing .name getter.
        const consoleErrors = [];
        let appendError = null;
        let mediaSourceInstance = null;
        let urls = 0;
        const video = {
            style: {},
            currentTime: 0,
            src: null,
            paused: true,
            addEventListener() {},
            pause() {
                this.paused = true;
            },
            load() {},
            getAttribute(name) {
                return name === "src" ? this.src : null;
            },
            removeAttribute(name) {
                if (name === "src") this.src = null;
            },
            play: () => Promise.reject(throwingName("play failed")),
        };
        class FakeMediaSource {
            static isTypeSupported() {
                return true;
            }
            constructor() {
                this.readyState = "closed";
                this.listeners = {};
                mediaSourceInstance = this;
            }
            addEventListener(type, listener) {
                (this.listeners[type] ||= []).push(listener);
            }
            open() {
                this.readyState = "open";
                (this.listeners.sourceopen || []).forEach((l) => l());
            }
            addSourceBuffer() {
                return {
                    updating: false,
                    buffered: { length: 0 },
                    addEventListener() {},
                    appendBuffer() {
                        if (appendError) throw appendError;
                    },
                    remove() {},
                };
            }
            endOfStream() {
                this.readyState = "ended";
            }
        }
        const videoCtx = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
            window: { MediaSource: FakeMediaSource, atob },
            document: { getElementById: (id) => (id === "video_player" ? video : null) },
            URL: { createObjectURL: () => `blob:${++urls}`, revokeObjectURL() {} },
            console: {
                error: (...args) => consoleErrors.push(args.join(" ")),
                warn() {},
                log() {},
            },
        });
        const videoOut = new videoCtx.LiveVideoOutputManager();
        let mseBlocked = 0;
        videoOut.onAutoplayBlocked = () => mseBlocked++;
        const playbackErrors = [];
        videoOut.onPlaybackError = (msg) => playbackErrors.push(msg);

        videoOut.initMediaSource();
        await settle();
        assert.equal(mseBlocked, 0);

        // 2. LiveVideoOutputManager.appendNextChunk() preserves the original append error when .name getter throws.
        mediaSourceInstance.open();
        appendError = throwingName("bad video frame");
        videoOut.playVideoChunk(VIDEO_CHUNK, "video/mp4");
        assert.equal(videoOut.playbackFailed, true);
        assert.equal(playbackErrors.length, 1);
        assert.deepEqual(consoleErrors, ["Error appending video: bad video frame"]);

        // 3. G3RtcWebRtcManager.completeSession() play() rejection with throwing .name getter.
        const rtcCtx = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            document: { getElementById: () => null },
            setInterval: () => ({}),
            clearInterval() {},
            setTimeout: () => ({}),
            clearTimeout() {},
            performance: { now: () => 0 },
        });
        const rtcVideo = {
            srcObject: null,
            removeAttribute() {},
            play: () => Promise.reject(throwingName("rtc play failed")),
        };
        const rtc = new rtcCtx.G3RtcWebRtcManager(rtcVideo);
        let rtcBlocked = 0;
        rtc.onAutoplayBlocked = () => rtcBlocked++;
        rtc.pc = { connectionState: "connected", setRemoteDescription: async () => {}, close() {} };
        rtc.remoteStream = {};
        await rtc.completeSession("v=0\r\n");
        await settle();
        assert.equal(rtcBlocked, 0);
        rtc.close();

        assert.deepEqual(unhandled, []);
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
});

test("waitForIceGathering clamps large timeouts and falls back on non-finite, non-positive, or non-number values", async () => {
    const MAX_TIMEOUT_MS = 2 ** 31 - 1;
    const recorded = [];
    const context = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
        setTimeout: (fn, ms) => {
            const entry = { fn, ms, cleared: false };
            recorded.push(entry);
            return entry;
        },
        clearTimeout: (entry) => {
            if (entry) entry.cleared = true;
        },
    });
    const manager = new context.G3RtcWebRtcManager(null);

    const cases = [
        [undefined, 3000],
        [1250, 1250],
        [2 ** 31, MAX_TIMEOUT_MS],
        [Number.MAX_SAFE_INTEGER, MAX_TIMEOUT_MS],
        [Infinity, 3000],
        [-Infinity, 3000],
        [NaN, 3000],
        [0, 3000],
        [-5, 3000],
        [null, 3000],
        ["500", 3000],
        [{}, 3000],
        [Symbol("timeout"), 3000],
    ];

    for (const [input, expectedMs] of cases) {
        const pc = fakeGatheringPeerConnection();
        manager.pc = pc;
        const before = recorded.length;
        const waiting = input === undefined ? manager.waitForIceGathering() : manager.waitForIceGathering(input);
        assert.equal(recorded.length, before + 1);
        const timer = recorded[recorded.length - 1];
        assert.equal(timer.ms, expectedMs, `expected ${expectedMs} ms for input ${String(input)}`);
        timer.fn();
        await waiting;
        assert.equal(timer.cleared, true);
        assert.equal(pc.listeners.size, 0);
        assert.equal(manager.onSendersDropped.size, 0);
    }
});

test("startStatsPolling ignores non-finite, negative, non-numeric, and overflowing stats without poisoning counters", async () => {
    const elements = new Map();
    const element = (id) => {
        if (!elements.has(id)) elements.set(id, { textContent: "--" });
        return elements.get(id);
    };
    const ticks = [];
    const warnings = [];
    let now = 0;
    const context = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
        document: { getElementById: element },
        setInterval: (fn) => ticks.push(fn),
        clearInterval() {},
        clearTimeout,
        performance: { now: () => now },
        console: { warn: (...args) => warnings.push(args.join(" ")), log() {}, error() {} },
    });
    const manager = new context.G3RtcWebRtcManager(null);
    let currentStats = new Map();
    manager.pc = { getStats: async () => currentStats, close() {} };
    manager.startStatsPolling();

    // Tick 1: valid baseline reports.
    now = 2000;
    currentStats = new Map([
        ["in-v", { type: "inbound-rtp", kind: "video", bytesReceived: 4096, packetsLost: 2, framesPerSecond: 30 }],
        ["out-a", { type: "outbound-rtp", kind: "audio", bytesSent: 2048 }],
    ]);
    await ticks[0]();
    assert.equal(element("download-speed").textContent, "2.00");
    assert.equal(element("upload-speed").textContent, "1.00");
    assert.equal(element("webrtc-fps").textContent, "30.0");
    assert.equal(element("webrtc-packet-loss").textContent, "2");
    assert.equal(manager.lastBytesReceived, 4096);
    assert.equal(manager.lastBytesSent, 2048);

    // Tick 2: non-finite, negative, and non-numeric reports must not render NaN/Infinity or poison counters.
    now = 4000;
    currentStats = new Map([
        [
            "in-v",
            {
                type: "inbound-rtp",
                kind: "video",
                bytesReceived: Infinity,
                packetsLost: Infinity,
                framesPerSecond: NaN,
            },
        ],
        [
            "in-a",
            {
                type: "inbound-rtp",
                kind: "audio",
                bytesReceived: -100,
                packetsLost: "5",
            },
        ],
        ["out-a", { type: "outbound-rtp", kind: "audio", bytesSent: Infinity }],
        ["out-v", { type: "outbound-rtp", kind: "video", bytesSent: "999" }],
    ]);
    await ticks[0]();
    assert.equal(element("download-speed").textContent, "0.00");
    assert.equal(element("upload-speed").textContent, "0.00");
    assert.equal(element("webrtc-fps").textContent, "--");
    assert.equal(element("webrtc-packet-loss").textContent, "0");
    assert.equal(manager.lastBytesReceived, 4096);
    assert.equal(manager.lastBytesSent, 2048);

    // Tick 3: valid reports after bad ones still compute deltas against the unpoisoned baseline,
    // and an invalid second video report does not clobber a valid framesPerSecond.
    now = 6000;
    currentStats = new Map([
        ["in-v1", { type: "inbound-rtp", kind: "video", bytesReceived: 12288, packetsLost: 4, framesPerSecond: 24.5 }],
        ["in-v2", { type: "inbound-rtp", kind: "video", framesPerSecond: -1 }],
        ["out-a", { type: "outbound-rtp", kind: "audio", bytesSent: 6144 }],
    ]);
    await ticks[0]();
    assert.equal(element("download-speed").textContent, "4.00");
    assert.equal(element("upload-speed").textContent, "2.00");
    assert.equal(element("webrtc-fps").textContent, "24.5");
    assert.equal(element("webrtc-packet-loss").textContent, "4");
    assert.equal(manager.lastBytesReceived, 12288);
    assert.equal(manager.lastBytesSent, 6144);

    // Tick 4: summed byte overflow and NaN performance.now() stay finite and leave counters intact.
    now = NaN;
    currentStats = new Map([
        ["in-1", { type: "inbound-rtp", kind: "video", bytesReceived: 1e308, packetsLost: 1e308, framesPerSecond: Infinity }],
        ["in-2", { type: "inbound-rtp", kind: "audio", bytesReceived: 1e308, packetsLost: 1e308 }],
        ["out-1", { type: "outbound-rtp", kind: "audio", bytesSent: 1e308 }],
        ["out-2", { type: "outbound-rtp", kind: "video", bytesSent: 1e308 }],
    ]);
    await ticks[0]();
    assert.equal(element("download-speed").textContent, "0.00");
    assert.equal(element("upload-speed").textContent, "0.00");
    assert.equal(element("webrtc-fps").textContent, "--");
    assert.equal(element("webrtc-packet-loss").textContent, "0");
    assert.equal(manager.lastBytesReceived, 12288);
    assert.equal(manager.lastBytesSent, 6144);
    assert.equal(manager.lastStatsTimeMs, 6000);

    // Tick 5: null report entries and null stats maps are ignored without warnings.
    now = 8000;
    currentStats = new Map([["null-r", null]]);
    await ticks[0]();
    currentStats = null;
    await ticks[0]();
    assert.equal(element("download-speed").textContent, "0.00");
    assert.equal(element("upload-speed").textContent, "0.00");
    assert.equal(element("webrtc-fps").textContent, "--");
    assert.equal(element("webrtc-packet-loss").textContent, "0");
    assert.deepEqual(warnings, []);
    manager.close();
});

test("G3RtcWebRtcManager methods work without a global document", async () => {
    for (const extraGlobals of [{}, { document: null }]) {
        const ticks = [];
        const warnings = [];
        let now = 0;
        class FakePeerConnection {
            constructor() {
                this.iceGatheringState = "complete";
                this.connectionState = "connected";
                this.localDescription = { sdp: "v=0\r\n" };
            }
            createDataChannel() { return { close() {} }; }
            addTransceiver() { return { sender: { replaceTrack: async () => {} }, receiver: { track: {} }, mid: "0" }; }
            async setLocalDescription() {}
            async setRemoteDescription() {}
            async getStats() {
                return new Map([
                    ["in", { type: "inbound-rtp", kind: "video", bytesReceived: 2048, packetsLost: 1, framesPerSecond: 25 }],
                    ["out", { type: "outbound-rtp", kind: "audio", bytesSent: 1024 }],
                ]);
            }
            close() {}
        }
        const context = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            ...extraGlobals,
            RTCPeerConnection: FakePeerConnection,
            MediaStream: class { addTrack() {} },
            randomId: () => "id",
            setTimeout: () => 1,
            clearTimeout() {},
            setInterval: (fn) => ticks.push(fn),
            clearInterval() {},
            performance: { now: () => now },
            console: { warn: (...args) => warnings.push(args.join(" ")), log() {}, error() {} },
        });
        context.G3RtcWebRtcManager.showState("connecting");
        const manager = new context.G3RtcWebRtcManager(null);
        await manager.initiateSession();
        await manager.completeSession("v=0\r\n");
        now = 2000;
        await ticks[0]();
        assert.equal(manager.lastBytesReceived, 2048);
        assert.equal(manager.lastBytesSent, 1024);
        manager.close({ markClosed: false });
        manager.close();
        assert.deepEqual(warnings, []);
    }
});

test("LiveAudioInputManager.connectMicrophone() clamps intervalMs and freezes the hidden-tab backstop threshold", async () => {
    const { manager, requests, intervals } = audioInputWithPendingMic();
    const sentSamples = [];
    manager.onNewAudioRecordingChunk = (b64) => sentSamples.push(Buffer.from(b64, "base64").length / 2);
    const quantum = () => manager.processor.port.onmessage({ data: new Int16Array(128).fill(1) });
    let reqIndex = 0;

    const cases = [
        [0, 200],
        [-100, 200],
        [NaN, 200],
        [Infinity, 200],
        [-Infinity, 200],
        ["abc", 200],
        ["", 200],
        [null, 200],
        [undefined, 200],
        [true, 200],
        [{}, 200],
        [Symbol("ms"), 200],
        [{ valueOf() { throw new Error("boom"); } }, 200],
        [1, 20],
        [5, 20],
        ["10", 20],
        [2000, 1000],
        [2 ** 31, 1000],
        [1e20, 1000],
        ["9999999", 1000],
        [" 250 ", 250],
        [199.6, 200],
    ];
    for (const [raw, expected] of cases) {
        manager.intervalMs = raw;
        const connecting = manager.connectMicrophone();
        requests[reqIndex++].grant();
        await connecting;
        assert.equal(manager.intervalMs, expected, `intervalMs=${String(raw)} normalized`);
        assert.deepEqual(
            [...intervals].map((id) => id.ms),
            [expected],
            `intervalMs=${String(raw)} scheduled`
        );
        // Backstop threshold is 2 * expected * 16000 / 1000 samples (ceil(threshold / 128) quanta).
        const threshold = (2 * expected * 16000) / 1000;
        const quantaToFlush = Math.ceil(threshold / 128);
        sentSamples.length = 0;
        for (let i = 0; i < quantaToFlush - 1; i++) quantum();
        assert.deepEqual(sentSamples, [], `intervalMs=${String(raw)} must not flush early`);
        quantum();
        assert.deepEqual(sentSamples, [quantaToFlush * 128], `intervalMs=${String(raw)} flushes at backstop`);
        manager.disconnectMicrophone();
    }

    // Mutating intervalMs while getUserMedia is pending is still clamped before arming.
    manager.intervalMs = 200;
    const pendingConnect = manager.connectMicrophone();
    manager.intervalMs = 2 ** 31;
    requests[reqIndex].grant();
    await pendingConnect;
    assert.equal(manager.intervalMs, 1000);
    assert.deepEqual([...intervals].map((id) => id.ms), [1000]);

    // Mutating intervalMs after connectMicrophone() does not poison the active backstop threshold.
    manager.intervalMs = NaN;
    sentSamples.length = 0;
    for (let i = 0; i < 249; i++) quantum();
    assert.deepEqual(sentSamples, []);
    quantum();
    assert.deepEqual(sentSamples, [32000]);
    manager.intervalMs = 0;
    sentSamples.length = 0;
    quantum();
    assert.deepEqual(sentSamples, []);
    manager.disconnectMicrophone();
});

test("LiveFrameSource.startSendingFrames() clamps intervalMs for camera and screen sources", async () => {
    const devices = pendingMediaDevices();
    const intervals = new Set();
    const context = loadScript("live-media-manager.js", ["LiveVideoManager", "LiveScreenManager"], {
        navigator: {
            mediaDevices: {
                getUserMedia: (c) => devices.mediaDevices.getUserMedia(c),
                getDisplayMedia: (c) => devices.mediaDevices.getUserMedia(c),
            },
        },
        setInterval: (callback, ms) => {
            const id = { ms, callback };
            intervals.add(id);
            return id;
        },
        clearInterval: (id) => intervals.delete(id),
    });
    const video = { srcObject: null };
    const canvas = { getContext: () => ({}) };
    const camera = new context.LiveVideoManager(video, canvas);
    const screen = new context.LiveScreenManager(video, canvas);

    const cases = [
        [0, 400],
        [-100, 400],
        [NaN, 400],
        [Infinity, 400],
        [-Infinity, 400],
        ["abc", 400],
        ["", 400],
        [null, 400],
        [undefined, 400],
        [true, 400],
        [{}, 400],
        [Symbol("ms"), 400],
        [{ valueOf() { throw new Error("boom"); } }, 400],
        [1, 100],
        [50, 100],
        ["10", 100],
        [120000, 60000],
        [2 ** 31, 60000],
        [1e20, 60000],
        ["9999999", 60000],
        [1500, 1500],
        [" 2500 ", 2500],
        [499.6, 500],
    ];
    let reqIndex = 0;
    for (const [raw, expected] of cases) {
        // Camera via _attach(..., sendFrames: true)
        camera.intervalMs = raw;
        const starting = camera.startWebcam({ sendFrames: true });
        devices.requests[reqIndex++].grant();
        await starting;
        assert.equal(camera.intervalMs, expected, `camera intervalMs=${String(raw)} normalized`);
        assert.deepEqual([...intervals].map((id) => id.ms), [expected], `camera intervalMs=${String(raw)} scheduled`);
        camera.stopWebcam();
        assert.equal(intervals.size, 0);

        // Screen via startCapture({ sendFrames: false }) then deferred startSendingFrames()
        screen.intervalMs = raw;
        const capturing = screen.startCapture({ sendFrames: false });
        devices.requests[reqIndex++].grant();
        assert.equal(await capturing, true);
        assert.equal(intervals.size, 0);
        screen.startSendingFrames();
        assert.equal(screen.intervalMs, expected, `screen intervalMs=${String(raw)} normalized`);
        assert.deepEqual([...intervals].map((id) => id.ms), [expected], `screen intervalMs=${String(raw)} scheduled`);
        screen.stopCapture();
        assert.equal(intervals.size, 0);
    }
});

test("LiveVideoOutputManager.processQueue() skips trimming and appending on updateend after failPlayback()", () => {
    const { manager, fake, video, errors } = videoOutputWithFakeMediaSource();
    manager.maxQueuedBytes = 10;
    manager.initMediaSource();
    const mediaSource = fake.mediaSources[0];
    mediaSource.open();
    const sb = mediaSource.sourceBuffer;

    // Chunk 1 appends and leaves the SourceBuffer busy (updating = true).
    manager.playVideoChunk("AQIDBA==", "video/mp4"); // 4 bytes
    assert.equal(sb.appended.length, 1);
    sb.updating = true;

    // Playhead advances past 2 * VIDEO_BACK_BUFFER_S so trimBufferIfLarge() would remove.
    fake.buffered = [0, 25];
    video.currentTime = 25;

    // Overflow maxQueuedBytes while the append is still in flight -> failPlayback().
    manager.playVideoChunk("AQIDBA==", "video/mp4"); // 4 bytes queued
    manager.playVideoChunk("AQIDBAQFBgc=", "video/mp4"); // +8 bytes -> 12 > 10 -> failPlayback()
    assert.equal(manager.playbackFailed, true);
    assert.equal(errors.length, 1);
    assert.deepEqual(sb.removed, []);

    // In-flight append finishes and fires updateend -> processQueue() must be a no-op.
    sb.finishUpdate();
    assert.deepEqual(sb.removed, []);
    assert.equal(sb.appended.length, 1);
    assert.equal(errors.length, 1);

    // Direct processQueue() calls after failure (even if readyState changes) stay no-ops.
    mediaSource.readyState = "ended";
    manager.processQueue();
    assert.deepEqual(sb.removed, []);
    assert.equal(errors.length, 1);

    // A subsequent stream via initMediaSource() resets playbackFailed and works normally.
    fake.buffered = null;
    video.currentTime = 0;
    manager.initMediaSource();
    const nextMediaSource = fake.mediaSources[1];
    nextMediaSource.open();
    manager.playVideoChunk("AQIDBA==", "video/mp4");
    assert.equal(manager.playbackFailed, false);
    assert.equal(nextMediaSource.sourceBuffer.appended.length, 1);
});

test("LiveAudioOutputManager.resume() bumps generation when clearing backoff so stale rejections don't report into the new session", async () => {
    const { manager, fake } = audioOutputWithFakeContexts();
    const reports = [];
    manager.onPlayerError = (message) => reports.push(message);
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
        // 1. Initial load failure puts manager in backoff (this.failed set, audioContext/ready null).
        fake.failNextLoad = true;
        manager.resumeContext();
        await settle();
        assert.notEqual(manager.failed, null);
        assert.equal(manager.audioContext, null);
        assert.equal(manager.ready, null);
        assert.equal(manager.crashReported, false);
        assert.deepEqual(reports, []);

        // A chunk arrives during backoff, attaching a rejection handler, before resume() runs synchronously.
        const genBeforeResume = manager.generation;
        manager.playAudioChunk(AUDIO_CHUNK);
        manager.resume();
        assert.equal(manager.generation, genBeforeResume + 1);
        assert.equal(manager.failed, null);
        assert.equal(manager.retryAt, 0);
        await settle();

        assert.notEqual(manager.workletNode, null);
        assert.deepEqual(reports, []);
        assert.equal(manager.crashReported, false);

        // 2. Worklet crash sets this.failed and crashReported = true; a chunk queued during crash backoff
        // right before a synchronous resume() must not report into the newly resumed session either.
        manager.workletNode.onprocessorerror(new Event("processorerror"));
        assert.equal(reports.length, 1);
        assert.notEqual(manager.failed, null);
        assert.equal(manager.crashReported, true);

        const genBeforeCrashResume = manager.generation;
        manager.playAudioChunk(AUDIO_CHUNK);
        manager.resume();
        assert.equal(manager.generation, genBeforeCrashResume + 1);
        await settle();

        assert.notEqual(manager.workletNode, null);
        assert.equal(reports.length, 1);
        assert.equal(manager.crashReported, false);

        // 3. On a healthy active player (this.failed === null), resume() keeps generation unchanged so
        // chunks queued right before resume() still play.
        const healthyGen = manager.generation;
        const postedBefore = manager.workletNode.posted.length;
        manager.playAudioChunk(AUDIO_CHUNK);
        manager.resume();
        assert.equal(manager.generation, healthyGen);
        await settle();
        assert.equal(manager.workletNode.posted.length, postedBefore + 1);
        assert.deepEqual(unhandled, []);
    } finally {
        manager.close();
        process.off("unhandledRejection", onUnhandled);
    }
});

test("LiveVideoOutputManager and avatar DOM helpers tolerate an absent or partial document", () => {
    const errors = [];
    const g = loadScript(
        "live-media-manager.js",
        ["LiveVideoOutputManager", "getAvatarVideoElement", "getAvatarFrameElement"],
        {
            window: {
                MediaSource: class {
                    static isTypeSupported() {
                        return true;
                    }
                },
                atob,
            },
            URL: { createObjectURL: () => "blob:1", revokeObjectURL() {} },
            console: {
                error: (...args) => errors.push(args.join(" ")),
                warn() {},
                log() {},
            },
        }
    );

    assert.equal(g.getAvatarVideoElement(), null);
    assert.equal(g.getAvatarFrameElement(), null);

    const manager = new g.LiveVideoOutputManager();
    const userErrors = [];
    manager.onPlaybackError = (message) => userErrors.push(message);

    assert.doesNotThrow(() => manager.hideAvatarFrame());
    assert.doesNotThrow(() => manager.initMediaSource());
    assert.equal(manager.playbackFailed, true);
    assert.deepEqual(userErrors, []);
    assert.ok(errors.some((line) => line.includes("video_player element not found")));
    assert.doesNotThrow(() => manager.playVideoChunk("AQID", "image/jpeg"));
    assert.doesNotThrow(() => manager.resetPlayer());
    assert.equal(manager.playbackFailed, false);

    // attachVideoListeners(null) is a no-op and does not flip videoListenersAttached.
    assert.doesNotThrow(() => manager.attachVideoListeners(null));
    assert.equal(manager.videoListenersAttached, false);

    const listeners = {};
    const videoEl = {
        addEventListener: (type, fn) => {
            listeners[type] = fn;
        },
    };
    manager.attachVideoListeners(videoEl);
    assert.equal(manager.videoListenersAttached, true);
    assert.doesNotThrow(() => listeners.waiting());
    assert.doesNotThrow(() => listeners.playing());

    // Partial document with getElementById returning a video element but no createElement().
    const videoWithParent = { style: { display: "block" }, parentElement: { appendChild() {} } };
    const partial = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
        document: {
            getElementById: (id) => (id === "video_player" ? videoWithParent : null),
        },
        window: { atob },
    });
    const partialManager = new partial.LiveVideoOutputManager();
    assert.doesNotThrow(() => partialManager.playVideoChunk("AQID", "image/jpeg"));
    assert.equal(videoWithParent.style.display, "none");
});

test("LiveVideoManager.startWebcam(null) and LiveScreenManager.startCapture(null) fall back to default options", async () => {
    const devices = pendingMediaDevices();
    const intervals = new Set();
    const { LiveVideoManager, LiveScreenManager } = loadScript(
        "live-media-manager.js",
        ["LiveVideoManager", "LiveScreenManager"],
        {
            navigator: {
                mediaDevices: {
                    getUserMedia: (c) => devices.mediaDevices.getUserMedia(c),
                    getDisplayMedia: (c) => devices.mediaDevices.getUserMedia(c),
                },
            },
            setInterval: (fn, ms) => {
                const handle = { fn, ms };
                intervals.add(handle);
                return handle;
            },
            clearInterval: (handle) => intervals.delete(handle),
        }
    );
    const canvas = { getContext: () => ({ drawImage() {} }) };
    const camVideo = { srcObject: null };
    const screenVideo = { srcObject: null };
    const camera = new LiveVideoManager(camVideo, canvas);
    const screen = new LiveScreenManager(screenVideo, canvas);

    const camStarting = camera.startWebcam(null);
    devices.requests[0].grant();
    await camStarting;
    assert.ok(camera.stream);
    assert.equal(camVideo.srcObject, camera.stream);
    assert.equal(intervals.size, 1);
    camera.stopWebcam();
    assert.equal(intervals.size, 0);

    const screenStarting = screen.startCapture(null);
    devices.requests[1].grant();
    assert.equal(await screenStarting, true);
    assert.ok(screen.stream);
    assert.equal(screenVideo.srcObject, screen.stream);
    assert.equal(intervals.size, 1);
    screen.stopCapture();
    assert.equal(intervals.size, 0);
});

test("LiveVideoOutputManager falls back to default byte caps on NaN, non-finite, non-positive, or non-numeric limits", () => {
    const DEFAULT_QUEUE_CAP = 16 * 1024 * 1024;
    const DEFAULT_RECORD_CAP = 512 * 1024 * 1024;
    const badLimits = [NaN, Infinity, -Infinity, 0, -1, -2 * 1024 * 1024, null, undefined, "100", {}];

    for (const bad of badLimits) {
        // 1. maxQueuedBytes falls back to 16 MiB: small chunks don't fail prematurely,
        //    and crossing 16 MiB still enforces the cap (no NaN/Infinity bypass).
        const logged = [];
        const { LiveVideoOutputManager } = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
            window: { atob },
            console: {
                error: (...args) => logged.push(args.join(" ")),
                warn() {},
                log() {},
            },
        });
        const queueMgr = new LiveVideoOutputManager();
        const queueErrors = [];
        queueMgr.onPlaybackError = (message) => queueErrors.push(message);
        queueMgr.maxQueuedBytes = bad;

        queueMgr.playVideoChunk("AQIDBA==", "video/mp4"); // 4 bytes
        assert.equal(queueMgr.playbackFailed, false, `maxQueuedBytes=${String(bad)} must not fail on 4 bytes`);
        assert.equal(queueMgr.queuedBytes, 4);
        assert.deepEqual(queueErrors, []);

        queueMgr.queuedBytes = DEFAULT_QUEUE_CAP - 2;
        queueMgr.playVideoChunk("AQIDBA==", "video/mp4"); // +4 bytes > 16 MiB
        assert.equal(queueMgr.playbackFailed, true, `maxQueuedBytes=${String(bad)} must enforce 16 MiB cap`);
        assert.equal(queueErrors.length, 1);
        assert.ok(
            logged.some((line) => line.includes(`exceeded ${DEFAULT_QUEUE_CAP} bytes`)),
            `expected default cap in error log for maxQueuedBytes=${String(bad)}, got ${JSON.stringify(logged)}`
        );

        // 2. maxRecordedBytes falls back to 512 MiB: small chunks record normally without
        //    negative MB messages, and crossing 512 MiB triggers the 512 MB limit notice.
        const recMgr = new LiveVideoOutputManager();
        const limitMessages = [];
        recMgr.recordingEnabled = true;
        recMgr.onRecordingLimit = (message) => limitMessages.push(message);
        recMgr.maxRecordedBytes = bad;

        recMgr.playVideoChunk("AQIDBA==", "video/mp4"); // 4 bytes
        assert.equal(recMgr.recordingLimitReached, false, `maxRecordedBytes=${String(bad)} must not trip on 4 bytes`);
        assert.equal(recMgr.recordedBytes, 4);
        assert.deepEqual(limitMessages, []);

        recMgr.recordedBytes = DEFAULT_RECORD_CAP - 2;
        recMgr.playVideoChunk("AQIDBA==", "video/mp4"); // +4 bytes > 512 MiB
        assert.equal(recMgr.recordingLimitReached, true, `maxRecordedBytes=${String(bad)} must enforce 512 MiB cap`);
        assert.equal(limitMessages.length, 1);
        assert.match(limitMessages[0], /Stopped saving the avatar video at 512 MB/);
    }
});

test("G3RtcWebRtcManager.applyG3rtcAttributesToSdp and fixAnswerSdp tolerate non-string SDP and missing map", () => {
    const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {});
    const validSdp = "v=0\r\na=mid:0\r\na=candidate: 1 udp 1 1.2.3.4 9 typ host\r\n";

    for (const badSdp of [null, undefined, 123, {}, []]) {
        assert.equal(G3RtcWebRtcManager.fixAnswerSdp(badSdp), "");
        assert.equal(G3RtcWebRtcManager.applyG3rtcAttributesToSdp(badSdp, new Map([["0", "g1"]])), "");
    }
    for (const badMap of [null, undefined, {}, "not-a-map", 42]) {
        assert.equal(G3RtcWebRtcManager.applyG3rtcAttributesToSdp(validSdp, badMap), validSdp);
    }
    // Valid inputs keep working identically.
    assert.equal(
        G3RtcWebRtcManager.applyG3rtcAttributesToSdp("v=0\r\na=mid:0\r\n", new Map([["0", "g1"]])),
        "v=0\r\na=mid:0\r\na=g3rtc-attrs group-id:g1\r\n"
    );
    assert.equal(
        G3RtcWebRtcManager.fixAnswerSdp("a=candidate: 1 udp 1 1.2.3.4 9 typ host"),
        "a=candidate:0 1 udp 1 1.2.3.4 9 typ host"
    );
});

test("LiveFrameSource tolerates null preview elements and LiveVideoManager.startWebcam propagates boolean attach status", async () => {
    const intervals = new Set();
    const { LiveVideoManager, LiveScreenManager } = loadScript(
        "live-media-manager.js",
        ["LiveVideoManager", "LiveScreenManager"],
        {
            setInterval: (fn, ms) => {
                const handle = { fn, ms };
                intervals.add(handle);
                return handle;
            },
            clearInterval: (handle) => intervals.delete(handle),
        }
    );

    const fakeTrack = (readyState = "live") => ({
        readyState,
        stopped: false,
        stop() {
            this.stopped = true;
            this.readyState = "ended";
        },
        addEventListener() {},
    });
    const makeStream = (...tracks) => ({
        getVideoTracks: () => tracks,
        getTracks: () => tracks,
    });

    // Null canvas element does not throw in constructor, _attach, captureFrameB64, or _detach.
    const videoEl = { srcObject: null, videoWidth: 640, videoHeight: 480 };
    const noCanvasCam = new LiveVideoManager(videoEl, null);
    assert.equal(noCanvasCam.ctx, null);
    const s1 = makeStream(fakeTrack());
    assert.equal(noCanvasCam._attach(s1, true), true);
    assert.equal(videoEl.srcObject, s1);
    assert.equal(noCanvasCam.captureFrameB64(), "");
    noCanvasCam.stopWebcam();
    assert.equal(videoEl.srcObject, null);
    assert.equal(noCanvasCam.stream, null);
    assert.equal(intervals.size, 0);

    // Null video element does not throw in _attach, captureFrameB64, or _detach.
    const canvas = {
        width: 0,
        height: 0,
        getContext: () => ({ drawImage() {} }),
        toDataURL: () => "data:image/jpeg;base64,AA==",
    };
    const noVideoScreen = new LiveScreenManager(null, canvas);
    const t2 = fakeTrack();
    const s2 = makeStream(t2);
    assert.equal(noVideoScreen._attach(s2, true), true);
    assert.equal(noVideoScreen.captureFrameB64(), "");
    noVideoScreen.stopCapture();
    assert.equal(t2.stopped, true);
    assert.equal(noVideoScreen.stream, null);
    assert.equal(intervals.size, 0);

    // LiveVideoManager.startWebcam() returns boolean matching _attach() / already-started / superseded states.
    const devices = pendingMediaDevices();
    const g = loadScript("live-media-manager.js", ["LiveVideoManager"], {
        navigator: { mediaDevices: devices.mediaDevices },
    });
    const cam = new g.LiveVideoManager({ srcObject: null }, null);
    const endedCalls = [];
    cam.onEnded = (t) => endedCalls.push(t);

    // Already-ended track -> returns false and invokes onEnded.
    const endedReq = cam.startWebcam({ sendFrames: false });
    devices.requests[0].track.readyState = "ended";
    devices.requests[0].grant();
    assert.equal(await endedReq, false);
    assert.equal(cam.stream, null);
    assert.equal(endedCalls.length, 1);

    // Superseded before grant -> returns false and stops track.
    const supersededReq = cam.startWebcam({ sendFrames: false });
    cam.stopWebcam();
    devices.requests[1].grant();
    assert.equal(await supersededReq, false);
    assert.equal(devices.requests[1].track.readyState, "ended");

    // Superseded before denial -> returns false without throwing.
    const deniedSupersededReq = cam.startWebcam({ sendFrames: false });
    cam.stopWebcam();
    devices.requests[2].deny("NotAllowedError");
    assert.equal(await deniedSupersededReq, false);

    // Live track -> returns true; second call while already started -> returns true.
    const liveReq = cam.startWebcam({ sendFrames: false });
    devices.requests[3].grant();
    assert.equal(await liveReq, true);
    assert.equal(await cam.startWebcam({ sendFrames: false }), true);
    cam.stopWebcam();
});

test("throwing track.stop() in LiveFrameSource._detach() and G3RtcWebRtcManager.stopMicrophone() still finishes cleanup", async () => {
    const errors = [];
    const { LiveVideoManager, G3RtcWebRtcManager } = loadScript(
        "live-media-manager.js",
        ["LiveVideoManager", "G3RtcWebRtcManager"],
        {
            console: {
                error: (...args) => errors.push(args.join(" ")),
                log() {},
                warn() {},
            },
        }
    );

    const throwingTrack = (readyState = "live") => ({
        readyState,
        stop() {
            throw new Error("stop boom");
        },
        addEventListener() {},
    });
    const siblingTrack = (readyState = "live") => ({
        readyState,
        stopped: false,
        stop() {
            this.stopped = true;
            this.readyState = "ended";
        },
        addEventListener() {},
    });

    // 1. LiveFrameSource._detach() clears stream, clears preview srcObject, and stops sibling tracks.
    const videoEl = { srcObject: null };
    const cam = new LiveVideoManager(videoEl, null);
    const badVid = throwingTrack();
    const okVid = siblingTrack();
    const vidStream = {
        getVideoTracks: () => [badVid, okVid],
        getTracks: () => [badVid, okVid],
    };
    assert.equal(cam._attach(vidStream, false), true);
    assert.equal(videoEl.srcObject, vidStream);
    assert.doesNotThrow(() => cam.stopWebcam());
    assert.equal(cam.stream, null);
    assert.equal(videoEl.srcObject, null);
    assert.equal(okVid.stopped, true);

    // 2. LiveFrameSource._attach() with an already-ended track and throwing sibling stop() still calls onEnded and returns false.
    const badEnded = throwingTrack("ended");
    const okEnded = siblingTrack("live");
    const endedCallbacks = [];
    cam.onEnded = (t) => endedCallbacks.push(t);
    const endedStream = {
        getVideoTracks: () => [badEnded, okEnded],
        getTracks: () => [badEnded, okEnded],
    };
    assert.equal(cam._attach(endedStream, false), false);
    assert.equal(okEnded.stopped, true);
    assert.deepEqual(endedCallbacks, [badEnded]);

    // 3. G3RtcWebRtcManager.stopMicrophone() clears micStream, stops sibling tracks, and calls audioSender.replaceTrack(null).
    const rtc = new G3RtcWebRtcManager(null);
    const badMic = throwingTrack();
    const okMic = siblingTrack();
    rtc.micStream = {
        getAudioTracks: () => [badMic, okMic],
        getTracks: () => [badMic, okMic],
    };
    const replaced = [];
    rtc.audioSender = {
        replaceTrack(track) {
            replaced.push(track);
            return Promise.resolve();
        },
    };
    assert.doesNotThrow(() => rtc.stopMicrophone());
    assert.equal(rtc.micStream, null);
    assert.equal(okMic.stopped, true);
    assert.deepEqual(replaced, [null]);
    assert.ok(errors.length >= 3);
});

test("G3RtcWebRtcManager stopMicrophone, detachVideoStream, and close survive sync throws and non-Promise replaceTrack(null)", async () => {
    const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"]);

    for (const mode of ["sync-throw", "undefined-return", "plain-return", "missing-fn", "async-reject"]) {
        const videoEl = { srcObject: { id: "remote" } };
        const rtc = new G3RtcWebRtcManager(videoEl);
        let dataChannelClosed = false;
        let pcClosed = false;
        let sendersDroppedNotified = 0;
        let videoSenderCalled = false;

        rtc.dataChannel = { close() { dataChannelClosed = true; } };
        rtc.pc = { close() { pcClosed = true; } };
        rtc.remoteStream = { id: "remote" };
        rtc.videoTrack = { id: "cam" };
        rtc.onSendersDropped.add(() => sendersDroppedNotified++);

        const makeSender = (onCall) => {
            if (mode === "missing-fn") return {};
            return {
                replaceTrack(track) {
                    assert.equal(track, null);
                    if (onCall) onCall();
                    if (mode === "sync-throw") throw new Error("InvalidStateError");
                    if (mode === "undefined-return") return undefined;
                    if (mode === "plain-return") return { ok: true };
                    return Promise.reject(new Error("async reject"));
                },
            };
        };

        rtc.audioSender = makeSender();
        rtc.videoSender = makeSender(() => { videoSenderCalled = true; });

        assert.doesNotThrow(() => rtc.close(), `close() should not throw in mode ${mode}`);
        if (mode !== "missing-fn") {
            assert.equal(videoSenderCalled, true, `videoSender.replaceTrack(null) should still run in mode ${mode}`);
        }
        assert.equal(rtc.videoTrack, null, `videoTrack cleared in mode ${mode}`);
        assert.equal(dataChannelClosed, true, `dataChannel.close() ran in mode ${mode}`);
        assert.equal(pcClosed, true, `pc.close() ran in mode ${mode}`);
        assert.equal(rtc.audioSender, null, `audioSender cleared in mode ${mode}`);
        assert.equal(rtc.videoSender, null, `videoSender cleared in mode ${mode}`);
        assert.equal(rtc.remoteStream, null, `remoteStream cleared in mode ${mode}`);
        assert.equal(videoEl.srcObject, null, `videoEl.srcObject cleared in mode ${mode}`);
        assert.equal(sendersDroppedNotified, 1, `onSendersDropped notified in mode ${mode}`);
    }

    // Flush microtasks so async-reject mode proves no unhandled rejection escapes.
    await Promise.resolve();
});

test("LiveAudioInputManager.connectMicrophone() superseded grant finishes cleanup when track.stop() or getTracks() throws", async () => {
    const errors = [];
    const contexts = [];
    const pendingGrants = [];

    class FakeAudioContext {
        constructor() {
            this.state = "running";
            this.closeCalls = 0;
            this.audioWorklet = { addModule: async () => {} };
            contexts.push(this);
        }
        close() {
            this.closeCalls++;
            this.state = "closed";
            return Promise.resolve();
        }
    }

    const { LiveAudioInputManager } = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
        AudioContext: FakeAudioContext,
        setInterval() {
            return 1;
        },
        clearInterval() {},
        navigator: {
            mediaDevices: {
                getUserMedia() {
                    return new Promise((resolve) => pendingGrants.push(resolve));
                },
            },
        },
        console: {
            error: (...args) => errors.push(args.join(" ")),
            log() {},
            warn() {},
        },
    });

    // 1. First track throws in stop(): sibling track still stops, context closes, promise resolves cleanly.
    const manager = new LiveAudioInputManager();
    const first = manager.connectMicrophone();
    // Bump generation while the AudioContext is still referenced to confirm
    // the superseded branch also clears and closes audioContext after track.stop() throws.
    manager.generation++;
    const siblingStopped = [];
    pendingGrants[0]({
        getTracks: () => [
            {
                stop() {
                    throw new Error("stop boom");
                },
            },
            {
                stop() {
                    siblingStopped.push("second");
                },
            },
        ],
    });
    await assert.doesNotReject(first);
    assert.deepEqual(siblingStopped, ["second"]);
    assert.equal(manager.audioContext, null);
    assert.equal(contexts[0].state, "closed");
    assert.equal(contexts[0].closeCalls, 1);

    // 2. disconnectMicrophone() while getUserMedia is pending, then throwing track.stop():
    // sibling track still stops and promise resolves cleanly without affecting later state.
    const second = manager.connectMicrophone();
    manager.disconnectMicrophone();
    assert.equal(contexts[1].state, "closed");
    const siblingStopped2 = [];
    pendingGrants[1]({
        getTracks: () => [
            {
                stop() {
                    throw new Error("stop boom 2");
                },
            },
            {
                stop() {
                    siblingStopped2.push("second-2");
                },
            },
        ],
    });
    await assert.doesNotReject(second);
    assert.deepEqual(siblingStopped2, ["second-2"]);

    // 3. stream.getTracks() throws on a superseded grant: context still closes and promise resolves cleanly.
    const third = manager.connectMicrophone();
    manager.generation++;
    pendingGrants[2]({
        getTracks() {
            throw new Error("getTracks boom");
        },
    });
    await assert.doesNotReject(third);
    assert.equal(manager.audioContext, null);
    assert.equal(contexts[2].state, "closed");
    assert.equal(contexts[2].closeCalls, 1);
    assert.ok(errors.length >= 3);
});

test("LiveVideoOutputManager and G3RtcWebRtcManager catch throwing and ignore non-function callbacks", async () => {
    const loggedErrors = [];
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
        const chunkBytes = Buffer.from(VIDEO_CHUNK, "base64").length;
        const makeMediaEnv = (playRejection = null) => {
            const appended = [];
            const msListeners = {};
            class FakeMediaSource {
                static isTypeSupported() {
                    return true;
                }
                constructor() {
                    this.readyState = "open";
                }
                addEventListener(type, fn) {
                    (msListeners[type] ||= []).push(fn);
                }
                addSourceBuffer() {
                    return {
                        updating: false,
                        buffered: { length: 0 },
                        addEventListener() {},
                        appendBuffer: (buf) => appended.push(buf),
                    };
                }
                endOfStream() {}
            }
            const video = {
                style: {},
                src: null,
                addEventListener() {},
                play() {
                    return playRejection ? Promise.reject(playRejection) : Promise.resolve();
                },
                pause() {},
                load() {},
                getAttribute: (name) => (name === "src" ? video.src : null),
                removeAttribute: (name) => {
                    if (name === "src") video.src = null;
                },
            };
            const { LiveVideoOutputManager } = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
                window: { MediaSource: FakeMediaSource, atob },
                document: { getElementById: (id) => (id === "video_player" ? video : null) },
                URL: { createObjectURL: () => "blob:1", revokeObjectURL() {} },
                console: {
                    error: (...args) => loggedErrors.push(args.join(" ")),
                    warn() {},
                    log() {},
                },
            });
            const manager = new LiveVideoOutputManager();
            return {
                manager,
                appended,
                open: () => (msListeners.sourceopen || []).forEach((fn) => fn()),
            };
        };

        // 1. Throwing onRecordingLimit still finishes recording AND queues/appends the MP4 chunk.
        const recThrow = makeMediaEnv();
        recThrow.manager.recordingEnabled = true;
        recThrow.manager.maxRecordedBytes = chunkBytes;
        let recThis = null;
        recThrow.manager.onRecordingLimit = function () {
            recThis = this;
            throw new Error("recording limit boom");
        };
        recThrow.manager.initMediaSource();
        recThrow.open();
        recThrow.manager.playVideoChunk(VIDEO_CHUNK, "video/mp4");
        assert.doesNotThrow(() => recThrow.manager.playVideoChunk(VIDEO_CHUNK, "video/mp4"));
        assert.equal(recThis, recThrow.manager);
        assert.equal(recThrow.manager.recordingLimitReached, true);
        assert.equal(recThrow.manager.getRecordings().length, 1);
        assert.equal(recThrow.appended.length, 2);
        assert.ok(loggedErrors.some((line) => line.includes("onRecordingLimit")));

        // Non-function onRecordingLimit is ignored without blocking playback.
        const recNull = makeMediaEnv();
        recNull.manager.recordingEnabled = true;
        recNull.manager.maxRecordedBytes = chunkBytes;
        recNull.manager.onRecordingLimit = null;
        recNull.manager.initMediaSource();
        recNull.open();
        recNull.manager.playVideoChunk(VIDEO_CHUNK, "video/mp4");
        assert.doesNotThrow(() => recNull.manager.playVideoChunk(VIDEO_CHUNK, "video/mp4"));
        assert.equal(recNull.manager.recordingLimitReached, true);
        assert.equal(recNull.appended.length, 2);

        // 2. Throwing and non-function onPlaybackError do not escape failPlayback().
        const errThrow = makeMediaEnv();
        errThrow.manager.onPlaybackError = () => {
            throw new Error("playback error boom");
        };
        assert.doesNotThrow(() => errThrow.manager.failPlayback("detail", "user msg"));
        assert.equal(errThrow.manager.playbackFailed, true);
        assert.equal(errThrow.manager.chunkQueue.length, 0);
        assert.ok(loggedErrors.some((line) => line.includes("onPlaybackError")));

        const errNull = makeMediaEnv();
        errNull.manager.onPlaybackError = "not-a-function";
        assert.doesNotThrow(() => errNull.manager.failPlayback("detail", "user msg"));
        assert.equal(errNull.manager.playbackFailed, true);

        // 3. Throwing, async-rejecting, and non-function onAutoplayBlocked in LiveVideoOutputManager.
        const notAllowed = () => Object.assign(new Error("autoplay blocked"), { name: "NotAllowedError" });
        const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
        for (const cb of [
            () => {
                throw new Error("mse autoplay boom");
            },
            async () => {
                throw new Error("mse autoplay async boom");
            },
            null,
        ]) {
            const env = makeMediaEnv(notAllowed());
            env.manager.onAutoplayBlocked = cb;
            env.manager.initMediaSource();
        }
        await settle();
        assert.equal(unhandled.length, 0);
        assert.ok(loggedErrors.some((line) => line.includes("mse autoplay boom")));
        assert.ok(loggedErrors.some((line) => line.includes("mse autoplay async boom")));

        // 4. Throwing, async-rejecting, and non-function onAutoplayBlocked in G3RtcWebRtcManager.
        class FakePeerConnection {
            constructor() {
                this.iceGatheringState = "complete";
                this.connectionState = "connected";
                this.localDescription = { sdp: "v=0\r\n" };
            }
            addEventListener() {}
            removeEventListener() {}
            createDataChannel() {
                return { close() {} };
            }
            addTransceiver(kind, { direction }) {
                return { kind, direction, sender: { replaceTrack: async () => {} }, receiver: { track: {} }, mid: "0" };
            }
            async setLocalDescription() {}
            async setRemoteDescription() {}
            async getStats() {
                return new Map();
            }
            close() {}
        }
        const rtcVideo = {
            srcObject: null,
            removeAttribute() {},
            play: () => Promise.reject(notAllowed()),
        };
        const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            document: { getElementById: () => null },
            RTCPeerConnection: FakePeerConnection,
            MediaStream: class {
                addTrack() {}
            },
            randomId: () => "id",
            console: {
                log() {},
                warn() {},
                error: (...args) => loggedErrors.push(args.join(" ")),
            },
            setInterval: () => ({}),
            clearInterval() {},
            setTimeout: () => ({}),
            clearTimeout() {},
            performance: { now: () => 0 },
        });
        for (const cb of [
            () => {
                throw new Error("rtc autoplay boom");
            },
            async () => {
                throw new Error("rtc autoplay async boom");
            },
            null,
        ]) {
            const rtc = new G3RtcWebRtcManager(rtcVideo);
            rtc.onAutoplayBlocked = cb;
            await rtc.initiateSession();
            rtc.remoteStream = {};
            await rtc.completeSession("v=0\r\n");
            await settle();
            rtc.close();
        }
        assert.equal(unhandled.length, 0);
        assert.ok(loggedErrors.some((line) => line.includes("rtc autoplay boom")));
        assert.ok(loggedErrors.some((line) => line.includes("rtc autoplay async boom")));
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
});

test("LiveVideoOutputManager waiting listener clamps non-finite and negative download speeds", () => {
    const downloadSpeed = { textContent: "0" };
    const recommendedBitrate = { textContent: "--" };
    const { LiveVideoOutputManager } = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
        document: {
            getElementById: (id) =>
                id === "download-speed"
                    ? downloadSpeed
                    : id === "recommended-video-bitrate"
                      ? recommendedBitrate
                      : null,
        },
    });
    const listeners = {};
    const video = {
        addEventListener: (type, fn) => {
            listeners[type] = fn;
        },
    };
    const manager = new LiveVideoOutputManager();
    manager.attachVideoListeners(video);

    for (const badSpeed of ["Infinity", "-Infinity", "NaN", "--", "", null, "-10", "-0", "1e308", "0"]) {
        downloadSpeed.textContent = badSpeed;
        recommendedBitrate.textContent = "--";
        listeners.waiting();
        assert.equal(
            recommendedBitrate.textContent,
            "0.00",
            `expected 0.00 for download-speed=${JSON.stringify(badSpeed)}`
        );
    }

    downloadSpeed.textContent = "10";
    listeners.waiting();
    assert.equal(recommendedBitrate.textContent, "40960.00");

    downloadSpeed.textContent = "12.5";
    listeners.waiting();
    assert.equal(recommendedBitrate.textContent, "51200.00");
});

test("LiveFrameSource.captureFrameB64() and newFrame() guard invalid dimensions, canvas errors, and callbacks", async () => {
    const loggedErrors = [];
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
        const { LiveVideoManager } = loadScript("live-media-manager.js", ["LiveVideoManager"], {
            console: {
                error: (...args) => loggedErrors.push(args.join(" ")),
                warn() {},
                log() {},
            },
        });

        let drawCalls = 0;
        let toDataURLCalls = 0;
        let drawError = null;
        let toDataURLError = null;
        let toDataURLResult = "data:image/jpeg;base64,QUJD";
        const videoEl = { srcObject: null, videoWidth: 640, videoHeight: 480 };
        const canvasEl = {
            width: 11,
            height: 22,
            getContext: () => ({
                drawImage() {
                    drawCalls++;
                    if (drawError) throw drawError;
                },
            }),
            toDataURL() {
                toDataURLCalls++;
                if (toDataURLError) throw toDataURLError;
                return toDataURLResult;
            },
        };
        const track = fakeTrack();
        const stream = { getTracks: () => [track], getVideoTracks: () => [track] };
        const camera = new LiveVideoManager(videoEl, canvasEl);
        assert.equal(camera._attach(stream, false), true);

        // 1. Non-finite, non-positive, and non-number dimensions are rejected before touching the canvas.
        const badDims = [
            [Infinity, 480],
            [640, Infinity],
            [-Infinity, 480],
            [NaN, 480],
            [-640, 480],
            [640, -480],
            [0, 480],
            [640, 0],
            ["640", 480],
            [640, null],
        ];
        for (const [w, h] of badDims) {
            videoEl.videoWidth = w;
            videoEl.videoHeight = h;
            assert.equal(camera.captureFrameB64(), "", `expected "" for ${String(w)}x${String(h)}`);
        }
        assert.equal(drawCalls, 0);
        assert.equal(toDataURLCalls, 0);
        assert.equal(canvasEl.width, 11);
        assert.equal(canvasEl.height, 22);

        // 2. drawImage() and toDataURL() throws are caught, logged, and return "".
        videoEl.videoWidth = 1920;
        videoEl.videoHeight = 1080;
        drawError = new Error("drawImage boom");
        assert.equal(camera.captureFrameB64(), "");
        assert.equal(canvasEl.width, 1024);
        assert.equal(canvasEl.height, 576);
        assert.equal(toDataURLCalls, 0);
        drawError = null;

        toDataURLError = new Error("SecurityError: tainted canvas");
        assert.equal(camera.captureFrameB64(), "");
        assert.equal(toDataURLCalls, 1);
        toDataURLError = null;

        // 3. Non-string, comma-less, empty, and whitespace-only toDataURL() values return "".
        let receivedFrames = [];
        camera.onNewFrame = (frame) => receivedFrames.push(frame);
        for (const badUrl of [null, undefined, 123, {}, "no-comma", "data:image/jpeg;base64,", "data:image/jpeg;base64,   "]) {
            toDataURLResult = badUrl;
            assert.equal(camera.captureFrameB64(), "", `expected "" for toDataURL=${String(badUrl)}`);
            camera.newFrame();
        }
        assert.deepEqual(receivedFrames, []);

        // 4. Valid capture scales within MAX_FRAME_DIMENSION and passes base64 to onNewFrame with receiver `this`.
        toDataURLResult = "data:image/jpeg;base64,QUJD";
        let receivedThis = null;
        camera.onNewFrame = function (frame) {
            receivedThis = this;
            receivedFrames.push(frame);
        };
        camera.newFrame();
        assert.deepEqual(receivedFrames, ["QUJD"]);
        assert.equal(receivedThis, camera);

        // 5. Non-function, synchronously throwing, and rejecting onNewFrame callbacks do not escape newFrame().
        for (const badCallback of [null, undefined, "not-a-function", 42]) {
            camera.onNewFrame = badCallback;
            assert.doesNotThrow(() => camera.newFrame());
        }
        camera.onNewFrame = () => {
            throw new Error("onNewFrame sync boom");
        };
        assert.doesNotThrow(() => camera.newFrame());

        camera.onNewFrame = async () => {
            throw new Error("onNewFrame async boom");
        };
        assert.doesNotThrow(() => camera.newFrame());
        await settle();

        // 6. Missing drawImage / toDataURL methods return "" without mutating canvas dimensions.
        const noMethodCanvas = {
            width: 33,
            height: 44,
            getContext: () => ({}),
        };
        const track2 = fakeTrack();
        const stream2 = { getTracks: () => [track2], getVideoTracks: () => [track2] };
        const camera2 = new LiveVideoManager(videoEl, noMethodCanvas);
        assert.equal(camera2._attach(stream2, false), true);
        assert.equal(camera2.captureFrameB64(), "");
        assert.equal(noMethodCanvas.width, 33);
        assert.equal(noMethodCanvas.height, 44);

        camera.stopWebcam();
        camera2.stopWebcam();

        assert.equal(unhandled.length, 0);
        assert.ok(loggedErrors.some((line) => line.includes("drawImage boom")));
        assert.ok(loggedErrors.some((line) => line.includes("SecurityError: tainted canvas")));
        assert.ok(loggedErrors.some((line) => line.includes("onNewFrame sync boom")));
        assert.ok(loggedErrors.some((line) => line.includes("onNewFrame async boom")));
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
});

test("onPlayerError, onMicrophoneEnded, onMicrophoneFailed, and onEnded guard throwing, rejecting, and non-function callbacks", async () => {
    const loggedErrors = [];
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

    try {
        const callbacksFor = (label) => [
            null,
            undefined,
            "not-a-function",
            () => {
                throw new Error(`${label} sync boom`);
            },
            async () => {
                throw new Error(`${label} async boom`);
            },
        ];

        const makeEnv = (getUserMedia, onWorkletLoad = null) => {
            const processors = [];
            class FakeAudioContext {
                constructor() {
                    this.state = "running";
                    this.audioWorklet = {
                        addModule: async () => {
                            if (onWorkletLoad) await onWorkletLoad();
                        },
                    };
                }
                createMediaStreamSource() {
                    return { connect() {} };
                }
                close() {
                    this.state = "closed";
                    return Promise.resolve();
                }
            }
            class FakeAudioWorkletNode {
                constructor() {
                    this.port = { onmessage: null, postMessage() {} };
                    this.onprocessorerror = null;
                    processors.push(this);
                }
                disconnect() {}
            }
            const loaded = loadScript(
                "live-media-manager.js",
                ["LiveAudioOutputManager", "LiveAudioInputManager", "LiveVideoManager", "G3RtcWebRtcManager"],
                {
                    AudioContext: FakeAudioContext,
                    AudioWorkletNode: FakeAudioWorkletNode,
                    navigator: { mediaDevices: { getUserMedia } },
                    document: { getElementById: () => null },
                    setInterval: () => ({}),
                    clearInterval() {},
                    setTimeout: () => ({}),
                    clearTimeout() {},
                    performance: { now: () => 1000 },
                    console: {
                        error: (...args) => loggedErrors.push(args.join(" ")),
                        warn() {},
                        log() {},
                    },
                }
            );
            return { ...loaded, processors };
        };

        // 1. LiveAudioOutputManager.reportFailure() / processorFailed() guards onPlayerError.
        for (const cb of callbacksFor("onPlayerError")) {
            const { LiveAudioOutputManager } = makeEnv(async () => null);
            const out = new LiveAudioOutputManager();
            out.onPlayerError = cb;
            const fakeNode = { port: { postMessage() {} } };
            out.workletNode = fakeNode;
            assert.doesNotThrow(() => out.processorFailed(fakeNode, { type: "processorerror" }));
            assert.equal(out.crashReported, true);
            assert.equal(out.workletNode, null);
        }
        {
            const { LiveAudioOutputManager } = makeEnv(async () => null);
            const out = new LiveAudioOutputManager();
            let gotThis = null;
            let gotMsg = "";
            out.onPlayerError = function (msg) {
                gotThis = this;
                gotMsg = msg;
            };
            out.reportFailure("Custom reason.");
            assert.equal(gotThis, out);
            assert.ok(gotMsg.startsWith("Custom reason."));
        }

        // 2. LiveAudioInputManager.connectMicrophone(): already-ended track before addModule,
        // track ending during addModule, processor.onprocessorerror, and live track ended.
        for (const cb of callbacksFor("ws-mic-pre")) {
            const endedTrack = fakeTrack();
            endedTrack.readyState = "ended";
            const stream = { getTracks: () => [endedTrack], getAudioTracks: () => [endedTrack] };
            const { LiveAudioInputManager } = makeEnv(async () => stream);
            const input = new LiveAudioInputManager();
            input.onMicrophoneEnded = cb;
            await assert.doesNotReject(input.connectMicrophone());
            assert.equal(input.stream, null);
        }
        for (const cb of callbacksFor("ws-mic-load")) {
            const track = fakeTrack();
            const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
            const { LiveAudioInputManager } = makeEnv(
                async () => stream,
                async () => {
                    track.readyState = "ended";
                }
            );
            const input = new LiveAudioInputManager();
            input.onMicrophoneEnded = cb;
            await assert.doesNotReject(input.connectMicrophone());
            assert.equal(input.stream, null);
        }
        for (const cb of callbacksFor("ws-mic-live")) {
            const track = fakeTrack();
            const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
            const { LiveAudioInputManager, processors } = makeEnv(async () => stream);
            const input = new LiveAudioInputManager();
            input.onMicrophoneFailed = cb;
            input.onMicrophoneEnded = cb;
            await assert.doesNotReject(input.connectMicrophone());
            assert.doesNotThrow(() => processors[0].onprocessorerror({ type: "processorerror" }));
            assert.doesNotThrow(() => track.end());
            input.disconnectMicrophone();
        }
        {
            const track = fakeTrack();
            const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
            const { LiveAudioInputManager, processors } = makeEnv(async () => stream);
            const input = new LiveAudioInputManager();
            let failedThis = null;
            let endedThis = null;
            input.onMicrophoneFailed = function () {
                failedThis = this;
            };
            input.onMicrophoneEnded = function () {
                endedThis = this;
            };
            await input.connectMicrophone();
            processors[0].onprocessorerror({ type: "processorerror" });
            track.end();
            assert.equal(failedThis, input);
            assert.equal(endedThis, input);
            input.disconnectMicrophone();
        }

        // 3. LiveFrameSource._attach() (already-ended and live track ended) guards onEnded.
        for (const cb of callbacksFor("frame-pre")) {
            const { LiveVideoManager } = makeEnv(async () => null);
            const videoEl = { srcObject: null };
            const cam = new LiveVideoManager(videoEl, null);
            cam.onEnded = cb;
            const endedTrack = fakeTrack();
            endedTrack.readyState = "ended";
            const stream = { getTracks: () => [endedTrack], getVideoTracks: () => [endedTrack] };
            assert.equal(cam._attach(stream, false), false);
            assert.equal(cam.stream, null);
        }
        for (const cb of callbacksFor("frame-live")) {
            const { LiveVideoManager } = makeEnv(async () => null);
            const videoEl = { srcObject: null };
            const cam = new LiveVideoManager(videoEl, null);
            cam.onEnded = cb;
            const track = fakeTrack();
            const stream = { getTracks: () => [track], getVideoTracks: () => [track] };
            assert.equal(cam._attach(stream, false), true);
            assert.doesNotThrow(() => track.end());
            assert.equal(cam.stream, null);
            assert.equal(videoEl.srcObject, null);
        }
        {
            const { LiveVideoManager } = makeEnv(async () => null);
            const cam = new LiveVideoManager({ srcObject: null }, null);
            let endedThis = null;
            let endedArg = null;
            cam.onEnded = function (t) {
                endedThis = this;
                endedArg = t;
            };
            const track = fakeTrack();
            const stream = { getTracks: () => [track], getVideoTracks: () => [track] };
            cam._attach(stream, false);
            track.end();
            assert.equal(endedThis, cam);
            assert.equal(endedArg, track);
        }

        // 4. G3RtcWebRtcManager.startMicrophone(): already-ended and live track ended guard onMicrophoneEnded.
        for (const cb of callbacksFor("rtc-mic-pre")) {
            const endedTrack = fakeTrack();
            endedTrack.readyState = "ended";
            const stream = { getTracks: () => [endedTrack], getAudioTracks: () => [endedTrack] };
            const { G3RtcWebRtcManager } = makeEnv(async () => stream);
            const rtc = new G3RtcWebRtcManager(null);
            rtc.onMicrophoneEnded = cb;
            await assert.doesNotReject(rtc.startMicrophone());
            assert.equal(rtc.micStream, null);
        }
        for (const cb of callbacksFor("rtc-mic-live")) {
            const track = fakeTrack();
            const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
            const { G3RtcWebRtcManager } = makeEnv(async () => stream);
            const rtc = new G3RtcWebRtcManager(null);
            rtc.onMicrophoneEnded = cb;
            await assert.doesNotReject(rtc.startMicrophone());
            assert.doesNotThrow(() => track.end());
            rtc.stopMicrophone();
        }
        {
            const track = fakeTrack();
            const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
            const { G3RtcWebRtcManager } = makeEnv(async () => stream);
            const rtc = new G3RtcWebRtcManager(null);
            let endedThis = null;
            rtc.onMicrophoneEnded = function () {
                endedThis = this;
            };
            await rtc.startMicrophone();
            track.end();
            assert.equal(endedThis, rtc);
            rtc.stopMicrophone();
        }

        await settle();
        assert.equal(unhandled.length, 0);
        for (const prefix of [
            "onPlayerError",
            "ws-mic-pre",
            "ws-mic-load",
            "ws-mic-live",
            "frame-pre",
            "frame-live",
            "rtc-mic-pre",
            "rtc-mic-live",
        ]) {
            assert.ok(loggedErrors.some((line) => line.includes(`${prefix} sync boom`)), `expected sync log for ${prefix}`);
            assert.ok(loggedErrors.some((line) => line.includes(`${prefix} async boom`)), `expected async log for ${prefix}`);
        }
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
});

test("base64ToArrayBuffer() falls back to globalThis.atob without window, honors window.atob, and guards missing atob", () => {
    const sample = Buffer.from([1, 2, 3, 255]).toString("base64");

    // 1. No `window` global at all: falls back to globalThis.atob for both managers.
    {
        let calls = 0;
        const { LiveAudioOutputManager, LiveVideoOutputManager } = loadScript(
            "live-media-manager.js",
            ["LiveAudioOutputManager", "LiveVideoOutputManager"],
            {
                atob(value) {
                    calls++;
                    return atob(value);
                },
            }
        );
        const audioBytes = Array.from(new Uint8Array(LiveAudioOutputManager.base64ToArrayBuffer(sample)));
        const videoBytes = Array.from(new Uint8Array(LiveVideoOutputManager.base64ToArrayBuffer(sample)));
        assert.deepEqual(audioBytes, [1, 2, 3, 255]);
        assert.deepEqual(videoBytes, [1, 2, 3, 255]);
        assert.equal(calls, 2);
    }

    // 2. `window` present but null or lacking `atob`: still falls back to globalThis.atob.
    for (const badWindow of [null, {}, { atob: "not-a-fn" }]) {
        const { LiveAudioOutputManager, LiveVideoOutputManager } = loadScript(
            "live-media-manager.js",
            ["LiveAudioOutputManager", "LiveVideoOutputManager"],
            { window: badWindow, atob }
        );
        assert.deepEqual(Array.from(new Uint8Array(LiveAudioOutputManager.base64ToArrayBuffer(sample))), [1, 2, 3, 255]);
        assert.deepEqual(Array.from(new Uint8Array(LiveVideoOutputManager.base64ToArrayBuffer(sample))), [1, 2, 3, 255]);
    }

    // 3. `window.atob` override wins over globalThis.atob and keeps `window` as `this`.
    {
        let receiver = null;
        let globalCalled = 0;
        const win = {
            atob(value) {
                receiver = this;
                return atob(value);
            },
        };
        const { LiveAudioOutputManager, LiveVideoOutputManager } = loadScript(
            "live-media-manager.js",
            ["LiveAudioOutputManager", "LiveVideoOutputManager"],
            {
                window: win,
                atob(value) {
                    globalCalled++;
                    return atob(value);
                },
            }
        );
        assert.deepEqual(Array.from(new Uint8Array(LiveAudioOutputManager.base64ToArrayBuffer(sample))), [1, 2, 3, 255]);
        assert.equal(receiver, win);
        receiver = null;
        assert.deepEqual(Array.from(new Uint8Array(LiveVideoOutputManager.base64ToArrayBuffer(sample))), [1, 2, 3, 255]);
        assert.equal(receiver, win);
        assert.equal(globalCalled, 0);
    }

    // 4. Neither window.atob nor globalThis.atob available: throws TypeError cleanly.
    {
        const { LiveAudioOutputManager, LiveVideoOutputManager } = loadScript(
            "live-media-manager.js",
            ["LiveAudioOutputManager", "LiveVideoOutputManager"],
            {}
        );
        assert.throws(() => LiveAudioOutputManager.base64ToArrayBuffer(sample), {
            name: "TypeError",
            message: /Base64 decoding \(atob\) is unavailable/,
        });
        assert.throws(() => LiveVideoOutputManager.base64ToArrayBuffer(sample), {
            name: "TypeError",
            message: /Base64 decoding \(atob\) is unavailable/,
        });
        assert.throws(() => LiveAudioOutputManager.base64ToArrayBuffer(123), {
            name: "TypeError",
            message: /Base64 data must be a string/,
        });
    }
});

test("onNewAudioRecordingChunk and onConnectionFailed guard throwing, rejecting, thenable, and non-function callbacks", async () => {
    const loggedErrors = [];
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

    try {
        const callbacksFor = (label) => [
            null,
            undefined,
            "not-a-function",
            () => {
                throw new Error(`${label} sync boom`);
            },
            async () => {
                throw new Error(`${label} async boom`);
            },
            () => {
                let thenReads = 0;
                return {
                    get then() {
                        thenReads++;
                        if (thenReads > 1) throw new Error(`${label} double-read`);
                        throw new Error(`${label} getter boom`);
                    },
                };
            },
            () => ({
                then(_onFulfilled, onRejected) {
                    onRejected(new Error(`${label} double-reject-1`));
                    onRejected(new Error(`${label} double-reject-2`));
                    throw new Error(`${label} sync-after-reject`);
                },
            }),
        ];

        // 1. LiveAudioInputManager.onNewAudioRecordingChunk across recordChunk(),
        //    setInterval tick, and the worklet backstop flush.
        {
            const processors = [];
            const intervals = [];
            const track = fakeTrack();
            const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
            class FakeAudioContext {
                constructor() {
                    this.state = "running";
                    this.audioWorklet = { addModule: async () => {} };
                }
                createMediaStreamSource() {
                    return { connect() {} };
                }
                close() {
                    this.state = "closed";
                    return Promise.resolve();
                }
            }
            class FakeAudioWorkletNode {
                constructor() {
                    this.port = { onmessage: null, postMessage() {} };
                    this.onprocessorerror = null;
                    processors.push(this);
                }
                disconnect() {}
            }
            const { LiveAudioInputManager } = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
                btoa,
                AudioContext: FakeAudioContext,
                AudioWorkletNode: FakeAudioWorkletNode,
                navigator: { mediaDevices: { getUserMedia: async () => stream } },
                setInterval: (fn) => {
                    intervals.push(fn);
                    return intervals.length;
                },
                clearInterval() {},
                console: {
                    error: (...args) => loggedErrors.push(args.join(" ")),
                    warn() {},
                    log() {},
                },
            });

            const input = new LiveAudioInputManager();
            input.intervalMs = 100;
            await input.connectMicrophone();
            const intervalTick = intervals.at(-1);
            const processor = processors.at(-1);

            for (const cb of callbacksFor("audio-direct")) {
                input.onNewAudioRecordingChunk = cb;
                input.pcmData.push(1, 2);
                assert.doesNotThrow(() => input.recordChunk());
                assert.equal(input.pcmData.length, 0);
            }
            for (const cb of callbacksFor("audio-interval")) {
                input.onNewAudioRecordingChunk = cb;
                input.pcmData.push(3, 4);
                assert.doesNotThrow(() => intervalTick());
                assert.equal(input.pcmData.length, 0);
            }
            for (const cb of callbacksFor("audio-backstop")) {
                input.onNewAudioRecordingChunk = cb;
                // 2 * (16000 * 100 / 1000) = 3200 samples triggers the backstop flush.
                assert.doesNotThrow(() => processor.port.onmessage({ data: new Array(3200).fill(5) }));
                assert.equal(input.pcmData.length, 0);
            }

            // Valid callback receives the manager as `this` and the encoded base64 PCM.
            let gotThis = null;
            let gotChunk = null;
            input.onNewAudioRecordingChunk = function (chunk) {
                gotThis = this;
                gotChunk = chunk;
            };
            input.pcmData.push(100, 200);
            input.recordChunk();
            assert.equal(gotThis, input);
            const expected = Buffer.alloc(4);
            expected.writeInt16LE(100, 0);
            expected.writeInt16LE(200, 2);
            assert.equal(gotChunk, expected.toString("base64"));
            input.disconnectMicrophone();
        }

        // 2. G3RtcWebRtcManager.onConnectionFailed via onconnectionstatechange and connectTimer.
        {
            const timeouts = new Map();
            let pc;
            class FakePeerConnection {
                constructor() {
                    pc = this;
                    this.iceGatheringState = "complete";
                    this.connectionState = "new";
                    this.localDescription = { sdp: "v=0\r\n" };
                }
                createDataChannel() {
                    return { close() {} };
                }
                addTransceiver() {
                    return { sender: { replaceTrack: async () => {} }, receiver: { track: {} }, mid: null };
                }
                async setLocalDescription() {}
                async setRemoteDescription() {}
                close() {}
            }
            const stateEl = { textContent: "idle" };
            const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
                document: { getElementById: (id) => (id === "webrtc-state" ? stateEl : null) },
                RTCPeerConnection: FakePeerConnection,
                MediaStream: class {
                    addTrack() {}
                },
                randomId: () => "id",
                setTimeout: (fn, ms) => {
                    const id = {};
                    timeouts.set(id, { fn, ms });
                    return id;
                },
                clearTimeout: (id) => timeouts.delete(id),
                setInterval: () => ({}),
                clearInterval: () => {},
                performance: { now: () => 0 },
                console: {
                    error: (...args) => loggedErrors.push(args.join(" ")),
                    warn() {},
                    log() {},
                },
            });

            const fireConnectTimeout = () => {
                for (const [id, { fn, ms }] of timeouts) {
                    if (ms === 15000) {
                        timeouts.delete(id);
                        fn();
                    }
                }
            };

            const rtc = new G3RtcWebRtcManager(null);
            for (const cb of callbacksFor("rtc-state")) {
                await rtc.initiateSession();
                await rtc.completeSession("v=0\r\n");
                rtc.onConnectionFailed = cb;
                pc.connectionState = "failed";
                assert.doesNotThrow(() => pc.onconnectionstatechange());
                assert.equal(stateEl.textContent, "failed");
                assert.equal(rtc.inConnectionFailed, false);
                rtc.close({ markClosed: true });
                assert.equal(stateEl.textContent, "closed");
            }
            for (const cb of callbacksFor("rtc-timer")) {
                await rtc.initiateSession();
                await rtc.completeSession("v=0\r\n");
                rtc.onConnectionFailed = cb;
                pc.connectionState = "connecting";
                pc.onconnectionstatechange();
                assert.doesNotThrow(() => fireConnectTimeout());
                assert.equal(stateEl.textContent, "failed");
                assert.equal(rtc.inConnectionFailed, false);
                rtc.close({ markClosed: true });
                assert.equal(stateEl.textContent, "closed");
            }

            // Synchronous close() inside a throwing onConnectionFailed keeps "failed",
            // then resets inConnectionFailed so a subsequent close() shows "closed".
            await rtc.initiateSession();
            await rtc.completeSession("v=0\r\n");
            let gotRtcThis = null;
            rtc.onConnectionFailed = function () {
                gotRtcThis = this;
                this.close({ markClosed: true });
                throw new Error("rtc-close-then-throw boom");
            };
            pc.connectionState = "failed";
            assert.doesNotThrow(() => pc.onconnectionstatechange());
            assert.equal(gotRtcThis, rtc);
            assert.equal(stateEl.textContent, "failed");
            assert.equal(rtc.inConnectionFailed, false);
            rtc.close({ markClosed: true });
            assert.equal(stateEl.textContent, "closed");
        }

        await settle();
        assert.deepEqual(unhandled, []);
        for (const prefix of ["audio-direct", "audio-interval", "audio-backstop", "rtc-state", "rtc-timer"]) {
            assert.ok(loggedErrors.some((line) => line.includes(`${prefix} sync boom`)), `expected sync log for ${prefix}`);
            assert.ok(loggedErrors.some((line) => line.includes(`${prefix} async boom`)), `expected async log for ${prefix}`);
            assert.ok(loggedErrors.some((line) => line.includes(`${prefix} getter boom`)), `expected getter log for ${prefix}`);
            assert.ok(
                loggedErrors.some((line) => line.includes(`${prefix} double-reject-1`)),
                `expected first reject log for ${prefix}`
            );
            assert.ok(
                !loggedErrors.some((line) => line.includes(`${prefix} double-reject-2`)),
                `expected second reject suppressed for ${prefix}`
            );
            assert.ok(
                !loggedErrors.some((line) => line.includes(`${prefix} sync-after-reject`)),
                `expected post-reject throw suppressed for ${prefix}`
            );
            assert.ok(
                !loggedErrors.some((line) => line.includes(`${prefix} double-read`)),
                `expected .then getter read once for ${prefix}`
            );
        }
        assert.ok(loggedErrors.some((line) => line.includes("rtc-close-then-throw boom")));
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
});

test("initMediaSource and completeSession guard sync video.play() throws, non-Promise returns, and bad thenables", async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
    const notAllowed = () => Object.assign(new Error("autoplay blocked"), { name: "NotAllowedError" });

    try {
        // 1. LiveVideoOutputManager.initMediaSource()
        const makeMseEnv = (playImpl) => {
            const warnings = [];
            const errors = [];
            let urlCounter = 0;
            class FakeMediaSource {
                static isTypeSupported() {
                    return true;
                }
                addEventListener() {}
            }
            const video = {
                style: { display: "" },
                src: "",
                addEventListener() {},
                ...(playImpl !== "omit" ? { play: playImpl } : {}),
            };
            const { LiveVideoOutputManager } = loadScript(
                "live-media-manager.js",
                ["LiveVideoOutputManager"],
                {
                    window: { MediaSource: FakeMediaSource },
                    URL: {
                        createObjectURL: () => `blob:test-${++urlCounter}`,
                        revokeObjectURL() {},
                    },
                    document: { getElementById: (id) => (id === "video_player" ? video : null) },
                    console: {
                        log() {},
                        warn: (...args) => warnings.push(args.join(" ")),
                        error: (...args) => errors.push(args.join(" ")),
                    },
                }
            );
            return { manager: new LiveVideoOutputManager(), video, warnings, errors };
        };

        // 1a. Sync NotAllowedError throw routes to onAutoplayBlocked without throwing.
        {
            const env = makeMseEnv(() => {
                throw notAllowed();
            });
            let blocked = 0;
            env.manager.onAutoplayBlocked = () => blocked++;
            assert.doesNotThrow(() => env.manager.initMediaSource());
            assert.equal(blocked, 1);
            assert.ok(env.manager.mediaSource);
            assert.equal(env.video.src, env.manager.objectUrl);
        }

        // 1b. Sync non-NotAllowedError throw and null throw don't trigger onAutoplayBlocked or escape.
        for (const err of [new Error("sync play error"), null, "bad"]) {
            const env = makeMseEnv(() => {
                throw err;
            });
            let blocked = 0;
            env.manager.onAutoplayBlocked = () => blocked++;
            assert.doesNotThrow(() => env.manager.initMediaSource());
            assert.equal(blocked, 0);
            assert.ok(env.manager.mediaSource);
        }

        // 1c. Non-Promise truthy returns, undefined, and missing .play() don't throw.
        for (const impl of [() => true, () => 42, () => ({}), () => undefined, "omit"]) {
            const env = makeMseEnv(impl);
            let blocked = 0;
            env.manager.onAutoplayBlocked = () => blocked++;
            assert.doesNotThrow(() => env.manager.initMediaSource());
            assert.equal(blocked, 0);
            assert.ok(env.manager.mediaSource);
            assert.equal(env.video.src, env.manager.objectUrl);
        }

        // 1d. Throwing .then getter (read once) and double-rejecting/throwing thenables notify once.
        {
            let getterReads = 0;
            const env = makeMseEnv(() => ({
                get then() {
                    getterReads++;
                    throw notAllowed();
                },
            }));
            let blocked = 0;
            env.manager.onAutoplayBlocked = () => blocked++;
            assert.doesNotThrow(() => env.manager.initMediaSource());
            assert.equal(getterReads, 1);
            assert.equal(blocked, 1);
        }
        {
            const env = makeMseEnv(() => ({
                then(_res, rej) {
                    rej(notAllowed());
                    rej(notAllowed());
                    throw notAllowed();
                },
            }));
            let blocked = 0;
            env.manager.onAutoplayBlocked = () => blocked++;
            assert.doesNotThrow(() => env.manager.initMediaSource());
            assert.equal(blocked, 1);
        }

        // 1e. Stale session: resetPlayer() inside sync play() before throw suppresses onAutoplayBlocked.
        {
            let mgr;
            const env = makeMseEnv(() => {
                mgr.resetPlayer();
                throw notAllowed();
            });
            mgr = env.manager;
            let blocked = 0;
            mgr.onAutoplayBlocked = () => blocked++;
            assert.doesNotThrow(() => mgr.initMediaSource());
            assert.equal(blocked, 0);
        }

        // 2. G3RtcWebRtcManager.completeSession()
        const makeRtcEnv = (playImpl) => {
            const warnings = [];
            const errors = [];
            const intervals = new Set();
            const timeouts = new Map();
            class FakePeerConnection {
                constructor() {
                    this.iceGatheringState = "complete";
                    this.connectionState = "connecting";
                    this.localDescription = { sdp: "v=0\r\n" };
                }
                addEventListener() {}
                removeEventListener() {}
                createDataChannel() {
                    return { close() {} };
                }
                addTransceiver() {
                    return { sender: { replaceTrack: async () => {} }, receiver: { track: {} }, mid: null };
                }
                async setLocalDescription() {}
                async setRemoteDescription() {}
                async getStats() {
                    return new Map();
                }
                close() {}
            }
            const video = {
                srcObject: null,
                removeAttribute() {},
                ...(playImpl !== "omit" ? { play: playImpl } : {}),
            };
            const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
                document: { getElementById: () => null },
                RTCPeerConnection: FakePeerConnection,
                MediaStream: class {
                    addTrack() {}
                },
                randomId: () => "id",
                setInterval: (fn) => {
                    const id = { fn };
                    intervals.add(id);
                    return id;
                },
                clearInterval: (id) => intervals.delete(id),
                setTimeout: (fn, ms) => {
                    const id = {};
                    timeouts.set(id, { fn, ms });
                    return id;
                },
                clearTimeout: (id) => timeouts.delete(id),
                performance: { now: () => 0 },
                console: {
                    log() {},
                    warn: (...args) => warnings.push(args.join(" ")),
                    error: (...args) => errors.push(args.join(" ")),
                },
            });
            return { rtc: new G3RtcWebRtcManager(video), video, warnings, errors, intervals, timeouts };
        };

        // 2a. Sync NotAllowedError throw notifies onAutoplayBlocked and still arms stats + connectTimer.
        {
            const env = makeRtcEnv(() => {
                throw notAllowed();
            });
            let blocked = 0;
            env.rtc.onAutoplayBlocked = () => blocked++;
            await env.rtc.initiateSession();
            await assert.doesNotReject(() => env.rtc.completeSession("v=0\r\n"));
            assert.equal(blocked, 1);
            assert.equal(env.warnings.length, 1);
            assert.equal(env.intervals.size, 1);
            assert.ok(env.rtc.connectTimer);
            env.rtc.close();
        }

        // 2b. Sync non-NotAllowedError / null throw still arms stats + connectTimer without notifying.
        for (const err of [new Error("sync play error"), null]) {
            const env = makeRtcEnv(() => {
                throw err;
            });
            let blocked = 0;
            env.rtc.onAutoplayBlocked = () => blocked++;
            await env.rtc.initiateSession();
            await assert.doesNotReject(() => env.rtc.completeSession("v=0\r\n"));
            assert.equal(blocked, 0);
            assert.equal(env.warnings.length, 1);
            assert.equal(env.intervals.size, 1);
            assert.ok(env.rtc.connectTimer);
            env.rtc.close();
        }

        // 2c. Non-Promise truthy returns, undefined, and missing .play() still arm stats + connectTimer.
        for (const impl of [() => true, () => 123, () => ({}), () => undefined, "omit"]) {
            const env = makeRtcEnv(impl);
            let blocked = 0;
            env.rtc.onAutoplayBlocked = () => blocked++;
            await env.rtc.initiateSession();
            await assert.doesNotReject(() => env.rtc.completeSession("v=0\r\n"));
            assert.equal(blocked, 0);
            assert.equal(env.warnings.length, 0);
            assert.equal(env.intervals.size, 1);
            assert.ok(env.rtc.connectTimer);
            env.rtc.close();
        }

        // 2d. Double-rejecting/throwing thenable warns and notifies onAutoplayBlocked once.
        {
            const env = makeRtcEnv(() => ({
                then(_res, rej) {
                    rej(notAllowed());
                    rej(notAllowed());
                    throw notAllowed();
                },
            }));
            let blocked = 0;
            env.rtc.onAutoplayBlocked = () => blocked++;
            await env.rtc.initiateSession();
            await assert.doesNotReject(() => env.rtc.completeSession("v=0\r\n"));
            assert.equal(blocked, 1);
            assert.equal(env.warnings.length, 1);
            assert.equal(env.intervals.size, 1);
            assert.ok(env.rtc.connectTimer);
            env.rtc.close();
        }

        // 2e. close() inside sync video.play() before throw suppresses warning/callback and skips timers.
        {
            let rtc;
            const env = makeRtcEnv(() => {
                rtc.close();
                throw notAllowed();
            });
            rtc = env.rtc;
            let blocked = 0;
            rtc.onAutoplayBlocked = () => blocked++;
            await rtc.initiateSession();
            await assert.doesNotReject(() => rtc.completeSession("v=0\r\n"));
            assert.equal(blocked, 0);
            assert.equal(env.warnings.length, 0);
            assert.equal(env.intervals.size, 0);
            assert.equal(rtc.connectTimer, null);
        }

        // 2f. close() inside sync onAutoplayBlocked prevents arming stats polling or connectTimer.
        {
            const env = makeRtcEnv(() => {
                throw notAllowed();
            });
            let blocked = 0;
            env.rtc.onAutoplayBlocked = function () {
                blocked++;
                this.close();
            };
            await env.rtc.initiateSession();
            await assert.doesNotReject(() => env.rtc.completeSession("v=0\r\n"));
            assert.equal(blocked, 1);
            assert.equal(env.intervals.size, 0);
            assert.equal(env.rtc.connectTimer, null);
            assert.equal(env.timeouts.size, 0);
        }

        await settle();
        assert.deepEqual(unhandled, []);
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
});

test("LiveVideoOutputManager resetPlayer() and initMediaSource() complete state reset when DOM/URL teardown throws", () => {
    const makeEnv = ({
        throwPause = false,
        throwRemoveSrc = false,
        throwLoad = false,
        throwGetAttr = false,
        throwVideoStyle = false,
        throwImgRemove = false,
        throwRevoke = false,
        omitRevoke = false,
        throwBitrate = false,
        throwReadyState = false,
        omitVideoMethods = false,
        fireUpdateEndOnAbort = false,
    } = {}) => {
        let urls = 0;
        const calls = {
            pauses: 0,
            removedVideoSrc: 0,
            loads: 0,
            revoked: [],
            appended: [],
            warnings: [],
        };
        let currentVideoSrc = null;
        const imgEl = {
            style: { display: "block" },
            removeAttribute(attr) {
                if (throwImgRemove) throw new Error(`img removeAttribute(${attr}) boom`);
                if (attr === "src") this.src = null;
            },
            src: "data:image/jpeg;base64,AAAA",
        };
        const videoEl = {
            src: "",
            addEventListener() {},
            play: () => Promise.resolve(),
        };
        let videoStyleObj = { display: "none" };
        let armVideoStyleThrow = false;
        Object.defineProperty(videoEl, "style", {
            get() {
                if (throwVideoStyle && armVideoStyleThrow) throw new Error("video.style boom");
                return videoStyleObj;
            },
            set(v) {
                videoStyleObj = v;
            },
            configurable: true,
        });
        Object.defineProperty(videoEl, "src", {
            get: () => currentVideoSrc,
            set: (v) => {
                currentVideoSrc = v;
            },
            configurable: true,
        });
        if (!omitVideoMethods) {
            videoEl.getAttribute = (attr) => {
                if (throwGetAttr) throw new Error(`getAttribute(${attr}) boom`);
                return attr === "src" ? currentVideoSrc : null;
            };
            videoEl.pause = () => {
                calls.pauses++;
                if (throwPause) throw new Error("pause boom");
            };
            videoEl.removeAttribute = (attr) => {
                calls.removedVideoSrc++;
                if (throwRemoveSrc) throw new Error(`removeAttribute(${attr}) boom`);
                if (attr === "src") currentVideoSrc = null;
            };
            videoEl.load = () => {
                calls.loads++;
                if (throwLoad) throw new Error("load boom");
            };
        }

        const bitrateEl = {};
        let bitrateText = "12345.00";
        Object.defineProperty(bitrateEl, "textContent", {
            get: () => bitrateText,
            set: (v) => {
                if (throwBitrate) throw new Error("bitrate textContent boom");
                bitrateText = v;
            },
            configurable: true,
        });

        const mediaSources = [];
        class FakeMediaSource {
            static isTypeSupported() {
                return true;
            }
            constructor() {
                this._readyState = "closed";
                this.listeners = {};
                this.sourceBuffer = null;
                mediaSources.push(this);
            }
            get readyState() {
                if (throwReadyState && this._throwReadyState) throw new Error("readyState boom");
                return this._readyState;
            }
            addEventListener(type, fn) {
                (this.listeners[type] ||= []).push(fn);
            }
            addSourceBuffer() {
                const sbListeners = {};
                const sb = {
                    updating: false,
                    buffered: { length: 0, start: () => 0, end: () => 0 },
                    addEventListener(type, fn) {
                        (sbListeners[type] ||= []).push(fn);
                    },
                    appendBuffer(chunk) {
                        calls.appended.push(chunk);
                        sb.updating = true;
                    },
                    abort() {
                        sb.updating = false;
                        if (fireUpdateEndOnAbort) {
                            (sbListeners.updateend || []).forEach((fn) => fn());
                        }
                    },
                };
                this.sourceBuffer = sb;
                return sb;
            }
            endOfStream() {
                this._readyState = "ended";
            }
            open() {
                this._readyState = "open";
                (this.listeners.sourceopen || []).forEach((fn) => fn());
            }
        }

        const urlObj = {
            createObjectURL: () => `blob:test-${++urls}`,
        };
        if (!omitRevoke) {
            urlObj.revokeObjectURL = (url) => {
                calls.revoked.push(url);
                if (throwRevoke) throw new Error(`revoke(${url}) boom`);
            };
        }

        const elements = {
            video_player: videoEl,
            avatar_frame_img: imgEl,
            "recommended-video-bitrate": bitrateEl,
        };
        const context = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
            window: { MediaSource: FakeMediaSource, atob },
            document: { getElementById: (id) => elements[id] || null },
            URL: urlObj,
            console: {
                log() {},
                warn: (...args) => calls.warnings.push(args),
                error() {},
            },
        });
        const manager = new context.LiveVideoOutputManager();
        manager.recordingEnabled = true;
        manager.initMediaSource();
        armVideoStyleThrow = true;
        mediaSources[0].open();
        manager.playVideoChunk(VIDEO_CHUNK, "video/mp4");
        manager.playVideoChunk(VIDEO_CHUNK, "video/mp4"); // Queued while first append is updating.
        assert.equal(manager.chunkQueue.length, 1);
        assert.ok(manager.queuedBytes > 0);
        assert.equal(manager.recordedChunks.length, 2);
        return { manager, calls, mediaSources, bitrateEl, videoEl, imgEl };
    };

    const assertResetClean = (manager) => {
        assert.equal(manager.objectUrl, null);
        assert.equal(manager.sourceBuffer, null);
        assert.equal(manager.mediaSource, null);
        assert.equal(manager.initialized, false);
        assert.equal(manager.playbackFailed, false);
        assert.equal(manager.unplayableDetail, null);
        assert.equal(manager.chunkQueue.length, 0);
        assert.equal(manager.queuedBytes, 0);
        assert.equal(manager.recordedChunks.length, 0);
        assert.equal(manager.finishedRecordings.length, 0);
        assert.equal(manager.recordedBytes, 0);
        assert.equal(manager.recordingLimitReached, false);
    };

    // 1. Throwing video.pause() still runs removeAttribute("src"), load(), revokeObjectURL(), and state reset.
    {
        const { manager, calls, bitrateEl } = makeEnv({ throwPause: true });
        assert.doesNotThrow(() => manager.resetPlayer());
        assertResetClean(manager);
        assert.equal(calls.pauses, 1);
        assert.equal(calls.removedVideoSrc, 1);
        assert.equal(calls.loads, 1);
        assert.deepEqual(calls.revoked, ["blob:test-1"]);
        assert.equal(bitrateEl.textContent, "--");
    }

    // 2. Throwing video.removeAttribute("src") still runs load(), revokeObjectURL(), and state reset.
    {
        const { manager, calls, bitrateEl } = makeEnv({ throwRemoveSrc: true });
        assert.doesNotThrow(() => manager.resetPlayer());
        assertResetClean(manager);
        assert.equal(calls.pauses, 1);
        assert.equal(calls.removedVideoSrc, 1);
        assert.equal(calls.loads, 1);
        assert.deepEqual(calls.revoked, ["blob:test-1"]);
        assert.equal(bitrateEl.textContent, "--");
    }

    // 3. Throwing video.load() still revokes objectUrl and clears state.
    {
        const { manager, calls, bitrateEl } = makeEnv({ throwLoad: true });
        assert.doesNotThrow(() => manager.resetPlayer());
        assertResetClean(manager);
        assert.equal(calls.loads, 1);
        assert.deepEqual(calls.revoked, ["blob:test-1"]);
        assert.equal(bitrateEl.textContent, "--");
    }

    // 4. Throwing img.removeAttribute() in hideAvatarFrame(), video.getAttribute(), video.style,
    //    mediaSource.readyState, bitrate setter, or URL.revokeObjectURL() still resets all MSE state.
    for (const opts of [
        { throwImgRemove: true },
        { throwGetAttr: true },
        { throwVideoStyle: true },
        { throwRevoke: true },
        { omitRevoke: true },
        { throwBitrate: true },
        { omitVideoMethods: true },
    ]) {
        const { manager, calls, bitrateEl } = makeEnv(opts);
        manager.playbackFailed = true;
        manager.unplayableDetail = "bad";
        assert.doesNotThrow(() => manager.resetPlayer());
        assertResetClean(manager);
        if (!opts.omitRevoke) {
            assert.deepEqual(calls.revoked, ["blob:test-1"]);
        }
        if (!opts.throwBitrate) {
            assert.equal(bitrateEl.textContent, "--");
        }
        if (opts.throwImgRemove) {
            assert.equal(calls.pauses, 1);
            assert.equal(calls.removedVideoSrc, 1);
            assert.equal(calls.loads, 1);
        }
    }

    // 5. Throwing mediaSource.readyState getter does not abort resetPlayer().
    {
        const { manager, calls, mediaSources, bitrateEl } = makeEnv({ throwReadyState: true });
        mediaSources[0]._throwReadyState = true;
        assert.doesNotThrow(() => manager.resetPlayer());
        assertResetClean(manager);
        assert.equal(calls.pauses, 1);
        assert.equal(calls.removedVideoSrc, 1);
        assert.equal(calls.loads, 1);
        assert.deepEqual(calls.revoked, ["blob:test-1"]);
        assert.equal(bitrateEl.textContent, "--");
    }

    // 6. Synchronous updateend fired by sourceBuffer.abort() must not re-enter processQueue().
    {
        const { manager, calls } = makeEnv({ fireUpdateEndOnAbort: true });
        assert.equal(calls.appended.length, 1);
        assert.doesNotThrow(() => manager.resetPlayer());
        assertResetClean(manager);
        assert.equal(calls.appended.length, 1);
    }

    // 7. initMediaSource() still replaces objectUrl and starts the new stream if revokeObjectURL()
    //    or hideAvatarFrame() throws (or URL.revokeObjectURL is absent).
    for (const opts of [{ throwRevoke: true }, { omitRevoke: true }, { throwImgRemove: true }]) {
        const { manager, calls, mediaSources, videoEl } = makeEnv(opts);
        assert.doesNotThrow(() => manager.initMediaSource());
        assert.equal(manager.objectUrl, "blob:test-2");
        assert.equal(videoEl.src, "blob:test-2");
        assert.equal(mediaSources.length, 2);
        if (!opts.omitRevoke) {
            assert.deepEqual(calls.revoked, ["blob:test-1"]);
        }
    }
});

test("LiveFrameSource._detach() stops tracks when previewVideoElement.srcObject getter or setter throws", () => {
    const warnings = [];
    const { LiveVideoManager, LiveScreenManager } = loadScript(
        "live-media-manager.js",
        ["LiveVideoManager", "LiveScreenManager"],
        {
            setInterval: () => 1,
            clearInterval: () => {},
            console: {
                log() {},
                warn: (...args) => warnings.push(args),
                error() {},
            },
        }
    );

    for (const mode of ["getter", "setter"]) {
        for (const Manager of [LiveVideoManager, LiveScreenManager]) {
            let stopped = 0;
            let attached = null;
            let armThrow = false;
            const stream = {
                getTracks: () => [{ stop: () => stopped++ }],
                getVideoTracks: () => [{ readyState: "live", addEventListener() {}, stop: () => stopped++ }],
            };
            const preview = {};
            Object.defineProperty(preview, "srcObject", {
                get() {
                    if (armThrow && mode === "getter") throw new Error("srcObject get boom");
                    return attached;
                },
                set(v) {
                    if (armThrow && mode === "setter") throw new Error("srcObject set boom");
                    attached = v;
                },
            });
            const manager = new Manager(preview, null);
            assert.equal(manager._attach(stream, true), true);
            assert.equal(attached, stream);
            armThrow = true;

            if (Manager === LiveVideoManager) {
                assert.doesNotThrow(() => manager.stopWebcam());
            } else {
                assert.doesNotThrow(() => manager.stopCapture());
            }
            assert.equal(manager.stream, null);
            assert.equal(manager.interval, null);
            assert.equal(stopped, 1, `${Manager.name} ${mode} throw must still stop stream tracks`);
        }
    }
    assert.equal(warnings.length, 4);
});

test("G3RtcWebRtcManager.close() isolates onSendersDropped, srcObject, and metrics DOM throws", () => {
    const makeEnv = ({
        throwSrcGet = false,
        throwSrcSet = false,
        throwVideoLookup = false,
        throwFpsSet = false,
        throwLossSet = false,
        throwStateSet = false,
    } = {}) => {
        const warnings = [];
        let fpsText = "24.0";
        let lossText = "3";
        let stateText = "connected";
        let srcObj = { id: "remote" };
        const elements = {
            "webrtc-fps": {
                get textContent() {
                    return fpsText;
                },
                set textContent(v) {
                    if (throwFpsSet) throw new Error("fps set boom");
                    fpsText = v;
                },
            },
            "webrtc-packet-loss": {
                get textContent() {
                    return lossText;
                },
                set textContent(v) {
                    if (throwLossSet) throw new Error("loss set boom");
                    lossText = v;
                },
            },
            "webrtc-state": {
                get textContent() {
                    return stateText;
                },
                set textContent(v) {
                    if (throwStateSet) throw new Error("state set boom");
                    stateText = v;
                },
            },
        };
        const videoEl = {};
        Object.defineProperty(videoEl, "srcObject", {
            get() {
                if (throwSrcGet) throw new Error("srcObject get boom");
                return srcObj;
            },
            set(v) {
                if (throwSrcSet) throw new Error("srcObject set boom");
                srcObj = v;
            },
        });
        const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            clearInterval: () => {},
            clearTimeout: () => {},
            document: {
                getElementById(id) {
                    if (id === "video_player") {
                        if (throwVideoLookup) throw new Error("video_player lookup boom");
                        return videoEl;
                    }
                    return elements[id] || null;
                },
            },
            console: {
                log() {},
                warn: (...args) => warnings.push(args),
                error() {},
            },
        });
        const rtc = new G3RtcWebRtcManager(throwVideoLookup ? null : videoEl);
        rtc.remoteStream = { id: "remote" };
        return {
            rtc,
            warnings,
            getState: () => ({ fpsText, lossText, stateText, srcObj }),
        };
    };

    // 1. Throwing onSendersDropped callback does not skip sibling callbacks, remoteStream clear,
    //    srcObject clear, or metrics resets; onSendersDropped is cleared before callbacks run.
    {
        const { rtc, warnings, getState } = makeEnv();
        let siblingCalled = false;
        let seenSize = -1;
        let seenRemote = "unset";
        rtc.onSendersDropped.add(() => {
            seenSize = rtc.onSendersDropped.size;
            seenRemote = rtc.remoteStream;
            throw new Error("sender callback boom");
        });
        rtc.onSendersDropped.add(/** @type {any} */ ("not-a-function"));
        rtc.onSendersDropped.add(() => {
            siblingCalled = true;
        });

        assert.doesNotThrow(() => rtc.close());
        assert.equal(seenSize, 0);
        assert.equal(seenRemote, null);
        assert.equal(siblingCalled, true);
        assert.equal(rtc.onSendersDropped.size, 0);
        assert.equal(rtc.remoteStream, null);
        assert.deepEqual(getState(), { fpsText: "--", lossText: "0", stateText: "closed", srcObj: null });
        assert.ok(warnings.length >= 1);
    }

    // 2. Throwing videoEl.srcObject getter/setter or video_player lookup still resets metrics.
    for (const opts of [{ throwSrcGet: true }, { throwSrcSet: true }, { throwVideoLookup: true }]) {
        const { rtc, warnings, getState } = makeEnv(opts);
        assert.doesNotThrow(() => rtc.close());
        assert.equal(rtc.remoteStream, null);
        const st = getState();
        assert.equal(st.fpsText, "--");
        assert.equal(st.lossText, "0");
        assert.equal(st.stateText, "closed");
        assert.ok(warnings.length >= 1);
    }

    // 3. Throwing metrics textContent setters are isolated from each other.
    {
        const { rtc, getState } = makeEnv({ throwFpsSet: true });
        assert.doesNotThrow(() => rtc.close());
        assert.equal(getState().lossText, "0");
        assert.equal(getState().stateText, "closed");
    }
    {
        const { rtc, getState } = makeEnv({ throwLossSet: true });
        assert.doesNotThrow(() => rtc.close());
        assert.equal(getState().fpsText, "--");
        assert.equal(getState().stateText, "closed");
    }
    {
        const { rtc, getState } = makeEnv({ throwStateSet: true });
        assert.doesNotThrow(() => rtc.close());
        assert.equal(getState().fpsText, "--");
        assert.equal(getState().lossText, "0");
    }

    // 4. Re-entrant close() triggered by pc.close() or dataChannel.close() does not recurse.
    {
        const { rtc } = makeEnv();
        let pcCloseCount = 0;
        let dcCloseCount = 0;
        rtc.dataChannel = {
            close() {
                dcCloseCount++;
                rtc.close();
            },
        };
        rtc.pc = {
            close() {
                pcCloseCount++;
                rtc.close();
            },
        };
        assert.doesNotThrow(() => rtc.close());
        assert.equal(dcCloseCount, 1);
        assert.equal(pcCloseCount, 1);
        assert.equal(rtc.dataChannel, null);
        assert.equal(rtc.pc, null);
    }
});

test("G3RtcWebRtcManager.completeSession() guards missing or throwing videoEl.removeAttribute()", async () => {
    for (const mode of ["missing", "throws"]) {
        const warnings = [];
        let intervals = 0;
        let timeouts = 0;
        let plays = 0;
        const videoEl = {
            srcObject: null,
            play() {
                plays++;
                return Promise.resolve();
            },
            ...(mode === "throws"
                ? {
                      removeAttribute() {
                          throw new Error("removeAttribute boom");
                      },
                  }
                : {}),
        };
        const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            setInterval: () => ++intervals,
            clearInterval: () => {},
            setTimeout: () => ++timeouts,
            clearTimeout: () => {},
            performance: { now: () => 1000 },
            console: {
                log() {},
                warn: (...args) => warnings.push(args),
                error() {},
            },
        });
        const rtc = new G3RtcWebRtcManager(videoEl);
        const remoteStream = { id: "remote-stream" };
        rtc.pc = {
            connectionState: "connecting",
            setRemoteDescription: async () => {},
        };
        rtc.remoteStream = remoteStream;

        await assert.doesNotReject(() => rtc.completeSession("v=0\r\n"));
        assert.equal(videoEl.srcObject, remoteStream, `srcObject attached (${mode})`);
        assert.equal(plays, 1, `play() called (${mode})`);
        assert.equal(intervals, 1, `stats polling started (${mode})`);
        assert.equal(timeouts, 1, `connectTimer armed (${mode})`);
        if (mode === "throws") {
            assert.equal(warnings.length, 1);
        }
    }
});

test("LiveAudioOutputManager.close() isolates throwing onprocessorerror, state, and disconnect", () => {
    const errors = [];
    const { LiveAudioOutputManager } = loadScript("live-media-manager.js", ["LiveAudioOutputManager"], {
        console: {
            log() {},
            warn() {},
            error: (...args) => errors.push(args),
        },
    });

    // 1. Throwing workletNode.onprocessorerror setter still clears, disconnects, and closes context.
    {
        let cleared = false;
        let disconnected = false;
        let ctxClosed = false;
        const mgr = new LiveAudioOutputManager();
        mgr.workletNode = {
            set onprocessorerror(_) {
                throw new Error("onprocessorerror setter throw");
            },
            port: {
                postMessage(msg) {
                    if (msg === "clear") cleared = true;
                },
            },
            disconnect() {
                disconnected = true;
            },
        };
        mgr.audioContext = {
            state: "running",
            close() {
                ctxClosed = true;
                return Promise.resolve();
            },
        };

        assert.doesNotThrow(() => mgr.close());
        assert.equal(cleared, true);
        assert.equal(disconnected, true);
        assert.equal(ctxClosed, true);
        assert.equal(mgr.workletNode, null);
        assert.equal(mgr.audioContext, null);
    }

    // 2. Throwing audioContext.state getter still disconnects workletNode and attempts close().
    {
        let cleared = false;
        let disconnected = false;
        let ctxClosed = false;
        const mgr = new LiveAudioOutputManager();
        mgr.workletNode = {
            onprocessorerror: () => {},
            port: {
                postMessage(msg) {
                    if (msg === "clear") cleared = true;
                },
            },
            disconnect() {
                disconnected = true;
            },
        };
        mgr.audioContext = {
            get state() {
                throw new Error("state getter throw");
            },
            close() {
                ctxClosed = true;
                return Promise.resolve();
            },
        };

        assert.doesNotThrow(() => mgr.close());
        assert.equal(cleared, true);
        assert.equal(disconnected, true);
        assert.equal(ctxClosed, true);
        assert.equal(mgr.workletNode, null);
        assert.equal(mgr.audioContext, null);
    }

    // 3. Throwing workletNode.disconnect getter still closes audioContext.
    {
        let ctxClosed = false;
        const mgr = new LiveAudioOutputManager();
        mgr.workletNode = {
            onprocessorerror: () => {},
            get disconnect() {
                throw new Error("disconnect getter throw");
            },
        };
        mgr.audioContext = {
            state: "running",
            close() {
                ctxClosed = true;
                return Promise.resolve();
            },
        };

        assert.doesNotThrow(() => mgr.close());
        assert.equal(ctxClosed, true);
        assert.ok(errors.length >= 2);
    }
});

test("LiveAudioInputManager.disconnectMicrophone() isolates throwing processor.port, onmessage, and disconnect", () => {
    const errors = [];
    const { LiveAudioInputManager } = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
        clearInterval: () => {},
        console: {
            log() {},
            warn() {},
            error: (...args) => errors.push(args),
        },
    });

    for (const mode of ["port-getter", "onmessage-setter", "disconnect-getter"]) {
        let disconnected = false;
        let ctxClosed = false;
        const track = fakeTrack();
        const mgr = new LiveAudioInputManager();
        mgr.stream = { getTracks: () => [track] };
        if (mode === "port-getter") {
            mgr.processor = {
                get port() {
                    throw new Error("port getter throw");
                },
                disconnect() {
                    disconnected = true;
                },
            };
        } else if (mode === "onmessage-setter") {
            mgr.processor = {
                port: {
                    set onmessage(_) {
                        throw new Error("onmessage setter throw");
                    },
                },
                disconnect() {
                    disconnected = true;
                },
            };
        } else {
            mgr.processor = {
                port: { onmessage: () => {} },
                get disconnect() {
                    throw new Error("disconnect getter throw");
                },
            };
        }
        mgr.audioContext = {
            state: "running",
            close() {
                ctxClosed = true;
                return Promise.resolve();
            },
        };

        assert.doesNotThrow(() => mgr.disconnectMicrophone(), `disconnectMicrophone (${mode})`);
        assert.equal(track.readyState, "ended", `track stopped (${mode})`);
        if (mode !== "disconnect-getter") {
            assert.equal(disconnected, true, `processor disconnected (${mode})`);
        }
        assert.equal(ctxClosed, true, `audioContext closed (${mode})`);
        assert.equal(mgr.stream, null);
        assert.equal(mgr.processor, null);
        assert.equal(mgr.audioContext, null);
    }
    assert.equal(errors.length, 3);
});

test("Audio managers and MicLevelMeter guard throwing .state getters and non-Promise close()/resume() returns", async () => {
    const errors = [];
    const warnings = [];
    let queued = [];
    let nextId = 1;
    let throwCancel = false;
    class ThrowingStateAudioContext {
        constructor() {
            this.closed = 0;
            this.resumed = 0;
        }
        get state() {
            throw new Error("state boom");
        }
        resume() {
            this.resumed++;
            return { ok: true };
        }
        createAnalyser() {
            return {
                fftSize: 512,
                getFloatTimeDomainData(arr) {
                    arr.fill(0.2);
                },
            };
        }
        createMediaStreamSource() {
            return { connect() {} };
        }
        close() {
            this.closed++;
            return { ok: true };
        }
    }
    const { LiveAudioOutputManager, LiveAudioInputManager, MicLevelMeter } = loadScript(
        "live-media-manager.js",
        ["LiveAudioOutputManager", "LiveAudioInputManager", "MicLevelMeter"],
        {
            window: { AudioContext: ThrowingStateAudioContext },
            requestAnimationFrame: (fn) => {
                const id = nextId++;
                queued.push({ id, fn });
                return id;
            },
            cancelAnimationFrame: (id) => {
                if (throwCancel) throw new Error("cancelAnimationFrame boom");
                queued = queued.filter((entry) => entry.id !== id);
            },
            console: {
                log() {},
                warn: (...args) => warnings.push(args),
                error: (...args) => errors.push(args),
            },
        }
    );

    const out = new LiveAudioOutputManager();
    const inp = new LiveAudioInputManager();

    // 1. Non-Promise truthy return from close()/resume() does not trigger TypeError logs.
    let outClosed = 0;
    let inpClosed = 0;
    let resumed = 0;
    out._closeAudioContext({
        state: "running",
        close() {
            outClosed++;
            return { ok: true };
        },
    });
    inp._closeAudioContext({
        state: "running",
        close() {
            inpClosed++;
            return { ok: true };
        },
    });
    assert.equal(outClosed, 1);
    assert.equal(inpClosed, 1);
    assert.equal(errors.length, 0);

    out.ready = Promise.resolve({ port: { postMessage() {} } });
    out.workletNode = {};
    out.audioContext = {
        state: "suspended",
        resume() {
            resumed++;
            return { ok: true };
        },
    };
    assert.doesNotThrow(() => out.resumeContext());
    assert.equal(resumed, 1);
    assert.equal(warnings.length, 0);

    // Non-function close()/resume() are skipped cleanly.
    assert.doesNotThrow(() => out._closeAudioContext({ state: "running", close: null }));
    assert.doesNotThrow(() => inp._closeAudioContext({ state: "running", close: "bad" }));
    out.audioContext = { state: "suspended", resume: null };
    assert.doesNotThrow(() => out.resumeContext());
    assert.equal(errors.length, 0);
    assert.equal(warnings.length, 0);

    // 2. Throwing .state getter does not escape _closeAudioContext, resumeContext, resume, initializeAudioContext, or clear.
    let closeAttempted = 0;
    const throwingStateCtx = {
        get state() {
            throw new Error("state boom");
        },
        close() {
            closeAttempted++;
            return Promise.resolve();
        },
    };
    assert.doesNotThrow(() => out._closeAudioContext(throwingStateCtx));
    assert.doesNotThrow(() => inp._closeAudioContext(throwingStateCtx));
    assert.equal(closeAttempted, 2);

    out.audioContext = throwingStateCtx;
    assert.doesNotThrow(() => out.clear());
    assert.doesNotThrow(() => out.initializeAudioContext());
    assert.doesNotThrow(() => out.resumeContext());
    assert.doesNotThrow(() => out.resume());
    await Promise.resolve();

    // 3. MicLevelMeter tolerates throwing context.state in start(), tick(), and stop(),
    //    and throwing cancelAnimationFrame in stop().
    const levels = [];
    const meter = new MicLevelMeter((level) => levels.push(level));
    assert.doesNotThrow(() => meter.start({}));
    assert.equal(queued.length, 1);
    assert.ok(levels.at(-1) > 0);
    const meterCtx = meter.context;
    assert.doesNotThrow(() => queued.shift().fn());
    assert.equal(queued.length, 1);

    throwCancel = true;
    assert.doesNotThrow(() => meter.stop());
    assert.equal(meter.frame, null);
    assert.equal(meter.context, null);
    assert.equal(meterCtx.closed, 1);
    assert.equal(levels.at(-1), 0);
});

test("LiveAudioInputManager.connectMicrophone() cleans up context, stream, and processor on malformed stream or setup throws", async () => {
    const contexts = [];
    const worklets = [];
    const intervals = [];
    let throwSetInterval = false;
    class FakeAudioContext {
        constructor() {
            this.state = "running";
            this.closed = false;
            this.audioWorklet = { addModule: async () => {} };
            contexts.push(this);
        }
        createMediaStreamSource() {
            return { connect() {} };
        }
        close() {
            this.closed = true;
            this.state = "closed";
            return Promise.resolve();
        }
    }
    class FakeWorkletNode {
        constructor() {
            this.port = { onmessage: null };
            this.onprocessorerror = null;
            this.disconnected = false;
            worklets.push(this);
        }
        disconnect() {
            this.disconnected = true;
        }
    }
    let nextStream;
    const { LiveAudioInputManager } = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
        AudioContext: FakeAudioContext,
        AudioWorkletNode: FakeWorkletNode,
        navigator: {
            mediaDevices: {
                getUserMedia: async () => nextStream(),
            },
        },
        setInterval: (fn, ms) => {
            if (throwSetInterval) throw new Error("setInterval boom");
            const id = intervals.length + 1;
            intervals.push({ id, fn, ms });
            return id;
        },
        clearInterval: (id) => {
            const idx = intervals.findIndex((i) => i.id === id);
            if (idx !== -1) intervals.splice(idx, 1);
        },
        btoa,
    });

    // 1. Malformed stream missing getAudioTracks() closes AudioContext and clears state.
    const mgr = new LiveAudioInputManager();
    nextStream = () => ({});
    await assert.rejects(() => mgr.connectMicrophone(), { name: "TypeError" });
    assert.equal(contexts[0].closed, true);
    assert.equal(mgr.audioContext, null);
    assert.equal(mgr.stream, null);

    // 2. getAudioTracks() throwing on the post-addModule check stops tracks and closes AudioContext.
    const track2 = fakeTrack("audio");
    let getAudioCalls = 0;
    nextStream = () => ({
        getTracks: () => [track2],
        getAudioTracks: () => {
            getAudioCalls++;
            if (getAudioCalls === 2) throw new Error("post-addModule getAudioTracks boom");
            return [track2];
        },
    });
    await assert.rejects(() => mgr.connectMicrophone(), /post-addModule getAudioTracks boom/);
    assert.equal(contexts[1].closed, true);
    assert.equal(track2.readyState, "ended");
    assert.equal(mgr.audioContext, null);
    assert.equal(mgr.stream, null);

    // 3. track.addEventListener throwing inside onTrackEnded() disconnects processor and releases mic + context.
    const track3 = fakeTrack("audio");
    track3.addEventListener = () => {
        throw new Error("addEventListener boom");
    };
    nextStream = () => ({ getTracks: () => [track3], getAudioTracks: () => [track3] });
    await assert.rejects(() => mgr.connectMicrophone(), /addEventListener boom/);
    assert.equal(contexts[2].closed, true);
    assert.equal(track3.readyState, "ended");
    assert.equal(worklets[0].disconnected, true);
    assert.equal(worklets[0].port.onmessage, null);
    assert.equal(mgr.audioContext, null);
    assert.equal(mgr.stream, null);
    assert.equal(mgr.processor, null);
    assert.equal(mgr.interval, null);

    // 4. setInterval throwing cleans up processor, stream, and context.
    const track4 = fakeTrack("audio");
    nextStream = () => ({ getTracks: () => [track4], getAudioTracks: () => [track4] });
    throwSetInterval = true;
    await assert.rejects(() => mgr.connectMicrophone(), /setInterval boom/);
    assert.equal(contexts[3].closed, true);
    assert.equal(track4.readyState, "ended");
    assert.equal(worklets[1].disconnected, true);
    assert.equal(mgr.audioContext, null);
    assert.equal(mgr.stream, null);
    assert.equal(mgr.processor, null);
    assert.equal(mgr.interval, null);
    assert.equal(intervals.length, 0);
});

test("LiveFrameSource._attach() cleans up stream, srcObject, and interval when attach steps throw", async () => {
    const intervals = [];
    let throwSetInterval = false;
    let nextStream;
    const { LiveVideoManager } = loadScript("live-media-manager.js", ["LiveVideoManager"], {
        navigator: {
            mediaDevices: {
                getUserMedia: async () => nextStream(),
            },
        },
        setInterval: (fn, ms) => {
            if (throwSetInterval) throw new Error("setInterval boom");
            const id = intervals.length + 1;
            intervals.push({ id, fn, ms });
            return id;
        },
        clearInterval: (id) => {
            const idx = intervals.findIndex((i) => i.id === id);
            if (idx !== -1) intervals.splice(idx, 1);
        },
    });

    // 1. getVideoTracks() throw stops tracks and leaves this.stream null.
    const track0 = fakeTrack("video");
    const badStream = {
        getTracks: () => [track0],
        getVideoTracks: () => {
            throw new Error("getVideoTracks boom");
        },
    };
    const cam0 = new LiveVideoManager({ srcObject: null }, null);
    assert.throws(() => cam0._attach(badStream, true), /getVideoTracks boom/);
    assert.equal(track0.readyState, "ended");
    assert.equal(cam0.stream, null);
    assert.equal(intervals.length, 0);

    // 2. previewVideoElement.srcObject setter throw stops tracks and does not wedge startWebcam().
    const track1 = fakeTrack("video");
    const track1Ok = fakeTrack("video");
    let failSrcObject = true;
    const videoEl = {
        _srcObject: null,
        get srcObject() {
            return this._srcObject;
        },
        set srcObject(v) {
            if (failSrcObject) throw new Error("srcObject setter boom");
            this._srcObject = v;
        },
    };
    const cam1 = new LiveVideoManager(videoEl, null);
    nextStream = () => ({ getTracks: () => [track1], getVideoTracks: () => [track1] });
    await assert.rejects(() => cam1.startWebcam({ sendFrames: true }), /srcObject setter boom/);
    assert.equal(track1.readyState, "ended");
    assert.equal(cam1.stream, null);
    assert.equal(intervals.length, 0);

    // Subsequent startWebcam() succeeds once srcObject works again.
    failSrcObject = false;
    nextStream = () => ({ getTracks: () => [track1Ok], getVideoTracks: () => [track1Ok] });
    assert.equal(await cam1.startWebcam({ sendFrames: false }), true);
    assert.equal(videoEl.srcObject, cam1.stream);
    cam1.stopWebcam();

    // 3. onTrackEnded() throw clears the armed send interval, srcObject, stream, and stops tracks.
    const track2 = fakeTrack("video");
    track2.addEventListener = () => {
        throw new Error("addEventListener boom");
    };
    const preview2 = { srcObject: null };
    const cam2 = new LiveVideoManager(preview2, null);
    assert.throws(
        () => cam2._attach({ getTracks: () => [track2], getVideoTracks: () => [track2] }, true),
        /addEventListener boom/
    );
    assert.equal(track2.readyState, "ended");
    assert.equal(cam2.stream, null);
    assert.equal(cam2.interval, null);
    assert.equal(preview2.srcObject, null);
    assert.equal(intervals.length, 0);

    // 4. startSendingFrames() setInterval throw clears srcObject and stops tracks.
    const track3 = fakeTrack("video");
    const preview3 = { srcObject: null };
    const cam3 = new LiveVideoManager(preview3, null);
    throwSetInterval = true;
    assert.throws(
        () => cam3._attach({ getTracks: () => [track3], getVideoTracks: () => [track3] }, true),
        /setInterval boom/
    );
    assert.equal(track3.readyState, "ended");
    assert.equal(cam3.stream, null);
    assert.equal(cam3.interval, null);
    assert.equal(preview3.srcObject, null);
    assert.equal(intervals.length, 0);
});

test("LiveAudioInputManager handles large onmessage chunks without RangeError, ignores stale/invalid events, and supports window/globalThis btoa fallback", async () => {
    const worklets = [];
    class FakeAudioContext {
        constructor() {
            this.state = "running";
            this.audioWorklet = { addModule: async () => {} };
        }
        createMediaStreamSource() {
            return { connect() {} };
        }
        close() {
            this.state = "closed";
            return Promise.resolve();
        }
    }
    class FakeWorkletNode {
        constructor() {
            this.port = { onmessage: null };
            worklets.push(this);
        }
        disconnect() {}
    }

    // 1. Large 200k-sample chunk with globalThis.btoa (no window) works without RangeError.
    const { LiveAudioInputManager } = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
        AudioContext: FakeAudioContext,
        AudioWorkletNode: FakeWorkletNode,
        navigator: {
            mediaDevices: {
                getUserMedia: async () => {
                    const t = fakeTrack("audio");
                    return { getTracks: () => [t], getAudioTracks: () => [t] };
                },
            },
        },
        setInterval: () => 1,
        clearInterval() {},
        btoa,
    });
    const mgr = new LiveAudioInputManager();
    const sent = [];
    mgr.onNewAudioRecordingChunk = (b64) => sent.push(b64);
    await mgr.connectMicrophone();

    const handler = worklets[0].port.onmessage;
    const huge = new Int16Array(200000);
    huge[0] = 1234;
    huge[199999] = -4321;
    assert.doesNotThrow(() => handler({ data: huge }));
    assert.equal(sent.length, 1);
    const decoded = Buffer.from(sent[0], "base64");
    assert.equal(decoded.length, 200000 * 2);
    assert.equal(decoded.readInt16LE(0), 1234);
    assert.equal(decoded.readInt16LE((200000 - 1) * 2), -4321);

    // Invalid/empty event payloads are ignored safely.
    for (const bad of [null, undefined, { data: null }, { data: "abc" }, { data: [] }, { data: { length: NaN } }]) {
        assert.doesNotThrow(() => handler(bad));
    }
    assert.equal(mgr.pcmData.length, 0);

    // Stale handler captured before disconnectMicrophone() is ignored.
    mgr.disconnectMicrophone();
    handler({ data: new Int16Array([42, 43]) });
    assert.equal(mgr.pcmData.length, 0);
    assert.equal(sent.length, 1);

    // 2. window.btoa is used when bare/globalThis btoa is absent.
    let windowBtoaCalls = 0;
    const gWinOnly = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
        window: {
            btoa: (s) => {
                windowBtoaCalls++;
                return btoa(s);
            },
        },
        btoa: undefined,
    });
    const winMgr = new gWinOnly.LiveAudioInputManager();
    const winChunks = [];
    winMgr.onNewAudioRecordingChunk = (b64) => winChunks.push(b64);
    winMgr.pcmData = [100, -100];
    winMgr.recordChunk();
    assert.equal(windowBtoaCalls, 1);
    assert.equal(winChunks.length, 1);
    const winDecoded = Buffer.from(winChunks[0], "base64");
    assert.equal(winDecoded.readInt16LE(0), 100);
    assert.equal(winDecoded.readInt16LE(2), -100);

    // 3. Missing window.btoa and globalThis.btoa throws a descriptive TypeError.
    const gNoBtoa = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
        window: {},
        btoa: undefined,
    });
    const noBtoaMgr = new gNoBtoa.LiveAudioInputManager();
    noBtoaMgr.pcmData = [1, 2];
    assert.throws(() => noBtoaMgr.recordChunk(), /btoa.*unavailable/i);
});

test("LiveVideoOutputManager.initMediaSource() guards absent window, isTypeSupported, partial video elements, and setup throws", () => {
    // 1. Absent window with no global MediaSource marks unplayable without ReferenceError.
    const videoEl = {
        style: { display: "none" },
        src: "",
        addEventListener() {},
        play: () => Promise.resolve(),
    };
    const gNoWin = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
        document: { getElementById: (id) => (id === "video_player" ? videoEl : null) },
        URL: { createObjectURL: () => "blob:never", revokeObjectURL() {} },
    });
    const outNoWin = new gNoWin.LiveVideoOutputManager();
    assert.doesNotThrow(() => outNoWin.initMediaSource());
    assert.match(outNoWin.unplayableDetail, /Media Source Extensions can't play/);
    assert.equal(outNoWin.objectUrl, null);

    // 2. Absent window falls back to globalThis.MediaSource when present.
    class GlobalMS {
        static isTypeSupported() {
            return true;
        }
        addEventListener() {}
    }
    const gGlobalMs = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
        MediaSource: GlobalMS,
        document: { getElementById: (id) => (id === "video_player" ? videoEl : null) },
        URL: { createObjectURL: () => "blob:global", revokeObjectURL() {} },
    });
    const outGlobal = new gGlobalMs.LiveVideoOutputManager();
    assert.doesNotThrow(() => outGlobal.initMediaSource());
    assert.equal(outGlobal.objectUrl, "blob:global");
    assert.equal(videoEl.src, "blob:global");

    // 3. Missing, non-function, or throwing isTypeSupported marks unplayable cleanly.
    for (const MediaSourceStub of [
        class {},
        class {
            static isTypeSupported = "yes";
        },
        class {
            static isTypeSupported() {
                throw new Error("isTypeSupported boom");
            }
        },
    ]) {
        const gBadIsType = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
            window: { MediaSource: MediaSourceStub },
            document: { getElementById: (id) => (id === "video_player" ? videoEl : null) },
            URL: { createObjectURL: () => "blob:never", revokeObjectURL() {} },
        });
        const out = new gBadIsType.LiveVideoOutputManager();
        assert.doesNotThrow(() => out.initMediaSource());
        assert.match(out.unplayableDetail, /Media Source Extensions can't play/);
        assert.equal(out.mediaSource, null);
        assert.equal(out.objectUrl, null);
    }

    // 4. Partial video element without .style or with throwing .style still attaches without leaking objectUrl.
    for (const partialVideo of [
        { src: "", addEventListener() {}, play: () => Promise.resolve() },
        {
            src: "",
            get style() {
                throw new Error("style getter boom");
            },
            addEventListener() {},
            play: () => Promise.resolve(),
        },
    ]) {
        const revoked = [];
        const gPartial = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
            window: { MediaSource: GlobalMS },
            document: { getElementById: (id) => (id === "video_player" ? partialVideo : null) },
            URL: {
                createObjectURL: () => "blob:partial",
                revokeObjectURL: (u) => revoked.push(u),
            },
        });
        const out = new gPartial.LiveVideoOutputManager();
        assert.doesNotThrow(() => out.initMediaSource());
        assert.equal(out.objectUrl, "blob:partial");
        assert.equal(partialVideo.src, "blob:partial");
        assert.deepEqual(revoked, []);
    }

    // 5. Synchronous throw after URL.createObjectURL (e.g. video.src setter) revokes objectUrl and clears state.
    const revokedOnThrow = [];
    const throwingSrcVideo = {
        style: {},
        set src(_) {
            throw new Error("src setter boom");
        },
        addEventListener() {},
        play: () => Promise.resolve(),
    };
    const gThrowSrc = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
        window: { MediaSource: GlobalMS },
        document: { getElementById: (id) => (id === "video_player" ? throwingSrcVideo : null) },
        URL: {
            createObjectURL: () => "blob:revoked",
            revokeObjectURL: (u) => revokedOnThrow.push(u),
        },
    });
    const outThrowSrc = new gThrowSrc.LiveVideoOutputManager();
    assert.throws(() => outThrowSrc.initMediaSource(), /src setter boom/);
    assert.equal(outThrowSrc.mediaSource, null);
    assert.equal(outThrowSrc.objectUrl, null);
    assert.deepEqual(revokedOnThrow, ["blob:revoked"]);
});

test("LiveVideoOutputManager.playVideoChunk() guards missing or throwing .style on video and image elements", () => {
    const appended = [];
    const partialVideo = {
        get style() {
            throw new Error("video style boom");
        },
        parentElement: {
            appendChild: (el) => appended.push(el),
        },
    };
    const createdImg = { id: "", src: "" }; // No .style
    const elements = { video_player: partialVideo };
    const { LiveVideoOutputManager } = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
        document: {
            getElementById: (id) => elements[id] || null,
            createElement: () => {
                elements.avatar_frame_img = createdImg;
                return createdImg;
            },
        },
    });
    const out = new LiveVideoOutputManager();
    assert.doesNotThrow(() => out.playVideoChunk("AQID", "image/png"));
    assert.equal(appended.length, 1);
    assert.equal(createdImg.id, "avatar_frame_img");
    assert.equal(createdImg.src, "data:image/png;base64,AQID");

    // Throwing img.style still sets img.src without throwing.
    const throwingImg = {
        get style() {
            throw new Error("img style boom");
        },
        src: "",
    };
    elements.avatar_frame_img = throwingImg;
    assert.doesNotThrow(() => out.playVideoChunk("BAUG", "image/jpeg"));
    assert.equal(throwingImg.src, "data:image/jpeg;base64,BAUG");
});

test("LiveVideoOutputManager.attachVideoListeners() guards missing addEventListener and play-handler buffered throws", () => {
    const { LiveVideoOutputManager } = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {});
    const out = new LiveVideoOutputManager();

    // Missing addEventListener returns cleanly without marking attached.
    assert.doesNotThrow(() => out.attachVideoListeners({}));
    assert.equal(out.videoListenersAttached, false);

    const listeners = {};
    const videoEl = {
        srcObject: null,
        currentTime: 0,
        addEventListener: (type, fn) => {
            listeners[type] = fn;
        },
    };
    out.attachVideoListeners(videoEl);
    assert.equal(out.videoListenersAttached, true);

    // Throwing buffered.end() does not escape the 'play' listener.
    out.sourceBuffer = {
        buffered: {
            length: 1,
            end() {
                throw new Error("InvalidStateError: removed from MediaSource");
            },
        },
    };
    assert.doesNotThrow(() => listeners.play());
    assert.equal(videoEl.currentTime, 0);

    // Throwing buffered.length getter and null buffered are also ignored.
    out.sourceBuffer = {
        buffered: {
            get length() {
                throw new Error("length getter boom");
            },
        },
    };
    assert.doesNotThrow(() => listeners.play());
    out.sourceBuffer = { buffered: null };
    assert.doesNotThrow(() => listeners.play());

    // Non-finite liveEdge is ignored; finite lagging liveEdge jumps to liveEdge - 0.3.
    out.sourceBuffer = {
        buffered: {
            length: 1,
            end: () => NaN,
        },
    };
    assert.doesNotThrow(() => listeners.play());
    assert.equal(videoEl.currentTime, 0);

    out.sourceBuffer = {
        buffered: {
            length: 1,
            end: () => 10,
        },
    };
    assert.doesNotThrow(() => listeners.play());
    assert.equal(videoEl.currentTime, 9.7);
});

test("G3RtcWebRtcManager.startMicrophone() clears micStream and stops tracks when getAudioTracks or onTrackEnded throws", async () => {
    for (const mode of [
        "getAudioTracks-throws",
        "getAudioTracks-returns-null",
        "addEventListener-getter-throws",
        "addEventListener-throws",
        "index0-throws",
    ]) {
        let stopped = 0;
        const replacedTracks = [];
        const makeTrack = () => {
            const base = {
                readyState: "live",
                stop() {
                    stopped++;
                },
                addEventListener() {},
            };
            if (mode === "addEventListener-getter-throws") {
                Object.defineProperty(base, "addEventListener", {
                    get() {
                        throw new Error("addEventListener getter boom");
                    },
                });
            } else if (mode === "addEventListener-throws") {
                base.addEventListener = () => {
                    throw new Error("addEventListener boom");
                };
            }
            return base;
        };
        const track = makeTrack();
        const stream = {
            getTracks: () => [track],
            getAudioTracks: () => {
                if (mode === "getAudioTracks-throws") {
                    throw new Error("getAudioTracks boom");
                }
                if (mode === "getAudioTracks-returns-null") {
                    return null;
                }
                if (mode === "index0-throws") {
                    const arr = [track];
                    Object.defineProperty(arr, 0, {
                        enumerable: true,
                        get() {
                            throw new Error("index0 boom");
                        },
                    });
                    return arr;
                }
                return [track];
            },
        };
        const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            navigator: {
                mediaDevices: {
                    getUserMedia: async () => stream,
                },
            },
            performance: { now: () => 1000 },
        });
        const rtc = new G3RtcWebRtcManager();
        rtc.audioSender = {
            replaceTrack: async (nextTrack) => {
                replacedTracks.push(nextTrack);
            },
        };

        await assert.rejects(() => rtc.startMicrophone(), undefined, `rejects (${mode})`);
        assert.equal(rtc.micStream, null, `micStream cleared (${mode})`);
        assert.equal(stopped, 1, `track stopped (${mode})`);
        assert.deepStrictEqual(replacedTracks, [null], `only initial stopMicrophone cleared sender (${mode})`);
    }

    // Re-entrant stopMicrophone() fired synchronously during onTrackEnded skips replaceTrack().
    {
        let stopped = 0;
        let replaced = 0;
        let rtc;
        const track = {
            readyState: "live",
            stop() {
                stopped++;
            },
            addEventListener(_type, fn) {
                fn();
            },
        };
        const stream = {
            getTracks: () => [track],
            getAudioTracks: () => [track],
        };
        const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            navigator: {
                mediaDevices: {
                    getUserMedia: async () => stream,
                },
            },
            performance: { now: () => 1000 },
        });
        rtc = new G3RtcWebRtcManager();
        rtc.audioSender = {
            replaceTrack: async (nextTrack) => {
                if (nextTrack) replaced++;
            },
        };
        rtc.onMicrophoneEnded = () => {
            rtc.stopMicrophone();
        };

        await assert.doesNotReject(() => rtc.startMicrophone());
        assert.equal(rtc.micStream, null);
        assert.equal(stopped, 1);
        assert.equal(replaced, 0);
    }
});

test("G3RtcWebRtcManager.completeSession() guards throwing videoEl.srcObject and re-entrant close()", async () => {
    // 1. Throwing videoEl.srcObject setter warns, skips play(), and still starts stats + connectTimer.
    {
        const warnings = [];
        let intervals = 0;
        let timeouts = 0;
        let plays = 0;
        const videoEl = {
            removeAttribute() {},
            set srcObject(_) {
                throw new Error("srcObject setter boom");
            },
            play() {
                plays++;
                return Promise.resolve();
            },
        };
        const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            setInterval: () => ++intervals,
            clearInterval: () => {},
            setTimeout: () => ++timeouts,
            clearTimeout: () => {},
            performance: { now: () => 1000 },
            console: {
                log() {},
                warn: (...args) => warnings.push(args),
                error() {},
            },
        });
        const rtc = new G3RtcWebRtcManager(videoEl);
        rtc.pc = {
            connectionState: "connecting",
            setRemoteDescription: async () => {},
        };
        rtc.remoteStream = { id: "remote-stream" };

        await assert.doesNotReject(() => rtc.completeSession("v=0\r\n"));
        assert.equal(warnings.length, 1);
        assert.equal(plays, 0);
        assert.equal(intervals, 1);
        assert.equal(timeouts, 1);
    }

    // 2. Re-entrant close() inside removeAttribute() or srcObject setter skips play(), stats, and connectTimer.
    for (const hook of ["removeAttribute", "srcObject"]) {
        let intervals = 0;
        let timeouts = 0;
        let plays = 0;
        let rtc;
        const videoEl = {
            removeAttribute() {
                if (hook === "removeAttribute") rtc.close();
            },
            set srcObject(_) {
                if (hook === "srcObject") rtc.close();
            },
            play() {
                plays++;
                return Promise.resolve();
            },
        };
        const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            setInterval: () => ++intervals,
            clearInterval: () => {},
            setTimeout: () => ++timeouts,
            clearTimeout: () => {},
            performance: { now: () => 1000 },
        });
        rtc = new G3RtcWebRtcManager(videoEl);
        rtc.pc = {
            connectionState: "connecting",
            setRemoteDescription: async () => {},
            close() {},
        };
        rtc.remoteStream = { id: "remote-stream" };

        await assert.doesNotReject(() => rtc.completeSession("v=0\r\n"));
        assert.equal(plays, 0, `play skipped (${hook})`);
        assert.equal(intervals, 0, `stats polling skipped (${hook})`);
        assert.equal(timeouts, 0, `connectTimer skipped (${hook})`);
    }
});

test("LiveAudioInputManager.recordChunk() clears pcmData before encoding so btoa failures cannot accumulate stale samples", () => {
    // 1. Missing btoa clears buffered samples instead of retaining them across chunks.
    const gNoBtoa = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
        window: {},
        btoa: undefined,
    });
    const noBtoaMgr = new gNoBtoa.LiveAudioInputManager();
    noBtoaMgr.pcmData.push(100, 200);
    assert.throws(() => noBtoaMgr.recordChunk(), /btoa.*unavailable/i);
    assert.equal(noBtoaMgr.pcmData.length, 0);

    // 2. A transient btoa throw discards the failed chunk and does not replay it on recovery.
    let failOnce = true;
    const sent = [];
    const gFlakyBtoa = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
        window: {
            btoa: (s) => {
                if (failOnce) {
                    failOnce = false;
                    throw new Error("btoa boom");
                }
                return btoa(s);
            },
        },
        btoa: undefined,
    });
    const flakyMgr = new gFlakyBtoa.LiveAudioInputManager();
    flakyMgr.onNewAudioRecordingChunk = (b64) => sent.push(b64);
    flakyMgr.pcmData.push(111, 222);
    assert.throws(() => flakyMgr.recordChunk(), /btoa boom/);
    assert.equal(flakyMgr.pcmData.length, 0);
    assert.equal(sent.length, 0);

    flakyMgr.pcmData.push(333, -444);
    assert.doesNotThrow(() => flakyMgr.recordChunk());
    assert.equal(flakyMgr.pcmData.length, 0);
    assert.equal(sent.length, 1);
    const decoded = Buffer.from(sent[0], "base64");
    assert.equal(decoded.byteLength, 4);
    assert.equal(decoded.readInt16LE(0), 333);
    assert.equal(decoded.readInt16LE(2), -444);

    // 3. Non-array pcmData is ignored without throwing.
    flakyMgr.pcmData = null;
    assert.doesNotThrow(() => flakyMgr.recordChunk());
});

test("stopStreamTracks() guards non-iterable getTracks() and throwing iterators without aborting teardown", () => {
    const errors = [];
    const { stopStreamTracks, LiveAudioInputManager, G3RtcWebRtcManager } = loadScript(
        "live-media-manager.js",
        ["stopStreamTracks", "LiveAudioInputManager", "G3RtcWebRtcManager"],
        {
            clearInterval() {},
            document: {
                getElementById: () => ({ textContent: "" }),
            },
            console: {
                log() {},
                warn() {},
                error: (...args) => errors.push(args),
            },
        }
    );

    // 1. Non-iterable objects, primitives, and throwing iterators never throw; valid tracks yielded before a throw still stop.
    assert.doesNotThrow(() => stopStreamTracks({ getTracks: () => ({}) }, "test"));
    assert.doesNotThrow(() => stopStreamTracks({ getTracks: () => 42 }, "test"));
    assert.doesNotThrow(() => stopStreamTracks({ getTracks: () => "abc" }, "test"));
    assert.doesNotThrow(() =>
        stopStreamTracks(
            {
                getTracks: () => ({
                    get [Symbol.iterator]() {
                        throw new Error("iterator getter boom");
                    },
                }),
            },
            "test"
        )
    );
    let firstTrackStopped = 0;
    assert.doesNotThrow(() =>
        stopStreamTracks(
            {
                getTracks: () => ({
                    [Symbol.iterator]() {
                        let i = 0;
                        return {
                            next() {
                                if (i++ === 0) {
                                    return {
                                        done: false,
                                        value: {
                                            stop() {
                                                firstTrackStopped++;
                                            },
                                        },
                                    };
                                }
                                throw new Error("iterator next boom");
                            },
                        };
                    },
                }),
            },
            "test"
        )
    );
    assert.equal(firstTrackStopped, 1);
    assert.ok(errors.length >= 2);

    // 2. LiveAudioInputManager.disconnectMicrophone() still closes AudioContext.
    const badStream = { getTracks: () => ({}) };
    let contextClosed = 0;
    const audioMgr = new LiveAudioInputManager();
    audioMgr.stream = badStream;
    audioMgr.audioContext = {
        state: "running",
        close() {
            contextClosed++;
            return Promise.resolve();
        },
    };
    assert.doesNotThrow(() => audioMgr.disconnectMicrophone());
    assert.equal(audioMgr.stream, null);
    assert.equal(audioMgr.audioContext, null);
    assert.equal(contextClosed, 1);

    // 3. G3RtcWebRtcManager.close() still closes dataChannel, pc, and wakes onSendersDropped.
    let pcClosed = 0;
    let dcClosed = 0;
    let droppedWoken = 0;
    const rtc = new G3RtcWebRtcManager(null);
    rtc.micStream = badStream;
    rtc.dataChannel = {
        close() {
            dcClosed++;
        },
    };
    rtc.pc = {
        close() {
            pcClosed++;
        },
    };
    rtc.onSendersDropped.add(() => droppedWoken++);
    assert.doesNotThrow(() => rtc.close({ keepLocalMedia: false }));
    assert.equal(rtc.micStream, null);
    assert.equal(rtc.dataChannel, null);
    assert.equal(rtc.pc, null);
    assert.equal(dcClosed, 1);
    assert.equal(pcClosed, 1);
    assert.equal(droppedWoken, 1);
});

test("G3RtcWebRtcManager.waitForIceGathering() resolves and cleans up if listener or state APIs throw", async () => {
    const warnings = [];
    let activeTimers = new Map();
    let nextTimerId = 1;
    const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
        setTimeout: (fn) => {
            const id = nextTimerId++;
            activeTimers.set(id, fn);
            return id;
        },
        clearTimeout: (id) => {
            activeTimers.delete(id);
        },
        console: {
            log() {},
            warn: (...args) => warnings.push(args),
            error() {},
        },
    });

    // 1. removeEventListener throwing during close() still clears timer, onSendersDropped, and resolves.
    const rtcClose = new G3RtcWebRtcManager(null);
    rtcClose.pc = {
        iceGatheringState: "gathering",
        addEventListener() {},
        removeEventListener() {
            throw new Error("removeEventListener boom");
        },
        close() {},
    };
    let closeResolved = false;
    const pClose = rtcClose.waitForIceGathering(500).then(() => {
        closeResolved = true;
    });
    assert.equal(activeTimers.size, 1);
    assert.equal(rtcClose.onSendersDropped.size, 1);
    rtcClose.close();
    await pClose;
    assert.equal(closeResolved, true);
    assert.equal(activeTimers.size, 0);
    assert.equal(rtcClose.onSendersDropped.size, 0);

    // 2. removeEventListener throwing on icegatheringstatechange still removes from onSendersDropped and resolves once.
    let onStateChange = null;
    let removeCalls = 0;
    const rtcEvent = new G3RtcWebRtcManager(null);
    rtcEvent.pc = {
        iceGatheringState: "gathering",
        addEventListener(_ev, fn) {
            onStateChange = fn;
        },
        removeEventListener() {
            removeCalls++;
            throw new Error("removeEventListener event boom");
        },
    };
    let eventResolved = false;
    const pEvent = rtcEvent.waitForIceGathering(500).then(() => {
        eventResolved = true;
    });
    assert.equal(rtcEvent.onSendersDropped.size, 1);
    rtcEvent.pc.iceGatheringState = "complete";
    assert.doesNotThrow(() => onStateChange());
    // A duplicate event after settling is ignored.
    assert.doesNotThrow(() => onStateChange());
    await pEvent;
    assert.equal(eventResolved, true);
    assert.equal(removeCalls, 1);
    assert.equal(activeTimers.size, 0);
    assert.equal(rtcEvent.onSendersDropped.size, 0);

    // 3. Throwing or missing addEventListener resolves without leaking timers or onSendersDropped.
    const rtcBadAdd = new G3RtcWebRtcManager(null);
    rtcBadAdd.pc = {
        iceGatheringState: "gathering",
        addEventListener() {
            throw new Error("addEventListener boom");
        },
    };
    await assert.doesNotReject(() => rtcBadAdd.waitForIceGathering(500));
    assert.equal(activeTimers.size, 0);
    assert.equal(rtcBadAdd.onSendersDropped.size, 0);

    const rtcNoAdd = new G3RtcWebRtcManager(null);
    rtcNoAdd.pc = { iceGatheringState: "gathering" };
    await assert.doesNotReject(() => rtcNoAdd.waitForIceGathering(500));
    assert.equal(activeTimers.size, 0);
    assert.equal(rtcNoAdd.onSendersDropped.size, 0);

    // 4. Throwing iceGatheringState getter during event settles and cleans up cleanly.
    let stateGetterThrows = false;
    let stateListener = null;
    const rtcBadState = new G3RtcWebRtcManager(null);
    rtcBadState.pc = {
        get iceGatheringState() {
            if (stateGetterThrows) throw new Error("state getter boom");
            return "gathering";
        },
        addEventListener(_ev, fn) {
            stateListener = fn;
        },
        removeEventListener() {},
    };
    const pBadState = rtcBadState.waitForIceGathering(500);
    stateGetterThrows = true;
    assert.doesNotThrow(() => stateListener());
    await pBadState;
    assert.equal(activeTimers.size, 0);
    assert.equal(rtcBadState.onSendersDropped.size, 0);
    assert.ok(warnings.length >= 3);
});

test("LiveVideoOutputManager.finishRecording() drains recordedChunks before new Blob() and survives Blob throws", () => {
    const errors = [];
    let shouldFailBlob = true;
    const createdMediaSources = [];
    const { LiveVideoOutputManager } = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
        Blob: class FakeBlob {
            constructor(parts, opts) {
                if (shouldFailBlob) throw new Error("Blob allocation failed");
                this.parts = parts;
                this.type = opts?.type;
            }
        },
        URL: {
            createObjectURL: () => "blob:test-stream",
            revokeObjectURL: () => {},
        },
        document: {
            getElementById: (id) => (id === "video_player" ? { style: {}, addEventListener() {}, play: () => Promise.resolve() } : null),
        },
        window: {
            MediaSource: class FakeMediaSource {
                constructor() {
                    createdMediaSources.push(this);
                }
                static isTypeSupported() {
                    return true;
                }
                addEventListener() {}
            },
        },
        console: {
            log() {},
            warn() {},
            error: (...args) => errors.push(args),
        },
    });

    // 1. Direct finishRecording() clears chunks on Blob throw and does not block subsequent initMediaSource().
    const mgr = new LiveVideoOutputManager();
    mgr.recordedChunks.push(new ArrayBuffer(1024));
    assert.doesNotThrow(() => mgr.finishRecording());
    assert.equal(mgr.recordedChunks.length, 0);
    assert.equal(mgr.finishedRecordings.length, 0);
    assert.doesNotThrow(() => mgr.initMediaSource());
    assert.equal(createdMediaSources.length, 1);
    assert.equal(mgr.mediaSource, createdMediaSources[0]);

    // 2. recordChunk() hitting maxRecordedBytes still clears chunks and notifies onRecordingLimit when Blob throws.
    const limitNotices = [];
    mgr.maxRecordedBytes = 512;
    mgr.onRecordingLimit = (msg) => limitNotices.push(msg);
    mgr.recordedChunks.push(new ArrayBuffer(256));
    mgr.recordedBytes = 256;
    assert.doesNotThrow(() => mgr.recordChunk(new ArrayBuffer(512)));
    assert.equal(mgr.recordingLimitReached, true);
    assert.equal(mgr.recordedChunks.length, 0);
    assert.equal(limitNotices.length, 1);

    // 3. getRecordings() preserves earlier completed recordings even if finalizing the latest stream throws.
    shouldFailBlob = false;
    mgr.recordedChunks.push(new ArrayBuffer(128));
    mgr.finishRecording();
    assert.equal(mgr.finishedRecordings.length, 1);
    shouldFailBlob = true;
    mgr.recordedChunks.push(new ArrayBuffer(128));
    const recordings = mgr.getRecordings();
    assert.equal(recordings.length, 1);
    assert.equal(mgr.recordedChunks.length, 0);

    // 4. Non-array recordedChunks is normalized without throwing.
    mgr.recordedChunks = null;
    assert.doesNotThrow(() => mgr.finishRecording());
    assert.ok(Array.isArray(mgr.recordedChunks));
    assert.ok(errors.length >= 3);
});

test("MicLevelMeter closes its AudioContext and clears frame when an animation-frame tick throws", () => {
    const errors = [];
    const contexts = [];
    let rafQueue = [];
    let nextFrameId = 100;
    let failGetFloat = false;
    let failNextRaf = false;

    class FakeAudioContext {
        constructor() {
            this.state = "running";
            this.closed = 0;
            contexts.push(this);
        }
        createAnalyser() {
            return {
                fftSize: 512,
                getFloatTimeDomainData(arr) {
                    if (failGetFloat) throw new Error("analyser boom");
                    arr.fill(0.25);
                },
            };
        }
        createMediaStreamSource() {
            return { connect() {} };
        }
        close() {
            this.closed++;
            this.state = "closed";
            return Promise.resolve();
        }
    }

    const { MicLevelMeter } = loadScript("live-media-manager.js", ["MicLevelMeter"], {
        window: { AudioContext: FakeAudioContext },
        requestAnimationFrame: (cb) => {
            if (failNextRaf) {
                failNextRaf = false;
                throw new Error("rAF schedule boom");
            }
            const id = nextFrameId++;
            rafQueue.push({ id, cb });
            return id;
        },
        cancelAnimationFrame: (id) => {
            rafQueue = rafQueue.filter((entry) => entry.id !== id);
        },
        console: {
            log() {},
            warn() {},
            error: (...args) => errors.push(args),
        },
    });

    // 1. onLevel throwing on an animation frame (and even during rollback onLevel(0)) closes context and clears frame.
    let calls = 0;
    const meter = new MicLevelMeter(() => {
        calls++;
        if (calls === 3) throw new Error("onLevel rAF boom");
        if (calls === 4) throw new Error("rollback zero boom");
    });
    meter.start({});
    assert.equal(calls, 2);
    assert.equal(meter.frame, 100);
    const firstFrame = rafQueue.shift();
    assert.doesNotThrow(() => firstFrame.cb());
    assert.equal(contexts[0].closed, 1);
    assert.equal(meter.context, null);
    assert.equal(meter.frame, null);
    assert.equal(meter.stopping, false);
    assert.equal(rafQueue.length, 0);

    // 2. analyser.getFloatTimeDomainData() throwing on an animation frame also stops and closes cleanly.
    const levels2 = [];
    const meter2 = new MicLevelMeter((lvl) => levels2.push(lvl));
    meter2.start({});
    const frame2 = rafQueue.shift();
    failGetFloat = true;
    assert.doesNotThrow(() => frame2.cb());
    failGetFloat = false;
    assert.equal(contexts[1].closed, 1);
    assert.equal(meter2.context, null);
    assert.equal(meter2.frame, null);
    assert.equal(levels2.at(-1), 0);

    // 3. requestAnimationFrame() throwing on an animation frame closes context and leaves frame null.
    const meter3 = new MicLevelMeter(() => {});
    meter3.start({});
    const frame3 = rafQueue.shift();
    failNextRaf = true;
    assert.doesNotThrow(() => frame3.cb());
    assert.equal(contexts[2].closed, 1);
    assert.equal(meter3.context, null);
    assert.equal(meter3.frame, null);

    // 4. Re-entrant start() inside onLevel followed by a throw on rAF does not tear down the newer context.
    let restartCalls = 0;
    const meter4 = new MicLevelMeter(() => {
        restartCalls++;
        if (restartCalls === 3) {
            meter4.start({});
            throw new Error("throw after restart");
        }
    });
    meter4.start({});
    const oldContext = meter4.context;
    const frame4 = rafQueue.shift();
    assert.doesNotThrow(() => frame4.cb());
    assert.equal(oldContext.closed, 1);
    assert.notEqual(meter4.context, null);
    assert.notEqual(meter4.context, oldContext);
    assert.equal(meter4.context.closed, 0);
    assert.notEqual(meter4.frame, null);
    meter4.stop();
    assert.equal(meter4.context, null);
    assert.equal(meter4.frame, null);
    assert.ok(errors.length >= 4);
});

test("LiveFrameSource.captureFrameB64() catches throwing video dimension and canvas method getters", () => {
    const errors = [];
    const { LiveVideoManager } = loadScript("live-media-manager.js", ["LiveVideoManager"], {
        console: {
            log() {},
            warn() {},
            error: (...args) => errors.push(args),
        },
    });
    const frames = [];

    // 1. Throwing video.videoWidth getter.
    const cam1 = new LiveVideoManager(
        {
            get videoWidth() {
                throw new Error("videoWidth boom");
            },
            videoHeight: 480,
        },
        {
            getContext: () => ({ drawImage() {} }),
            toDataURL: () => "data:image/jpeg;base64,AAAA",
        },
    );
    cam1.stream = { id: "s1" };
    cam1.onNewFrame = (frame) => frames.push(frame);
    assert.equal(cam1.captureFrameB64(), "");
    assert.doesNotThrow(() => cam1.newFrame());

    // 2. Throwing video.videoHeight getter.
    const cam2 = new LiveVideoManager(
        {
            videoWidth: 640,
            get videoHeight() {
                throw new Error("videoHeight boom");
            },
        },
        {
            getContext: () => ({ drawImage() {} }),
            toDataURL: () => "data:image/jpeg;base64,AAAA",
        },
    );
    cam2.stream = { id: "s2" };
    assert.equal(cam2.captureFrameB64(), "");

    // 3. Throwing ctx.drawImage and canvas.toDataURL getters.
    const cam3 = new LiveVideoManager(
        { videoWidth: 640, videoHeight: 480 },
        {
            getContext: () => ({
                get drawImage() {
                    throw new Error("drawImage getter boom");
                },
            }),
            toDataURL: () => "data:image/jpeg;base64,AAAA",
        },
    );
    cam3.stream = { id: "s3" };
    assert.equal(cam3.captureFrameB64(), "");

    const cam4 = new LiveVideoManager(
        { videoWidth: 640, videoHeight: 480 },
        {
            getContext: () => ({ drawImage() {} }),
            get toDataURL() {
                throw new Error("toDataURL getter boom");
            },
        },
    );
    cam4.stream = { id: "s4" };
    assert.equal(cam4.captureFrameB64(), "");

    assert.deepEqual(frames, []);
    assert.equal(errors.length, 5);
});

test("LiveVideoOutputManager.playVideoChunk() guards DOM creation, appendChild, and imgEl.src throws", () => {
    const warnings = [];
    const warnConsole = {
        log() {},
        warn: (...args) => warnings.push(args),
        error() {},
    };

    // 1. appendChild() throw does not crash and does not set src on the unattached element.
    const unattachedImg = { style: {}, src: "" };
    const videoWithThrowingAppend = {
        style: { display: "block" },
        parentElement: {
            appendChild() {
                throw new Error("HierarchyRequestError");
            },
        },
    };
    const g1 = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
        document: {
            getElementById: (id) => (id === "video_player" ? videoWithThrowingAppend : null),
            createElement: () => unattachedImg,
        },
        console: warnConsole,
    });
    const mgr1 = new g1.LiveVideoOutputManager();
    assert.doesNotThrow(() => mgr1.playVideoChunk("AQID", "image/jpeg"));
    assert.equal(unattachedImg.src, "");
    assert.equal(videoWithThrowingAppend.style.display, "none");

    // 2. Existing imgEl with throwing src setter does not throw.
    const throwingSrcImg = {
        style: { display: "none" },
        set src(_) {
            throw new Error("imgEl.src boom");
        },
    };
    const g2 = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
        document: {
            getElementById: (id) => {
                if (id === "video_player") return { style: {} };
                if (id === "avatar_frame_img") return throwingSrcImg;
                return null;
            },
        },
        console: warnConsole,
    });
    const mgr2 = new g2.LiveVideoOutputManager();
    assert.doesNotThrow(() => mgr2.playVideoChunk("AQID", "image/png"));
    assert.equal(throwingSrcImg.style.display, "block");

    // 3. Throwing video.parentElement getter and document.createElement() throw are isolated.
    const videoWithThrowingParent = {
        style: { display: "block" },
        get parentElement() {
            throw new Error("parentElement boom");
        },
    };
    const g3 = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
        document: {
            getElementById: (id) => (id === "video_player" ? videoWithThrowingParent : null),
            createElement() {
                throw new Error("createElement boom");
            },
        },
        console: warnConsole,
    });
    const mgr3 = new g3.LiveVideoOutputManager();
    assert.doesNotThrow(() => mgr3.playVideoChunk("AQID", "image/jpeg"));
    assert.equal(videoWithThrowingParent.style.display, "none");

    const g4 = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
        document: {
            getElementById: (id) => (id === "video_player" ? { style: {}, parentElement: { appendChild() {} } } : null),
            createElement() {
                throw new Error("createElement boom");
            },
        },
        console: warnConsole,
    });
    const mgr4 = new g4.LiveVideoOutputManager();
    assert.doesNotThrow(() => mgr4.playVideoChunk("AQID", "image/jpeg"));
    assert.ok(warnings.length >= 4);
});

test("LiveVideoOutputManager.attachVideoListeners() guards DOM reads/writes in waiting, playing, and play", () => {
    const warnings = [];
    const elements = {
        "download-speed": {
            get textContent() {
                throw new Error("download-speed getter boom");
            },
        },
        "recommended-video-bitrate": { textContent: "--" },
    };
    const { LiveVideoOutputManager } = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
        document: {
            getElementById: (id) => elements[id] || null,
        },
        console: {
            log() {},
            warn: (...args) => warnings.push(args),
            error() {},
        },
    });
    const mgr = new LiveVideoOutputManager();
    const listeners = {};
    const video = {
        get srcObject() {
            throw new Error("srcObject getter boom");
        },
        addEventListener: (type, fn) => {
            listeners[type] = fn;
        },
    };
    mgr.attachVideoListeners(video);

    // 1. Throwing download-speed getter falls back to 0.00 and still writes recommended bitrate.
    assert.doesNotThrow(() => listeners.waiting());
    assert.equal(elements["recommended-video-bitrate"].textContent, "0.00");

    // 2. Throwing recommended-video-bitrate setter is caught in both waiting and playing.
    elements["recommended-video-bitrate"] = {
        set textContent(_) {
            throw new Error("bitrate setter boom");
        },
    };
    assert.doesNotThrow(() => listeners.waiting());
    assert.doesNotThrow(() => listeners.playing());

    // 3. Throwing video.srcObject getter in play listener is caught.
    mgr.sourceBuffer = { buffered: { length: 0 } };
    assert.doesNotThrow(() => listeners.play());
    assert.ok(warnings.length >= 4);
});

test("LiveAudioInputManager normalizes non-array pcmData in port.onmessage and resolves window/webkit AudioContext", async () => {
    const makeAudioStream = () => {
        const track = fakeTrack();
        return { getTracks: () => [track], getAudioTracks: () => [track] };
    };
    // 1. Non-array pcmData is reset to [] before buffering and flushing worklet samples.
    let messageHandler = null;
    const chunks = [];
    const g1 = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
        AudioContext: class {
            constructor() {
                this.state = "running";
                this.audioWorklet = { addModule: async () => {} };
            }
            createMediaStreamSource() {
                return { connect() {} };
            }
            close() {
                return Promise.resolve();
            }
        },
        AudioWorkletNode: class {
            constructor() {
                this.port = {
                    set onmessage(fn) {
                        messageHandler = fn;
                    },
                };
            }
            disconnect() {}
        },
        navigator: {
            mediaDevices: {
                getUserMedia: async () => makeAudioStream(),
            },
        },
        window: { btoa },
        setInterval: () => ({}),
        clearInterval() {},
    });
    const mgr1 = new g1.LiveAudioInputManager();
    mgr1.onNewAudioRecordingChunk = (b64) => chunks.push(b64);
    await mgr1.connectMicrophone();
    mgr1.pcmData = null;
    assert.doesNotThrow(() => messageHandler({ data: new Int16Array([10, 20]) }));
    assert.ok(Array.isArray(mgr1.pcmData));
    assert.deepEqual(Array.from(mgr1.pcmData), [10, 20]);
    mgr1.recordChunk();
    assert.equal(chunks.length, 1);
    mgr1.disconnectMicrophone();

    // 2. connectMicrophone() uses window.webkitAudioContext when bare AudioContext is unavailable.
    const webkitContexts = [];
    class FakeWebkitAudioContext {
        constructor(options) {
            this.options = options;
            this.state = "running";
            this.closed = 0;
            this.audioWorklet = { addModule: async () => {} };
            webkitContexts.push(this);
        }
        createMediaStreamSource() {
            return { connect() {} };
        }
        close() {
            this.closed++;
            this.state = "closed";
            return Promise.resolve();
        }
    }
    const g2 = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
        window: { webkitAudioContext: FakeWebkitAudioContext, btoa },
        AudioContext: undefined,
        AudioWorkletNode: class {
            constructor() {
                this.port = {};
            }
            disconnect() {}
        },
        navigator: {
            mediaDevices: {
                getUserMedia: async () => makeAudioStream(),
            },
        },
        setInterval: () => ({}),
        clearInterval() {},
    });
    const mgr2 = new g2.LiveAudioInputManager();
    await mgr2.connectMicrophone();
    assert.equal(webkitContexts.length, 1);
    assert.equal(webkitContexts[0].options.sampleRate, 16000);
    mgr2.disconnectMicrophone();
    assert.equal(webkitContexts[0].closed, 1);

    // 3. connectMicrophone() uses window.AudioContext when bare AudioContext is absent.
    const windowContexts = [];
    class FakeWindowAudioContext extends FakeWebkitAudioContext {
        constructor(options) {
            super(options);
            windowContexts.push(this);
        }
    }
    const g3 = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
        window: { AudioContext: FakeWindowAudioContext, btoa },
        AudioWorkletNode: class {
            constructor() {
                this.port = {};
            }
            disconnect() {}
        },
        navigator: {
            mediaDevices: {
                getUserMedia: async () => makeAudioStream(),
            },
        },
        setInterval: () => ({}),
        clearInterval() {},
    });
    const mgr3 = new g3.LiveAudioInputManager();
    await mgr3.connectMicrophone();
    assert.equal(windowContexts.length, 1);
    mgr3.disconnectMicrophone();

    // 4. Rejects cleanly when no AudioContext constructor exists anywhere.
    const g4 = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
        window: {},
        AudioContext: undefined,
        clearInterval() {},
    });
    const mgr4 = new g4.LiveAudioInputManager();
    await assert.rejects(() => mgr4.connectMicrophone(), /AudioContext is not supported/);
});

test("LiveVideoOutputManager.resetPlayer() falls back to video.src when getAttribute is absent", () => {
    const warnings = [];
    let pauses = 0;
    let loads = 0;
    const partialVideo = {
        style: {},
        src: "blob:avatar-1",
        pause: () => pauses++,
        load: () => loads++,
    };
    const { LiveVideoOutputManager } = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
        document: {
            getElementById: (id) => (id === "video_player" ? partialVideo : null),
        },
        URL: { revokeObjectURL() {} },
        console: {
            log() {},
            warn: (...args) => warnings.push(args),
            error() {},
        },
    });
    const mgr = new LiveVideoOutputManager();

    // 1. Matching video.src triggers pause() and load() even without getAttribute/removeAttribute.
    mgr.objectUrl = "blob:avatar-1";
    assert.doesNotThrow(() => mgr.resetPlayer());
    assert.equal(pauses, 1);
    assert.equal(loads, 1);

    // 2. Non-matching video.src leaves the video alone.
    mgr.objectUrl = "blob:avatar-2";
    assert.doesNotThrow(() => mgr.resetPlayer());
    assert.equal(pauses, 1);
    assert.equal(loads, 1);

    // 3. Throwing video.src getter is caught without aborting resetPlayer().
    Object.defineProperty(partialVideo, "src", {
        get() {
            throw new Error("video.src boom");
        },
        configurable: true,
    });
    mgr.objectUrl = "blob:avatar-3";
    assert.doesNotThrow(() => mgr.resetPlayer());
    assert.equal(mgr.objectUrl, null);
    assert.equal(pauses, 1);
    assert.equal(loads, 1);
    assert.equal(warnings.length, 1);
});

test("LiveAudioOutputManager and MicLevelMeter resolve AudioContext via getAudioContextConstructor() across global, webkit, and missing realms", async () => {
    const makeFakeAudioContext = (created) =>
        class FakeAudioContext {
            constructor(options) {
                this.options = options;
                this.state = "running";
                this.destination = {};
                this.closed = 0;
                this.audioWorklet = { addModule: async () => {} };
                created.push(this);
            }
            createAnalyser() {
                return { fftSize: 0, getFloatTimeDomainData() {} };
            }
            createMediaStreamSource() {
                return { connect() {} };
            }
            close() {
                this.closed++;
                this.state = "closed";
                return Promise.resolve();
            }
        };
    class FakeWorkletNode {
        constructor() {
            this.port = { postMessage() {} };
        }
        connect() {}
        disconnect() {}
    }

    // 1. Non-window realm with bare global AudioContext.
    const globalContexts = [];
    const GlobalAudioContext = makeFakeAudioContext(globalContexts);
    const g1 = loadScript("live-media-manager.js", ["LiveAudioOutputManager", "MicLevelMeter"], {
        AudioContext: GlobalAudioContext,
        AudioWorkletNode: FakeWorkletNode,
        atob,
        performance: { now: () => 1000 },
        requestAnimationFrame: () => 1,
        cancelAnimationFrame() {},
    });
    const out1 = new g1.LiveAudioOutputManager();
    await out1.initializeAudioContext();
    assert.equal(globalContexts.length, 1);
    assert.equal(globalContexts[0].options.sampleRate, 24000);
    out1.close();
    assert.equal(globalContexts[0].closed, 1);

    const levels1 = [];
    const meter1 = new g1.MicLevelMeter((level) => levels1.push(level));
    meter1.start({ mock: true });
    assert.equal(globalContexts.length, 2);
    assert.ok(levels1.length >= 1);
    meter1.stop();
    assert.equal(globalContexts[1].closed, 1);

    // 2. window.webkitAudioContext fallback when global AudioContext is absent.
    const webkitContexts = [];
    const WebkitAudioContext = makeFakeAudioContext(webkitContexts);
    const g2 = loadScript("live-media-manager.js", ["LiveAudioOutputManager", "MicLevelMeter"], {
        window: { webkitAudioContext: WebkitAudioContext, atob },
        AudioContext: undefined,
        AudioWorkletNode: FakeWorkletNode,
        performance: { now: () => 1000 },
        requestAnimationFrame: () => 1,
        cancelAnimationFrame() {},
    });
    const out2 = new g2.LiveAudioOutputManager();
    await out2.initializeAudioContext();
    assert.equal(webkitContexts.length, 1);
    assert.equal(webkitContexts[0].options.sampleRate, 24000);
    out2.close();

    const meter2 = new g2.MicLevelMeter(() => {});
    meter2.start({ mock: true });
    assert.equal(webkitContexts.length, 2);
    meter2.stop();

    // 3. Missing AudioContext everywhere rejects/throws with a clear unsupported error.
    for (const globals of [
        { AudioContext: undefined, performance: { now: () => 1000 } },
        { window: {}, AudioContext: undefined, performance: { now: () => 1000 } },
    ]) {
        const gMissing = loadScript("live-media-manager.js", ["LiveAudioOutputManager", "MicLevelMeter"], globals);
        const outMissing = new gMissing.LiveAudioOutputManager();
        await assert.rejects(() => outMissing.initializeAudioContext(), /AudioContext is not supported/);
        assert.ok(outMissing.failed);
        const meterMissing = new gMissing.MicLevelMeter(() => {});
        assert.throws(() => meterMissing.start({ mock: true }), /AudioContext is not supported/);
        assert.equal(meterMissing.context, null);
    }
});

test("LiveFrameSource constructor tolerates throwing previewCanvasElement.getContext accessors and calls", () => {
    const warnings = [];
    const context = loadScript("live-media-manager.js", ["LiveVideoManager", "LiveScreenManager"], {
        console: { log() {}, warn: (...args) => warnings.push(args), error() {} },
    });

    const throwingGetterCanvas = {
        get getContext() {
            throw new Error("getContext getter boom");
        },
    };
    const throwingCallCanvas = {
        getContext() {
            throw new Error("getContext('2d') failed");
        },
    };
    const nullContextCanvas = {
        getContext() {
            return undefined;
        },
    };

    const videoMgr = new context.LiveVideoManager(null, throwingGetterCanvas);
    assert.equal(videoMgr.ctx, null);
    videoMgr.stream = { getVideoTracks: () => [] };
    assert.equal(videoMgr.captureFrameB64(), "");

    const screenMgr = new context.LiveScreenManager(null, throwingCallCanvas);
    assert.equal(screenMgr.ctx, null);
    screenMgr.stream = { getVideoTracks: () => [] };
    assert.equal(screenMgr.captureFrameB64(), "");

    const nullMgr = new context.LiveVideoManager(null, nullContextCanvas);
    assert.equal(nullMgr.ctx, null);
    assert.equal(warnings.length, 2);
});

test("LiveVideoOutputManager.processQueue calls failPlayback when sourceBuffer.updating or mediaSource.readyState throws", () => {
    const errors = [];
    const context = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
        atob,
        console: { log() {}, warn() {}, error: (...args) => errors.push(args) },
    });

    // 1. Throwing sourceBuffer.updating getter during playVideoChunk() fails playback cleanly.
    const mgr1 = new context.LiveVideoOutputManager();
    const userErrors1 = [];
    mgr1.onPlaybackError = (msg) => userErrors1.push(msg);
    mgr1.initialized = true;
    mgr1.mediaSource = { readyState: "open" };
    mgr1.sourceBuffer = {
        get updating() {
            throw new Error("InvalidStateError: SourceBuffer removed");
        },
    };
    assert.doesNotThrow(() => mgr1.playVideoChunk("AQID", "video/mp4"));
    assert.equal(mgr1.playbackFailed, true);
    assert.equal(mgr1.chunkQueue.length, 0);
    assert.equal(mgr1.queuedBytes, 0);
    assert.equal(userErrors1.length, 1);

    // 2. Throwing mediaSource.readyState getter fails playback cleanly (including from updateend/processQueue).
    const mgr2 = new context.LiveVideoOutputManager();
    const userErrors2 = [];
    mgr2.onPlaybackError = (msg) => userErrors2.push(msg);
    mgr2.initialized = true;
    mgr2.sourceBuffer = { updating: false };
    mgr2.mediaSource = {
        get readyState() {
            throw new Error("readyState getter boom");
        },
    };
    assert.doesNotThrow(() => mgr2.playVideoChunk("AQID", "video/mp4"));
    assert.equal(mgr2.playbackFailed, true);
    assert.equal(mgr2.chunkQueue.length, 0);
    assert.equal(mgr2.queuedBytes, 0);
    assert.equal(userErrors2.length, 1);

    // 3. Normal non-open readyState reads the getter once and reports the state.
    const mgr3 = new context.LiveVideoOutputManager();
    const userErrors3 = [];
    let readyStateReads = 0;
    mgr3.onPlaybackError = (msg) => userErrors3.push(msg);
    mgr3.initialized = true;
    mgr3.sourceBuffer = { updating: false };
    mgr3.mediaSource = {
        get readyState() {
            readyStateReads++;
            return "ended";
        },
    };
    assert.doesNotThrow(() => mgr3.playVideoChunk("AQID", "video/mp4"));
    assert.equal(readyStateReads, 1);
    assert.equal(mgr3.playbackFailed, true);
    assert.equal(userErrors3.length, 1);
    assert.ok(errors.some((args) => String(args[0]).includes("MediaSource is ended")));
});

test("LiveVideoOutputManager.initMediaSource leaves sourceBuffer null if updateend addEventListener throws", () => {
    let sourceOpenHandler = null;
    const partialSourceBuffer = {
        buffered: { length: 0 },
        addEventListener() {
            throw new Error("updateend listener boom");
        },
    };
    const context = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
        atob,
        URL: { createObjectURL: () => "blob:s1", revokeObjectURL() {} },
        document: {
            getElementById: (id) =>
                id === "video_player" ? { style: {}, addEventListener() {}, play: () => Promise.resolve() } : null,
        },
        window: {
            MediaSource: class {
                static isTypeSupported() {
                    return true;
                }
                addEventListener(ev, fn) {
                    if (ev === "sourceopen") sourceOpenHandler = fn;
                }
                addSourceBuffer() {
                    return partialSourceBuffer;
                }
            },
        },
    });

    const mgr = new context.LiveVideoOutputManager();
    const playbackErrors = [];
    mgr.onPlaybackError = (msg) => playbackErrors.push(msg);
    mgr.initMediaSource();
    assert.doesNotThrow(() => sourceOpenHandler());
    assert.equal(mgr.initialized, false);
    assert.equal(mgr.sourceBuffer, null);
    assert.ok(mgr.unplayableDetail.includes("updateend listener boom"));
    assert.equal(mgr.playbackFailed, false);

    // First arriving chunk triggers failPlayback cleanly.
    assert.doesNotThrow(() => mgr.playVideoChunk("AQID", "video/mp4"));
    assert.equal(mgr.playbackFailed, true);
    assert.equal(playbackErrors.length, 1);
});

test("LiveVideoOutputManager.recordChunk and getRecordings tolerate corrupted recording fields and invalid chunks", () => {
    const context = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
        atob,
        Blob,
    });
    const mgr = new context.LiveVideoOutputManager();
    mgr.recordingEnabled = true;
    mgr.recordedChunks = null;
    mgr.recordedBytes = Number.NaN;
    mgr.finishedRecordings = null;

    // Invalid chunks are ignored without throwing.
    assert.doesNotThrow(() => mgr.recordChunk(null));
    assert.doesNotThrow(() => mgr.recordChunk({ byteLength: 0 }));
    assert.doesNotThrow(() => mgr.recordChunk({ byteLength: Number.NaN }));
    assert.equal(mgr.recordedChunks, null);

    // Valid chunk recovers recordedChunks and recordedBytes cleanly.
    assert.doesNotThrow(() => mgr.playVideoChunk("AQID", "video/mp4"));
    assert.ok(Array.isArray(mgr.recordedChunks));
    assert.equal(mgr.recordedChunks.length, 1);
    assert.equal(mgr.recordedBytes, 3);

    const recordings = mgr.getRecordings();
    assert.ok(Array.isArray(recordings));
    assert.equal(recordings.length, 1);
    assert.equal(recordings[0].size, 3);

    // Corrupted finishedRecordings with no pending chunks still returns an array.
    mgr.finishedRecordings = "corrupted";
    const emptyRecordings = mgr.getRecordings();
    assert.ok(Array.isArray(emptyRecordings));
    assert.equal(emptyRecordings.length, 0);
});

test("AudioWorkletNode lookup resolves window.AudioWorkletNode and rejects cleanly when absent", async () => {
    class FakeAC {
        constructor() {
            this.state = "running";
            this.audioWorklet = { addModule: async () => {} };
            this.destination = {};
        }
        createMediaStreamSource() {
            return { connect() {} };
        }
        close() {
            this.state = "closed";
            return Promise.resolve();
        }
    }
    const created = [];
    class FakeWorkletNode {
        constructor(ctx, name, opts) {
            created.push({ ctx, name, opts });
            this.port = { postMessage() {}, onmessage: null };
        }
        connect() {}
        disconnect() {}
    }

    const makeAudioStream = () => {
        const track = fakeTrack();
        return { getTracks: () => [track], getAudioTracks: () => [track] };
    };

    // 1. Realm with AudioContext and AudioWorkletNode only on window.
    const winCtx = loadScript("live-media-manager.js", ["LiveAudioOutputManager", "LiveAudioInputManager"], {
        window: { AudioContext: FakeAC, AudioWorkletNode: FakeWorkletNode },
        AudioContext: undefined,
        AudioWorkletNode: undefined,
        navigator: {
            mediaDevices: {
                getUserMedia: async () => makeAudioStream(),
            },
        },
        performance: { now: () => 100 },
        setInterval: () => 1,
        clearInterval() {},
    });
    const outMgr = new winCtx.LiveAudioOutputManager();
    const outNode = await outMgr.initializeAudioContext();
    assert.ok(outNode instanceof FakeWorkletNode);
    outMgr.close();

    const inMgr = new winCtx.LiveAudioInputManager();
    await inMgr.connectMicrophone();
    assert.ok(inMgr.processor instanceof FakeWorkletNode);
    inMgr.disconnectMicrophone();
    assert.deepEqual(
        created.map((c) => c.name),
        ["pcm-processor", "input-processor"]
    );

    // 2. Realm missing AudioWorkletNode everywhere (or throwing window getter) rejects with clear error.
    for (const badWindow of [{ AudioContext: FakeAC }, { AudioContext: FakeAC, get AudioWorkletNode() { throw new Error("getter boom"); } }]) {
        const missingCtx = loadScript("live-media-manager.js", ["LiveAudioOutputManager", "LiveAudioInputManager"], {
            window: badWindow,
            AudioContext: undefined,
            AudioWorkletNode: undefined,
            navigator: {
                mediaDevices: {
                    getUserMedia: async () => makeAudioStream(),
                },
            },
            performance: { now: () => 100 },
            setInterval: () => 1,
            clearInterval() {},
        });
        const outMissing = new missingCtx.LiveAudioOutputManager();
        await assert.rejects(() => outMissing.initializeAudioContext(), /AudioWorkletNode is not supported/);
        outMissing.close();

        const inMissing = new missingCtx.LiveAudioInputManager();
        await assert.rejects(() => inMissing.connectMicrophone(), /AudioWorkletNode is not supported/);
        assert.equal(inMissing.stream, null);
        assert.equal(inMissing.audioContext, null);
    }
});

test("G3RtcWebRtcManager.completeSession skips stats polling and connectTimer when failed, closed, or connectionState throws", async () => {
    let intervals = [];
    let timeouts = [];
    let nextId = 1;
    const warnings = [];
    const context = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
        console: { log() {}, warn: (...args) => warnings.push(args), error() {} },
        setInterval: () => {
            const id = nextId++;
            intervals.push(id);
            return id;
        },
        clearInterval: (id) => {
            intervals = intervals.filter((x) => x !== id);
        },
        setTimeout: (fn) => {
            const id = nextId++;
            timeouts.push({ id, fn });
            return id;
        },
        clearTimeout: (id) => {
            timeouts = timeouts.filter((x) => x.id !== id);
        },
        performance: { now: () => 100 },
    });

    // 1. Already failed or closed during setRemoteDescription starts neither statsInterval nor connectTimer.
    for (const terminalState of ["failed", "closed"]) {
        const rtc = new context.G3RtcWebRtcManager(null);
        rtc.pc = {
            connectionState: "new",
            async setRemoteDescription() {
                this.connectionState = terminalState;
            },
        };
        await rtc.completeSession("v=0\r\n");
        assert.equal(rtc.statsInterval, null);
        assert.equal(rtc.connectTimer, null);
        assert.equal(intervals.length, 0);
        assert.equal(timeouts.length, 0);
        rtc.close();
    }

    // 2. Throwing pc.connectionState getter returns cleanly without starting or leaking statsInterval/connectTimer.
    const rtcThrow = new context.G3RtcWebRtcManager(null);
    rtcThrow.pc = {
        get connectionState() {
            throw new Error("connectionState getter boom");
        },
        async setRemoteDescription() {},
    };
    await assert.doesNotReject(() => rtcThrow.completeSession("v=0\r\n"));
    assert.equal(rtcThrow.statsInterval, null);
    assert.equal(rtcThrow.connectTimer, null);
    assert.equal(intervals.length, 0);
    assert.equal(timeouts.length, 0);
    assert.ok(warnings.some((args) => String(args[0]).includes("Error reading connectionState")));
    rtcThrow.close();

    // 3. Throwing pc.connectionState inside the connectTimer callback still fails the connection cleanly.
    let failCount = 0;
    let reads = 0;
    const rtcLateThrow = new context.G3RtcWebRtcManager(null);
    rtcLateThrow.onConnectionFailed = () => failCount++;
    rtcLateThrow.pc = {
        get connectionState() {
            reads++;
            if (reads === 1) return "connecting";
            throw new Error("late connectionState boom");
        },
        async setRemoteDescription() {},
    };
    await rtcLateThrow.completeSession("v=0\r\n");
    assert.equal(intervals.length, 1);
    assert.equal(timeouts.length, 1);
    assert.doesNotThrow(() => timeouts[0].fn());
    assert.equal(failCount, 1);
    rtcLateThrow.close();
});

test("G3RtcWebRtcManager.waitForIceGathering resolves cleanly when pc.iceGatheringState throws on entry", async () => {
    const context = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {});
    const rtc = new context.G3RtcWebRtcManager(null);
    rtc.pc = {
        get iceGatheringState() {
            throw new Error("iceGatheringState entry boom");
        },
    };
    await assert.doesNotReject(() => rtc.waitForIceGathering(50));
});

test("LiveAudioInputManager port.onmessage ignores throwing event.data, samples.length, and element getters", async () => {
    let onMessage = null;
    const sent = [];
    const warnings = [];
    const context = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
        console: { log() {}, warn: (...args) => warnings.push(args), error() {} },
        AudioContext: class {
            constructor() {
                this.state = "running";
                this.audioWorklet = { addModule: async () => {} };
            }
            createMediaStreamSource() {
                return { connect() {} };
            }
            close() {
                this.state = "closed";
                return Promise.resolve();
            }
        },
        AudioWorkletNode: class {
            constructor() {
                this.port = {
                    set onmessage(fn) {
                        onMessage = fn;
                    },
                };
            }
            disconnect() {}
        },
        navigator: {
            mediaDevices: {
                getUserMedia: async () => {
                    const track = fakeTrack();
                    return { getTracks: () => [track], getAudioTracks: () => [track] };
                },
            },
        },
        btoa,
        setInterval: () => 1,
        clearInterval() {},
    });

    const mgr = new context.LiveAudioInputManager();
    mgr.onNewAudioRecordingChunk = (b64) => sent.push(b64);
    await mgr.connectMicrophone();
    assert.equal(typeof onMessage, "function");

    assert.doesNotThrow(() =>
        onMessage({
            get data() {
                throw new Error("event.data getter boom");
            },
        })
    );
    assert.doesNotThrow(() =>
        onMessage({
            data: {
                get length() {
                    throw new Error("samples.length getter boom");
                },
            },
        })
    );
    assert.doesNotThrow(() =>
        onMessage({
            data: {
                length: 2,
                0: 100,
                get 1() {
                    throw new Error("sample index getter boom");
                },
            },
        })
    );
    assert.equal(warnings.length, 3);

    // Subsequent valid chunk still buffers and sends normally.
    assert.doesNotThrow(() => onMessage({ data: new Int16Array([1000, -1000]) }));
    mgr.recordChunk();
    assert.equal(sent.length, 1);
    mgr.disconnectMicrophone();
});

test("LiveAudioInputManager.connectMicrophone() tears down stream and rejects when AudioContext closes externally mid-setup", async () => {
    const devices = pendingMediaDevices();
    const contexts = [];
    const intervals = new Set();
    let addModuleCalls = 0;
    let workletNodesCreated = 0;
    let nextId = 1;

    class FakeAudioContext {
        constructor() {
            this.state = "running";
            this.moduleGate = Promise.withResolvers();
            this.audioWorklet = {
                addModule: () => {
                    addModuleCalls++;
                    return this.moduleGate.promise;
                },
            };
            contexts.push(this);
        }
        createMediaStreamSource() {
            return { connect() {} };
        }
        close() {
            this.state = "closed";
            return Promise.resolve();
        }
    }
    class FakeWorkletNode {
        constructor() {
            workletNodesCreated++;
            this.port = { onmessage: null };
        }
        disconnect() {}
    }

    const context = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
        AudioContext: FakeAudioContext,
        AudioWorkletNode: FakeWorkletNode,
        navigator: { mediaDevices: devices.mediaDevices },
        btoa,
        setInterval: () => {
            const id = nextId++;
            intervals.add(id);
            return id;
        },
        clearInterval: (id) => intervals.delete(id),
    });

    const mgr = new context.LiveAudioInputManager();

    // 1. AudioContext closes externally while getUserMedia() is pending.
    const p1 = mgr.connectMicrophone();
    await Promise.resolve();
    contexts[0].state = "closed";
    devices.requests[0].grant();
    await assert.rejects(p1, /Audio context closed during initialization/);
    assert.equal(devices.requests[0].track.readyState, "ended");
    assert.equal(addModuleCalls, 0);
    assert.equal(workletNodesCreated, 0);
    assert.equal(intervals.size, 0);
    assert.equal(mgr.stream, null);
    assert.equal(mgr.audioContext, null);

    // 2. AudioContext closes externally while audioWorklet.addModule() is pending.
    const p2 = mgr.connectMicrophone();
    await Promise.resolve();
    devices.requests[1].grant();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(addModuleCalls, 1);
    contexts[1].state = "closed";
    contexts[1].moduleGate.resolve();
    await assert.rejects(p2, /Audio context closed during initialization/);
    assert.equal(devices.requests[1].track.readyState, "ended");
    assert.equal(workletNodesCreated, 0);
    assert.equal(intervals.size, 0);
    assert.equal(mgr.stream, null);
    assert.equal(mgr.audioContext, null);
});

test("live-media-manager global, DOM, URL, and MediaSource helpers tolerate throwing accessors and fall back cleanly", async () => {
    const makeFakeAudioContext = (created) =>
        class FakeAudioContext {
            constructor(options) {
                this.options = options;
                this.state = "running";
                this.destination = {};
                this.audioWorklet = { addModule: async () => {} };
                created.push(this);
            }
            createAnalyser() {
                return { fftSize: 0, getFloatTimeDomainData() {} };
            }
            createMediaStreamSource() {
                return { connect() {} };
            }
            close() {
                this.state = "closed";
                return Promise.resolve();
            }
        };
    class FakeWorkletNode {
        constructor() {
            this.port = { postMessage() {} };
        }
        connect() {}
        disconnect() {}
    }

    // 1. Throwing window.AudioContext getter falls back to window.webkitAudioContext.
    const webkitContexts = [];
    const WebkitAudioContext = makeFakeAudioContext(webkitContexts);
    const throwingAudioWindow = {};
    Object.defineProperty(throwingAudioWindow, "AudioContext", {
        get() {
            throw new Error("window.AudioContext getter boom");
        },
    });
    throwingAudioWindow.webkitAudioContext = WebkitAudioContext;
    const g1 = loadScript("live-media-manager.js", ["LiveAudioOutputManager", "MicLevelMeter"], {
        window: throwingAudioWindow,
        AudioContext: undefined,
        AudioWorkletNode: FakeWorkletNode,
        atob,
        performance: { now: () => 1000 },
        requestAnimationFrame: () => 1,
        cancelAnimationFrame() {},
    });
    const out1 = new g1.LiveAudioOutputManager();
    await out1.initializeAudioContext();
    assert.equal(webkitContexts.length, 1);
    out1.close();
    const meter1 = new g1.MicLevelMeter(() => {});
    meter1.start({ mock: true });
    assert.equal(webkitContexts.length, 2);
    meter1.stop();

    // 2. Throwing both window.AudioContext and window.webkitAudioContext getters yields unsupported error, not getter error.
    const allThrowingAudioWindow = {};
    Object.defineProperty(allThrowingAudioWindow, "AudioContext", {
        get() {
            throw new Error("window.AudioContext getter boom");
        },
    });
    Object.defineProperty(allThrowingAudioWindow, "webkitAudioContext", {
        get() {
            throw new Error("window.webkitAudioContext getter boom");
        },
    });
    const g2 = loadScript("live-media-manager.js", ["LiveAudioOutputManager", "MicLevelMeter"], {
        window: allThrowingAudioWindow,
        AudioContext: undefined,
        performance: { now: () => 1000 },
    });
    const out2 = new g2.LiveAudioOutputManager();
    await assert.rejects(() => out2.initializeAudioContext(), /AudioContext is not supported/);
    const meter2 = new g2.MicLevelMeter(() => {});
    assert.throws(() => meter2.start({ mock: true }), /AudioContext is not supported/);

    // 3. Throwing bare global AudioContext / AudioWorkletNode getters fall back to window.
    const winContexts = [];
    const WinAudioContext = makeFakeAudioContext(winContexts);
    const g3 = loadScript("live-media-manager.js", ["LiveAudioOutputManager"], {
        window: { AudioContext: WinAudioContext, AudioWorkletNode: FakeWorkletNode, atob },
        performance: { now: () => 1000 },
    });
    Object.defineProperty(g3, "AudioContext", {
        configurable: true,
        get() {
            throw new Error("global AudioContext boom");
        },
    });
    Object.defineProperty(g3, "AudioWorkletNode", {
        configurable: true,
        get() {
            throw new Error("global AudioWorkletNode boom");
        },
    });
    const out3 = new g3.LiveAudioOutputManager();
    await out3.initializeAudioContext();
    assert.equal(winContexts.length, 1);
    out3.close();

    // 4. Throwing document.getElementById getter and call return null cleanly across avatar and WebRTC lookups.
    const domWarnings = [];
    const throwingGetByIdGetterDoc = {};
    Object.defineProperty(throwingGetByIdGetterDoc, "getElementById", {
        get() {
            throw new Error("getElementById getter boom");
        },
    });
    const g4a = loadScript("live-media-manager.js", ["LiveVideoOutputManager", "G3RtcWebRtcManager"], {
        document: throwingGetByIdGetterDoc,
        console: { log() {}, warn: (...args) => domWarnings.push(args), error() {} },
    });
    const vid4a = new g4a.LiveVideoOutputManager();
    assert.doesNotThrow(() => vid4a.initMediaSource());
    assert.equal(vid4a.playbackFailed, true);
    assert.doesNotThrow(() => vid4a.resetPlayer());
    assert.equal(g4a.G3RtcWebRtcManager._getElementById("webrtc-state"), null);
    assert.doesNotThrow(() => g4a.G3RtcWebRtcManager.showState("connected"));
    assert.ok(domWarnings.length >= 2);

    const g4b = loadScript("live-media-manager.js", ["LiveVideoOutputManager", "G3RtcWebRtcManager"], {
        document: {
            getElementById() {
                throw new Error("getElementById call boom");
            },
        },
    });
    const vid4b = new g4b.LiveVideoOutputManager();
    assert.doesNotThrow(() => vid4b.initMediaSource());
    assert.equal(vid4b.playbackFailed, true);
    assert.equal(g4b.G3RtcWebRtcManager._getElementById("webrtc-state"), null);

    // 5. getDocumentElementById reads document.getElementById once and preserves document as `this`.
    let getByIdGetterReads = 0;
    let boundThis = null;
    const expectedEl = { id: "webrtc-state" };
    const singleReadDoc = {};
    Object.defineProperty(singleReadDoc, "getElementById", {
        get() {
            getByIdGetterReads++;
            return function getElementById(id) {
                boundThis = this;
                return id === "webrtc-state" ? expectedEl : null;
            };
        },
    });
    const g4c = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
        document: singleReadDoc,
    });
    assert.equal(g4c.G3RtcWebRtcManager._getElementById("webrtc-state"), expectedEl);
    assert.equal(getByIdGetterReads, 1);
    assert.equal(boundThis, singleReadDoc);

    // 6. Throwing URL.revokeObjectURL getter is suppressed with a warning during resetPlayer() and initMediaSource().
    const revokeWarnings = [];
    const throwingUrl = {
        createObjectURL: () => "blob:new",
    };
    Object.defineProperty(throwingUrl, "revokeObjectURL", {
        get() {
            throw new Error("revokeObjectURL getter boom");
        },
    });
    const g5 = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
        URL: throwingUrl,
        document: { getElementById: () => null },
        console: { log() {}, warn: (...args) => revokeWarnings.push(args), error() {} },
    });
    const vid5 = new g5.LiveVideoOutputManager();
    vid5.objectUrl = "blob:old-reset";
    assert.doesNotThrow(() => vid5.resetPlayer());
    assert.equal(vid5.objectUrl, null);
    vid5.objectUrl = "blob:old-init";
    assert.doesNotThrow(() => vid5.initMediaSource());
    assert.equal(vid5.objectUrl, null);
    assert.equal(revokeWarnings.length, 2);

    // 7. Throwing window.ManagedMediaSource getter falls back to window.MediaSource.
    let fallbackMediaSourceCreated = 0;
    class FallbackMediaSource {
        static isTypeSupported() {
            return true;
        }
        constructor() {
            fallbackMediaSourceCreated++;
        }
        addEventListener() {}
    }
    const msWindow = {};
    Object.defineProperty(msWindow, "ManagedMediaSource", {
        get() {
            throw new Error("ManagedMediaSource getter boom");
        },
    });
    msWindow.MediaSource = FallbackMediaSource;
    const videoEl = {
        style: { display: "" },
        src: "",
        addEventListener() {},
        play: () => Promise.resolve(),
    };
    const g6 = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
        window: msWindow,
        document: { getElementById: (id) => (id === "video_player" ? videoEl : null) },
        URL: { createObjectURL: () => "blob:ms", revokeObjectURL() {} },
    });
    const vid6 = new g6.LiveVideoOutputManager();
    assert.doesNotThrow(() => vid6.initMediaSource());
    assert.equal(fallbackMediaSourceCreated, 1);
    assert.equal(vid6.objectUrl, "blob:ms");
    assert.equal(vid6.playbackFailed, false);

    // 8. Throwing window ManagedMediaSource/MediaSource falls back to globalThis.MediaSource, and all-throwing returns null cleanly.
    let globalMediaSourceCreated = 0;
    class GlobalMediaSource {
        static isTypeSupported() {
            return true;
        }
        constructor() {
            globalMediaSourceCreated++;
        }
        addEventListener() {}
    }
    const allThrowingMsWindow = {};
    Object.defineProperty(allThrowingMsWindow, "ManagedMediaSource", {
        get() {
            throw new Error("win.ManagedMediaSource boom");
        },
    });
    Object.defineProperty(allThrowingMsWindow, "MediaSource", {
        get() {
            throw new Error("win.MediaSource boom");
        },
    });
    const g7 = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
        window: allThrowingMsWindow,
        MediaSource: GlobalMediaSource,
        document: { getElementById: (id) => (id === "video_player" ? videoEl : null) },
        URL: { createObjectURL: () => "blob:global-ms", revokeObjectURL() {} },
    });
    Object.defineProperty(g7, "ManagedMediaSource", {
        configurable: true,
        get() {
            throw new Error("global.ManagedMediaSource boom");
        },
    });
    const vid7 = new g7.LiveVideoOutputManager();
    assert.doesNotThrow(() => vid7.initMediaSource());
    assert.equal(globalMediaSourceCreated, 1);
    assert.equal(vid7.playbackFailed, false);

    const g8 = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
        window: allThrowingMsWindow,
        atob,
        document: { getElementById: (id) => (id === "video_player" ? videoEl : null) },
    });
    Object.defineProperty(g8, "ManagedMediaSource", {
        configurable: true,
        get() {
            throw new Error("global.ManagedMediaSource boom");
        },
    });
    Object.defineProperty(g8, "MediaSource", {
        configurable: true,
        get() {
            throw new Error("global.MediaSource boom");
        },
    });
    const vid8 = new g8.LiveVideoOutputManager();
    const errors8 = [];
    vid8.onPlaybackError = (msg) => errors8.push(msg);
    assert.doesNotThrow(() => vid8.initMediaSource());
    assert.match(vid8.unplayableDetail || "", /Media Source Extensions can't play/);
    assert.doesNotThrow(() => vid8.playVideoChunk("AQID", "video/mp4"));
    assert.equal(vid8.playbackFailed, true);
    assert.equal(errors8.length, 1);
});

test("LiveFrameSource and G3RtcWebRtcManager track and clear timer ID 0 without duplicating or leaking", async () => {
    // 1. LiveVideoManager: timer ID 0 blocks duplicate startSendingFrames() and is cleared on stopWebcam().
    let nextId = 0;
    const setIntervals = [];
    const clearedIntervals = [];
    const preview = { srcObject: null, videoWidth: 16, videoHeight: 16 };
    const canvas = {
        width: 0,
        height: 0,
        getContext: () => ({ drawImage() {} }),
        toDataURL: () => "data:image/jpeg;base64,AQID",
    };
    const makeVideoStream = () => {
        const track = fakeTrack();
        return { getTracks: () => [track], getVideoTracks: () => [track] };
    };
    const ctx1 = loadScript("live-media-manager.js", ["LiveVideoManager", "LiveScreenManager"], {
        setInterval: (fn, ms) => {
            const id = nextId++;
            setIntervals.push({ id, fn, ms });
            return id;
        },
        clearInterval: (id) => {
            clearedIntervals.push(id);
        },
        navigator: {
            mediaDevices: {
                getUserMedia: async () => makeVideoStream(),
                getDisplayMedia: async () => makeVideoStream(),
            },
        },
    });

    const videoMgr = new ctx1.LiveVideoManager(preview, canvas);
    await videoMgr.startWebcam({ sendFrames: true });
    assert.equal(videoMgr.interval, 0);
    assert.equal(setIntervals.length, 1);

    // Second startSendingFrames() must be a no-op while timer ID 0 is active.
    videoMgr.startSendingFrames();
    assert.equal(setIntervals.length, 1);
    assert.equal(videoMgr.interval, 0);

    videoMgr.stopWebcam();
    assert.equal(videoMgr.interval, null);
    assert.deepEqual(clearedIntervals, [0]);

    // undefined interval is treated as unset (starts cleanly, _detach doesn't clear undefined).
    nextId = 0;
    setIntervals.length = 0;
    clearedIntervals.length = 0;
    const screenMgr = new ctx1.LiveScreenManager(preview, canvas);
    await screenMgr.startCapture({ sendFrames: false });
    screenMgr.interval = undefined;
    screenMgr.startSendingFrames();
    assert.equal(screenMgr.interval, 0);
    assert.equal(setIntervals.length, 1);
    screenMgr.startSendingFrames();
    assert.equal(setIntervals.length, 1);
    screenMgr.stopCapture();
    assert.equal(screenMgr.interval, null);
    assert.deepEqual(clearedIntervals, [0]);

    screenMgr.interval = undefined;
    screenMgr._detach();
    assert.deepEqual(clearedIntervals, [0]);

    // 2. G3RtcWebRtcManager: stopStatsPolling() and restart clear timer ID 0, and clearConnectTimer() handles 0/undefined.
    let nextStatsId = 0;
    const statsSet = [];
    const statsCleared = [];
    const timeoutsCleared = [];
    const ctx2 = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
        performance: { now: () => 1000 },
        setInterval: (fn, ms) => {
            const id = nextStatsId++;
            statsSet.push({ id, fn, ms });
            return id;
        },
        clearInterval: (id) => {
            statsCleared.push(id);
        },
        clearTimeout: (id) => {
            timeoutsCleared.push(id);
        },
    });

    const rtcMgr = new ctx2.G3RtcWebRtcManager();
    rtcMgr.startStatsPolling();
    assert.equal(rtcMgr.statsInterval, 0);
    assert.equal(statsSet.length, 1);

    // Restarting stats polling clears timer ID 0 before starting ID 1.
    rtcMgr.startStatsPolling();
    assert.deepEqual(statsCleared, [0]);
    assert.equal(rtcMgr.statsInterval, 1);
    assert.equal(statsSet.length, 2);

    rtcMgr.stopStatsPolling();
    assert.deepEqual(statsCleared, [0, 1]);
    assert.equal(rtcMgr.statsInterval, null);

    // Direct close() clears timer ID 0 as well.
    nextStatsId = 0;
    statsCleared.length = 0;
    rtcMgr.startStatsPolling();
    assert.equal(rtcMgr.statsInterval, 0);
    rtcMgr.close();
    assert.deepEqual(statsCleared, [0]);
    assert.equal(rtcMgr.statsInterval, null);

    // undefined statsInterval / connectTimer are ignored without calling clear*.
    rtcMgr.statsInterval = undefined;
    rtcMgr.stopStatsPolling();
    assert.deepEqual(statsCleared, [0]);

    rtcMgr.connectTimer = 0;
    rtcMgr.clearConnectTimer();
    assert.deepEqual(timeoutsCleared, [0]);
    assert.equal(rtcMgr.connectTimer, null);

    rtcMgr.connectTimer = undefined;
    rtcMgr.clearConnectTimer();
    assert.deepEqual(timeoutsCleared, [0]);
});

test("decodeBase64ToArrayBuffer and encodeBinaryStringToBase64 guard throwing window/globalThis atob/btoa getters", () => {
    const sampleBytes = [1, 2, 3, 255];
    const sampleB64 = Buffer.from(sampleBytes).toString("base64");
    const samplePcm = [0x0102, -0x0201];
    const expectedPcmB64 = Buffer.from(new Int16Array(samplePcm).buffer).toString("base64");

    // 1. Throwing window.atob getter falls back to globalThis.atob for both audio and video managers.
    {
        let globalCalls = 0;
        let globalThisReceiver = null;
        const win = {};
        Object.defineProperty(win, "atob", {
            get() {
                throw new Error("win.atob getter boom");
            },
        });
        const ctx = loadScript("live-media-manager.js", ["LiveAudioOutputManager", "LiveVideoOutputManager"], {
            window: win,
            atob(value) {
                globalCalls++;
                globalThisReceiver = this;
                return atob(value);
            },
        });
        assert.deepEqual(
            Array.from(new Uint8Array(ctx.LiveAudioOutputManager.base64ToArrayBuffer(sampleB64))),
            sampleBytes
        );
        assert.deepEqual(
            Array.from(new Uint8Array(ctx.LiveVideoOutputManager.base64ToArrayBuffer(sampleB64))),
            sampleBytes
        );
        assert.equal(globalCalls, 2);
        assert.notEqual(globalThisReceiver, win);
        assert.equal(globalThisReceiver.atob, ctx.atob);
    }

    // 2. Throwing global window getter falls back to globalThis.atob (read once).
    {
        let globalReads = 0;
        const ctx = loadScript("live-media-manager.js", ["LiveAudioOutputManager", "LiveVideoOutputManager"], {});
        Object.defineProperty(ctx, "window", {
            configurable: true,
            get() {
                throw new Error("global.window getter boom");
            },
        });
        Object.defineProperty(ctx, "atob", {
            configurable: true,
            get() {
                globalReads++;
                if (globalReads > 2) throw new Error("unexpected extra globalThis.atob read");
                return atob;
            },
        });
        assert.deepEqual(
            Array.from(new Uint8Array(ctx.LiveAudioOutputManager.base64ToArrayBuffer(sampleB64))),
            sampleBytes
        );
        assert.deepEqual(
            Array.from(new Uint8Array(ctx.LiveVideoOutputManager.base64ToArrayBuffer(sampleB64))),
            sampleBytes
        );
        assert.equal(globalReads, 2);
    }

    // 3. window.atob is read once, keeps window as `this`, and still surfaces decode errors when invoked.
    {
        let reads = 0;
        let receiver = null;
        const win = {};
        Object.defineProperty(win, "atob", {
            get() {
                reads++;
                if (reads > 1) throw new Error("second window.atob read");
                return function (value) {
                    receiver = this;
                    return atob(value);
                };
            },
        });
        const ctx = loadScript("live-media-manager.js", ["LiveAudioOutputManager"], { window: win });
        assert.deepEqual(
            Array.from(new Uint8Array(ctx.LiveAudioOutputManager.base64ToArrayBuffer(sampleB64))),
            sampleBytes
        );
        assert.equal(reads, 1);
        assert.equal(receiver, win);

        const throwingCallWin = {
            atob() {
                throw new Error("invalid base64 payload");
            },
        };
        let fallbackCalled = 0;
        const ctx2 = loadScript("live-media-manager.js", ["LiveAudioOutputManager"], {
            window: throwingCallWin,
            atob(value) {
                fallbackCalled++;
                return atob(value);
            },
        });
        assert.throws(() => ctx2.LiveAudioOutputManager.base64ToArrayBuffer(sampleB64), /invalid base64 payload/);
        assert.equal(fallbackCalled, 0);
    }

    // 4. Throwing both window.atob and globalThis.atob getters surfaces unavailable TypeError.
    {
        const win = {};
        Object.defineProperty(win, "atob", {
            get() {
                throw new Error("win.atob boom");
            },
        });
        const ctx = loadScript("live-media-manager.js", ["LiveAudioOutputManager"], { window: win });
        Object.defineProperty(ctx, "atob", {
            configurable: true,
            get() {
                throw new Error("global.atob boom");
            },
        });
        assert.throws(() => ctx.LiveAudioOutputManager.base64ToArrayBuffer(sampleB64), {
            name: "TypeError",
            message: /Base64 decoding \(atob\) is unavailable/,
        });
    }

    // 5. Throwing window.btoa and global window getters fall back to globalThis.btoa in recordChunk().
    {
        let globalCalls = 0;
        let globalThisReceiver = null;
        const win = {};
        Object.defineProperty(win, "btoa", {
            get() {
                throw new Error("win.btoa getter boom");
            },
        });
        const ctx = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
            window: win,
            btoa(value) {
                globalCalls++;
                globalThisReceiver = this;
                return btoa(value);
            },
        });
        const sent = [];
        const mgr = new ctx.LiveAudioInputManager();
        mgr.onNewAudioRecordingChunk = (chunk) => sent.push(chunk);
        mgr.pcmData = [...samplePcm];
        mgr.recordChunk();
        assert.deepEqual(sent, [expectedPcmB64]);
        assert.equal(globalCalls, 1);
        assert.notEqual(globalThisReceiver, win);
        assert.equal(globalThisReceiver.btoa, ctx.btoa);

        let globalBtoaReads = 0;
        const ctxWinThrow = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {});
        Object.defineProperty(ctxWinThrow, "window", {
            configurable: true,
            get() {
                throw new Error("global.window btoa boom");
            },
        });
        Object.defineProperty(ctxWinThrow, "btoa", {
            configurable: true,
            get() {
                globalBtoaReads++;
                if (globalBtoaReads > 1) throw new Error("unexpected extra globalThis.btoa read");
                return btoa;
            },
        });
        const sent2 = [];
        const mgr2 = new ctxWinThrow.LiveAudioInputManager();
        mgr2.onNewAudioRecordingChunk = (chunk) => sent2.push(chunk);
        mgr2.pcmData = [...samplePcm];
        mgr2.recordChunk();
        assert.deepEqual(sent2, [expectedPcmB64]);
        assert.equal(globalBtoaReads, 1);
    }

    // 6. window.btoa is read once, keeps window as `this`, surfaces encode errors, and handles throwing globalThis.btoa.
    {
        let reads = 0;
        let receiver = null;
        const win = {};
        Object.defineProperty(win, "btoa", {
            get() {
                reads++;
                if (reads > 1) throw new Error("second window.btoa read");
                return function (value) {
                    receiver = this;
                    return btoa(value);
                };
            },
        });
        const ctx = loadScript("live-media-manager.js", ["LiveAudioInputManager"], { window: win });
        const sent = [];
        const mgr = new ctx.LiveAudioInputManager();
        mgr.onNewAudioRecordingChunk = (chunk) => sent.push(chunk);
        mgr.pcmData = [...samplePcm];
        mgr.recordChunk();
        assert.deepEqual(sent, [expectedPcmB64]);
        assert.equal(reads, 1);
        assert.equal(receiver, win);

        let fallbackCalled = 0;
        const ctxCallThrow = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
            window: {
                btoa() {
                    throw new Error("encode failed");
                },
            },
            btoa(value) {
                fallbackCalled++;
                return btoa(value);
            },
        });
        const mgrCallThrow = new ctxCallThrow.LiveAudioInputManager();
        mgrCallThrow.pcmData = [...samplePcm];
        assert.throws(() => mgrCallThrow.recordChunk(), /encode failed/);
        assert.equal(fallbackCalled, 0);
        assert.equal(mgrCallThrow.pcmData.length, 0);

        const throwingWin = {};
        Object.defineProperty(throwingWin, "btoa", {
            get() {
                throw new Error("win.btoa boom");
            },
        });
        const ctxAllThrow = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
            window: throwingWin,
        });
        Object.defineProperty(ctxAllThrow, "btoa", {
            configurable: true,
            get() {
                throw new Error("global.btoa boom");
            },
        });
        const mgrAllThrow = new ctxAllThrow.LiveAudioInputManager();
        mgrAllThrow.pcmData = [...samplePcm];
        assert.throws(() => mgrAllThrow.recordChunk(), {
            name: "TypeError",
            message: /Base64 encoding \(btoa\) is unavailable/,
        });
        assert.equal(mgrAllThrow.pcmData.length, 0);
    }
});

test("LiveVideoOutputManager guards throwing and one-shot method getters in initMediaSource, attachVideoListeners, and playVideoChunk", () => {
    // 1. initMediaSource(): throwing MediaSourceClass.isTypeSupported getter warns and marks unplayable;
    //    one-shot isTypeSupported getter is read once with MediaSourceClass as `this`.
    {
        const warnings = [];
        const video = {
            style: { display: "none" },
            src: "",
            addEventListener() {},
            play: () => Promise.resolve(),
        };
        class ThrowingIsTypeMS {
            addEventListener() {}
        }
        Object.defineProperty(ThrowingIsTypeMS, "isTypeSupported", {
            get() {
                throw new Error("isTypeSupported getter boom");
            },
        });
        const ctxThrow = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
            window: { MediaSource: ThrowingIsTypeMS },
            document: { getElementById: (id) => (id === "video_player" ? video : null) },
            URL: { createObjectURL: () => "blob:never", revokeObjectURL() {} },
            console: { log() {}, warn: (...args) => warnings.push(args), error() {} },
        });
        const mgrThrow = new ctxThrow.LiveVideoOutputManager();
        assert.doesNotThrow(() => mgrThrow.initMediaSource());
        assert.match(mgrThrow.unplayableDetail, /Media Source Extensions can't play/);
        assert.equal(mgrThrow.mediaSource, null);
        assert.equal(mgrThrow.objectUrl, null);
        assert.ok(warnings.some((args) => String(args[0]).includes("MediaSource.isTypeSupported warning")));

        let reads = 0;
        let receiver = null;
        let seenCodec = null;
        class OneShotIsTypeMS {
            addEventListener() {}
        }
        Object.defineProperty(OneShotIsTypeMS, "isTypeSupported", {
            get() {
                reads++;
                if (reads > 1) throw new Error("second isTypeSupported read");
                return function (codec) {
                    receiver = this;
                    seenCodec = codec;
                    return true;
                };
            },
        });
        const ctxOneShot = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
            window: { MediaSource: OneShotIsTypeMS },
            document: { getElementById: (id) => (id === "video_player" ? video : null) },
            URL: { createObjectURL: () => "blob:oneshot", revokeObjectURL() {} },
        });
        const mgrOneShot = new ctxOneShot.LiveVideoOutputManager();
        assert.doesNotThrow(() => mgrOneShot.initMediaSource());
        assert.equal(reads, 1);
        assert.equal(receiver, OneShotIsTypeMS);
        assert.equal(seenCodec, mgrOneShot.codec);
        assert.equal(mgrOneShot.objectUrl, "blob:oneshot");
        assert.equal(mgrOneShot.unplayableDetail, null);
    }

    // 2. attachVideoListeners(): throwing addEventListener getter warns and leaves videoListenersAttached false
    //    (including inside initMediaSource without revoking objectUrl); one-shot getter binds `this`;
    //    throwing addEventListener calls are isolated per event.
    {
        const warnings = [];
        const revoked = [];
        class WorkingMS {
            static isTypeSupported() {
                return true;
            }
            addEventListener() {}
        }
        const throwingGetterVideo = {
            style: { display: "none" },
            src: "",
            play: () => Promise.resolve(),
        };
        Object.defineProperty(throwingGetterVideo, "addEventListener", {
            get() {
                throw new Error("addEventListener getter boom");
            },
        });
        const ctx = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
            window: { MediaSource: WorkingMS },
            document: { getElementById: (id) => (id === "video_player" ? throwingGetterVideo : null) },
            URL: {
                createObjectURL: () => "blob:attached",
                revokeObjectURL: (u) => revoked.push(u),
            },
            console: { log() {}, warn: (...args) => warnings.push(args), error() {} },
        });
        const mgr = new ctx.LiveVideoOutputManager();
        assert.doesNotThrow(() => mgr.initMediaSource());
        assert.equal(mgr.objectUrl, "blob:attached");
        assert.equal(throwingGetterVideo.src, "blob:attached");
        assert.equal(mgr.videoListenersAttached, false);
        assert.deepEqual(revoked, []);
        assert.ok(warnings.some((args) => String(args[0]).includes("attachVideoListeners addEventListener warning")));

        let reads = 0;
        const receivers = [];
        const registered = [];
        const oneShotVideo = {};
        Object.defineProperty(oneShotVideo, "addEventListener", {
            get() {
                reads++;
                if (reads > 1) throw new Error("second addEventListener read");
                return function (type) {
                    receivers.push(this);
                    registered.push(type);
                };
            },
        });
        assert.doesNotThrow(() => mgr.attachVideoListeners(oneShotVideo));
        assert.equal(reads, 1);
        assert.deepEqual(registered, ["waiting", "playing", "play"]);
        assert.deepEqual(receivers, [oneShotVideo, oneShotVideo, oneShotVideo]);
        assert.equal(mgr.videoListenersAttached, true);

        const mgrPartial = new ctx.LiveVideoOutputManager();
        const partialRegistered = [];
        assert.doesNotThrow(() =>
            mgrPartial.attachVideoListeners({
                addEventListener(type) {
                    if (type === "waiting") throw new Error("waiting bind failed");
                    partialRegistered.push(type);
                },
            })
        );
        assert.deepEqual(partialRegistered, ["playing", "play"]);
        assert.equal(mgrPartial.videoListenersAttached, true);

        const mgrAllFail = new ctx.LiveVideoOutputManager();
        assert.doesNotThrow(() =>
            mgrAllFail.attachVideoListeners({
                addEventListener() {
                    throw new Error("bind failed");
                },
            })
        );
        assert.equal(mgrAllFail.videoListenersAttached, false);
    }

    // 3. playVideoChunk(): throwing document.createElement or document getter warns and skips image creation
    //    without escaping; one-shot createElement and appendChild getters bind their receivers once.
    {
        const warnings = [];
        const video = {
            style: { display: "block" },
            parentElement: {
                appendChild() {
                    throw new Error("should not append");
                },
            },
        };
        const docThrowCreate = {
            getElementById: (id) => (id === "video_player" ? video : null),
        };
        Object.defineProperty(docThrowCreate, "createElement", {
            get() {
                throw new Error("createElement getter boom");
            },
        });
        const ctxThrowCreate = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
            document: docThrowCreate,
            console: { log() {}, warn: (...args) => warnings.push(args), error() {} },
        });
        const mgrThrowCreate = new ctxThrowCreate.LiveVideoOutputManager();
        assert.doesNotThrow(() => mgrThrowCreate.playVideoChunk("AQID", "image/jpeg"));
        assert.equal(video.style.display, "none");
        assert.ok(warnings.some((args) => String(args[0]).includes("playVideoChunk image create warning")));

        // Global document getter throwing during image creation (after getAvatarVideoElement succeeded).
        const docWarnings = [];
        let throwDoc = false;
        const video2 = { style: { display: "block" }, parentElement: { appendChild() {} } };
        const baseDoc = {
            getElementById(id) {
                if (id === "video_player") {
                    throwDoc = true;
                    return video2;
                }
                return null;
            },
        };
        const ctxThrowDoc = loadScript("live-media-manager.js", ["LiveVideoOutputManager", "globalThis"], {
            console: { log() {}, warn: (...args) => docWarnings.push(args), error() {} },
        });
        Object.defineProperty(ctxThrowDoc.globalThis, "document", {
            configurable: true,
            get() {
                if (throwDoc) throw new Error("late document getter boom");
                return baseDoc;
            },
        });
        const mgrThrowDoc = new ctxThrowDoc.LiveVideoOutputManager();
        assert.doesNotThrow(() => mgrThrowDoc.playVideoChunk("AQID", "image/jpeg"));
        assert.equal(video2.style.display, "none");
        assert.ok(docWarnings.some((args) => String(args[0]).includes("playVideoChunk image create warning")));

        // One-shot document.createElement and parentElement.appendChild getters are read once with bound `this`.
        let createReads = 0;
        let createReceiver = null;
        let appendReads = 0;
        let appendReceiver = null;
        const appended = [];
        const createdImg = { id: "", style: {}, src: "" };
        const parentElement = {};
        Object.defineProperty(parentElement, "appendChild", {
            get() {
                appendReads++;
                if (appendReads > 1) throw new Error("second appendChild read");
                return function (el) {
                    appendReceiver = this;
                    appended.push(el);
                    return el;
                };
            },
        });
        const video3 = { style: { display: "block" }, parentElement };
        const docOneShot = {
            getElementById: (id) => (id === "video_player" ? video3 : null),
        };
        Object.defineProperty(docOneShot, "createElement", {
            get() {
                createReads++;
                if (createReads > 1) throw new Error("second createElement read");
                return function (tag) {
                    createReceiver = this;
                    assert.equal(tag, "img");
                    return createdImg;
                };
            },
        });
        const ctxOneShot = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
            document: docOneShot,
        });
        const mgrOneShot = new ctxOneShot.LiveVideoOutputManager();
        assert.doesNotThrow(() => mgrOneShot.playVideoChunk("AQID", "image/png; charset=binary"));
        assert.equal(createReads, 1);
        assert.equal(createReceiver, docOneShot);
        assert.equal(appendReads, 1);
        assert.equal(appendReceiver, parentElement);
        assert.deepEqual(appended, [createdImg]);
        assert.equal(createdImg.id, "avatar_frame_img");
        assert.equal(createdImg.style.display, "block");
        assert.equal(createdImg.src, "data:image/png;base64,AQID");
        assert.equal(video3.style.display, "none");
    }
});

test("stopStreamTracks and G3RtcWebRtcManager guard throwing and one-shot method getters", async () => {
    // 1. stopStreamTracks(): throwing getters on stream.getTracks, iterator.next, step.done, step.value,
    //    and track.stop never escape teardown, sibling tracks still stop, and one-shot getters bind `this`.
    {
        const errors = [];
        const { stopStreamTracks } = loadScript("live-media-manager.js", ["stopStreamTracks"], {
            console: { log() {}, warn() {}, error: (...args) => errors.push(args) },
        });

        const throwingGetTracks = {};
        Object.defineProperty(throwingGetTracks, "getTracks", {
            get() {
                throw new Error("getTracks getter boom");
            },
        });
        assert.doesNotThrow(() => stopStreamTracks(throwingGetTracks, "mic"));
        assert.ok(errors.some((args) => String(args[0]).includes("Error reading mic stream tracks")));

        errors.length = 0;
        const throwingNextIterator = {};
        Object.defineProperty(throwingNextIterator, "next", {
            get() {
                throw new Error("iterator.next getter boom");
            },
        });
        const streamWithThrowingNext = {
            getTracks: () => ({ [Symbol.iterator]: () => throwingNextIterator }),
        };
        assert.doesNotThrow(() => stopStreamTracks(streamWithThrowingNext, "cam"));
        assert.ok(errors.some((args) => String(args[0]).includes("Error iterating cam stream tracks")));

        errors.length = 0;
        const stepThrowingDone = {};
        Object.defineProperty(stepThrowingDone, "done", {
            get() {
                throw new Error("step.done getter boom");
            },
        });
        const streamWithThrowingDone = {
            getTracks: () => ({
                [Symbol.iterator]: () => ({ next: () => stepThrowingDone }),
            }),
        };
        assert.doesNotThrow(() => stopStreamTracks(streamWithThrowingDone, "screen"));
        assert.ok(errors.some((args) => String(args[0]).includes("Error iterating screen stream tracks")));

        errors.length = 0;
        const stepThrowingValue = { done: false };
        Object.defineProperty(stepThrowingValue, "value", {
            get() {
                throw new Error("step.value getter boom");
            },
        });
        const streamWithThrowingValue = {
            getTracks: () => ({
                [Symbol.iterator]: () => ({ next: () => stepThrowingValue }),
            }),
        };
        assert.doesNotThrow(() => stopStreamTracks(streamWithThrowingValue, "audio"));
        assert.ok(errors.some((args) => String(args[0]).includes("Error iterating audio stream tracks")));

        // Throwing track.stop getter on track 1 still stops sibling track 2.
        errors.length = 0;
        let siblingStopped = 0;
        const badTrack = {};
        Object.defineProperty(badTrack, "stop", {
            get() {
                throw new Error("track.stop getter boom");
            },
        });
        const goodTrack = {
            stop() {
                siblingStopped++;
            },
        };
        assert.doesNotThrow(() => stopStreamTracks({ getTracks: () => [badTrack, goodTrack] }, "video"));
        assert.equal(siblingStopped, 1);
        assert.ok(errors.some((args) => String(args[0]).includes("Error stopping video track")));

        // One-shot getters on getTracks, Symbol.iterator, iterator.next, and track.stop read once and bind `this`.
        let getTracksReads = 0;
        let getTracksReceiver = null;
        let iterReads = 0;
        let iterReceiver = null;
        let nextReads = 0;
        const nextReceivers = [];
        let stopReads = 0;
        let stopReceiver = null;
        const oneShotTrack = {};
        Object.defineProperty(oneShotTrack, "stop", {
            get() {
                stopReads++;
                if (stopReads > 1) throw new Error("second track.stop read");
                return function () {
                    stopReceiver = this;
                };
            },
        });
        let stepIndex = 0;
        const oneShotIterator = {};
        Object.defineProperty(oneShotIterator, "next", {
            get() {
                nextReads++;
                if (nextReads > 1) throw new Error("second iterator.next read");
                return function () {
                    nextReceivers.push(this);
                    if (stepIndex === 0) {
                        stepIndex++;
                        return { done: false, value: oneShotTrack };
                    }
                    return { done: true, value: undefined };
                };
            },
        });
        const oneShotTracks = {};
        Object.defineProperty(oneShotTracks, Symbol.iterator, {
            get() {
                iterReads++;
                if (iterReads > 1) throw new Error("second Symbol.iterator read");
                return function () {
                    iterReceiver = this;
                    return oneShotIterator;
                };
            },
        });
        const oneShotStream = {};
        Object.defineProperty(oneShotStream, "getTracks", {
            get() {
                getTracksReads++;
                if (getTracksReads > 1) throw new Error("second getTracks read");
                return function () {
                    getTracksReceiver = this;
                    return oneShotTracks;
                };
            },
        });
        assert.doesNotThrow(() => stopStreamTracks(oneShotStream, "oneshot"));
        assert.equal(getTracksReads, 1);
        assert.equal(getTracksReceiver, oneShotStream);
        assert.equal(iterReads, 1);
        assert.equal(iterReceiver, oneShotTracks);
        assert.equal(nextReads, 1);
        assert.deepEqual(nextReceivers, [oneShotIterator, oneShotIterator]);
        assert.equal(stopReads, 1);
        assert.equal(stopReceiver, oneShotTrack);
    }

    // 2. G3RtcWebRtcManager.waitForIceGathering(): throwing pc.addEventListener getter warns and
    //    resolves cleanly without leaking timers or onSendersDropped; one-shot add/removeEventListener
    //    getters are read once with `pc` as `this`.
    {
        const warnings = [];
        const scheduledTimers = [];
        const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            console: { log() {}, warn: (...args) => warnings.push(args), error() {} },
            setTimeout: (fn, ms) => {
                const id = scheduledTimers.length + 1;
                scheduledTimers.push({ id, fn, ms, cleared: false });
                return id;
            },
            clearTimeout: (id) => {
                const entry = scheduledTimers.find((t) => t.id === id);
                if (entry) entry.cleared = true;
            },
        });

        const rtcThrow = new G3RtcWebRtcManager(null);
        const pcThrow = { iceGatheringState: "gathering" };
        Object.defineProperty(pcThrow, "addEventListener", {
            get() {
                throw new Error("pc.addEventListener getter boom");
            },
        });
        rtcThrow.pc = pcThrow;
        await assert.doesNotReject(() => rtcThrow.waitForIceGathering(1000));
        assert.equal(scheduledTimers.length, 0);
        assert.equal(rtcThrow.onSendersDropped.size, 0);
        assert.ok(warnings.some((args) => String(args[0]).includes("Error listening for icegatheringstatechange")));

        let addReads = 0;
        let addReceiver = null;
        let removeReads = 0;
        let removeReceiver = null;
        let registeredListener = null;
        const pcOneShot = { iceGatheringState: "gathering" };
        Object.defineProperty(pcOneShot, "addEventListener", {
            get() {
                addReads++;
                if (addReads > 1) throw new Error("second pc.addEventListener read");
                return function (type, listener) {
                    addReceiver = this;
                    assert.equal(type, "icegatheringstatechange");
                    registeredListener = listener;
                };
            },
        });
        Object.defineProperty(pcOneShot, "removeEventListener", {
            get() {
                removeReads++;
                if (removeReads > 1) throw new Error("second pc.removeEventListener read");
                return function (type, listener) {
                    removeReceiver = this;
                    assert.equal(type, "icegatheringstatechange");
                    assert.equal(listener, registeredListener);
                };
            },
        });
        const rtcOneShot = new G3RtcWebRtcManager(null);
        rtcOneShot.pc = pcOneShot;
        const waitPromise = rtcOneShot.waitForIceGathering(1000);
        assert.equal(addReads, 1);
        assert.equal(addReceiver, pcOneShot);
        assert.equal(typeof registeredListener, "function");
        pcOneShot.iceGatheringState = "complete";
        registeredListener();
        await waitPromise;
        assert.equal(removeReads, 1);
        assert.equal(removeReceiver, pcOneShot);
        assert.equal(rtcOneShot.onSendersDropped.size, 0);
        assert.equal(scheduledTimers[0].cleared, true);
    }

    // 3. G3RtcWebRtcManager._clearSenderTrack(), close(), and completeSession(): throwing
    //    sender.replaceTrack getter never escapes stopMicrophone(), detachVideoStream(), or close();
    //    one-shot replaceTrack, dataChannel.close, pc.close, and videoEl.removeAttribute getters
    //    read once with bound `this`.
    {
        const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            console: { log() {}, warn() {}, error() {} },
        });

        const throwingSender = {};
        Object.defineProperty(throwingSender, "replaceTrack", {
            get() {
                throw new Error("sender.replaceTrack getter boom");
            },
        });

        const rtc = new G3RtcWebRtcManager(null);
        let micStopped = 0;
        rtc.micStream = { getTracks: () => [{ stop: () => micStopped++ }] };
        rtc.audioSender = throwingSender;
        assert.doesNotThrow(() => rtc.stopMicrophone());
        assert.equal(rtc.micStream, null);
        assert.equal(micStopped, 1);

        rtc.videoTrack = { id: "v1" };
        rtc.videoSender = throwingSender;
        assert.doesNotThrow(() => rtc.detachVideoStream());
        assert.equal(rtc.videoTrack, null);

        let pcClosed = 0;
        rtc.micStream = { getTracks: () => [{ stop: () => micStopped++ }] };
        rtc.audioSender = throwingSender;
        rtc.videoSender = throwingSender;
        rtc.pc = { close: () => pcClosed++ };
        assert.doesNotThrow(() => rtc.close());
        assert.equal(micStopped, 2);
        assert.equal(pcClosed, 1);
        assert.equal(rtc.pc, null);
        assert.equal(rtc.audioSender, null);
        assert.equal(rtc.videoSender, null);

        // One-shot getters for sender.replaceTrack, dataChannel.close, pc.close, and videoEl.removeAttribute.
        let replaceReads = 0;
        let replaceReceiver = null;
        let replaceArg = "unset";
        const oneShotSender = {};
        Object.defineProperty(oneShotSender, "replaceTrack", {
            get() {
                replaceReads++;
                if (replaceReads > 1) throw new Error("second sender.replaceTrack read");
                return function (track) {
                    replaceReceiver = this;
                    replaceArg = track;
                    return Promise.resolve();
                };
            },
        });
        let dcCloseReads = 0;
        let dcCloseReceiver = null;
        const oneShotDc = {};
        Object.defineProperty(oneShotDc, "close", {
            get() {
                dcCloseReads++;
                if (dcCloseReads > 1) throw new Error("second dataChannel.close read");
                return function () {
                    dcCloseReceiver = this;
                };
            },
        });
        let pcCloseReads = 0;
        let pcCloseReceiver = null;
        const oneShotPc = {
            connectionState: "closed",
            setRemoteDescription: async () => {},
        };
        Object.defineProperty(oneShotPc, "close", {
            get() {
                pcCloseReads++;
                if (pcCloseReads > 1) throw new Error("second pc.close read");
                return function () {
                    pcCloseReceiver = this;
                };
            },
        });
        let removeAttrReads = 0;
        let removeAttrReceiver = null;
        let removedAttrName = null;
        const oneShotVideo = {
            srcObject: null,
            play: () => Promise.resolve(),
        };
        Object.defineProperty(oneShotVideo, "removeAttribute", {
            get() {
                removeAttrReads++;
                if (removeAttrReads > 1) throw new Error("second video.removeAttribute read");
                return function (name) {
                    removeAttrReceiver = this;
                    removedAttrName = name;
                };
            },
        });

        const rtcOneShot = new G3RtcWebRtcManager(oneShotVideo);
        rtcOneShot.pc = oneShotPc;
        rtcOneShot.remoteStream = { id: "remote-1" };
        await rtcOneShot.completeSession("v=0\r\n");
        assert.equal(removeAttrReads, 1);
        assert.equal(removeAttrReceiver, oneShotVideo);
        assert.equal(removedAttrName, "src");
        assert.equal(oneShotVideo.srcObject, rtcOneShot.remoteStream);

        rtcOneShot.audioSender = oneShotSender;
        rtcOneShot.dataChannel = oneShotDc;
        rtcOneShot.close();
        assert.equal(replaceReads, 1);
        assert.equal(replaceReceiver, oneShotSender);
        assert.equal(replaceArg, null);
        assert.equal(dcCloseReads, 1);
        assert.equal(dcCloseReceiver, oneShotDc);
        assert.equal(pcCloseReads, 1);
        assert.equal(pcCloseReceiver, oneShotPc);
    }
});

test("invokeMediaCallback guards throwing and one-shot callback getters across all media managers", async () => {
    const loggedErrors = [];
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

    const defineThrowingGetter = (target, prop, message) => {
        Object.defineProperty(target, prop, {
            configurable: true,
            get() {
                throw new Error(message);
            },
        });
    };

    const defineOneShotGetter = (target, prop, fn) => {
        let reads = 0;
        let receiver = null;
        let receivedArgs = null;
        Object.defineProperty(target, prop, {
            configurable: true,
            get() {
                reads++;
                if (reads > 1) throw new Error(`second ${prop} read`);
                return function (...args) {
                    receiver = this;
                    receivedArgs = args;
                    return fn ? fn.apply(this, args) : undefined;
                };
            },
        });
        return {
            get reads() {
                return reads;
            },
            get receiver() {
                return receiver;
            },
            get args() {
                return receivedArgs;
            },
        };
    };

    try {
        // 1. LiveAudioOutputManager.reportFailure() -> onPlayerError.
        {
            const { LiveAudioOutputManager } = loadScript("live-media-manager.js", ["LiveAudioOutputManager"], {
                console: {
                    log() {},
                    warn() {},
                    error: (...args) => loggedErrors.push(args.map(String).join(" ")),
                },
            });
            const outThrow = new LiveAudioOutputManager();
            defineThrowingGetter(outThrow, "onPlayerError", "onPlayerError getter boom");
            assert.doesNotThrow(() => outThrow.reportFailure("Custom failure."));
            assert.equal(outThrow.crashReported, true);
            assert.ok(
                loggedErrors.some(
                    (line) => line.includes("Error in onPlayerError callback:") && line.includes("onPlayerError getter boom")
                )
            );

            const outOneShot = new LiveAudioOutputManager();
            const probe = defineOneShotGetter(outOneShot, "onPlayerError");
            assert.doesNotThrow(() => outOneShot.reportFailure("One-shot failure."));
            assert.equal(probe.reads, 1);
            assert.equal(probe.receiver, outOneShot);
            assert.equal(probe.args.length, 1);
            assert.ok(probe.args[0].startsWith("One-shot failure."));
        }

        // 2. LiveAudioInputManager -> onMicrophoneEnded (ended before attach, ended during load,
        //    onTrackEnded), onMicrophoneFailed (onprocessorerror), and onNewAudioRecordingChunk.
        {
            const processors = [];
            let onWorkletLoad = null;
            let nextStream = null;
            class FakeAudioContext {
                constructor() {
                    this.state = "running";
                    this.audioWorklet = {
                        addModule: async () => {
                            if (onWorkletLoad) await onWorkletLoad();
                        },
                    };
                }
                createMediaStreamSource() {
                    return { connect() {} };
                }
                close() {
                    this.state = "closed";
                    return Promise.resolve();
                }
            }
            class FakeAudioWorkletNode {
                constructor() {
                    this.port = { onmessage: null, postMessage() {} };
                    this.onprocessorerror = null;
                    processors.push(this);
                }
                disconnect() {}
            }
            const { LiveAudioInputManager } = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
                AudioContext: FakeAudioContext,
                AudioWorkletNode: FakeAudioWorkletNode,
                navigator: { mediaDevices: { getUserMedia: async () => nextStream } },
                setInterval: () => ({}),
                clearInterval() {},
                console: {
                    log() {},
                    warn() {},
                    error: (...args) => loggedErrors.push(args.map(String).join(" ")),
                },
            });

            // 2a. Ended before attach.
            const endedTrack1 = fakeTrack();
            endedTrack1.stop();
            nextStream = { getTracks: () => [endedTrack1], getAudioTracks: () => [endedTrack1] };
            const mic1 = new LiveAudioInputManager();
            defineThrowingGetter(mic1, "onMicrophoneEnded", "mic endedBeforeAttach getter boom");
            await assert.doesNotReject(() => mic1.connectMicrophone());
            assert.equal(mic1.stream, null);

            // 2b. Ended during worklet load.
            const trackDuringLoad = fakeTrack();
            nextStream = { getTracks: () => [trackDuringLoad], getAudioTracks: () => [trackDuringLoad] };
            onWorkletLoad = () => trackDuringLoad.stop();
            const mic2 = new LiveAudioInputManager();
            defineThrowingGetter(mic2, "onMicrophoneEnded", "mic endedDuringLoad getter boom");
            await assert.doesNotReject(() => mic2.connectMicrophone());
            assert.equal(mic2.stream, null);
            onWorkletLoad = null;

            // 2c. Live connect -> onprocessorerror (onMicrophoneFailed), onTrackEnded (onMicrophoneEnded),
            //     and newAudioRecording (onNewAudioRecordingChunk).
            const liveTrack = fakeTrack();
            nextStream = { getTracks: () => [liveTrack], getAudioTracks: () => [liveTrack] };
            const mic3 = new LiveAudioInputManager();
            await mic3.connectMicrophone();
            defineThrowingGetter(mic3, "onMicrophoneFailed", "mic onMicrophoneFailed getter boom");
            defineThrowingGetter(mic3, "onMicrophoneEnded", "mic onTrackEnded getter boom");
            defineThrowingGetter(mic3, "onNewAudioRecordingChunk", "mic onNewAudioRecordingChunk getter boom");

            const proc = processors[processors.length - 1];
            assert.doesNotThrow(() => proc.onprocessorerror(new Error("worklet boom")));
            assert.doesNotThrow(() => mic3.newAudioRecording("QUJD"));
            assert.doesNotThrow(() => liveTrack.end());
            mic3.disconnectMicrophone();

            // 2d. One-shot getter for newAudioRecording forwards argument with bound `this`.
            const micOneShot = new LiveAudioInputManager();
            const chunkProbe = defineOneShotGetter(micOneShot, "onNewAudioRecordingChunk");
            assert.doesNotThrow(() => micOneShot.newAudioRecording("WFlZ"));
            assert.equal(chunkProbe.reads, 1);
            assert.equal(chunkProbe.receiver, micOneShot);
            assert.deepEqual(chunkProbe.args, ["WFlZ"]);

            for (const msg of [
                "mic endedBeforeAttach getter boom",
                "mic endedDuringLoad getter boom",
                "mic onMicrophoneFailed getter boom",
                "mic onTrackEnded getter boom",
                "mic onNewAudioRecordingChunk getter boom",
            ]) {
                assert.ok(loggedErrors.some((line) => line.includes(msg)), `expected logged error: ${msg}`);
            }
        }

        // 3. LiveFrameSource / LiveVideoManager -> onEnded (ended before attach, onTrackEnded) and onNewFrame.
        {
            const { LiveVideoManager } = loadScript("live-media-manager.js", ["LiveVideoManager"], {
                console: {
                    log() {},
                    warn() {},
                    error: (...args) => loggedErrors.push(args.map(String).join(" ")),
                },
            });
            const videoEl = { srcObject: null, videoWidth: 640, videoHeight: 480 };
            const canvasEl = {
                width: 0,
                height: 0,
                getContext: () => ({ drawImage() {} }),
                toDataURL: () => "data:image/jpeg;base64,SlBFRw==",
            };

            const cam1 = new LiveVideoManager(videoEl, canvasEl);
            defineThrowingGetter(cam1, "onEnded", "video endedBeforeAttach getter boom");
            const endedVideo = fakeTrack();
            endedVideo.stop();
            assert.equal(
                cam1._attach({ getTracks: () => [endedVideo], getVideoTracks: () => [endedVideo] }, false),
                false
            );
            assert.equal(cam1.stream, null);

            const cam2 = new LiveVideoManager(videoEl, canvasEl);
            defineThrowingGetter(cam2, "onNewFrame", "video onNewFrame getter boom");
            defineThrowingGetter(cam2, "onEnded", "video onTrackEnded getter boom");
            const liveVideo = fakeTrack();
            assert.equal(
                cam2._attach({ getTracks: () => [liveVideo], getVideoTracks: () => [liveVideo] }, false),
                true
            );
            assert.doesNotThrow(() => cam2.newFrame());
            assert.doesNotThrow(() => liveVideo.end());
            assert.equal(cam2.stream, null);

            const camOneShot = new LiveVideoManager(videoEl, canvasEl);
            const frameProbe = defineOneShotGetter(camOneShot, "onNewFrame");
            const liveVideo2 = fakeTrack();
            assert.equal(
                camOneShot._attach({ getTracks: () => [liveVideo2], getVideoTracks: () => [liveVideo2] }, false),
                true
            );
            assert.doesNotThrow(() => camOneShot.newFrame());
            assert.equal(frameProbe.reads, 1);
            assert.equal(frameProbe.receiver, camOneShot);
            assert.deepEqual(frameProbe.args, ["SlBFRw=="]);
            camOneShot.stopWebcam();

            for (const msg of [
                "video endedBeforeAttach getter boom",
                "video onNewFrame getter boom",
                "video onTrackEnded getter boom",
            ]) {
                assert.ok(loggedErrors.some((line) => line.includes(msg)), `expected logged error: ${msg}`);
            }
        }

        // 4. LiveVideoOutputManager -> onAutoplayBlocked (sync & async NotAllowedError),
        //    onPlaybackError, and onRecordingLimit.
        {
            let playBehavior = () => {
                throw Object.assign(new Error("blocked sync"), { name: "NotAllowedError" });
            };
            const videoEl = {
                src: "",
                style: { display: "" },
                addEventListener() {},
                play: () => playBehavior(),
            };
            class FakeMediaSource {
                constructor() {
                    this.readyState = "closed";
                }
                addEventListener() {}
                static isTypeSupported() {
                    return true;
                }
            }
            const { LiveVideoOutputManager } = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
                MediaSource: FakeMediaSource,
                URL: { createObjectURL: () => "blob:video-1", revokeObjectURL() {} },
                Blob: class FakeBlob {
                    constructor(parts, opts) {
                        this.parts = parts;
                        this.type = opts && opts.type;
                    }
                },
                document: { getElementById: (id) => (id === "video_player" ? videoEl : null) },
                console: {
                    log() {},
                    warn() {},
                    error: (...args) => loggedErrors.push(args.map(String).join(" ")),
                },
            });

            const outSync = new LiveVideoOutputManager();
            defineThrowingGetter(outSync, "onAutoplayBlocked", "mse onAutoplayBlocked sync getter boom");
            assert.doesNotThrow(() => outSync.initMediaSource());

            playBehavior = () => Promise.reject(Object.assign(new Error("blocked async"), { name: "NotAllowedError" }));
            const outAsync = new LiveVideoOutputManager();
            defineThrowingGetter(outAsync, "onAutoplayBlocked", "mse onAutoplayBlocked async getter boom");
            assert.doesNotThrow(() => outAsync.initMediaSource());
            await settle();

            const outFail = new LiveVideoOutputManager();
            defineThrowingGetter(outFail, "onPlaybackError", "mse onPlaybackError getter boom");
            assert.doesNotThrow(() => outFail.failPlayback("decode error", "Video failed."));
            assert.equal(outFail.playbackFailed, true);

            const outRec = new LiveVideoOutputManager();
            outRec.maxRecordedBytes = 4;
            defineThrowingGetter(outRec, "onRecordingLimit", "mse onRecordingLimit getter boom");
            outRec.recordChunk(new Uint8Array([1, 2, 3]));
            assert.doesNotThrow(() => outRec.recordChunk(new Uint8Array([4, 5])));
            assert.equal(outRec.recordingLimitReached, true);
            assert.equal(outRec.finishedRecordings.length, 1);

            const outOneShot = new LiveVideoOutputManager();
            const pbProbe = defineOneShotGetter(outOneShot, "onPlaybackError");
            assert.doesNotThrow(() => outOneShot.failPlayback("detail", "User message."));
            assert.equal(pbProbe.reads, 1);
            assert.equal(pbProbe.receiver, outOneShot);
            assert.deepEqual(pbProbe.args, ["User message."]);

            for (const msg of [
                "mse onAutoplayBlocked sync getter boom",
                "mse onAutoplayBlocked async getter boom",
                "mse onPlaybackError getter boom",
                "mse onRecordingLimit getter boom",
            ]) {
                assert.ok(loggedErrors.some((line) => line.includes(msg)), `expected logged error: ${msg}`);
            }
        }

        // 5. G3RtcWebRtcManager -> onAutoplayBlocked (completeSession), onMicrophoneEnded
        //    (ended before attach & onTrackEnded), and onConnectionFailed (_failConnection).
        {
            let nextMicStream = null;
            const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
                navigator: { mediaDevices: { getUserMedia: async () => nextMicStream } },
                document: { getElementById: () => null },
                setTimeout: () => ({}),
                clearTimeout() {},
                console: {
                    log() {},
                    warn() {},
                    error: (...args) => loggedErrors.push(args.map(String).join(" ")),
                },
            });

            // 5a. completeSession() -> onAutoplayBlocked.
            const videoEl = {
                srcObject: null,
                removeAttribute() {},
                play: () => {
                    throw Object.assign(new Error("rtc blocked"), { name: "NotAllowedError" });
                },
            };
            const rtc1 = new G3RtcWebRtcManager(videoEl);
            defineThrowingGetter(rtc1, "onAutoplayBlocked", "rtc onAutoplayBlocked getter boom");
            rtc1.pc = {
                connectionState: "closed",
                setRemoteDescription: async () => {},
            };
            rtc1.remoteStream = { id: "remote-1" };
            await assert.doesNotReject(() => rtc1.completeSession("v=0\r\n"));

            // 5b. startMicrophone() ended before attach -> onMicrophoneEnded.
            const endedMic = fakeTrack();
            endedMic.stop();
            nextMicStream = { getTracks: () => [endedMic], getAudioTracks: () => [endedMic] };
            const rtc2 = new G3RtcWebRtcManager(null);
            defineThrowingGetter(rtc2, "onMicrophoneEnded", "rtc endedBeforeAttach getter boom");
            await assert.doesNotReject(() => rtc2.startMicrophone());
            assert.equal(rtc2.micStream, null);

            // 5c. startMicrophone() live track -> onTrackEnded -> onMicrophoneEnded.
            const liveMic = fakeTrack();
            nextMicStream = { getTracks: () => [liveMic], getAudioTracks: () => [liveMic] };
            const rtc3 = new G3RtcWebRtcManager(null);
            defineThrowingGetter(rtc3, "onMicrophoneEnded", "rtc onTrackEnded getter boom");
            await rtc3.startMicrophone();
            assert.doesNotThrow(() => liveMic.end());
            rtc3.stopMicrophone();

            // 5d. _failConnection() -> onConnectionFailed (throwing getter + one-shot getter).
            const rtc4 = new G3RtcWebRtcManager(null);
            defineThrowingGetter(rtc4, "onConnectionFailed", "rtc onConnectionFailed getter boom");
            assert.doesNotThrow(() => rtc4._failConnection());
            assert.equal(rtc4.inConnectionFailed, false);

            const rtcOneShot = new G3RtcWebRtcManager(null);
            const connProbe = defineOneShotGetter(rtcOneShot, "onConnectionFailed");
            assert.doesNotThrow(() => rtcOneShot._failConnection());
            assert.equal(connProbe.reads, 1);
            assert.equal(connProbe.receiver, rtcOneShot);
            assert.deepEqual(connProbe.args, []);
            assert.equal(rtcOneShot.inConnectionFailed, false);

            for (const msg of [
                "rtc onAutoplayBlocked getter boom",
                "rtc endedBeforeAttach getter boom",
                "rtc onTrackEnded getter boom",
                "rtc onConnectionFailed getter boom",
            ]) {
                assert.ok(loggedErrors.some((line) => line.includes(msg)), `expected logged error: ${msg}`);
            }
        }

        assert.equal(unhandled.length, 0);
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
});

test("audio/video teardown helpers isolate clearInterval throws and use single bound reads for one-shot method getters", async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    const defineOneShotGetter = (obj, prop, value) => {
        let reads = 0;
        Object.defineProperty(obj, prop, {
            configurable: true,
            get() {
                reads++;
                if (reads > 1) throw new Error(`${prop} read twice`);
                return value;
            },
        });
        return {
            get reads() {
                return reads;
            },
        };
    };

    try {
        // 1. LiveAudioInputManager.disconnectMicrophone(): skip null/undefined intervals,
        //    honor timer ID 0, isolate throwing/missing clearInterval, and use single bound reads.
        for (const mode of ["throw", "missing"]) {
            const clearCalls = [];
            const loggedErrors = [];
            const globals = {
                console: {
                    log() {},
                    warn() {},
                    error: (...args) => loggedErrors.push(args.map(String).join(" ")),
                },
            };
            if (mode === "throw") {
                globals.clearInterval = (id) => {
                    clearCalls.push(id);
                    throw new Error("clearInterval boom");
                };
            }
            const { LiveAudioInputManager } = loadScript("live-media-manager.js", ["LiveAudioInputManager"], globals);

            // Null/undefined interval must not invoke clearInterval at all.
            const idleMgr = new LiveAudioInputManager();
            idleMgr.interval = null;
            assert.doesNotThrow(() => idleMgr.disconnectMicrophone());
            idleMgr.interval = undefined;
            assert.doesNotThrow(() => idleMgr.disconnectMicrophone());
            assert.deepEqual(clearCalls, []);

            // Active interval (including timer ID 0) with throwing/missing clearInterval still
            // stops tracks, clears processor.port.onmessage, disconnects processor, and closes AudioContext.
            for (const timerId of [0, 42]) {
                const mgr = new LiveAudioInputManager();
                let trackStopped = 0;
                const port = { onmessage: () => {} };
                let disconnectReceiver = null;
                let disconnectCalls = 0;
                let closeReceiver = null;
                let closeCalls = 0;

                const processor = {};
                const portProbe = defineOneShotGetter(processor, "port", port);
                const disconnectProbe = defineOneShotGetter(processor, "disconnect", function () {
                    disconnectCalls++;
                    disconnectReceiver = this;
                });

                const audioContext = { state: "running" };
                const closeProbe = defineOneShotGetter(audioContext, "close", function () {
                    closeCalls++;
                    closeReceiver = this;
                    return Promise.resolve();
                });

                mgr.interval = timerId;
                mgr.stream = { getTracks: () => [{ stop: () => trackStopped++ }] };
                mgr.processor = processor;
                mgr.audioContext = audioContext;

                assert.doesNotThrow(() => mgr.disconnectMicrophone());
                assert.equal(mgr.interval, null);
                assert.equal(mgr.stream, null);
                assert.equal(mgr.processor, null);
                assert.equal(mgr.audioContext, null);
                assert.equal(trackStopped, 1);
                assert.equal(portProbe.reads, 1);
                assert.equal(port.onmessage, null);
                assert.equal(disconnectProbe.reads, 1);
                assert.equal(disconnectCalls, 1);
                assert.equal(disconnectReceiver, processor);
                assert.equal(closeProbe.reads, 1);
                assert.equal(closeCalls, 1);
                assert.equal(closeReceiver, audioContext);
            }
            if (mode === "throw") {
                assert.deepEqual(clearCalls, [0, 42]);
            }
            assert.deepEqual(loggedErrors, []);
        }

        // 2. LiveFrameSource._detach() (LiveVideoManager & LiveScreenManager):
        //    isolate throwing/missing clearInterval (including timer ID 0) and skip null/undefined.
        for (const mode of ["throw", "missing"]) {
            const clearCalls = [];
            const globals = {
                setInterval: () => 0,
                console: { log() {}, warn() {}, error() {} },
            };
            if (mode === "throw") {
                globals.clearInterval = (id) => {
                    clearCalls.push(id);
                    throw new Error("frame clearInterval boom");
                };
            }
            const { LiveVideoManager, LiveScreenManager } = loadScript(
                "live-media-manager.js",
                ["LiveVideoManager", "LiveScreenManager"],
                globals
            );

            for (const Manager of [LiveVideoManager, LiveScreenManager]) {
                let stopped = 0;
                const stream = {
                    getTracks: () => [{ stop: () => stopped++ }],
                    getVideoTracks: () => [{ readyState: "live", addEventListener() {}, stop: () => stopped++ }],
                };
                const preview = { srcObject: null };
                const mgr = new Manager(preview, null);
                assert.equal(mgr._attach(stream, true), true);
                assert.equal(mgr.interval, 0);
                assert.equal(preview.srcObject, stream);

                if (Manager === LiveVideoManager) {
                    assert.doesNotThrow(() => mgr.stopWebcam());
                } else {
                    assert.doesNotThrow(() => mgr.stopCapture());
                }
                assert.equal(mgr.interval, null);
                assert.equal(mgr.stream, null);
                assert.equal(preview.srcObject, null);
                assert.equal(stopped, 1, `${Manager.name} (${mode}) must stop tracks even if clearInterval fails`);

                // Calling detach again with null/undefined interval does not call clearInterval.
                mgr.interval = undefined;
                assert.doesNotThrow(() => mgr._detach());
                assert.equal(mgr.interval, null);
            }
            if (mode === "throw") {
                assert.deepEqual(clearCalls, [0, 0]);
            }
        }

        // 3. LiveAudioOutputManager.close() & resumeContext(): one-shot disconnect, close, and resume getters.
        {
            const loggedErrors = [];
            const loggedWarns = [];
            let resumeReceiver = null;
            let resumeCalls = 0;
            let closeReceiver = null;
            let closeCalls = 0;
            let resumeProbe = null;
            let closeProbe = null;
            let createdContext = null;

            class FakeAudioContext {
                constructor() {
                    this.state = "suspended";
                    this.audioWorklet = { addModule: () => new Promise(() => {}) };
                    createdContext = this;
                    resumeProbe = defineOneShotGetter(this, "resume", function () {
                        resumeCalls++;
                        resumeReceiver = this;
                        return Promise.resolve();
                    });
                    closeProbe = defineOneShotGetter(this, "close", function () {
                        closeCalls++;
                        closeReceiver = this;
                        return Promise.resolve();
                    });
                }
            }

            const { LiveAudioOutputManager } = loadScript("live-media-manager.js", ["LiveAudioOutputManager"], {
                AudioContext: FakeAudioContext,
                console: {
                    log() {},
                    warn: (...args) => loggedWarns.push(args.map(String).join(" ")),
                    error: (...args) => loggedErrors.push(args.map(String).join(" ")),
                },
            });

            const out = new LiveAudioOutputManager();
            assert.doesNotThrow(() => out.resumeContext());
            assert.equal(resumeProbe.reads, 1);
            assert.equal(resumeCalls, 1);
            assert.equal(resumeReceiver, createdContext);

            let disconnectReceiver = null;
            let disconnectCalls = 0;
            const clearedMessages = [];
            const workletNode = {
                onprocessorerror: () => {},
                port: { postMessage: (msg) => clearedMessages.push(msg) },
            };
            const disconnectProbe = defineOneShotGetter(workletNode, "disconnect", function () {
                disconnectCalls++;
                disconnectReceiver = this;
            });
            out.workletNode = workletNode;

            assert.doesNotThrow(() => out.close());
            assert.deepEqual(clearedMessages, ["clear"]);
            assert.equal(disconnectProbe.reads, 1);
            assert.equal(disconnectCalls, 1);
            assert.equal(disconnectReceiver, workletNode);
            assert.equal(closeProbe.reads, 1);
            assert.equal(closeCalls, 1);
            assert.equal(closeReceiver, createdContext);
            assert.deepEqual(loggedErrors, []);
            assert.deepEqual(loggedWarns, []);
        }

        // 4. MicLevelMeter.start() & stop(): one-shot context.resume and context.close getters.
        {
            let resumeReceiver = null;
            let resumeCalls = 0;
            let closeReceiver = null;
            let closeCalls = 0;
            let resumeProbe = null;
            let closeProbe = null;
            let createdContext = null;

            class FakeAudioContext {
                constructor() {
                    this.state = "suspended";
                    createdContext = this;
                    resumeProbe = defineOneShotGetter(this, "resume", function () {
                        resumeCalls++;
                        resumeReceiver = this;
                        return Promise.resolve();
                    });
                    closeProbe = defineOneShotGetter(this, "close", function () {
                        closeCalls++;
                        closeReceiver = this;
                        return Promise.resolve();
                    });
                }
                createAnalyser() {
                    return {
                        fftSize: 512,
                        getFloatTimeDomainData(arr) {
                            arr.fill(0);
                        },
                    };
                }
                createMediaStreamSource() {
                    return { connect() {} };
                }
            }

            const { MicLevelMeter } = loadScript("live-media-manager.js", ["MicLevelMeter"], {
                AudioContext: FakeAudioContext,
                requestAnimationFrame: () => 7,
                cancelAnimationFrame() {},
                console: { log() {}, warn() {}, error() {} },
            });

            const levels = [];
            const meter = new MicLevelMeter((lvl) => levels.push(lvl));
            assert.doesNotThrow(() => meter.start({ id: "mic-stream" }));
            assert.equal(resumeProbe.reads, 1);
            assert.equal(resumeCalls, 1);
            assert.equal(resumeReceiver, createdContext);
            assert.equal(levels.length, 2);

            assert.doesNotThrow(() => meter.stop());
            assert.equal(closeProbe.reads, 1);
            assert.equal(closeCalls, 1);
            assert.equal(closeReceiver, createdContext);
            assert.equal(levels.length, 3);
            assert.equal(levels[2], 0);
        }

        await Promise.resolve();
        assert.equal(unhandled.length, 0);
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
});

test("G3RtcWebRtcManager guards clearTimeout and clearInterval throws in waitForIceGathering, stopStatsPolling, and clearConnectTimer", async () => {
    for (const mode of ["throw", "missing"]) {
        // 1. waitForIceGathering() resolves and cleans up listener + onSendersDropped when clearTimeout fails.
        for (const settleVia of ["complete", "close"]) {
            const clearTimeoutCalls = [];
            let nextTimerId = 0;
            const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
                setTimeout: () => nextTimerId++,
                clearTimeout:
                    mode === "throw"
                        ? (id) => {
                              clearTimeoutCalls.push(id);
                              throw new Error("clearTimeout boom");
                          }
                        : undefined,
                clearInterval: mode === "throw" ? () => { throw new Error("clearInterval boom"); } : undefined,
                document: { getElementById: () => ({ textContent: "" }) },
                console: { log() {}, warn() {}, error() {} },
            });

            const rtc = new G3RtcWebRtcManager();
            const listeners = new Map();
            let removedCount = 0;
            const pc = {
                iceGatheringState: "gathering",
                addEventListener(type, fn) {
                    listeners.set(type, fn);
                },
                removeEventListener(type, fn) {
                    if (listeners.get(type) === fn) {
                        listeners.delete(type);
                        removedCount++;
                    }
                },
                close() {},
            };
            rtc.pc = pc;

            const waitPromise = rtc.waitForIceGathering(500);
            assert.equal(rtc.onSendersDropped.size, 1, `onSendersDropped armed (${mode}/${settleVia})`);
            assert.equal(listeners.size, 1, `ice listener armed (${mode}/${settleVia})`);

            if (settleVia === "complete") {
                pc.iceGatheringState = "complete";
                assert.doesNotThrow(() => listeners.get("icegatheringstatechange")());
            } else {
                assert.doesNotThrow(() => rtc.close());
            }

            await waitPromise;
            assert.equal(rtc.onSendersDropped.size, 0, `onSendersDropped cleared (${mode}/${settleVia})`);
            assert.equal(listeners.size, 0, `ice listener removed (${mode}/${settleVia})`);
            assert.equal(removedCount, 1, `removeEventListener called once (${mode}/${settleVia})`);
            if (mode === "throw") {
                assert.deepEqual(clearTimeoutCalls, [0], `timer ID 0 passed to clearTimeout (${settleVia})`);
            }
        }

        // 2. stopStatsPolling(), clearConnectTimer(), and close() continue teardown when clearInterval/clearTimeout fail.
        {
            const clearIntervalCalls = [];
            const clearTimeoutCalls = [];
            const stateEl = { textContent: "connected" };
            const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
                clearInterval:
                    mode === "throw"
                        ? (id) => {
                              clearIntervalCalls.push(id);
                              throw new Error("clearInterval boom");
                          }
                        : undefined,
                clearTimeout:
                    mode === "throw"
                        ? (id) => {
                              clearTimeoutCalls.push(id);
                              throw new Error("clearTimeout boom");
                          }
                        : undefined,
                document: {
                    getElementById: (id) => (id === "webrtc-state" ? stateEl : null),
                },
                console: { log() {}, warn() {}, error() {} },
            });

            const videoEl = { srcObject: { id: "remote-stream" } };
            const rtc = new G3RtcWebRtcManager(videoEl);
            let micStopped = 0;
            let videoReplaced = 0;
            let dcClosed = 0;
            let pcClosed = 0;
            let droppedCalled = 0;

            rtc.statsInterval = 0;
            rtc.connectTimer = 0;
            rtc.hasConnected = true;
            rtc.micStream = {
                getTracks: () => [
                    {
                        stop() {
                            micStopped++;
                        },
                    },
                ],
            };
            rtc.videoTrack = { id: "cam-track" };
            rtc.videoSender = {
                replaceTrack(track) {
                    if (track === null) videoReplaced++;
                    return Promise.resolve();
                },
            };
            rtc.dataChannel = {
                close() {
                    dcClosed++;
                },
            };
            rtc.pc = {
                close() {
                    pcClosed++;
                },
            };
            rtc.remoteStream = { id: "remote-stream" };
            rtc.onSendersDropped.add(() => {
                droppedCalled++;
            });

            assert.doesNotThrow(() => rtc.close());
            assert.equal(rtc.statsInterval, null, `statsInterval cleared (${mode})`);
            assert.equal(rtc.connectTimer, null, `connectTimer cleared (${mode})`);
            assert.equal(rtc.hasConnected, false, `hasConnected reset (${mode})`);
            assert.equal(micStopped, 1, `mic track stopped (${mode})`);
            assert.equal(videoReplaced, 1, `video sender detached (${mode})`);
            assert.equal(rtc.videoTrack, null, `videoTrack cleared (${mode})`);
            assert.equal(dcClosed, 1, `dataChannel closed (${mode})`);
            assert.equal(pcClosed, 1, `pc closed (${mode})`);
            assert.equal(droppedCalled, 1, `onSendersDropped woke (${mode})`);
            assert.equal(rtc.onSendersDropped.size, 0, `onSendersDropped emptied (${mode})`);
            assert.equal(videoEl.srcObject, null, `videoEl.srcObject cleared (${mode})`);
            assert.equal(stateEl.textContent, "closed", `#webrtc-state updated (${mode})`);

            // Direct calls with active timer ID 0, then with null/undefined (must not re-invoke clear*).
            rtc.statsInterval = 0;
            rtc.connectTimer = 0;
            assert.doesNotThrow(() => rtc.stopStatsPolling());
            assert.doesNotThrow(() => rtc.clearConnectTimer());
            assert.equal(rtc.statsInterval, null);
            assert.equal(rtc.connectTimer, null);

            rtc.statsInterval = undefined;
            rtc.connectTimer = undefined;
            assert.doesNotThrow(() => rtc.stopStatsPolling());
            assert.doesNotThrow(() => rtc.clearConnectTimer());
            assert.equal(rtc.statsInterval, null);
            assert.equal(rtc.connectTimer, null);

            if (mode === "throw") {
                assert.deepEqual(clearIntervalCalls, [0, 0]);
                assert.deepEqual(clearTimeoutCalls, [0, 0]);
            }
        }
    }
});

test("LiveVideoOutputManager uses single bound reads for DOM/buffered getters and skips orphan img creation without appendChild", () => {
    const defineOneShot = (target, prop, value) => {
        const probe = { reads: 0 };
        Object.defineProperty(target, prop, {
            configurable: true,
            get() {
                probe.reads++;
                if (probe.reads > 1) throw new Error(`second ${prop} read`);
                return value;
            },
        });
        return probe;
    };

    // 1. hideAvatarFrame(): one-shot imgEl.style and imgEl.removeAttribute getters are read once with bound `this`.
    {
        const imgStyle = { display: "block" };
        const removedAttrs = [];
        let removeReceiver = null;
        const imgEl = {};
        const styleProbe = defineOneShot(imgEl, "style", imgStyle);
        const removeProbe = defineOneShot(imgEl, "removeAttribute", function (attr) {
            removeReceiver = this;
            removedAttrs.push(attr);
        });
        const { LiveVideoOutputManager } = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
            document: {
                getElementById: (id) => (id === "avatar_frame_img" ? imgEl : null),
            },
            console: { log() {}, warn() {}, error() {} },
        });
        const mgr = new LiveVideoOutputManager();
        assert.doesNotThrow(() => mgr.hideAvatarFrame());
        assert.equal(styleProbe.reads, 1);
        assert.equal(imgStyle.display, "none");
        assert.equal(removeProbe.reads, 1);
        assert.equal(removeReceiver, imgEl);
        assert.deepEqual(removedAttrs, ["src"]);
    }

    // 2. initMediaSource(): one-shot video.style getter is read once to set display="block".
    {
        const videoStyle = { display: "none" };
        const videoEl = {
            src: "",
            addEventListener() {},
            play: () => Promise.resolve(),
        };
        const styleProbe = defineOneShot(videoEl, "style", videoStyle);
        class FakeMediaSource {
            static isTypeSupported() {
                return true;
            }
            addEventListener() {}
        }
        const { LiveVideoOutputManager } = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
            window: { MediaSource: FakeMediaSource },
            MediaSource: FakeMediaSource,
            URL: { createObjectURL: () => "blob:one-shot-init", revokeObjectURL() {} },
            document: {
                getElementById: (id) => (id === "video_player" ? videoEl : null),
            },
            console: { log() {}, warn() {}, error() {} },
        });
        const mgr = new LiveVideoOutputManager();
        assert.doesNotThrow(() => mgr.initMediaSource());
        assert.equal(styleProbe.reads, 1);
        assert.equal(videoStyle.display, "block");
        assert.equal(videoEl.src, "blob:one-shot-init");
    }

    // 3. playVideoChunk(): single style reads on newly created & existing imgEl/video, and no orphan <img>
    //    when parentElement lacks an appendChild function or its appendChild getter throws.
    {
        // 3a. Newly created <img>: imgEl.style read once total (init + display="block"), video.style read once.
        const videoStyle = { display: "block" };
        const imgStyle = {};
        const createdImg = { id: "", src: "" };
        const imgStyleProbe = defineOneShot(createdImg, "style", imgStyle);
        let appended = 0;
        const videoEl = {
            parentElement: {
                appendChild(el) {
                    assert.equal(el, createdImg);
                    appended++;
                    return el;
                },
            },
        };
        const videoStyleProbe = defineOneShot(videoEl, "style", videoStyle);
        const { LiveVideoOutputManager } = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
            document: {
                getElementById: (id) => (id === "video_player" ? videoEl : null),
                createElement: (tag) => {
                    assert.equal(tag, "img");
                    return createdImg;
                },
            },
            console: { log() {}, warn() {}, error() {} },
        });
        const mgr = new LiveVideoOutputManager();
        assert.doesNotThrow(() => mgr.playVideoChunk("AQID", "image/jpeg"));
        assert.equal(appended, 1);
        assert.equal(videoStyleProbe.reads, 1);
        assert.equal(videoStyle.display, "none");
        assert.equal(imgStyleProbe.reads, 1);
        assert.equal(imgStyle.width, "100%");
        assert.equal(imgStyle.height, "100%");
        assert.equal(imgStyle.objectFit, "contain");
        assert.equal(imgStyle.display, "block");
        assert.equal(createdImg.src, "data:image/jpeg;base64,AQID");

        // 3b. Existing #avatar_frame_img: imgEl.style and video.style read once each.
        const existingVideoStyle = { display: "block" };
        const existingImgStyle = { display: "none" };
        const existingVideo = {};
        const existingImg = { id: "avatar_frame_img", src: "" };
        const existingVideoProbe = defineOneShot(existingVideo, "style", existingVideoStyle);
        const existingImgProbe = defineOneShot(existingImg, "style", existingImgStyle);
        const ctxExisting = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
            document: {
                getElementById: (id) => {
                    if (id === "video_player") return existingVideo;
                    if (id === "avatar_frame_img") return existingImg;
                    return null;
                },
            },
            console: { log() {}, warn() {}, error() {} },
        });
        const mgrExisting = new ctxExisting.LiveVideoOutputManager();
        assert.doesNotThrow(() => mgrExisting.playVideoChunk("AQID", "image/png"));
        assert.equal(existingVideoProbe.reads, 1);
        assert.equal(existingVideoStyle.display, "none");
        assert.equal(existingImgProbe.reads, 1);
        assert.equal(existingImgStyle.display, "block");
        assert.equal(existingImg.src, "data:image/png;base64,AQID");

        // 3c. parentElement lacking appendChild (or throwing getter): createElement("img") is never called.
        for (const badParent of [{}, { appendChild: "not-a-function" }, (() => {
            const p = {};
            Object.defineProperty(p, "appendChild", {
                get() {
                    throw new Error("appendChild getter boom");
                },
            });
            return p;
        })()]) {
            let createCount = 0;
            const noAppendVideo = { style: { display: "block" }, parentElement: badParent };
            const ctxNoAppend = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
                document: {
                    getElementById: (id) => (id === "video_player" ? noAppendVideo : null),
                    createElement: () => {
                        createCount++;
                        return { id: "", style: {}, src: "" };
                    },
                },
                console: { log() {}, warn() {}, error() {} },
            });
            const mgrNoAppend = new ctxNoAppend.LiveVideoOutputManager();
            assert.doesNotThrow(() => mgrNoAppend.playVideoChunk("AQID", "image/jpeg"));
            assert.doesNotThrow(() => mgrNoAppend.playVideoChunk("AQID", "image/jpeg"));
            assert.equal(createCount, 0);
            assert.equal(noAppendVideo.style.display, "none");
        }
    }

    // 4. trimBuffer(), dropStaleBuffer(), and trimBufferIfLarge(): single sourceBuffer.buffered reads
    //    and safe handling of null/undefined buffered ranges.
    {
        // 4a. trimBufferIfLarge() + trimBuffer() via playVideoChunk() -> processQueue() reads buffered once.
        const videoEl = { currentTime: 30 };
        const removed = [];
        const errors = [];
        const sb = {
            updating: false,
            remove(start, end) {
                removed.push([start, end]);
            },
            appendBuffer() {},
        };
        const bufProbe = defineOneShot(sb, "buffered", { length: 1, start: () => 0, end: () => 30 });
        const { LiveVideoOutputManager } = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
            window: { atob },
            document: {
                getElementById: (id) => (id === "video_player" ? videoEl : null),
            },
            console: { log() {}, warn() {}, error() {} },
        });
        const mgr = new LiveVideoOutputManager();
        mgr.onPlaybackError = (msg) => errors.push(msg);
        mgr.initialized = true;
        mgr.mediaSource = { readyState: "open" };
        mgr.sourceBuffer = sb;

        assert.doesNotThrow(() => mgr.playVideoChunk("AQID", "video/mp4"));
        assert.equal(bufProbe.reads, 1);
        assert.deepEqual(removed, [[0, 20]]);
        assert.equal(mgr.playbackFailed, false);
        assert.deepEqual(errors, []);

        // 4b. Direct trimBuffer() reads sourceBuffer.buffered once and trims.
        const removedTrim = [];
        const sbTrim = {
            remove(start, end) {
                removedTrim.push([start, end]);
            },
        };
        const trimProbe = defineOneShot(sbTrim, "buffered", { length: 1, start: () => 2, end: () => 30 });
        mgr.sourceBuffer = sbTrim;
        assert.equal(mgr.trimBuffer(5), true);
        assert.equal(trimProbe.reads, 1);
        assert.deepEqual(removedTrim, [[2, 25]]);

        // 4c. Direct dropStaleBuffer() reads sourceBuffer.buffered once, trims, and seeks playhead.
        videoEl.currentTime = 0;
        const removedStale = [];
        const sbStale = {
            remove(start, end) {
                removedStale.push([start, end]);
            },
        };
        const staleProbe = defineOneShot(sbStale, "buffered", { length: 1, start: () => 0, end: () => 30 });
        mgr.sourceBuffer = sbStale;
        assert.equal(mgr.dropStaleBuffer(), true);
        assert.equal(staleProbe.reads, 1);
        assert.deepEqual(removedStale, [[0, 20]]);
        assert.equal(videoEl.currentTime, 29.7);

        // 4d. Null/undefined buffered returns false cleanly in all three helpers without throwing.
        for (const emptyBuffered of [null, undefined, { length: 0 }]) {
            mgr.sourceBuffer = { buffered: emptyBuffered };
            assert.equal(mgr.trimBuffer(5), false);
            assert.equal(mgr.dropStaleBuffer(), false);
            assert.equal(mgr.trimBufferIfLarge(), false);
        }
    }

    // 5. resetPlayer(): one-shot getters on imgEl.style, imgEl.removeAttribute, video.style,
    //    video.getAttribute, video.pause, video.removeAttribute, and video.load all run once with bound `this`.
    {
        const imgStyle = { display: "block" };
        const imgRemoved = [];
        let imgRemoveReceiver = null;
        const imgEl = {};
        const imgStyleProbe = defineOneShot(imgEl, "style", imgStyle);
        const imgRemoveProbe = defineOneShot(imgEl, "removeAttribute", function (attr) {
            imgRemoveReceiver = this;
            imgRemoved.push(attr);
        });

        const videoStyle = { display: "none" };
        const videoEvents = [];
        const receivers = {};
        const videoEl = {};
        const videoStyleProbe = defineOneShot(videoEl, "style", videoStyle);
        const getAttrProbe = defineOneShot(videoEl, "getAttribute", function (attr) {
            receivers.getAttribute = this;
            return attr === "src" ? "blob:reset-1" : null;
        });
        const pauseProbe = defineOneShot(videoEl, "pause", function () {
            receivers.pause = this;
            videoEvents.push("pause");
        });
        const removeAttrProbe = defineOneShot(videoEl, "removeAttribute", function (attr) {
            receivers.removeAttribute = this;
            videoEvents.push(`removeAttribute:${attr}`);
        });
        const loadProbe = defineOneShot(videoEl, "load", function () {
            receivers.load = this;
            videoEvents.push("load");
        });

        const revoked = [];
        const bitrateEl = { textContent: "1234.56" };
        const { LiveVideoOutputManager } = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
            document: {
                getElementById: (id) => {
                    if (id === "video_player") return videoEl;
                    if (id === "avatar_frame_img") return imgEl;
                    if (id === "recommended-video-bitrate") return bitrateEl;
                    return null;
                },
            },
            URL: {
                revokeObjectURL: (url) => revoked.push(url),
            },
            console: { log() {}, warn() {}, error() {} },
        });
        const mgr = new LiveVideoOutputManager();
        mgr.objectUrl = "blob:reset-1";
        assert.doesNotThrow(() => mgr.resetPlayer());

        assert.equal(imgStyleProbe.reads, 1);
        assert.equal(imgStyle.display, "none");
        assert.equal(imgRemoveProbe.reads, 1);
        assert.equal(imgRemoveReceiver, imgEl);
        assert.deepEqual(imgRemoved, ["src"]);

        assert.equal(videoStyleProbe.reads, 1);
        assert.equal(videoStyle.display, "block");
        assert.equal(getAttrProbe.reads, 1);
        assert.equal(pauseProbe.reads, 1);
        assert.equal(removeAttrProbe.reads, 1);
        assert.equal(loadProbe.reads, 1);
        assert.equal(receivers.getAttribute, videoEl);
        assert.equal(receivers.pause, videoEl);
        assert.equal(receivers.removeAttribute, videoEl);
        assert.equal(receivers.load, videoEl);
        assert.deepEqual(videoEvents, ["pause", "removeAttribute:src", "load"]);
        assert.deepEqual(revoked, ["blob:reset-1"]);
        assert.equal(bitrateEl.textContent, "--");
    }
});

test("MicLevelMeter, LiveFrameSource, and applyG3rtcAttributesToSdp guard one-shot and throwing getters", () => {
    const defineOneShot = (obj, prop, value) => {
        const probe = { reads: 0 };
        Object.defineProperty(obj, prop, {
            configurable: true,
            get() {
                probe.reads++;
                return probe.reads === 1 ? value : undefined;
            },
        });
        return probe;
    };

    // 1. MicLevelMeter._emitLevel() and stop() use a single bound read and isolate stop() errors
    //    while preserving start()'s initial-tick error propagation.
    {
        const loggedErrors = [];
        const closedContexts = [];
        const cancelledFrames = [];
        class FakeAudioContext {
            constructor() {
                this.state = "running";
                this.closed = 0;
                closedContexts.push(this);
            }
            createAnalyser() {
                return {
                    fftSize: 512,
                    getFloatTimeDomainData(arr) {
                        arr.fill(0.5);
                    },
                };
            }
            createMediaStreamSource() {
                return { connect() {} };
            }
            close() {
                this.closed++;
                this.state = "closed";
                return Promise.resolve();
            }
        }
        const { MicLevelMeter } = loadScript("live-media-manager.js", ["MicLevelMeter"], {
            window: { AudioContext: FakeAudioContext },
            requestAnimationFrame: () => 42,
            cancelAnimationFrame: (id) => cancelledFrames.push(id),
            console: {
                log() {},
                warn() {},
                error: (...args) => loggedErrors.push(args.join(" ")),
            },
        });

        // 1a. One-shot onLevel getter in _emitLevel() reads once with receiver binding.
        const meterEmit = new MicLevelMeter();
        const emitCalls = [];
        const emitProbe = defineOneShot(meterEmit, "onLevel", function (level) {
            emitCalls.push({ receiver: this, level });
        });
        assert.doesNotThrow(() => meterEmit._emitLevel(0.42));
        assert.equal(emitProbe.reads, 1);
        assert.equal(emitCalls.length, 1);
        assert.equal(emitCalls[0].receiver, meterEmit);
        assert.equal(emitCalls[0].level, 0.42);

        // 1b. One-shot onLevel getter in stop() reads once with receiver binding and cleans up.
        const meterStopOneShot = new MicLevelMeter();
        const stopCalls = [];
        const stopProbe = defineOneShot(meterStopOneShot, "onLevel", function (level) {
            stopCalls.push({ receiver: this, level });
        });
        meterStopOneShot.frame = 7;
        const fakeCtx1 = new FakeAudioContext();
        meterStopOneShot.context = fakeCtx1;
        assert.doesNotThrow(() => meterStopOneShot.stop());
        assert.equal(stopProbe.reads, 1);
        assert.equal(stopCalls.length, 1);
        assert.equal(stopCalls[0].receiver, meterStopOneShot);
        assert.equal(stopCalls[0].level, 0);
        assert.equal(meterStopOneShot.stopping, false);
        assert.equal(meterStopOneShot.context, null);
        assert.equal(meterStopOneShot.frame, null);
        assert.equal(fakeCtx1.closed, 1);
        assert.deepEqual(cancelledFrames, [7]);

        // 1c. Throwing onLevel getter in stop() is isolated and still closes context/frame.
        const meterThrowGetter = new MicLevelMeter();
        Object.defineProperty(meterThrowGetter, "onLevel", {
            configurable: true,
            get() {
                throw new Error("onLevel getter boom");
            },
        });
        meterThrowGetter.frame = 8;
        const fakeCtx2 = new FakeAudioContext();
        meterThrowGetter.context = fakeCtx2;
        assert.doesNotThrow(() => meterThrowGetter.stop());
        assert.equal(meterThrowGetter.stopping, false);
        assert.equal(meterThrowGetter.context, null);
        assert.equal(meterThrowGetter.frame, null);
        assert.equal(fakeCtx2.closed, 1);
        assert.deepEqual(cancelledFrames, [7, 8]);
        assert.ok(loggedErrors.some((msg) => msg.includes("Error in MicLevelMeter stop:")));

        // 1d. Throwing onLevel(0) callback in stop() is isolated and resets stopping.
        const meterThrowCb = new MicLevelMeter(() => {
            throw new Error("onLevel(0) boom");
        });
        meterThrowCb.frame = 9;
        const fakeCtx3 = new FakeAudioContext();
        meterThrowCb.context = fakeCtx3;
        assert.doesNotThrow(() => meterThrowCb.stop());
        assert.equal(meterThrowCb.stopping, false);
        assert.equal(meterThrowCb.context, null);
        assert.equal(meterThrowCb.frame, null);
        assert.equal(fakeCtx3.closed, 1);
        assert.deepEqual(cancelledFrames, [7, 8, 9]);

        // 1e. start() still propagates initial-tick onLevel getter/callback throws and closes context.
        let tickReads = 0;
        const meterStartThrow = new MicLevelMeter();
        Object.defineProperty(meterStartThrow, "onLevel", {
            configurable: true,
            get() {
                tickReads++;
                if (tickReads === 2) throw new Error("initial tick getter boom");
                return () => {};
            },
        });
        const ctxCountBefore = closedContexts.length;
        assert.throws(() => meterStartThrow.start({}), /initial tick getter boom/);
        assert.equal(closedContexts.length, ctxCountBefore + 1);
        assert.equal(closedContexts.at(-1).closed, 1);
        assert.equal(meterStartThrow.context, null);
        assert.equal(meterStartThrow.frame, null);
        assert.equal(meterStartThrow.stopping, false);
    }

    // 2. LiveFrameSource constructor uses a single bound read for previewCanvasElement.getContext.
    {
        const warnings = [];
        const { LiveVideoManager, LiveScreenManager } = loadScript(
            "live-media-manager.js",
            ["LiveVideoManager", "LiveScreenManager"],
            {
                console: {
                    log() {},
                    warn: (...args) => warnings.push(args.join(" ")),
                    error() {},
                },
            },
        );

        const fakeCtx = { drawImage() {} };
        const seenArgs = [];
        const oneShotCanvas = {};
        const ctxProbe = defineOneShot(oneShotCanvas, "getContext", function (type) {
            seenArgs.push({ receiver: this, type });
            return fakeCtx;
        });
        const vid = new LiveVideoManager(null, oneShotCanvas);
        assert.equal(ctxProbe.reads, 1);
        assert.equal(vid.ctx, fakeCtx);
        assert.equal(seenArgs.length, 1);
        assert.equal(seenArgs[0].receiver, oneShotCanvas);
        assert.equal(seenArgs[0].type, "2d");
        assert.equal(warnings.length, 0);

        const screenCtx = { drawImage() {} };
        const screenCanvas = {};
        const screenProbe = defineOneShot(screenCanvas, "getContext", function (type) {
            assert.equal(this, screenCanvas);
            assert.equal(type, "2d");
            return screenCtx;
        });
        const scr = new LiveScreenManager(null, screenCanvas);
        assert.equal(screenProbe.reads, 1);
        assert.equal(scr.ctx, screenCtx);
    }

    // 3. G3RtcWebRtcManager.applyG3rtcAttributesToSdp() uses a single bound read for midToGroupId.get
    //    and survives a throwing .get getter.
    {
        const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            console: { log() {}, warn() {}, error() {} },
        });
        const sdp = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=mid:1\r\n";

        // 3a. One-shot .get getter on a custom lookup object across multiple a=mid lines.
        const receivers = [];
        const mids = [];
        const lookup = {};
        const getProbe = defineOneShot(lookup, "get", function (mid) {
            receivers.push(this);
            mids.push(mid);
            return mid === "0" ? "g0" : mid === "1" ? "g1" : undefined;
        });
        const patched = G3RtcWebRtcManager.applyG3rtcAttributesToSdp(sdp, lookup);
        assert.equal(getProbe.reads, 1);
        assert.deepEqual(mids, ["0", "1"]);
        assert.equal(receivers[0], lookup);
        assert.equal(receivers[1], lookup);
        assert.equal(
            patched,
            "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:0\r\na=g3rtc-attrs group-id:g0\r\n" +
                "m=video 9 UDP/TLS/RTP/SAVPF 96\r\na=mid:1\r\na=g3rtc-attrs group-id:g1\r\n",
        );

        // 3b. Real Map with one-shot .get getter verifies receiver binding on Map.prototype.get.
        const realMap = new Map([
            ["0", "1"],
            ["1", "2"],
        ]);
        const realMapProbe = defineOneShot(realMap, "get", Map.prototype.get);
        const patchedMap = G3RtcWebRtcManager.applyG3rtcAttributesToSdp(sdp, realMap);
        assert.equal(realMapProbe.reads, 1);
        assert.ok(patchedMap.includes("a=mid:0\r\na=g3rtc-attrs group-id:1\r\n"));
        assert.ok(patchedMap.includes("a=mid:1\r\na=g3rtc-attrs group-id:2\r\n"));

        // 3c. Throwing .get getter returns original SDP unchanged.
        const throwingLookup = {};
        Object.defineProperty(throwingLookup, "get", {
            get() {
                throw new Error("get getter boom");
            },
        });
        assert.equal(G3RtcWebRtcManager.applyG3rtcAttributesToSdp(sdp, throwingLookup), sdp);
    }
});

test("getAudioContextConstructor, getAudioWorkletNodeConstructor, and LiveAudioOutputManager.initializeAudioContext use single bound reads", async () => {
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

    // 1. One-shot globalThis.AudioContext and globalThis.AudioWorkletNode getters succeed on a single read.
    {
        function GlobalAudioContext() {}
        function GlobalWorkletNode() {}
        function WindowAudioContext() {}
        function WindowWorkletNode() {}
        const win = { AudioContext: WindowAudioContext, AudioWorkletNode: WindowWorkletNode };
        const ctx = loadScript(
            "live-media-manager.js",
            ["globalThis", "getAudioContextConstructor", "getAudioWorkletNodeConstructor"],
            { window: win },
        );
        const acProbe = defineOneShot(ctx.globalThis, "AudioContext", GlobalAudioContext);
        const wnProbe = defineOneShot(ctx.globalThis, "AudioWorkletNode", GlobalWorkletNode);

        assert.equal(ctx.getAudioContextConstructor(), GlobalAudioContext);
        assert.equal(acProbe.reads, 1);
        assert.equal(ctx.getAudioWorkletNodeConstructor(), GlobalWorkletNode);
        assert.equal(wnProbe.reads, 1);
    }

    // 2. One-shot globalThis.window getter resolves window.AudioContext, window.webkitAudioContext, and window.AudioWorkletNode in one read.
    {
        function WindowAudioContext() {}
        function WebkitAudioContext() {}
        function WindowWorkletNode() {}

        const ctxAudio = loadScript("live-media-manager.js", ["globalThis", "getAudioContextConstructor"]);
        const winAudioProbe = defineOneShot(ctxAudio.globalThis, "window", { AudioContext: WindowAudioContext });
        assert.equal(ctxAudio.getAudioContextConstructor(), WindowAudioContext);
        assert.equal(winAudioProbe.reads, 1);

        const ctxWebkit = loadScript("live-media-manager.js", ["globalThis", "getAudioContextConstructor"]);
        const webkitWindow = {};
        Object.defineProperty(webkitWindow, "AudioContext", {
            configurable: true,
            get() {
                throw new Error("window.AudioContext boom");
            },
        });
        const webkitCtorProbe = defineOneShot(webkitWindow, "webkitAudioContext", WebkitAudioContext);
        const winWebkitProbe = defineOneShot(ctxWebkit.globalThis, "window", webkitWindow);
        assert.equal(ctxWebkit.getAudioContextConstructor(), WebkitAudioContext);
        assert.equal(winWebkitProbe.reads, 1);
        assert.equal(webkitCtorProbe.reads, 1);

        const ctxWorklet = loadScript("live-media-manager.js", ["globalThis", "getAudioWorkletNodeConstructor"]);
        const wnWindow = {};
        const wnCtorProbe = defineOneShot(wnWindow, "AudioWorkletNode", WindowWorkletNode);
        const winWorkletProbe = defineOneShot(ctxWorklet.globalThis, "window", wnWindow);
        assert.equal(ctxWorklet.getAudioWorkletNodeConstructor(), WindowWorkletNode);
        assert.equal(winWorkletProbe.reads, 1);
        assert.equal(wnCtorProbe.reads, 1);
    }

    // 3. When globalThis.window === globalThis, globalThis.AudioContext / AudioWorkletNode are not re-read on fallback.
    {
        function WebkitAudioContext() {}
        const ctx = loadScript("live-media-manager.js", [
            "globalThis",
            "getAudioContextConstructor",
            "getAudioWorkletNodeConstructor",
        ]);
        ctx.globalThis.window = ctx.globalThis;
        let acReads = 0;
        let wnReads = 0;
        Object.defineProperty(ctx.globalThis, "AudioContext", {
            configurable: true,
            get() {
                acReads++;
                return undefined;
            },
        });
        Object.defineProperty(ctx.globalThis, "AudioWorkletNode", {
            configurable: true,
            get() {
                wnReads++;
                return undefined;
            },
        });
        const webkitProbe = defineOneShot(ctx.globalThis, "webkitAudioContext", WebkitAudioContext);

        assert.equal(ctx.getAudioContextConstructor(), WebkitAudioContext);
        assert.equal(acReads, 1);
        assert.equal(webkitProbe.reads, 1);
        assert.equal(ctx.getAudioWorkletNodeConstructor(), null);
        assert.equal(wnReads, 1);
    }

    // 4. LiveAudioOutputManager.initializeAudioContext() reads audioContext.audioWorklet and audioWorklet.addModule once with bound receiver.
    {
        const addModuleCalls = [];
        let awProbe = null;
        let addModuleProbe = null;
        let workletObj = null;

        class FakeAudioContext {
            constructor() {
                this.state = "running";
                this.destination = {};
                workletObj = {};
                addModuleProbe = defineOneShot(workletObj, "addModule", function (url) {
                    addModuleCalls.push({ receiver: this, url });
                    return Promise.resolve();
                });
                awProbe = defineOneShot(this, "audioWorklet", workletObj);
            }
            close() {
                this.state = "closed";
                return Promise.resolve();
            }
        }
        class FakeWorkletNode {
            constructor() {
                this.port = { postMessage() {} };
            }
            connect() {}
            disconnect() {}
        }

        const { LiveAudioOutputManager } = loadScript("live-media-manager.js", ["LiveAudioOutputManager"], {
            AudioContext: FakeAudioContext,
            AudioWorkletNode: FakeWorkletNode,
            performance: { now: () => 1000 },
        });
        const out = new LiveAudioOutputManager();
        const node = await out.initializeAudioContext();
        assert.ok(node);
        assert.equal(awProbe.reads, 1);
        assert.equal(addModuleProbe.reads, 1);
        assert.equal(addModuleCalls.length, 1);
        assert.equal(addModuleCalls[0].receiver, workletObj);
        assert.equal(addModuleCalls[0].url, "/frontend/pcm-processor.js");
        out.close();
    }

    // 5. Non-function audioWorklet.addModule rejects, backs off, and closes the AudioContext.
    {
        const closed = [];
        class FakeAudioContext {
            constructor() {
                this.state = "running";
                this.audioWorklet = { addModule: "not-a-function" };
            }
            close() {
                this.state = "closed";
                closed.push(this);
                return Promise.resolve();
            }
        }

        const { LiveAudioOutputManager } = loadScript("live-media-manager.js", ["LiveAudioOutputManager"], {
            AudioContext: FakeAudioContext,
            performance: { now: () => 1000 },
        });
        const out = new LiveAudioOutputManager();
        await assert.rejects(() => out.initializeAudioContext(), /addModule is not a function/);
        assert.equal(closed.length, 1);
        assert.equal(out.audioContext, null);
        assert.ok(out.failed);
    }
});

test("getDocumentElementById, revokeObjectUrl, getMediaSourceClass, and playVideoChunk use single bound global reads", () => {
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

    // 1. getDocumentElementById() reads globalThis.document and document.getElementById once with bound receiver.
    {
        const ctx = loadScript("live-media-manager.js", ["globalThis", "getDocumentElementById"]);
        const expectedEl = { id: "video_player" };
        const getByIdCalls = [];
        const fakeDoc = {};
        const getByIdProbe = defineOneShot(fakeDoc, "getElementById", function (id) {
            getByIdCalls.push({ receiver: this, id });
            return id === "video_player" ? expectedEl : null;
        });
        const docProbe = defineOneShot(ctx.globalThis, "document", fakeDoc);

        assert.equal(ctx.getDocumentElementById("video_player"), expectedEl);
        assert.equal(docProbe.reads, 1);
        assert.equal(getByIdProbe.reads, 1);
        assert.equal(getByIdCalls.length, 1);
        assert.equal(getByIdCalls[0].receiver, fakeDoc);
        assert.equal(getByIdCalls[0].id, "video_player");

        Object.defineProperty(ctx.globalThis, "document", {
            configurable: true,
            get() {
                throw new Error("document getter boom");
            },
        });
        assert.equal(ctx.getDocumentElementById("video_player"), null);
    }

    // 2. revokeObjectUrl() reads globalThis.URL and URL.revokeObjectURL once with bound receiver.
    {
        const ctx = loadScript("live-media-manager.js", ["globalThis", "revokeObjectUrl"]);
        const revokeCalls = [];
        const fakeUrl = {};
        const revokeProbe = defineOneShot(fakeUrl, "revokeObjectURL", function (url) {
            revokeCalls.push({ receiver: this, url });
        });
        const urlProbe = defineOneShot(ctx.globalThis, "URL", fakeUrl);

        ctx.revokeObjectUrl("blob:avatar-1");
        assert.equal(urlProbe.reads, 1);
        assert.equal(revokeProbe.reads, 1);
        assert.equal(revokeCalls.length, 1);
        assert.equal(revokeCalls[0].receiver, fakeUrl);
        assert.equal(revokeCalls[0].url, "blob:avatar-1");

        Object.defineProperty(ctx.globalThis, "URL", {
            configurable: true,
            get() {
                throw new Error("URL getter boom");
            },
        });
        assert.doesNotThrow(() => ctx.revokeObjectUrl("blob:avatar-2"));
    }

    // 3. getMediaSourceClass() reads globalThis.window once and skips duplicate globalThis reads when window === globalThis.
    {
        function WindowManagedMS() {}
        function GlobalMS() {}

        const ctxWin = loadScript("live-media-manager.js", ["globalThis", "getMediaSourceClass"]);
        const winProbe = defineOneShot(ctxWin.globalThis, "window", { ManagedMediaSource: WindowManagedMS });
        assert.equal(ctxWin.getMediaSourceClass(), WindowManagedMS);
        assert.equal(winProbe.reads, 1);

        const ctxSame = loadScript("live-media-manager.js", ["globalThis", "getMediaSourceClass"]);
        ctxSame.globalThis.window = ctxSame.globalThis;
        let managedReads = 0;
        let msReads = 0;
        Object.defineProperty(ctxSame.globalThis, "ManagedMediaSource", {
            configurable: true,
            get() {
                managedReads++;
                return undefined;
            },
        });
        Object.defineProperty(ctxSame.globalThis, "MediaSource", {
            configurable: true,
            get() {
                msReads++;
                return undefined;
            },
        });
        assert.equal(ctxSame.getMediaSourceClass(), null);
        assert.equal(managedReads, 1);
        assert.equal(msReads, 1);

        const ctxThrow = loadScript("live-media-manager.js", ["globalThis", "getMediaSourceClass"]);
        Object.defineProperty(ctxThrow.globalThis, "window", {
            configurable: true,
            get() {
                throw new Error("window getter boom");
            },
        });
        const msFallbackProbe = defineOneShot(ctxThrow.globalThis, "MediaSource", GlobalMS);
        assert.equal(ctxThrow.getMediaSourceClass(), GlobalMS);
        assert.equal(msFallbackProbe.reads, 1);
    }

    // 4. LiveVideoOutputManager.playVideoChunk() reads globalThis.document once when creating #avatar_frame_img.
    {
        const ctx = loadScript("live-media-manager.js", ["globalThis", "LiveVideoOutputManager"]);
        const appended = [];
        const createdImg = { id: "", src: "", style: {} };
        const fakeVideo = {
            style: {},
            parentElement: {
                appendChild(node) {
                    appended.push(node);
                    return node;
                },
            },
        };
        const createCalls = [];
        const fakeDoc = {
            getElementById(id) {
                return id === "video_player" ? fakeVideo : null;
            },
            createElement(tag) {
                createCalls.push({ receiver: this, tag });
                return createdImg;
            },
        };
        // Expect exactly 3 reads of globalThis.document:
        // (1) getAvatarVideoElement(), (2) getAvatarFrameElement(), (3) playVideoChunk() createElement().
        let docReads = 0;
        Object.defineProperty(ctx.globalThis, "document", {
            configurable: true,
            get() {
                docReads++;
                return docReads <= 3 ? fakeDoc : undefined;
            },
        });

        const manager = new ctx.LiveVideoOutputManager();
        manager.playVideoChunk("AQID", "image/jpeg");

        assert.equal(docReads, 3);
        assert.equal(createCalls.length, 1);
        assert.equal(createCalls[0].receiver, fakeDoc);
        assert.equal(createCalls[0].tag, "img");
        assert.deepEqual(appended, [createdImg]);
        assert.equal(createdImg.id, "avatar_frame_img");
        assert.equal(createdImg.src, "data:image/jpeg;base64,AQID");
        assert.equal(fakeVideo.style.display, "none");
    }
});

test("LiveFrameSource.captureFrameB64 and G3RtcWebRtcManager.startStatsPolling use single bound reads", async () => {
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

    // 1. LiveFrameSource.captureFrameB64() reads ctx.drawImage and canvas.toDataURL once with bound receivers,
    //    and does not re-read canvas.width / canvas.height after setting them.
    {
        const errors = [];
        const { LiveVideoManager } = loadScript("live-media-manager.js", ["LiveVideoManager"], {
            console: {
                log() {},
                warn() {},
                error: (...args) => errors.push(args),
            },
        });

        const drawCalls = [];
        const fakeCtx = {};
        const drawProbe = defineOneShot(fakeCtx, "drawImage", function (...args) {
            drawCalls.push({ receiver: this, args });
        });

        let writtenWidth = null;
        let writtenHeight = null;
        const toDataUrlCalls = [];
        const fakeCanvas = {
            getContext: () => fakeCtx,
        };
        Object.defineProperty(fakeCanvas, "width", {
            configurable: true,
            set(v) {
                writtenWidth = v;
            },
            get() {
                throw new Error("canvas.width should not be re-read");
            },
        });
        Object.defineProperty(fakeCanvas, "height", {
            configurable: true,
            set(v) {
                writtenHeight = v;
            },
            get() {
                throw new Error("canvas.height should not be re-read");
            },
        });
        const toDataUrlProbe = defineOneShot(fakeCanvas, "toDataURL", function (...args) {
            toDataUrlCalls.push({ receiver: this, args });
            return "data:image/jpeg;base64,QUJD";
        });

        const fakeVideo = {};
        const videoWidthProbe = defineOneShot(fakeVideo, "videoWidth", 2048);
        const videoHeightProbe = defineOneShot(fakeVideo, "videoHeight", 1024);

        const camera = new LiveVideoManager(fakeVideo, fakeCanvas);
        camera.stream = { id: "s1" };
        assert.equal(camera.captureFrameB64(), "QUJD");
        assert.equal(errors.length, 0);
        assert.equal(videoWidthProbe.reads, 1);
        assert.equal(videoHeightProbe.reads, 1);
        assert.equal(drawProbe.reads, 1);
        assert.equal(toDataUrlProbe.reads, 1);
        assert.equal(writtenWidth, 1024);
        assert.equal(writtenHeight, 512);
        assert.equal(drawCalls.length, 1);
        assert.equal(drawCalls[0].receiver, fakeCtx);
        assert.deepEqual(drawCalls[0].args, [fakeVideo, 0, 0, 1024, 512]);
        assert.equal(toDataUrlCalls.length, 1);
        assert.equal(toDataUrlCalls[0].receiver, fakeCanvas);
        assert.deepEqual(toDataUrlCalls[0].args, ["image/jpeg", 0.8]);

        // Short-circuits before reading canvas.toDataURL when ctx.drawImage is missing.
        const noDrawCanvas = {
            getContext: () => ({ drawImage: null }),
        };
        const skippedToDataUrl = defineOneShot(noDrawCanvas, "toDataURL", () => "data:image/jpeg;base64,AAAA");
        const camNoDraw = new LiveVideoManager({ videoWidth: 640, videoHeight: 480 }, noDrawCanvas);
        camNoDraw.stream = { id: "s2" };
        assert.equal(camNoDraw.captureFrameB64(), "");
        assert.equal(skippedToDataUrl.reads, 0);
    }

    // 2. G3RtcWebRtcManager.startStatsPolling() reads stats.forEach once with bound receiver
    //    and reads each report field once.
    {
        const elements = new Map();
        const element = (id) => {
            if (!elements.has(id)) elements.set(id, { textContent: "--" });
            return elements.get(id);
        };
        const ticks = [];
        const warnings = [];
        let now = 0;
        const ctx = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            document: { getElementById: element },
            setInterval: (fn) => ticks.push(fn),
            clearInterval() {},
            clearTimeout,
            performance: { now: () => now },
            console: { warn: (...args) => warnings.push(args.join(" ")), log() {}, error() {} },
        });

        const inbound = {};
        const inTypeProbe = defineOneShot(inbound, "type", "inbound-rtp");
        const inBrProbe = defineOneShot(inbound, "bytesReceived", 4096);
        const inPlProbe = defineOneShot(inbound, "packetsLost", 3);
        const inKindProbe = defineOneShot(inbound, "kind", "video");
        const inFpsProbe = defineOneShot(inbound, "framesPerSecond", 24.5);

        const outbound = {};
        const outTypeProbe = defineOneShot(outbound, "type", "outbound-rtp");
        const outBsProbe = defineOneShot(outbound, "bytesSent", 2048);

        const forEachCalls = [];
        const fakeStats = {};
        const forEachProbe = defineOneShot(fakeStats, "forEach", function (cb) {
            forEachCalls.push({ receiver: this });
            cb(inbound);
            cb(outbound);
        });

        const manager = new ctx.G3RtcWebRtcManager(null);
        manager.pc = { getStats: async () => fakeStats, close() {} };
        manager.startStatsPolling();

        now = 2000;
        await ticks[0]();

        assert.deepEqual(warnings, []);
        assert.equal(forEachProbe.reads, 1);
        assert.equal(forEachCalls.length, 1);
        assert.equal(forEachCalls[0].receiver, fakeStats);
        assert.equal(inTypeProbe.reads, 1);
        assert.equal(inBrProbe.reads, 1);
        assert.equal(inPlProbe.reads, 1);
        assert.equal(inKindProbe.reads, 1);
        assert.equal(inFpsProbe.reads, 1);
        assert.equal(outTypeProbe.reads, 1);
        assert.equal(outBsProbe.reads, 1);
        assert.equal(element("download-speed").textContent, "2.00");
        assert.equal(element("upload-speed").textContent, "1.00");
        assert.equal(element("webrtc-fps").textContent, "24.5");
        assert.equal(element("webrtc-packet-loss").textContent, "3");
        assert.equal(manager.lastBytesReceived, 4096);
        assert.equal(manager.lastBytesSent, 2048);
    }
});

test("LiveVideoOutputManager recording helpers and G3RtcWebRtcManager.initiateSession use single reads", async () => {
    function defineOneShotValue(target, prop, value) {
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

    // 1. LiveVideoOutputManager.recordChunk() reads chunk.byteLength, recordedBytes, and recordedChunks once.
    {
        const { LiveVideoOutputManager } = loadScript("live-media-manager.js", ["LiveVideoOutputManager"]);
        const manager = new LiveVideoOutputManager();
        manager.maxRecordedBytes = 1024;
        const chunks = [];
        const chunksProbe = defineOneShotValue(manager, "recordedChunks", chunks);
        const bytesProbe = defineOneShotValue(manager, "recordedBytes", 256);

        const chunk = {};
        const byteLengthProbe = defineOneShotValue(chunk, "byteLength", 128);

        manager.recordChunk(chunk);
        assert.equal(byteLengthProbe.reads, 1);
        assert.equal(bytesProbe.reads, 1);
        assert.equal(chunksProbe.reads, 1);
        assert.deepEqual(chunks, [chunk]);
        assert.deepEqual(bytesProbe.writes, [384]);
    }

    // 2. LiveVideoOutputManager.recordChunk() hitting maxRecordedBytes reads each field once across finishRecording().
    {
        const blobs = [];
        class FakeBlob {
            constructor(parts, opts) {
                this.parts = Array.from(parts);
                this.type = opts?.type;
                blobs.push(this);
            }
        }
        const { LiveVideoOutputManager } = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
            Blob: FakeBlob,
        });
        const manager = new LiveVideoOutputManager();
        manager.maxRecordedBytes = 1024 * 1024;
        const limitMessages = [];
        manager.onRecordingLimit = (msg) => limitMessages.push(msg);

        const prevChunk = new Uint8Array([1, 2, 3]).buffer;
        const recordedChunks = [prevChunk];
        const finishedRecordings = [];
        const chunksProbe = defineOneShotValue(manager, "recordedChunks", recordedChunks);
        const bytesProbe = defineOneShotValue(manager, "recordedBytes", 1024 * 1024 - 10);
        const finishedProbe = defineOneShotValue(manager, "finishedRecordings", finishedRecordings);

        const overflowChunk = {};
        const byteLengthProbe = defineOneShotValue(overflowChunk, "byteLength", 64);

        manager.recordChunk(overflowChunk);
        assert.equal(byteLengthProbe.reads, 1);
        assert.equal(bytesProbe.reads, 1);
        assert.equal(chunksProbe.reads, 1);
        assert.equal(finishedProbe.reads, 1);
        assert.deepEqual(bytesProbe.writes, [1024 * 1024 - 10]);
        assert.equal(chunksProbe.writes.length, 1);
        assert.equal(Array.isArray(chunksProbe.writes[0]), true);
        assert.equal(chunksProbe.writes[0].length, 0);
        assert.equal(manager.recordingLimitReached, true);
        assert.equal(blobs.length, 1);
        assert.deepEqual(blobs[0].parts, [prevChunk]);
        assert.equal(finishedRecordings.length, 1);
        assert.equal(finishedRecordings[0], blobs[0]);
        assert.equal(limitMessages.length, 1);
        assert.match(limitMessages[0], /1 MB/);
    }

    // 3. LiveVideoOutputManager.finishRecording() and getRecordings() read recordedChunks and finishedRecordings once.
    {
        class FakeBlob {
            constructor(parts, opts) {
                this.parts = Array.from(parts);
                this.type = opts?.type;
            }
        }
        const { LiveVideoOutputManager } = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
            Blob: FakeBlob,
        });

        // Direct finishRecording() with one-shot recordedChunks and finishedRecordings.
        const mgr1 = new LiveVideoOutputManager();
        const chunk1 = new Uint8Array([9, 8]).buffer;
        const existingFinished1 = [];
        const chunksProbe1 = defineOneShotValue(mgr1, "recordedChunks", [chunk1]);
        const finishedProbe1 = defineOneShotValue(mgr1, "finishedRecordings", existingFinished1);
        mgr1.finishRecording();
        assert.equal(chunksProbe1.reads, 1);
        assert.equal(finishedProbe1.reads, 1);
        assert.equal(chunksProbe1.writes.length, 1);
        assert.equal(Array.isArray(chunksProbe1.writes[0]), true);
        assert.equal(chunksProbe1.writes[0].length, 0);
        assert.equal(existingFinished1.length, 1);
        assert.deepEqual(existingFinished1[0].parts, [chunk1]);

        // getRecordings() with pending chunks reads finishedRecordings only once across finalize + return.
        const mgr2 = new LiveVideoOutputManager();
        const chunk2 = new Uint8Array([7, 6]).buffer;
        const priorBlob = new FakeBlob([new Uint8Array([5]).buffer], { type: "video/mp4" });
        const existingFinished2 = [priorBlob];
        const chunksProbe2 = defineOneShotValue(mgr2, "recordedChunks", [chunk2]);
        const finishedProbe2 = defineOneShotValue(mgr2, "finishedRecordings", existingFinished2);
        const recordings2 = mgr2.getRecordings();
        assert.equal(chunksProbe2.reads, 1);
        assert.equal(finishedProbe2.reads, 1);
        assert.equal(recordings2, existingFinished2);
        assert.equal(recordings2.length, 2);
        assert.equal(recordings2[0], priorBlob);
        assert.deepEqual(recordings2[1].parts, [chunk2]);

        // getRecordings() with empty recordedChunks reads finishedRecordings once.
        const mgr3 = new LiveVideoOutputManager();
        const existingFinished3 = [priorBlob];
        const chunksProbe3 = defineOneShotValue(mgr3, "recordedChunks", []);
        const finishedProbe3 = defineOneShotValue(mgr3, "finishedRecordings", existingFinished3);
        const recordings3 = mgr3.getRecordings();
        assert.equal(chunksProbe3.reads, 1);
        assert.equal(finishedProbe3.reads, 1);
        assert.equal(recordings3, existingFinished3);

        // getRecordings() with corrupted non-array finishedRecordings reads it once and returns a fresh [].
        const mgr4 = new LiveVideoOutputManager();
        const chunksProbe4 = defineOneShotValue(mgr4, "recordedChunks", []);
        const finishedProbe4 = defineOneShotValue(mgr4, "finishedRecordings", "not-an-array");
        const recordings4 = mgr4.getRecordings();
        assert.equal(chunksProbe4.reads, 1);
        assert.equal(finishedProbe4.reads, 1);
        assert.equal(finishedProbe4.writes.length, 1);
        assert.equal(recordings4, finishedProbe4.writes[0]);
        assert.equal(Array.isArray(recordings4), true);
        assert.equal(recordings4.length, 0);
    }

    // 4. G3RtcWebRtcManager.initiateSession() reads micStream, videoTrack, transceiver.sender/mid,
    //    and pc.localDescription once.
    {
        const replaced = [];
        const midProbes = [];
        let audioSenderProbe = null;
        let videoSenderProbe = null;
        let localDescProbe = null;

        class FakeMediaStream {
            constructor() {
                this.id = "recv-group";
                this.tracks = [];
            }
            addTrack(track) {
                this.tracks.push(track);
            }
        }

        class FakeRTCPeerConnection {
            constructor() {
                this.iceGatheringState = "complete";
                this.transceivers = [];
                this.closed = false;
                localDescProbe = defineOneShotValue(this, "localDescription", {
                    sdp: [
                        "v=0",
                        "m=audio 9 UDP/TLS/RTP/SAVPF 111",
                        "a=mid:0",
                        "m=video 9 UDP/TLS/RTP/SAVPF 96",
                        "a=mid:1",
                        "m=audio 9 UDP/TLS/RTP/SAVPF 111",
                        "a=mid:2",
                        "m=video 9 UDP/TLS/RTP/SAVPF 96",
                        "a=mid:3",
                        "",
                    ].join("\r\n"),
                });
            }
            createDataChannel(name) {
                return { label: name, close() {} };
            }
            addTransceiver(kind, init) {
                const idx = this.transceivers.length;
                const sender = {
                    kind,
                    async replaceTrack(track) {
                        replaced.push({ kind, track });
                    },
                };
                const transceiver = {
                    kind,
                    direction: init.direction,
                    receiver: { track: { kind, id: `recv-${idx}` } },
                };
                const senderProbe = defineOneShotValue(transceiver, "sender", sender);
                if (init.direction === "sendonly" && kind === "audio") audioSenderProbe = senderProbe;
                if (init.direction === "sendonly" && kind === "video") videoSenderProbe = senderProbe;
                midProbes.push(defineOneShotValue(transceiver, "mid", String(idx)));
                this.transceivers.push(transceiver);
                return transceiver;
            }
            async setLocalDescription() {}
            close() {
                this.closed = true;
            }
        }

        const ctx = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            RTCPeerConnection: FakeRTCPeerConnection,
            MediaStream: FakeMediaStream,
            randomId: () => "send-group",
            document: { getElementById: () => null },
            clearTimeout,
            clearInterval,
        });
        const manager = new ctx.G3RtcWebRtcManager(null);
        const micTrack = { readyState: "live", id: "mic-1" };
        const micStream = { getAudioTracks: () => [micTrack] };
        const videoTrack = { readyState: "live", id: "cam-1" };
        const micStreamProbe = defineOneShotValue(manager, "micStream", micStream);
        const videoTrackProbe = defineOneShotValue(manager, "videoTrack", videoTrack);

        const sdp = await manager.initiateSession({ wantsVideo: true });
        assert.equal(micStreamProbe.reads, 1);
        assert.equal(videoTrackProbe.reads, 1);
        assert.equal(audioSenderProbe.reads, 1);
        assert.equal(videoSenderProbe.reads, 1);
        assert.equal(localDescProbe.reads, 1);
        assert.equal(midProbes.length, 4);
        for (const p of midProbes) assert.equal(p.reads, 1);
        assert.deepEqual(replaced, [
            { kind: "audio", track: micTrack },
            { kind: "video", track: videoTrack },
        ]);
        assert.match(sdp, /a=mid:0\r\na=g3rtc-attrs group-id:send-group/);
        assert.match(sdp, /a=mid:1\r\na=g3rtc-attrs group-id:send-group/);
        assert.match(sdp, /a=mid:2\r\na=g3rtc-attrs group-id:recv-group/);
        assert.match(sdp, /a=mid:3\r\na=g3rtc-attrs group-id:recv-group/);
    }
});

test("LiveAudioOutputManager.initializeAudioContext, LiveAudioInputManager.connectMicrophone, and LiveVideoManager.startWebcam use single reads", async () => {
    function defineOneShotValue(target, prop, value) {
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

    // 1. LiveAudioOutputManager.initializeAudioContext() reads this.ready and this.failed once each.
    {
        let audioCtxCreated = 0;
        let nowMs = 1000;
        class CountingAudioContext {
            constructor() {
                audioCtxCreated++;
                this.state = "running";
                this.audioWorklet = { addModule: async () => {} };
            }
            close() {
                this.state = "closed";
                return Promise.resolve();
            }
        }
        const { LiveAudioOutputManager } = loadScript("live-media-manager.js", ["LiveAudioOutputManager"], {
            AudioContext: CountingAudioContext,
            performance: { now: () => nowMs },
        });

        // Cached ready promise via one-shot getter.
        const mgr1 = new LiveAudioOutputManager();
        const readyPromise = Promise.resolve({ kind: "worklet" });
        const readyProbe = defineOneShotValue(mgr1, "ready", readyPromise);
        const returnedReady = mgr1.initializeAudioContext();
        assert.equal(readyProbe.reads, 1);
        assert.equal(returnedReady, readyPromise);
        assert.equal(audioCtxCreated, 0);

        // Cached failed backoff promise via one-shot getter.
        const mgr2 = new LiveAudioOutputManager();
        const failedPromise = Promise.reject(new Error("backoff"));
        failedPromise.catch(() => {});
        const failedProbe = defineOneShotValue(mgr2, "failed", failedPromise);
        mgr2.retryAt = nowMs + 5000;
        const returnedFailed = mgr2.initializeAudioContext();
        assert.equal(failedProbe.reads, 1);
        assert.equal(returnedFailed, failedPromise);
        assert.equal(audioCtxCreated, 0);
    }

    // 2. LiveAudioInputManager.connectMicrophone() reads this.deviceId once and cleans up AudioContext on throw.
    {
        const seenConstraints = [];
        const createdContexts = [];
        class FakeAudioContext {
            constructor() {
                this.state = "running";
                this.closeCalls = 0;
                this.audioWorklet = { addModule: async () => {} };
                createdContexts.push(this);
            }
            createMediaStreamSource() {
                return { connect() {} };
            }
            close() {
                this.closeCalls++;
                this.state = "closed";
                return Promise.resolve();
            }
        }
        class FakeAudioWorkletNode {
            constructor() {
                this.port = { onmessage: null };
                this.onprocessorerror = null;
            }
            disconnect() {}
        }
        const { LiveAudioInputManager } = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
            AudioContext: FakeAudioContext,
            AudioWorkletNode: FakeAudioWorkletNode,
            setInterval() {
                return 1;
            },
            clearInterval() {},
            navigator: {
                mediaDevices: {
                    async getUserMedia(constraints) {
                        seenConstraints.push(constraints);
                        const track = { readyState: "live", stop() {}, addEventListener() {} };
                        return { getAudioTracks: () => [track], getTracks: () => [track] };
                    },
                },
            },
        });

        const mic = new LiveAudioInputManager();
        const deviceIdProbe = defineOneShotValue(mic, "deviceId", "mic-1");
        await mic.connectMicrophone();
        assert.equal(deviceIdProbe.reads, 1);
        assert.equal(seenConstraints.length, 1);
        assert.deepEqual(JSON.parse(JSON.stringify(seenConstraints[0].audio.deviceId)), { exact: "mic-1" });
        mic.disconnectMicrophone();

        // Throwing deviceId getter cleans up the pre-prompt AudioContext.
        const micThrow = new LiveAudioInputManager();
        Object.defineProperty(micThrow, "deviceId", {
            configurable: true,
            get() {
                throw new Error("deviceId boom");
            },
        });
        await assert.rejects(() => micThrow.connectMicrophone(), /deviceId boom/);
        assert.equal(micThrow.audioContext, null);
        assert.equal(createdContexts[createdContexts.length - 1].state, "closed");
        assert.equal(createdContexts[createdContexts.length - 1].closeCalls, 1);
    }

    // 3. LiveVideoManager.startWebcam() reads this.deviceId once.
    {
        const seenConstraints = [];
        const { LiveVideoManager } = loadScript("live-media-manager.js", ["LiveVideoManager"], {
            navigator: {
                mediaDevices: {
                    async getUserMedia(constraints) {
                        seenConstraints.push(constraints);
                        const track = { readyState: "live", stop() {}, addEventListener() {} };
                        return { getVideoTracks: () => [track], getTracks: () => [track] };
                    },
                },
            },
        });

        const videoEl = { srcObject: null };
        const cam = new LiveVideoManager(videoEl, null);
        const deviceIdProbe = defineOneShotValue(cam, "deviceId", "cam-1");
        const started = await cam.startWebcam({ sendFrames: false });
        assert.equal(started, true);
        assert.equal(deviceIdProbe.reads, 1);
        assert.equal(seenConstraints.length, 1);
        assert.deepEqual(JSON.parse(JSON.stringify(seenConstraints[0])), {
            video: { deviceId: { exact: "cam-1" } },
        });
        cam.stopWebcam();
    }
});

test("LiveVideoOutputManager buffer helpers guard dropStaleBuffer video.currentTime throws and use single reads", () => {
    function defineOneShotValue(target, prop, value) {
        const probe = { reads: 0 };
        Object.defineProperty(target, prop, {
            configurable: true,
            get() {
                probe.reads++;
                return probe.reads === 1 ? value : undefined;
            },
            set() {},
        });
        return probe;
    }

    // 1. dropStaleBuffer(): throwing video.currentTime getter or setter after sourceBuffer.remove()
    //    warns and returns true without triggering failPlayback(); one-shot buffered.length is read once.
    {
        for (const throwMode of ["getter", "setter"]) {
            let throwCurrentTime = false;
            const warnings = [];
            const errors = [];
            const videoEl = {
                get currentTime() {
                    if (throwMode === "getter" && throwCurrentTime) {
                        throw new Error("currentTime getter InvalidStateError");
                    }
                    return 0;
                },
                set currentTime(_v) {
                    if (throwMode === "setter" && throwCurrentTime) {
                        throw new Error("currentTime setter InvalidStateError");
                    }
                },
            };
            const { LiveVideoOutputManager } = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
                window: { atob },
                document: {
                    getElementById: (id) => (id === "video_player" ? videoEl : null),
                },
                console: {
                    log() {},
                    warn: (...args) => warnings.push(args),
                    error() {},
                },
            });

            const mgr = new LiveVideoOutputManager();
            mgr.onPlaybackError = (msg) => errors.push(msg);
            mgr.initialized = true;
            mgr.mediaSource = { readyState: "open" };
            const removed = [];
            mgr.sourceBuffer = {
                updating: false,
                buffered: { length: 1, start: () => 0, end: () => 30 },
                remove(start, end) {
                    removed.push([start, end]);
                    throwCurrentTime = true;
                },
                appendBuffer() {
                    const err = new Error("quota");
                    err.name = "QuotaExceededError";
                    throw err;
                },
            };

            assert.doesNotThrow(() => mgr.playVideoChunk("AQID", "video/mp4"));
            assert.deepEqual(removed, [[0, 20]]);
            assert.equal(mgr.playbackFailed, false);
            assert.deepEqual(errors, []);
            assert.equal(mgr.chunkQueue.length, 1);
            assert.equal(mgr.queuedBytes, 3);
            assert.ok(warnings.some((args) => String(args[0]).includes("Error seeking video to live edge")));
        }

        // One-shot buffered.length in direct dropStaleBuffer() and non-integer/non-finite bounds.
        const videoEl = { currentTime: 0 };
        const { LiveVideoOutputManager } = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
            window: { atob },
            document: {
                getElementById: (id) => (id === "video_player" ? videoEl : null),
            },
            console: { log() {}, warn() {}, error() {} },
        });
        const mgr = new LiveVideoOutputManager();
        const removed = [];
        const endArgs = [];
        const oneShotBuffered = {
            start: () => 0,
            end(idx) {
                endArgs.push(idx);
                if (idx < 0) throw new RangeError("IndexSizeError");
                return 30;
            },
        };
        const lenProbe = defineOneShotValue(oneShotBuffered, "length", 1);
        mgr.sourceBuffer = {
            buffered: oneShotBuffered,
            remove(start, end) {
                removed.push([start, end]);
            },
        };
        assert.equal(mgr.dropStaleBuffer(), true);
        assert.equal(lenProbe.reads, 1);
        assert.deepEqual(endArgs, [0]);
        assert.deepEqual(removed, [[0, 20]]);
        assert.equal(videoEl.currentTime, 29.7);

        let unexpectedRemove = 0;
        for (const badBuffered of [
            { length: -1, start: () => 0, end: () => 30 },
            { length: Number.NaN, start: () => 0, end: () => 30 },
            { length: 1.5, start: () => 0, end: () => 30 },
            { length: 1, start: () => Number.NaN, end: () => 30 },
        ]) {
            mgr.sourceBuffer = {
                buffered: badBuffered,
                remove() {
                    unexpectedRemove++;
                },
            };
            assert.equal(mgr.dropStaleBuffer(), false);
            assert.equal(mgr.trimBuffer(1), false);
            assert.equal(mgr.trimBufferIfLarge(), false);
        }
        mgr.sourceBuffer = {
            buffered: { length: 1, start: () => 0, end: () => Number.NaN },
            remove() {
                unexpectedRemove++;
            },
        };
        assert.equal(mgr.dropStaleBuffer(), false);
        videoEl.currentTime = Number.NaN;
        mgr.sourceBuffer = {
            buffered: { length: 1, start: () => 0, end: () => 30 },
            remove() {
                unexpectedRemove++;
            },
        };
        assert.equal(mgr.trimBuffer(1), false);
        assert.equal(mgr.trimBufferIfLarge(), false);
        assert.equal(unexpectedRemove, 0);
    }

    // 2. trimBufferIfLarge() reads buffered.length, buffered.start(0), video.currentTime, and this.sourceBuffer once
    //    without re-reading them via trimBuffer().
    {
        const videoEl = {};
        const curTimeProbe = defineOneShotValue(videoEl, "currentTime", 30);
        const { LiveVideoOutputManager } = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
            window: { atob },
            document: {
                getElementById: (id) => (id === "video_player" ? videoEl : null),
            },
            console: { log() {}, warn() {}, error() {} },
        });

        const mgr = new LiveVideoOutputManager();
        let startCalls = 0;
        const removed = [];
        const oneShotBuffered = {
            start(idx) {
                startCalls++;
                assert.equal(idx, 0);
                return startCalls === 1 ? 0 : Number.NaN;
            },
            end: () => 30,
        };
        const lenProbe = defineOneShotValue(oneShotBuffered, "length", 1);
        const sb = {
            buffered: oneShotBuffered,
            remove(start, end) {
                removed.push([start, end]);
            },
        };
        const sbProbe = defineOneShotValue(mgr, "sourceBuffer", sb);

        assert.equal(mgr.trimBufferIfLarge(), true);
        assert.equal(sbProbe.reads, 1);
        assert.equal(lenProbe.reads, 1);
        assert.equal(startCalls, 1);
        assert.equal(curTimeProbe.reads, 1);
        assert.deepEqual(removed, [[0, 20]]);
    }

    // 3. processQueue() reads this.sourceBuffer and this.mediaSource once each (including across
    //    trimBufferIfLarge() and appendNextChunk() -> QuotaExceededError -> dropStaleBuffer()),
    //    catches throwing sourceBuffer/mediaSource getters via failPlayback(), and appendNextChunk()
    //    reads chunk.byteLength once.
    {
        const videoEl = { currentTime: 0 };
        const { LiveVideoOutputManager } = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
            window: { atob },
            document: {
                getElementById: (id) => (id === "video_player" ? videoEl : null),
            },
            console: { log() {}, warn() {}, error() {} },
        });

        // 3a. Single reads of this.sourceBuffer and this.mediaSource across processQueue() -> QuotaExceededError -> dropStaleBuffer().
        const mgr = new LiveVideoOutputManager();
        const errors = [];
        const removed = [];
        mgr.onPlaybackError = (msg) => errors.push(msg);
        mgr.initialized = true;
        const sb = {
            updating: false,
            buffered: { length: 1, start: () => 0, end: () => 30 },
            remove(start, end) {
                removed.push([start, end]);
            },
            appendBuffer() {
                const err = new Error("quota");
                err.name = "QuotaExceededError";
                throw err;
            },
        };
        const sbProbe = defineOneShotValue(mgr, "sourceBuffer", sb);
        const msProbe = defineOneShotValue(mgr, "mediaSource", { readyState: "open" });

        assert.doesNotThrow(() => mgr.playVideoChunk("AQID", "video/mp4"));
        assert.equal(sbProbe.reads, 1);
        assert.equal(msProbe.reads, 1);
        assert.deepEqual(removed, [[0, 20]]);
        assert.equal(videoEl.currentTime, 29.7);
        assert.equal(mgr.playbackFailed, false);
        assert.deepEqual(errors, []);

        // 3b. Throwing this.sourceBuffer and this.mediaSource getters are caught by processQueue() -> failPlayback().
        for (const prop of ["sourceBuffer", "mediaSource"]) {
            const mgrThrow = new LiveVideoOutputManager();
            const throwErrors = [];
            mgrThrow.onPlaybackError = (msg) => throwErrors.push(msg);
            mgrThrow.initialized = true;
            mgrThrow.sourceBuffer = { updating: false };
            mgrThrow.mediaSource = { readyState: "open" };
            Object.defineProperty(mgrThrow, prop, {
                configurable: true,
                get() {
                    throw new Error(`${prop} getter boom`);
                },
            });
            assert.doesNotThrow(() => mgrThrow.playVideoChunk("AQID", "video/mp4"));
            assert.equal(mgrThrow.playbackFailed, true);
            assert.equal(throwErrors.length, 1);
        }

        // 3c. appendNextChunk() reads chunk.byteLength once even when dropping on QuotaExceededError.
        const mgrDrop = new LiveVideoOutputManager();
        const fakeChunk = {};
        const byteLenProbe = defineOneShotValue(fakeChunk, "byteLength", 42);
        mgrDrop.chunkQueue = [fakeChunk];
        mgrDrop.queuedBytes = 42;
        mgrDrop.appendNextChunk({
            buffered: { length: 0 },
            appendBuffer() {
                const err = new Error("quota");
                err.name = "QuotaExceededError";
                throw err;
            },
        });
        assert.equal(byteLenProbe.reads, 1);
        assert.equal(mgrDrop.chunkQueue.length, 0);
        assert.equal(mgrDrop.queuedBytes, 0);
    }

    // 4. attachVideoListeners() 'play' handler reads this.sourceBuffer and buffered.length once
    //    and catches throwing this.sourceBuffer getters.
    {
        const { LiveVideoOutputManager } = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
            console: { log() {}, warn() {}, error() {} },
        });
        const listeners = {};
        const videoEl = {
            currentTime: 0,
            srcObject: null,
            addEventListener(type, fn) {
                listeners[type] = fn;
            },
        };
        const mgr = new LiveVideoOutputManager();
        mgr.attachVideoListeners(videoEl);

        const endArgs = [];
        const oneShotBuffered = {
            end(idx) {
                endArgs.push(idx);
                if (idx < 0) throw new RangeError("IndexSizeError");
                return 10;
            },
        };
        const lenProbe = defineOneShotValue(oneShotBuffered, "length", 1);
        const sbProbe = defineOneShotValue(mgr, "sourceBuffer", { buffered: oneShotBuffered });
        assert.doesNotThrow(() => listeners.play());
        assert.equal(sbProbe.reads, 1);
        assert.equal(lenProbe.reads, 1);
        assert.deepEqual(endArgs, [0]);
        assert.equal(videoEl.currentTime, 9.7);

        Object.defineProperty(mgr, "sourceBuffer", {
            configurable: true,
            get() {
                throw new Error("sourceBuffer play getter boom");
            },
        });
        assert.doesNotThrow(() => listeners.play());
    }
});

test("G3RtcWebRtcManager waitForIceGathering, completeSession, startMicrophone, attachVideoStream, and close use single reads", async () => {
    function defineOneShotValue(target, prop, value) {
        const probe = { reads: 0 };
        Object.defineProperty(target, prop, {
            configurable: true,
            get() {
                probe.reads++;
                return probe.reads === 1 ? value : undefined;
            },
            set() {},
        });
        return probe;
    }

    // 1. waitForIceGathering() reads this.pc once on entry and still waits for ICE gathering.
    {
        const timers = [];
        const cleared = [];
        const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            setTimeout(fn, ms) {
                timers.push({ fn, ms });
                return timers.length;
            },
            clearTimeout(id) {
                cleared.push(id);
            },
            console: { log() {}, warn() {}, error() {} },
        });

        const rtc = new G3RtcWebRtcManager(null);
        const listeners = [];
        const removed = [];
        const fakePc = {
            iceGatheringState: "gathering",
            addEventListener(type, fn) {
                listeners.push({ type, fn });
            },
            removeEventListener(type, fn) {
                removed.push({ type, fn });
            },
        };
        const pcProbe = defineOneShotValue(rtc, "pc", fakePc);

        let resolved = false;
        const waiting = rtc.waitForIceGathering(500).then(() => {
            resolved = true;
        });
        assert.equal(pcProbe.reads, 1);
        assert.equal(listeners.length, 1);
        assert.equal(listeners[0].type, "icegatheringstatechange");
        assert.equal(timers.length, 1);
        assert.equal(timers[0].ms, 500);
        assert.equal(resolved, false);

        timers[0].fn();
        await waiting;
        assert.equal(resolved, true);
        assert.deepEqual(cleared, [1]);
        assert.equal(removed.length, 1);
        assert.equal(removed[0].fn, listeners[0].fn);
    }

    // 2. completeSession() reads this.remoteStream once when videoEl is present, and 0 times when absent.
    {
        let played = 0;
        let removedSrc = 0;
        const videoEl = {
            srcObject: null,
            removeAttribute(attr) {
                if (attr === "src") removedSrc++;
            },
            play() {
                played++;
                return Promise.resolve();
            },
        };
        const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            setInterval: () => 1,
            clearInterval() {},
            setTimeout: () => 1,
            clearTimeout() {},
            console: { log() {}, warn() {}, error() {} },
        });

        const rtc = new G3RtcWebRtcManager(null);
        rtc.videoPlayerElement = videoEl;
        rtc.pc = {
            connectionState: "connected",
            setRemoteDescription: async () => {},
            getStats: async () => new Map(),
            close() {},
        };
        const realRemote = { id: "remote-stream-1" };
        const remoteProbe = defineOneShotValue(rtc, "remoteStream", realRemote);

        await rtc.completeSession("v=0\r\n");
        assert.equal(remoteProbe.reads, 1);
        assert.equal(removedSrc, 1);
        assert.equal(videoEl.srcObject, realRemote);
        assert.equal(played, 1);
        rtc.close();

        // When no video element exists, this.remoteStream is not read.
        const rtcNoVideo = new G3RtcWebRtcManager(null);
        rtcNoVideo.pc = {
            connectionState: "connected",
            setRemoteDescription: async () => {},
            getStats: async () => new Map(),
            close() {},
        };
        const noVideoRemoteProbe = defineOneShotValue(rtcNoVideo, "remoteStream", realRemote);
        await rtcNoVideo.completeSession("v=0\r\n");
        assert.equal(noVideoRemoteProbe.reads, 0);
        rtcNoVideo.close();
    }

    // 3. startMicrophone() reads this.audioSender once after getUserMedia (plus once in stopMicrophone()).
    {
        const track = fakeTrack();
        let nextStream = { getTracks: () => [track], getAudioTracks: () => [track] };
        const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            navigator: {
                mediaDevices: {
                    getUserMedia: async () => nextStream,
                },
            },
            console: { log() {}, warn() {}, error() {} },
        });

        const rtc = new G3RtcWebRtcManager(null);
        const replaced = [];
        const sender = {
            async replaceTrack(t) {
                replaced.push(t);
            },
        };
        let audioSenderReads = 0;
        Object.defineProperty(rtc, "audioSender", {
            configurable: true,
            get() {
                audioSenderReads++;
                // Read 1 is inside stopMicrophone(); read 2 is the single read after getUserMedia.
                return audioSenderReads <= 2 ? sender : undefined;
            },
            set() {},
        });

        await rtc.startMicrophone();
        assert.equal(audioSenderReads, 2);
        assert.deepEqual(replaced, [null, track]);
        assert.equal(rtc.micStream, nextStream);

        // When getAudioTracks() returns no track, startMicrophone() does not read this.audioSender after getUserMedia.
        nextStream = { getTracks: () => [], getAudioTracks: () => [] };
        const rtcNoTrack = new G3RtcWebRtcManager(null);
        let noTrackReads = 0;
        Object.defineProperty(rtcNoTrack, "audioSender", {
            configurable: true,
            get() {
                noTrackReads++;
                return sender;
            },
            set() {},
        });
        await rtcNoTrack.startMicrophone();
        assert.equal(noTrackReads, 1);
    }

    // 4. attachVideoStream() reads this.videoSender once before calling _replaceTrack().
    {
        const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            console: { log() {}, warn() {}, error() {} },
        });
        const rtc = new G3RtcWebRtcManager(null);
        const replaced = [];
        const videoSenderProbe = defineOneShotValue(rtc, "videoSender", {
            async replaceTrack(t) {
                replaced.push(t);
            },
        });
        const vTrack = fakeTrack();
        await rtc.attachVideoStream({ getVideoTracks: () => [vTrack] });
        assert.equal(videoSenderProbe.reads, 1);
        assert.deepEqual(replaced, [vTrack]);
        assert.equal(rtc.videoTrack, vTrack);
    }

    // 5. close() reads this.dataChannel, this.pc, and this.onSendersDropped once each.
    {
        const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            console: { log() {}, warn() {}, error() {} },
        });
        const rtc = new G3RtcWebRtcManager(null);
        let dcClosed = 0;
        let pcClosed = 0;
        let droppedFired = 0;
        const dcProbe = defineOneShotValue(rtc, "dataChannel", {
            close() {
                dcClosed++;
            },
        });
        const pcProbe = defineOneShotValue(rtc, "pc", {
            close() {
                pcClosed++;
            },
        });
        const droppedSet = new Set([
            () => {
                droppedFired++;
            },
        ]);
        const droppedProbe = defineOneShotValue(rtc, "onSendersDropped", droppedSet);

        assert.doesNotThrow(() => rtc.close());
        assert.equal(dcProbe.reads, 1);
        assert.equal(pcProbe.reads, 1);
        assert.equal(droppedProbe.reads, 1);
        assert.equal(dcClosed, 1);
        assert.equal(pcClosed, 1);
        assert.equal(droppedFired, 1);
        assert.equal(droppedSet.size, 0);
    }
});

test("port.onmessage recordChunk, waitForIceGathering setTimeout, applyG3rtcAttributesToSdp map.get, and clear/stop/_attach/_detach single reads are guarded", async () => {
    function defineOneShotValue(target, prop, value) {
        const probe = { reads: 0 };
        Object.defineProperty(target, prop, {
            configurable: true,
            get() {
                probe.reads++;
                return probe.reads === 1 ? value : undefined;
            },
            set() {},
        });
        return probe;
    }

    // 1. LiveAudioInputManager port.onmessage catches throws from recordChunk() (e.g. btoa failure)
    //    without escaping, logs the error, and still allows later chunks to be sent once btoa recovers.
    {
        let createdNode = null;
        let btoaThrows = true;
        const errors = [];
        const sent = [];
        const track = fakeTrack();
        const { LiveAudioInputManager } = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
            AudioContext: class {
                constructor() {
                    this.state = "running";
                    this.audioWorklet = { addModule: async () => {} };
                }
                createMediaStreamSource() {
                    return { connect() {} };
                }
                close() {
                    return Promise.resolve();
                }
            },
            AudioWorkletNode: class {
                constructor() {
                    this.port = { onmessage: null };
                    createdNode = this;
                }
                connect() {}
                disconnect() {}
            },
            navigator: {
                mediaDevices: {
                    getUserMedia: async () => ({
                        getTracks: () => [track],
                        getAudioTracks: () => [track],
                    }),
                },
            },
            btoa: (s) => {
                if (btoaThrows) throw new Error("btoa boom");
                return btoa(s);
            },
            setInterval: () => 1,
            clearInterval() {},
            console: { log() {}, warn() {}, error: (...args) => errors.push(args) },
        });

        const mgr = new LiveAudioInputManager();
        mgr.intervalMs = 20; // maxBufferedSamples = 2 * 20 * 16 = 640
        mgr.onNewAudioRecordingChunk = (chunk) => sent.push(chunk);
        await mgr.connectMicrophone();
        assert.doesNotThrow(() => createdNode.port.onmessage({ data: new Int16Array(700) }));
        assert.equal(sent.length, 0);
        assert.equal(mgr.pcmData.length, 0);
        assert.ok(errors.some((args) => String(args[0]).includes("Error sending buffered microphone audio chunk")));

        btoaThrows = false;
        assert.doesNotThrow(() => createdNode.port.onmessage({ data: new Int16Array(700) }));
        assert.equal(sent.length, 1);
        mgr.disconnectMicrophone();
    }

    // 2. LiveAudioOutputManager.clear() reads this.ready and this.audioContext once each.
    {
        const { LiveAudioOutputManager } = loadScript("live-media-manager.js", ["LiveAudioOutputManager"], {
            console: { log() {}, warn() {}, error() {} },
        });

        // Case A: one-shot this.ready does not throw and still posts "clear".
        const mgr1 = new LiveAudioOutputManager();
        const posted1 = [];
        mgr1.audioContext = { state: "running" };
        const readyPromise1 = Promise.resolve({ port: { postMessage: (msg) => posted1.push(msg) } });
        const readyProbe1 = defineOneShotValue(mgr1, "ready", readyPromise1);
        assert.doesNotThrow(() => mgr1.clear());
        await readyPromise1;
        assert.equal(readyProbe1.reads, 1);
        assert.deepEqual(posted1, ["clear"]);

        // Case B: one-shot this.audioContext preserves the context reference across the microtask
        // so closing it before ready resolves suppresses postMessage("clear").
        const mgr2 = new LiveAudioOutputManager();
        const posted2 = [];
        const ac2 = { state: "running" };
        const acProbe2 = defineOneShotValue(mgr2, "audioContext", ac2);
        const readyPromise2 = Promise.resolve({ port: { postMessage: (msg) => posted2.push(msg) } });
        mgr2.ready = readyPromise2;
        mgr2.clear();
        ac2.state = "closed";
        await readyPromise2;
        assert.equal(acProbe2.reads, 1);
        assert.deepEqual(posted2, []);

        // Case C: when this.ready is null, this.audioContext is not read.
        const mgr3 = new LiveAudioOutputManager();
        const acProbe3 = defineOneShotValue(mgr3, "audioContext", { state: "running" });
        mgr3.clear();
        assert.equal(acProbe3.reads, 0);
    }

    // 3. MicLevelMeter.stop() reads this.context once, and LiveFrameSource._attach()/_detach()
    //    read this.previewVideoElement and this.stream once each.
    {
        const { MicLevelMeter, LiveVideoManager } = loadScript(
            "live-media-manager.js",
            ["MicLevelMeter", "LiveVideoManager"],
            { console: { log() {}, warn() {}, error() {} } }
        );

        // MicLevelMeter.stop()
        const meter = new MicLevelMeter();
        let ctxClosed = 0;
        const fakeCtx = {
            state: "running",
            close() {
                ctxClosed++;
                return Promise.resolve();
            },
        };
        const ctxProbe = defineOneShotValue(meter, "context", fakeCtx);
        meter.stop();
        assert.equal(ctxProbe.reads, 1);
        assert.equal(ctxClosed, 1);

        // LiveFrameSource._attach() one-shot previewVideoElement
        const previewAttach = { srcObject: null };
        const camAttach = new LiveVideoManager(previewAttach, null);
        const previewAttachProbe = defineOneShotValue(camAttach, "previewVideoElement", previewAttach);
        const attachTrack = fakeTrack();
        const attachStream = {
            getTracks: () => [attachTrack],
            getVideoTracks: () => [attachTrack],
        };
        assert.equal(camAttach._attach(attachStream, false), true);
        assert.equal(previewAttachProbe.reads, 1);
        assert.equal(previewAttach.srcObject, attachStream);

        // LiveFrameSource._detach() one-shot stream and previewVideoElement
        const detachTrack = fakeTrack();
        const detachStream = {
            getTracks: () => [detachTrack],
            getVideoTracks: () => [detachTrack],
        };
        const previewDetach = { srcObject: detachStream };
        const camDetach = new LiveVideoManager(previewDetach, null);
        const streamProbe = defineOneShotValue(camDetach, "stream", detachStream);
        const previewDetachProbe = defineOneShotValue(camDetach, "previewVideoElement", previewDetach);
        camDetach._detach();
        assert.equal(streamProbe.reads, 1);
        assert.equal(previewDetachProbe.reads, 1);
        assert.equal(previewDetach.srcObject, null);
        assert.equal(detachTrack.readyState, "ended");
    }

    // 4. G3RtcWebRtcManager.waitForIceGathering() resolves and removes its listener if setTimeout throws,
    //    and applyG3rtcAttributesToSdp() tolerates throwing map.get() calls and unstringifiable group IDs.
    {
        const warnings = [];
        const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            setTimeout: () => {
                throw new Error("setTimeout boom");
            },
            clearTimeout() {},
            console: { log() {}, warn: (...args) => warnings.push(args), error() {} },
        });

        const rtc = new G3RtcWebRtcManager(null);
        const added = [];
        const removed = [];
        rtc.pc = {
            iceGatheringState: "gathering",
            addEventListener(type, fn) {
                added.push({ type, fn });
            },
            removeEventListener(type, fn) {
                removed.push({ type, fn });
            },
        };
        await assert.doesNotReject(() => rtc.waitForIceGathering(100));
        assert.equal(added.length, 1);
        assert.equal(removed.length, 1);
        assert.equal(removed[0].fn, added[0].fn);
        assert.equal(rtc.onSendersDropped.size, 0);
        assert.ok(warnings.some((args) => String(args[0]).includes("Error scheduling ICE gathering timeout")));

        // applyG3rtcAttributesToSdp(): throwing map.get() on one mid skips only that mid;
        // Symbol / throwing toString groupId is also ignored without throwing.
        const badMap = {
            get(mid) {
                if (mid === "0") throw new Error("map.get() call boom");
                if (mid === "1") return Symbol("bad-group");
                if (mid === "2") return "g2";
                return null;
            },
        };
        const sdp = "v=0\r\na=mid:0\r\na=mid:1\r\na=mid:2\r\n";
        assert.equal(
            G3RtcWebRtcManager.applyG3rtcAttributesToSdp(sdp, badMap),
            "v=0\r\na=mid:0\r\na=mid:1\r\na=mid:2\r\na=g3rtc-attrs group-id:g2\r\n"
        );
    }
});

test("backOff/processorFailed, connectMicrophone, and initMediaSource use single property reads", async () => {
    function defineOneShotValue(target, prop, value) {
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

    // 1. LiveAudioOutputManager.backOff() and processorFailed() read retryDelayMs / crashDelayMs at most once
    //    and compute retryAt from the local delay value rather than re-reading the property.
    {
        const fake = { now: 10000 };
        const { LiveAudioOutputManager } = loadScript("live-media-manager.js", ["LiveAudioOutputManager"], {
            performance: { now: () => fake.now },
            console: { log() {}, warn() {}, error() {} },
        });

        // 1a. backOff()
        const outBackoff = new LiveAudioOutputManager();
        const retryProbe = defineOneShotValue(outBackoff, "retryDelayMs", 2000);
        const failedPromise = Promise.reject(new Error("init failed"));
        failedPromise.catch(() => {});
        outBackoff.backOff(failedPromise);
        assert.equal(retryProbe.reads, 1);
        assert.deepEqual(retryProbe.writes, [4000]);
        assert.equal(outBackoff.retryAt, 14000);

        // 1b. processorFailed() without reset (elapsed < PLAYER_CRASH_RESET_MS)
        const outCrash = new LiveAudioOutputManager();
        const workletNode = {};
        outCrash.workletNode = workletNode;
        outCrash.startedAt = 9000;
        const crashProbe = defineOneShotValue(outCrash, "crashDelayMs", 2000);
        outCrash.processorFailed(workletNode, { type: "processorerror" });
        assert.equal(crashProbe.reads, 1);
        assert.deepEqual(crashProbe.writes, [4000]);
        assert.equal(outCrash.retryAt, 14000);

        // 1c. processorFailed() with reset (elapsed >= PLAYER_CRASH_RESET_MS)
        const outReset = new LiveAudioOutputManager();
        const resetNode = {};
        outReset.workletNode = resetNode;
        outReset.startedAt = 0;
        fake.now = 60000;
        const resetProbe = defineOneShotValue(outReset, "crashDelayMs", 8000);
        outReset.processorFailed(resetNode, { type: "processorerror" });
        assert.equal(resetProbe.reads, 0);
        assert.deepEqual(resetProbe.writes, [1000]);
        assert.equal(outReset.retryAt, 61000);
    }

    // 2. LiveAudioInputManager.connectMicrophone() reuses local audioContext/stream/processor constants
    //    and port.onmessage reads this.pcmData once per message.
    {
        const createdContexts = [];
        const createdProcessors = [];
        const sourceConnectArgs = [];
        const createSourceArgs = [];
        const workletCtorContexts = [];
        const track = fakeTrack();
        const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
        const { LiveAudioInputManager } = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
            AudioContext: class {
                constructor() {
                    this.state = "running";
                    this.audioWorklet = { addModule: async () => {} };
                    createdContexts.push(this);
                }
                createMediaStreamSource(s) {
                    createSourceArgs.push(s);
                    return { connect: (node) => sourceConnectArgs.push(node) };
                }
                close() {
                    this.state = "closed";
                    return Promise.resolve();
                }
            },
            AudioWorkletNode: class {
                constructor(ctx) {
                    workletCtorContexts.push(ctx);
                    this.port = { onmessage: null };
                    this.onprocessorerror = null;
                    createdProcessors.push(this);
                }
                disconnect() {}
            },
            navigator: {
                mediaDevices: {
                    getUserMedia: async () => stream,
                },
            },
            btoa,
            setInterval: () => 1,
            clearInterval() {},
            console: { log() {}, warn() {}, error() {} },
        });

        // 2a. Non-storing accessors on audioContext, stream, and processor during connectMicrophone().
        const mgr = new LiveAudioInputManager();
        mgr.intervalMs = 20; // maxBufferedSamples = 640
        let ctxReadsAfterSet = 0;
        let streamReadsAfterSet = 0;
        let procReadsAfterSet = 0;
        let ctxSet = false;
        let streamSet = false;
        let procSet = false;
        let storedProc = null;
        Object.defineProperty(mgr, "audioContext", {
            configurable: true,
            get() {
                if (ctxSet) ctxReadsAfterSet++;
                return null;
            },
            set(v) {
                if (v) ctxSet = true;
            },
        });
        Object.defineProperty(mgr, "stream", {
            configurable: true,
            get() {
                if (streamSet) streamReadsAfterSet++;
                return null;
            },
            set(v) {
                if (v) streamSet = true;
            },
        });
        Object.defineProperty(mgr, "processor", {
            configurable: true,
            get() {
                if (procSet) procReadsAfterSet++;
                return storedProc;
            },
            set(v) {
                if (v) procSet = true;
                storedProc = null; // non-storing during setup
            },
        });

        await assert.doesNotReject(() => mgr.connectMicrophone());
        assert.equal(ctxReadsAfterSet, 0);
        assert.equal(streamReadsAfterSet, 0);
        assert.equal(procReadsAfterSet, 0);
        assert.equal(createSourceArgs[0], stream);
        assert.equal(workletCtorContexts[0], createdContexts[0]);
        assert.equal(sourceConnectArgs[0], createdProcessors[0]);
        assert.equal(typeof createdProcessors[0].port.onmessage, "function");

        // 2b. port.onmessage with one-shot this.pcmData array reads it once and buffers all samples,
        //     and triggers recordChunk() once the buffered count reaches maxBufferedSamples.
        storedProc = createdProcessors[0];
        let recordCalls = 0;
        let readsAtRecord = null;
        const arr = [];
        const pcmProbe = defineOneShotValue(mgr, "pcmData", arr);
        mgr.recordChunk = () => {
            recordCalls++;
            readsAtRecord = pcmProbe.reads;
        };
        createdProcessors[0].port.onmessage({ data: new Int16Array([10, 20, 30]) });
        assert.equal(pcmProbe.reads, 1);
        assert.deepEqual(arr, [10, 20, 30]);
        assert.equal(recordCalls, 0);

        // Trigger threshold flush on a second one-shot array.
        const arr2 = new Array(638).fill(1);
        const pcmProbe2 = defineOneShotValue(mgr, "pcmData", arr2);
        mgr.recordChunk = () => {
            recordCalls++;
            readsAtRecord = pcmProbe2.reads;
        };
        createdProcessors[0].port.onmessage({ data: new Int16Array([2, 3, 4]) });
        assert.equal(pcmProbe2.reads, 1);
        assert.equal(arr2.length, 641);
        assert.equal(recordCalls, 1);
        assert.equal(readsAtRecord, 1);

        // Non-array one-shot this.pcmData initializes a fresh array once and appends all samples without re-reading.
        const nullProbe = defineOneShotValue(mgr, "pcmData", null);
        createdProcessors[0].port.onmessage({ data: new Int16Array([7, 8]) });
        assert.equal(nullProbe.reads, 1);
        assert.equal(nullProbe.writes.length, 1);
        assert.deepEqual(Array.from(nullProbe.writes[0]), [7, 8]);
        mgr.disconnectMicrophone();
    }

    // 3. LiveVideoOutputManager.initMediaSource() reads this.codec once on both unsupported and supported paths.
    {
        const addedCodecs = [];
        const listenersBySource = new Map();
        const videoEl = {
            style: {},
            src: "",
            addEventListener() {},
            play: () => Promise.resolve(),
        };
        let supported = false;
        class FakeMediaSource {
            constructor() {
                this.listeners = new Map();
                listenersBySource.set(this, this.listeners);
            }
            static isTypeSupported(codec) {
                return supported && typeof codec === "string";
            }
            addEventListener(type, fn) {
                this.listeners.set(type, fn);
            }
            addSourceBuffer(codec) {
                addedCodecs.push(codec);
                return { addEventListener() {}, updating: false, buffered: { length: 0 } };
            }
        }
        const { LiveVideoOutputManager } = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
            MediaSource: FakeMediaSource,
            URL: {
                createObjectURL: () => "blob:test-video",
                revokeObjectURL() {},
            },
            document: {
                getElementById: (id) => (id === "video_player" ? videoEl : null),
            },
            console: { log() {}, warn() {}, error() {} },
        });

        // 3a. Unsupported codec path
        const unsupportedMgr = new LiveVideoOutputManager();
        const defaultCodec = unsupportedMgr.codec;
        const unsupportedProbe = defineOneShotValue(unsupportedMgr, "codec", defaultCodec);
        unsupportedMgr.initMediaSource();
        assert.equal(unsupportedProbe.reads, 1);
        assert.equal(unsupportedMgr.unplayableDetail, `Media Source Extensions can't play ${defaultCodec}`);

        // 3b. Supported codec + sourceopen path
        supported = true;
        const supportedMgr = new LiveVideoOutputManager();
        const supportedProbe = defineOneShotValue(supportedMgr, "codec", defaultCodec);
        supportedMgr.initMediaSource();
        assert.equal(supportedProbe.reads, 1);
        const onSourceOpen = listenersBySource.get(supportedMgr.mediaSource).get("sourceopen");
        onSourceOpen();
        assert.equal(supportedProbe.reads, 1);
        assert.deepEqual(addedCodecs, [defaultCodec]);
        assert.equal(supportedMgr.initialized, true);
    }
});

test("LiveVideoOutputManager playVideoChunk, processQueue, and appendNextChunk use single property reads", () => {
    function defineOneShotValue(target, prop, value) {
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

    const errors = [];
    const { LiveVideoOutputManager, VIDEO_STOPPED_MESSAGE, VIDEO_UNSUPPORTED_MESSAGE } = loadScript(
        "live-media-manager.js",
        ["LiveVideoOutputManager", "VIDEO_STOPPED_MESSAGE", "VIDEO_UNSUPPORTED_MESSAGE"],
        {
            atob,
            document: { getElementById: () => null },
            console: {
                log() {},
                warn() {},
                error: (...args) => errors.push(args.join(" ")),
            },
        }
    );

    // 1. playVideoChunk() reads this.unplayableDetail once.
    {
        errors.length = 0;
        const mgr = new LiveVideoOutputManager();
        const notifications = [];
        mgr.onPlaybackError = (msg) => notifications.push(msg);
        const detailProbe = defineOneShotValue(mgr, "unplayableDetail", "codec unsupported detail");
        mgr.playVideoChunk(Buffer.from("abcd").toString("base64"), "video/mp4");
        assert.equal(detailProbe.reads, 1);
        assert.deepEqual(errors, ["codec unsupported detail"]);
        assert.deepEqual(notifications, [VIDEO_UNSUPPORTED_MESSAGE]);
        assert.equal(mgr.playbackFailed, true);
    }

    // 2. playVideoChunk() reads this.initialized once on queue overflow (initialized = true).
    {
        errors.length = 0;
        const mgr = new LiveVideoOutputManager();
        const notifications = [];
        mgr.onPlaybackError = (msg) => notifications.push(msg);
        mgr.maxQueuedBytes = 10;
        mgr.queuedBytes = 8;
        const initProbe = defineOneShotValue(mgr, "initialized", true);
        mgr.playVideoChunk(Buffer.from("abcd").toString("base64"), "video/mp4");
        assert.equal(initProbe.reads, 1);
        assert.deepEqual(errors, ["Video buffer queue exceeded 10 bytes"]);
        assert.deepEqual(notifications, [VIDEO_STOPPED_MESSAGE]);
        assert.equal(mgr.playbackFailed, true);
    }

    // 3. playVideoChunk() reads this.queuedBytes once on normal queueing (no NaN write).
    {
        const mgr = new LiveVideoOutputManager();
        mgr.maxQueuedBytes = 100;
        const queuedProbe = defineOneShotValue(mgr, "queuedBytes", 10);
        mgr.playVideoChunk(Buffer.from("abcd").toString("base64"), "video/mp4");
        assert.equal(queuedProbe.reads, 1);
        assert.deepEqual(queuedProbe.writes, [14]);
        assert.equal(mgr.chunkQueue.length, 1);
        assert.equal(mgr.chunkQueue[0].byteLength, 4);
    }

    // 4. appendNextChunk() reads this.chunkQueue and this.queuedBytes once on QuotaExceededError (trim succeeds).
    {
        const mgr = new LiveVideoOutputManager();
        const chunk = new Uint8Array([1, 2, 3, 4]).buffer;
        const queue = [chunk];
        const queueProbe = defineOneShotValue(mgr, "chunkQueue", queue);
        const queuedProbe = defineOneShotValue(mgr, "queuedBytes", 10);
        let trimCalls = 0;
        mgr.trimBuffer = () => {
            trimCalls++;
            return true;
        };
        const quotaErr = Object.assign(new Error("quota"), { name: "QuotaExceededError" });
        mgr.appendNextChunk({
            appendBuffer() {
                throw quotaErr;
            },
        });
        assert.equal(queueProbe.reads, 1);
        assert.equal(queuedProbe.reads, 1);
        assert.equal(trimCalls, 1);
        assert.equal(queue.length, 1);
        assert.equal(queue[0], chunk);
        assert.deepEqual(queuedProbe.writes, [6, 10]);
    }

    // 5. appendNextChunk() reads this.chunkQueue and this.queuedBytes once on QuotaExceededError (drop path).
    {
        errors.length = 0;
        const mgr = new LiveVideoOutputManager();
        const chunk = new Uint8Array([1, 2, 3, 4]).buffer;
        const queue = [chunk];
        const queueProbe = defineOneShotValue(mgr, "chunkQueue", queue);
        const queuedProbe = defineOneShotValue(mgr, "queuedBytes", 10);
        mgr.trimBuffer = () => false;
        mgr.dropStaleBuffer = () => false;
        const quotaErr = Object.assign(new Error("quota"), { name: "QuotaExceededError" });
        mgr.appendNextChunk({
            appendBuffer() {
                throw quotaErr;
            },
        });
        assert.equal(queueProbe.reads, 1);
        assert.equal(queuedProbe.reads, 1);
        assert.equal(queue.length, 0);
        assert.deepEqual(queuedProbe.writes, [6, 10, 6]);
        assert.ok(errors.some((line) => line.includes("dropping chunk")));
    }

    // 6. processQueue() -> appendNextChunk() reads this.chunkQueue once across both methods.
    {
        errors.length = 0;
        const mgr = new LiveVideoOutputManager();
        mgr.initialized = true;
        mgr.mediaSource = { readyState: "open" };
        const appended = [];
        mgr.sourceBuffer = {
            updating: false,
            buffered: { length: 0 },
            appendBuffer(buf) {
                appended.push(buf);
            },
        };
        const chunk = new Uint8Array([9, 8, 7, 6]).buffer;
        const queue = [chunk];
        const queueProbe = defineOneShotValue(mgr, "chunkQueue", queue);
        const queuedProbe = defineOneShotValue(mgr, "queuedBytes", 4);
        mgr.processQueue();
        assert.equal(queueProbe.reads, 1);
        assert.equal(queuedProbe.reads, 1);
        assert.equal(appended.length, 1);
        assert.equal(appended[0], chunk);
        assert.equal(queue.length, 0);
        assert.deepEqual(queuedProbe.writes, [0]);
        assert.equal(mgr.playbackFailed, false);
    }
});

test("MicLevelMeter.start, LiveFrameSource constructor, and startSendingFrames use single property reads", () => {
    // 1. MicLevelMeter.start() uses local context instead of re-reading this.context after assignment.
    {
        const created = [];
        let rafCalls = 0;
        class FakeAudioContext {
            constructor() {
                this.state = "suspended";
                this.resumed = 0;
                this.closed = 0;
                this.analyserCalls = 0;
                created.push(this);
            }
            resume() {
                this.resumed++;
                this.state = "running";
                return Promise.resolve();
            }
            createAnalyser() {
                this.analyserCalls++;
                return { fftSize: 512, getFloatTimeDomainData() {} };
            }
            createMediaStreamSource() {
                return { connect() {} };
            }
            close() {
                this.closed++;
                this.state = "closed";
                return Promise.resolve();
            }
        }
        const { MicLevelMeter } = loadScript("live-media-manager.js", ["MicLevelMeter"], {
            window: { AudioContext: FakeAudioContext },
            requestAnimationFrame: () => {
                rafCalls++;
                return rafCalls;
            },
            cancelAnimationFrame: () => {},
        });

        const meter = new MicLevelMeter(() => {});
        let ctxReads = 0;
        const ctxWrites = [];
        Object.defineProperty(meter, "context", {
            configurable: true,
            get() {
                ctxReads++;
                return undefined;
            },
            set(next) {
                ctxWrites.push(next);
            },
        });

        assert.doesNotThrow(() => meter.start({}));
        assert.equal(created.length, 1);
        assert.equal(created[0].resumed, 1);
        assert.equal(created[0].analyserCalls, 0);
        assert.equal(created[0].closed, 1);
        assert.equal(rafCalls, 0);
        assert.equal(ctxReads, 2); // 1 in initial stop(), 1 in post-resume staleness check
        assert.deepEqual(ctxWrites, [created[0]]);
    }

    // 2. MicLevelMeter.start() runTick() reuses local context in post-onLevel closed check.
    {
        let activeContext = null;
        let rafCalls = 0;
        class FakeAudioContext {
            constructor() {
                this.state = "running";
                this.closed = 0;
                activeContext = this;
            }
            createAnalyser() {
                return {
                    fftSize: 512,
                    getFloatTimeDomainData(arr) {
                        arr.fill(0.25);
                    },
                };
            }
            createMediaStreamSource() {
                return { connect() {} };
            }
            close() {
                this.closed++;
                this.state = "closed";
                return Promise.resolve();
            }
        }
        const { MicLevelMeter } = loadScript("live-media-manager.js", ["MicLevelMeter"], {
            window: { AudioContext: FakeAudioContext },
            requestAnimationFrame: () => {
                rafCalls++;
                return rafCalls;
            },
            cancelAnimationFrame: () => {},
        });

        const levels = [];
        let ctxReads = 0;
        let storedContext = null;
        let expireAfterCheck = false;
        const meter = new MicLevelMeter((level) => {
            levels.push(level);
            if (level > 0 && activeContext) {
                activeContext.state = "closed";
                expireAfterCheck = true;
            }
        });
        let readsAfterExpire = 0;
        Object.defineProperty(meter, "context", {
            configurable: true,
            get() {
                ctxReads++;
                if (expireAfterCheck) {
                    readsAfterExpire++;
                    // Read 1 after expire is `if (this.context === context)`;
                    // any redundant read before stop() gets undefined.
                    return readsAfterExpire === 1 ? storedContext : undefined;
                }
                return storedContext;
            },
            set(next) {
                storedContext = next;
            },
        });

        meter.start({});
        assert.equal(rafCalls, 0);
        assert.equal(levels.at(-1), 0);
        // Reads: initial stop() (1), post-resume check (2), runTick entry (3),
        // post-onLevel check (4), stop() triggered by closed state (5).
        assert.equal(ctxReads, 5);
        assert.equal(readsAfterExpire, 2);
    }

    // 3. LiveFrameSource constructor caches previewCanvasElement instead of re-reading this.previewCanvasElement.
    {
        const { LiveVideoManager } = loadScript("live-media-manager.js", ["LiveVideoManager"], {});
        const LiveFrameSourceProto = Object.getPrototypeOf(LiveVideoManager.prototype);
        let canvasReads = 0;
        const canvasWrites = [];
        Object.defineProperty(LiveFrameSourceProto, "previewCanvasElement", {
            configurable: true,
            get() {
                canvasReads++;
                return canvasReads === 1 ? canvasWrites.at(-1) : undefined;
            },
            set(next) {
                canvasWrites.push(next);
            },
        });

        const fakeCtx = { drawImage() {} };
        const fakeCanvas = {
            getContext(kind) {
                return kind === "2d" ? fakeCtx : null;
            },
        };
        const mgr = new LiveVideoManager(null, fakeCanvas);
        assert.equal(canvasReads, 0);
        assert.deepEqual(canvasWrites, [fakeCanvas]);
        assert.equal(mgr.ctx, fakeCtx);
    }

    // 4. LiveFrameSource.startSendingFrames() reads this.interval once.
    {
        let intervalCount = 0;
        const { LiveVideoManager } = loadScript("live-media-manager.js", ["LiveVideoManager"], {
            setInterval: () => {
                intervalCount++;
                return intervalCount;
            },
            clearInterval: () => {},
        });

        const mgr = new LiveVideoManager(null, null);
        mgr.stream = {};
        let intervalReads = 0;
        const intervalWrites = [];
        Object.defineProperty(mgr, "interval", {
            configurable: true,
            get() {
                intervalReads++;
                // Timer ID 0 on first read, undefined on second read.
                return intervalReads === 1 ? 0 : undefined;
            },
            set(next) {
                intervalWrites.push(next);
            },
        });

        mgr.startSendingFrames();
        assert.equal(intervalReads, 1);
        assert.equal(intervalCount, 0);
        assert.deepEqual(intervalWrites, []);

        // When stream is absent, startSendingFrames() short-circuits without reading this.interval.
        mgr.stream = null;
        mgr.startSendingFrames();
        assert.equal(intervalReads, 1);
        assert.equal(intervalCount, 0);
    }
});

test("G3RtcWebRtcManager waitForIceGathering and _replaceTrack use single guarded reads for this.onSendersDropped", async () => {
    // 1. waitForIceGathering() reads this.onSendersDropped once, deletes from the cached set,
    //    and removes its icegatheringstatechange listener when gathering completes.
    {
        const warnings = [];
        const listeners = new Set();
        const timers = new Map();
        const clearedTimers = [];
        let nextTimerId = 1;
        const pc = {
            iceGatheringState: "gathering",
            addEventListener(type, fn) {
                if (type === "icegatheringstatechange") listeners.add(fn);
            },
            removeEventListener(type, fn) {
                if (type === "icegatheringstatechange") listeners.delete(fn);
            },
        };
        const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            setTimeout: (fn) => {
                const id = nextTimerId++;
                timers.set(id, fn);
                return id;
            },
            clearTimeout: (id) => {
                clearedTimers.push(id);
                timers.delete(id);
            },
            console: { warn: (...args) => warnings.push(args.join(" ")), error() {}, log() {} },
        });

        const rtc = new G3RtcWebRtcManager(null);
        rtc.pc = pc;
        const droppedSet = new Set();
        let reads = 0;
        Object.defineProperty(rtc, "onSendersDropped", {
            configurable: true,
            get() {
                reads++;
                return reads === 1 ? droppedSet : undefined;
            },
        });

        let settled = false;
        const waiting = rtc.waitForIceGathering(500).then(() => {
            settled = true;
        });
        assert.equal(reads, 1);
        assert.equal(droppedSet.size, 1);
        assert.equal(listeners.size, 1);

        pc.iceGatheringState = "complete";
        for (const fn of Array.from(listeners)) fn();
        await waiting;

        assert.equal(settled, true);
        assert.equal(reads, 1);
        assert.equal(droppedSet.size, 0);
        assert.equal(listeners.size, 0);
        assert.equal(clearedTimers.length, 1);
        assert.equal(warnings.length, 0);
    }

    // 2. waitForIceGathering() tolerates throwing delete(), missing/throwing this.onSendersDropped,
    //    and an add() that synchronously settles via finish().
    {
        const warnings = [];
        const listeners = new Set();
        const timers = new Map();
        let nextTimerId = 1;
        const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            setTimeout: (fn) => {
                const id = nextTimerId++;
                timers.set(id, fn);
                return id;
            },
            clearTimeout: (id) => timers.delete(id),
            console: { warn: (...args) => warnings.push(args.join(" ")), error() {}, log() {} },
        });

        // 2a. delete() throwing inside finish() still removes the event listener and resolves.
        {
            const pc = {
                iceGatheringState: "gathering",
                addEventListener(type, fn) {
                    if (type === "icegatheringstatechange") listeners.add(fn);
                },
                removeEventListener(type, fn) {
                    if (type === "icegatheringstatechange") listeners.delete(fn);
                },
            };
            const rtc = new G3RtcWebRtcManager(null);
            rtc.pc = pc;
            let added = 0;
            rtc.onSendersDropped = {
                add() {
                    added++;
                },
                delete() {
                    throw new Error("delete boom");
                },
            };
            const waiting = rtc.waitForIceGathering(500);
            assert.equal(added, 1);
            assert.equal(listeners.size, 1);
            pc.iceGatheringState = "complete";
            for (const fn of Array.from(listeners)) fn();
            await waiting;
            assert.equal(listeners.size, 0);
            assert.equal(timers.size, 0);
            assert.ok(warnings.some((w) => w.includes("Error removing sender-dropped listener:")));
        }

        // 2b. Throwing this.onSendersDropped getter does not reject waitForIceGathering() and still resolves on complete.
        {
            warnings.length = 0;
            const pc = {
                iceGatheringState: "gathering",
                addEventListener(type, fn) {
                    if (type === "icegatheringstatechange") listeners.add(fn);
                },
                removeEventListener(type, fn) {
                    if (type === "icegatheringstatechange") listeners.delete(fn);
                },
            };
            const rtc = new G3RtcWebRtcManager(null);
            rtc.pc = pc;
            Object.defineProperty(rtc, "onSendersDropped", {
                configurable: true,
                get() {
                    throw new Error("getter boom");
                },
            });
            const waiting = rtc.waitForIceGathering(500);
            assert.equal(listeners.size, 1);
            pc.iceGatheringState = "complete";
            for (const fn of Array.from(listeners)) fn();
            await waiting;
            assert.equal(listeners.size, 0);
            assert.equal(timers.size, 0);
            assert.ok(warnings.some((w) => w.includes("Error registering sender-dropped listener:")));
        }

        // 2c. Re-entrant add() that synchronously invokes finish() still removes the entry from onSendersDropped.
        {
            const pc = {
                iceGatheringState: "gathering",
                addEventListener(type, fn) {
                    if (type === "icegatheringstatechange") listeners.add(fn);
                },
                removeEventListener(type, fn) {
                    if (type === "icegatheringstatechange") listeners.delete(fn);
                },
            };
            const rtc = new G3RtcWebRtcManager(null);
            rtc.pc = pc;
            const backing = new Set();
            rtc.onSendersDropped = {
                add(fn) {
                    backing.add(fn);
                    fn();
                },
                delete(fn) {
                    return backing.delete(fn);
                },
            };
            await rtc.waitForIceGathering(500);
            assert.equal(backing.size, 0);
            assert.equal(listeners.size, 0);
            assert.equal(timers.size, 0);
        }
    }

    // 3. _replaceTrack() reads this.onSendersDropped once and deletes from the cached set on both resolve and reject.
    {
        const warnings = [];
        const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            console: { warn: (...args) => warnings.push(args.join(" ")), error() {}, log() {} },
        });

        // 3a. Successful replaceTrack with one-shot this.onSendersDropped getter.
        {
            const rtc = new G3RtcWebRtcManager(null);
            const droppedSet = new Set();
            let reads = 0;
            Object.defineProperty(rtc, "onSendersDropped", {
                configurable: true,
                get() {
                    reads++;
                    return reads === 1 ? droppedSet : undefined;
                },
            });
            const sender = {
                replaceTrack: async () => {
                    assert.equal(droppedSet.size, 1);
                },
            };
            await rtc._replaceTrack(sender, null);
            assert.equal(reads, 1);
            assert.equal(droppedSet.size, 0);
            assert.equal(warnings.length, 0);
        }

        // 3b. Rejecting replaceTrack preserves the sender error even if delete() throws,
        //     and a throwing this.onSendersDropped getter still awaits replaceTrack().
        {
            const rtc = new G3RtcWebRtcManager(null);
            rtc.onSendersDropped = {
                add() {},
                delete() {
                    throw new Error("delete boom");
                },
            };
            const sender = {
                replaceTrack: async () => {
                    throw new Error("replaceTrack boom");
                },
            };
            await assert.rejects(() => rtc._replaceTrack(sender, null), { message: "replaceTrack boom" });
            assert.ok(warnings.some((w) => w.includes("Error removing sender-dropped listener:")));

            warnings.length = 0;
            const rtcThrow = new G3RtcWebRtcManager(null);
            Object.defineProperty(rtcThrow, "onSendersDropped", {
                configurable: true,
                get() {
                    throw new Error("getter boom");
                },
            });
            let replaced = false;
            await rtcThrow._replaceTrack(
                {
                    replaceTrack: async () => {
                        replaced = true;
                    },
                },
                null
            );
            assert.equal(replaced, true);
            assert.ok(warnings.some((w) => w.includes("Error registering sender-dropped listener:")));
        }
    }
});

test("LiveAudioInputManager and LiveVideoOutputManager guard revoked, throwing-length, and frozen Proxy arrays", async () => {
    // 1. LiveAudioInputManager port.onmessage resets revoked/throwing-length Proxies and preserves frozen arrays.
    {
        let workletNode = null;
        const errors = [];
        const warnings = [];
        const { LiveAudioInputManager } = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
            AudioContext: class {
                constructor() {
                    this.state = "running";
                    this.audioWorklet = { addModule: async () => {} };
                }
                createMediaStreamSource() {
                    return { connect() {} };
                }
                close() {
                    return Promise.resolve();
                }
            },
            AudioWorkletNode: class {
                constructor() {
                    this.port = { onmessage: null };
                    workletNode = this;
                }
                connect() {}
                disconnect() {}
            },
            navigator: {
                mediaDevices: {
                    getUserMedia: async () => ({
                        getTracks: () => [],
                        getAudioTracks: () => [{ readyState: "live", addEventListener() {}, stop() {} }],
                    }),
                },
            },
            setInterval: () => 1,
            clearInterval() {},
            console: {
                log() {},
                warn: (...args) => warnings.push(args.join(" ")),
                error: (...args) => errors.push(args.join(" ")),
            },
        });

        const mgr = new LiveAudioInputManager();
        await mgr.connectMicrophone();

        // 1a. Revoked Proxy pcmData is normalized to [] and captures incoming samples.
        const rev = Proxy.revocable([], {});
        rev.revoke();
        mgr.pcmData = rev.proxy;
        workletNode.port.onmessage({ data: new Int16Array([100, 200]) });
        assert.deepEqual(JSON.parse(JSON.stringify(mgr.pcmData)), [100, 200]);

        // 1b. Throwing-length and NaN-length Proxies reset cleanly and capture incoming samples.
        mgr.pcmData = new Proxy([], {
            get(target, prop, recv) {
                if (prop === "length") throw new Error("len boom");
                return Reflect.get(target, prop, recv);
            },
        });
        workletNode.port.onmessage({ data: new Int16Array([300, 400]) });
        assert.deepEqual(JSON.parse(JSON.stringify(mgr.pcmData)), [300, 400]);

        mgr.pcmData = new Proxy([], {
            get(target, prop, recv) {
                if (prop === "length") return NaN;
                return Reflect.get(target, prop, recv);
            },
        });
        workletNode.port.onmessage({ data: new Int16Array([500]) });
        assert.deepEqual(JSON.parse(JSON.stringify(mgr.pcmData)), [500]);

        // 1c. Frozen array preserves prior samples when push() throws.
        mgr.pcmData = Object.freeze([10, 20]);
        workletNode.port.onmessage({ data: new Int16Array([30, 40]) });
        assert.deepEqual(JSON.parse(JSON.stringify(mgr.pcmData)), [10, 20, 30, 40]);

        // 1d. Post-push throwing length read resets pcmData without uncaught throw.
        let postPushLenReads = 0;
        mgr.pcmData = new Proxy([], {
            get(target, prop, recv) {
                if (prop === "length") {
                    postPushLenReads++;
                    // Read 1: initial readArrayLength check; Read 2: inside push; Read 3: post-loop readArrayLength.
                    if (postPushLenReads >= 3) throw new Error("post-push len boom");
                }
                return Reflect.get(target, prop, recv);
            },
        });
        workletNode.port.onmessage({ data: new Int16Array([600]) });
        assert.deepEqual(JSON.parse(JSON.stringify(mgr.pcmData)), []);
        assert.equal(warnings.length, 0);
        assert.equal(errors.length, 0);

        mgr.disconnectMicrophone();
    }

    // 2. LiveAudioInputManager.recordChunk() guards revoked/throwing/one-shot/huge Proxies and bad slots.
    {
        const errors = [];
        const emitted = [];
        const { LiveAudioInputManager } = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
            btoa,
            console: {
                log() {},
                warn() {},
                error: (...args) => errors.push(args.join(" ")),
            },
        });
        const mgr = new LiveAudioInputManager();
        mgr.onNewAudioRecordingChunk = (b64) => emitted.push(b64);

        // 2a. Revoked Proxy resets pcmData without throwing.
        const rev = Proxy.revocable([], {});
        rev.revoke();
        mgr.pcmData = rev.proxy;
        mgr.recordChunk();
        assert.deepEqual(JSON.parse(JSON.stringify(mgr.pcmData)), []);
        assert.equal(emitted.length, 0);

        // 2b. Throwing, NaN, and negative length Proxies reset pcmData without throwing.
        for (const makeBad of [
            () =>
                new Proxy([], {
                    get(t, p, r) {
                        if (p === "length") throw new Error("len boom");
                        return Reflect.get(t, p, r);
                    },
                }),
            () =>
                new Proxy([], {
                    get(t, p, r) {
                        if (p === "length") return NaN;
                        return Reflect.get(t, p, r);
                    },
                }),
            () =>
                new Proxy([], {
                    get(t, p, r) {
                        if (p === "length") return -5;
                        return Reflect.get(t, p, r);
                    },
                }),
        ]) {
            mgr.pcmData = makeBad();
            mgr.recordChunk();
            assert.deepEqual(JSON.parse(JSON.stringify(mgr.pcmData)), []);
        }
        assert.equal(emitted.length, 0);

        // 2c. One-shot length Proxy reads .length once and encodes both Int16 samples.
        let lenReads = 0;
        mgr.pcmData = new Proxy([100, -200], {
            get(target, prop, recv) {
                if (prop === "length") {
                    lenReads++;
                    return lenReads === 1 ? 2 : 0;
                }
                return Reflect.get(target, prop, recv);
            },
        });
        mgr.recordChunk();
        assert.equal(lenReads, 1);
        assert.equal(emitted.length, 1);
        const decoded1 = Buffer.from(emitted[0], "base64");
        assert.equal(decoded1.byteLength, 4);
        assert.equal(decoded1.readInt16LE(0), 100);
        assert.equal(decoded1.readInt16LE(2), -200);

        // 2d. Throwing slot getter leaves silence (0) at that slot and encodes neighbors.
        mgr.pcmData = new Proxy([123, 0, 456], {
            get(target, prop, recv) {
                if (prop === "1") throw new Error("slot boom");
                return Reflect.get(target, prop, recv);
            },
        });
        mgr.recordChunk();
        assert.equal(emitted.length, 2);
        const decoded2 = Buffer.from(emitted[1], "base64");
        assert.equal(decoded2.byteLength, 6);
        assert.equal(decoded2.readInt16LE(0), 123);
        assert.equal(decoded2.readInt16LE(2), 0);
        assert.equal(decoded2.readInt16LE(4), 456);

        // 2e. Huge length Proxy catches ArrayBuffer RangeError without throwing.
        mgr.pcmData = new Proxy([], {
            get(target, prop, recv) {
                if (prop === "length") return Number.MAX_SAFE_INTEGER;
                return Reflect.get(target, prop, recv);
            },
        });
        mgr.recordChunk();
        assert.deepEqual(JSON.parse(JSON.stringify(mgr.pcmData)), []);
        assert.equal(emitted.length, 2);
        assert.ok(errors.some((e) => e.includes("Error allocating microphone audio buffer:")));
    }

    // 3. LiveVideoOutputManager.recordChunk(), _finishRecording(), and getRecordings() guard Proxy and frozen arrays.
    {
        class FakeBlob {
            constructor(parts, opts) {
                this.parts = Array.from(parts);
                this.type = opts?.type;
            }
        }
        const errors = [];
        const { LiveVideoOutputManager } = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
            Blob: FakeBlob,
            console: {
                log() {},
                warn() {},
                error: (...args) => errors.push(args.join(" ")),
            },
        });

        const chunkA = new Uint8Array([1, 2]).buffer;
        const chunkB = new Uint8Array([3, 4]).buffer;

        // 3a. recordChunk() normalizes revoked Proxy and throwing-length Proxy in recordedChunks.
        const mgr1 = new LiveVideoOutputManager();
        const revRc = Proxy.revocable([], {});
        revRc.revoke();
        mgr1.recordedChunks = revRc.proxy;
        mgr1.recordChunk(chunkA);
        assert.equal(mgr1.recordedChunks.length, 1);
        assert.equal(mgr1.recordedChunks[0], chunkA);
        assert.equal(mgr1.recordedBytes, 2);

        mgr1.recordedChunks = new Proxy([], {
            get(target, prop, recv) {
                if (prop === "length") throw new Error("rc len boom");
                return Reflect.get(target, prop, recv);
            },
        });
        mgr1.recordChunk(chunkB);
        assert.equal(mgr1.recordedChunks.length, 1);
        assert.equal(mgr1.recordedChunks[0], chunkB);
        assert.equal(mgr1.recordedBytes, 4);

        // 3b. recordChunk() preserves prior chunks when recordedChunks is frozen.
        mgr1.recordedChunks = Object.freeze([chunkA]);
        mgr1.recordChunk(chunkB);
        assert.equal(mgr1.recordedChunks.length, 2);
        assert.equal(mgr1.recordedChunks[0], chunkA);
        assert.equal(mgr1.recordedChunks[1], chunkB);

        // 4a. _finishRecording() resets revoked/throwing-length recordedChunks and returns null.
        const mgr2 = new LiveVideoOutputManager();
        const revRc2 = Proxy.revocable([], {});
        revRc2.revoke();
        mgr2.recordedChunks = revRc2.proxy;
        assert.equal(mgr2._finishRecording(), null);
        assert.equal(mgr2.recordedChunks.length, 0);

        mgr2.recordedChunks = new Proxy([], {
            get(target, prop, recv) {
                if (prop === "length") throw new Error("finish len boom");
                return Reflect.get(target, prop, recv);
            },
        });
        assert.equal(mgr2._finishRecording(), null);
        assert.equal(mgr2.recordedChunks.length, 0);

        // 4b. _finishRecording() handles one-shot length, throwing slot, and all-unreadable slots.
        let finishLenReads = 0;
        mgr2.recordedChunks = new Proxy([chunkA], {
            get(target, prop, recv) {
                if (prop === "length") {
                    finishLenReads++;
                    if (finishLenReads > 1) throw new Error("second len boom");
                    return 1;
                }
                return Reflect.get(target, prop, recv);
            },
        });
        const recOneShot = mgr2._finishRecording();
        assert.equal(finishLenReads, 1);
        assert.equal(recOneShot.length, 1);
        assert.deepEqual(recOneShot[0].parts, [chunkA]);

        mgr2.recordedChunks = new Proxy([chunkA, null, chunkB], {
            get(target, prop, recv) {
                if (prop === "1") throw new Error("chunk slot boom");
                return Reflect.get(target, prop, recv);
            },
        });
        const recSkipped = mgr2._finishRecording();
        assert.equal(recSkipped.length, 2);
        assert.deepEqual(recSkipped[1].parts, [chunkA, chunkB]);

        mgr2.recordedChunks = new Proxy([chunkA], {
            get(target, prop, recv) {
                if (prop === "0") throw new Error("only slot boom");
                return Reflect.get(target, prop, recv);
            },
        });
        assert.equal(mgr2._finishRecording(), null);
        assert.equal(mgr2.finishedRecordings.length, 2);

        // 4c. _finishRecording() recovers revoked Proxy finishedRecordings without dropping the new recording.
        const mgr3 = new LiveVideoOutputManager();
        const revFin = Proxy.revocable([], {});
        revFin.revoke();
        mgr3.recordedChunks = [chunkA];
        mgr3.finishedRecordings = revFin.proxy;
        const recovered = mgr3._finishRecording();
        assert.equal(recovered.length, 1);
        assert.deepEqual(recovered[0].parts, [chunkA]);
        assert.equal(mgr3.finishedRecordings, recovered);

        // 4d. _finishRecording() preserves prior blobs when finishedRecordings is frozen.
        const priorBlob = new FakeBlob([chunkA], { type: "video/mp4" });
        mgr3.recordedChunks = [chunkB];
        mgr3.finishedRecordings = Object.freeze([priorBlob]);
        const withFrozen = mgr3._finishRecording();
        assert.equal(withFrozen.length, 2);
        assert.equal(withFrozen[0], priorBlob);
        assert.deepEqual(withFrozen[1].parts, [chunkB]);

        // 5. getRecordings() normalizes revoked and throwing-length Proxies in finishedRecordings.
        const mgr4 = new LiveVideoOutputManager();
        const revFin2 = Proxy.revocable([], {});
        revFin2.revoke();
        mgr4.finishedRecordings = revFin2.proxy;
        const empty1 = mgr4.getRecordings();
        assert.equal(empty1.length, 0);
        assert.equal(mgr4.finishedRecordings, empty1);

        mgr4.finishedRecordings = new Proxy([], {
            get(target, prop, recv) {
                if (prop === "length") throw new Error("fin len boom");
                return Reflect.get(target, prop, recv);
            },
        });
        const empty2 = mgr4.getRecordings();
        assert.equal(empty2.length, 0);
        assert.equal(mgr4.finishedRecordings, empty2);
        assert.equal(errors.length, 0);
    }
});

test("LiveVideoOutputManager guards video.currentTime in trim helpers and chunkQueue/queuedBytes across playback helpers", () => {
    // 1. trimBufferIfLarge() and trimBuffer() guard throwing and non-finite video.currentTime getters.
    {
        let currentTimeValue = null;
        let throwCurrentTime = true;
        const warnings = [];
        const errors = [];
        const videoEl = {
            get currentTime() {
                if (throwCurrentTime) throw new Error("currentTime InvalidStateError");
                return currentTimeValue;
            },
            set currentTime(_v) {
                throw new Error("currentTime setter InvalidStateError");
            },
        };
        const { LiveVideoOutputManager } = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
            atob,
            document: { getElementById: (id) => (id === "video_player" ? videoEl : null) },
            console: {
                log() {},
                warn: (...args) => warnings.push(args.join(" ")),
                error: (...args) => errors.push(args.join(" ")),
            },
        });

        // 1a. Throwing video.currentTime in trimBufferIfLarge() does not kill MSE playback.
        const mgrA = new LiveVideoOutputManager();
        const notificationsA = [];
        mgrA.onPlaybackError = (msg) => notificationsA.push(msg);
        mgrA.initialized = true;
        mgrA.mediaSource = { readyState: "open" };
        const appendedA = [];
        mgrA.sourceBuffer = {
            updating: false,
            buffered: { length: 1, start: () => 0, end: () => 30 },
            appendBuffer(buf) {
                appendedA.push(buf);
            },
        };
        mgrA.playVideoChunk(Buffer.from("abcd").toString("base64"), "video/mp4");
        assert.equal(appendedA.length, 1);
        assert.equal(mgrA.playbackFailed, false);
        assert.deepEqual(notificationsA, []);
        assert.ok(warnings.some((w) => w.includes("Error reading video currentTime:")));

        // 1b. Throwing video.currentTime in trimBuffer() falls through to dropStaleBuffer() on QuotaExceededError.
        const mgrB = new LiveVideoOutputManager();
        const notificationsB = [];
        mgrB.onPlaybackError = (msg) => notificationsB.push(msg);
        mgrB.initialized = true;
        mgrB.mediaSource = { readyState: "open" };
        let lenCalls = 0;
        const removedB = [];
        mgrB.sourceBuffer = {
            updating: false,
            buffered: {
                get length() {
                    lenCalls++;
                    return lenCalls === 1 ? 0 : 1;
                },
                start: () => 0,
                end: () => 30,
            },
            remove(start, end) {
                removedB.push([start, end]);
            },
            appendBuffer() {
                throw Object.assign(new Error("quota"), { name: "QuotaExceededError" });
            },
        };
        mgrB.playVideoChunk(Buffer.from("abcd").toString("base64"), "video/mp4");
        assert.equal(removedB.length, 1);
        assert.equal(removedB[0][0], 0);
        assert.ok(removedB[0][1] > 0);
        assert.equal(mgrB.playbackFailed, false);
        assert.equal(mgrB.chunkQueue.length, 1);
        assert.deepEqual(notificationsB, []);

        // 1c. Non-finite / non-number video.currentTime returns false without calling remove().
        throwCurrentTime = false;
        let removeCalls = 0;
        const sbC = {
            buffered: { length: 1, start: () => 0, end: () => 30 },
            remove() {
                removeCalls++;
            },
        };
        const mgrC = new LiveVideoOutputManager();
        mgrC.sourceBuffer = sbC;
        for (const bad of [NaN, Infinity, -Infinity, null, undefined, "25"]) {
            currentTimeValue = bad;
            assert.equal(mgrC.trimBuffer(-5), false);
            assert.equal(mgrC.trimBufferIfLarge(), false);
        }
        assert.equal(removeCalls, 0);
        assert.equal(errors.length, 0);
    }

    // 2. playVideoChunk() normalizes corrupted queuedBytes and guards revoked, throwing, frozen, and one-shot chunkQueue.
    {
        const errors = [];
        const { LiveVideoOutputManager } = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
            atob,
            document: { getElementById: () => null },
            console: {
                log() {},
                warn() {},
                error: (...args) => errors.push(args.join(" ")),
            },
        });

        const payload16 = Buffer.from("1234567890123456").toString("base64");
        const payload4 = Buffer.from("ABCD").toString("base64");

        // 2a. Corrupted queuedBytes (NaN, negative, Infinity, non-number) cannot bypass maxQueuedBytes.
        for (const badQueued of [NaN, -50, Infinity, -Infinity, "bad", null, undefined]) {
            const mgr = new LiveVideoOutputManager();
            mgr.maxQueuedBytes = 10;
            mgr.queuedBytes = badQueued;
            mgr.playVideoChunk(payload16, "video/mp4");
            assert.equal(mgr.playbackFailed, true);
            assert.equal(mgr.chunkQueue.length, 0);
            assert.equal(mgr.queuedBytes, 0);
        }

        // 2b. Within-limit chunk heals corrupted queuedBytes to byteLength.
        for (const badQueued of [NaN, -50, Infinity, "bad"]) {
            const mgr = new LiveVideoOutputManager();
            mgr.maxQueuedBytes = 100;
            mgr.queuedBytes = badQueued;
            mgr.playVideoChunk(payload4, "video/mp4");
            assert.equal(mgr.playbackFailed, false);
            assert.equal(mgr.chunkQueue.length, 1);
            assert.equal(mgr.queuedBytes, 4);
        }

        // 2c. Revoked Proxy, non-array, throwing-length, and NaN-length chunkQueue reset cleanly without leaking queuedBytes.
        const badQueues = [
            () => {
                const rev = Proxy.revocable([], {});
                rev.revoke();
                return rev.proxy;
            },
            () => null,
            () => ({ length: 1 }),
            () =>
                new Proxy([], {
                    get(target, prop, recv) {
                        if (prop === "length") throw new Error("len boom");
                        return Reflect.get(target, prop, recv);
                    },
                }),
            () =>
                new Proxy([], {
                    get(target, prop, recv) {
                        if (prop === "length") return NaN;
                        return Reflect.get(target, prop, recv);
                    },
                }),
        ];
        for (const makeBad of badQueues) {
            const mgr = new LiveVideoOutputManager();
            mgr.maxQueuedBytes = 100;
            mgr.queuedBytes = 50;
            mgr.chunkQueue = makeBad();
            mgr.playVideoChunk(payload4, "video/mp4");
            assert.equal(mgr.playbackFailed, false);
            assert.equal(mgr.chunkQueue.length, 1);
            assert.equal(mgr.chunkQueue[0].byteLength, 4);
            assert.equal(mgr.queuedBytes, 4);
        }

        // 2d. Frozen chunkQueue preserves prior chunks when push() throws.
        {
            const mgr = new LiveVideoOutputManager();
            const prior = new Uint8Array([1, 2]).buffer;
            mgr.queuedBytes = 2;
            mgr.chunkQueue = Object.freeze([prior]);
            mgr.playVideoChunk(payload4, "video/mp4");
            assert.equal(mgr.chunkQueue.length, 2);
            assert.equal(mgr.chunkQueue[0], prior);
            assert.equal(mgr.chunkQueue[1].byteLength, 4);
            assert.equal(mgr.queuedBytes, 6);
        }

        // 2e. One-shot chunkQueue and queuedBytes getters across playVideoChunk() -> processQueue() -> appendNextChunk().
        {
            const mgr = new LiveVideoOutputManager();
            const notifications = [];
            mgr.onPlaybackError = (msg) => notifications.push(msg);
            mgr.initialized = true;
            mgr.mediaSource = { readyState: "open" };
            const appended = [];
            mgr.sourceBuffer = {
                updating: false,
                buffered: { length: 0 },
                appendBuffer(buf) {
                    appended.push(buf);
                },
            };
            const backingQueue = [];
            let cqReads = 0;
            Object.defineProperty(mgr, "chunkQueue", {
                configurable: true,
                get() {
                    cqReads++;
                    return cqReads === 1 ? backingQueue : undefined;
                },
                set() {},
            });
            let qbReads = 0;
            const qbWrites = [];
            Object.defineProperty(mgr, "queuedBytes", {
                configurable: true,
                get() {
                    qbReads++;
                    return qbReads === 1 ? 10 : undefined;
                },
                set(v) {
                    qbWrites.push(v);
                },
            });
            mgr.playVideoChunk(payload4, "video/mp4");
            assert.equal(cqReads, 1);
            assert.equal(qbReads, 1);
            assert.deepEqual(qbWrites, [14, 10]);
            assert.equal(appended.length, 1);
            assert.equal(appended[0].byteLength, 4);
            assert.equal(backingQueue.length, 0);
            assert.equal(mgr.playbackFailed, false);
            assert.deepEqual(notifications, []);
        }
    }

    // 3. markUnplayable() guards revoked, non-array, and invalid-length chunkQueue.
    {
        const { LiveVideoOutputManager } = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
            atob,
            document: { getElementById: () => null },
            console: { log() {}, warn() {}, error() {} },
        });
        for (const makeBad of [
            () => {
                const rev = Proxy.revocable([], {});
                rev.revoke();
                return rev.proxy;
            },
            () => null,
            () =>
                new Proxy([], {
                    get(target, prop, recv) {
                        if (prop === "length") throw new Error("markUnplayable len boom");
                        return Reflect.get(target, prop, recv);
                    },
                }),
            () =>
                new Proxy([], {
                    get(target, prop, recv) {
                        if (prop === "length") return -1;
                        return Reflect.get(target, prop, recv);
                    },
                }),
        ]) {
            const mgr = new LiveVideoOutputManager();
            const notifications = [];
            mgr.onPlaybackError = (msg) => notifications.push(msg);
            mgr.chunkQueue = makeBad();
            mgr.queuedBytes = 20;
            mgr.markUnplayable("bad codec");
            assert.equal(mgr.unplayableDetail, "bad codec");
            assert.equal(mgr.playbackFailed, false);
            assert.equal(mgr.chunkQueue.length, 0);
            assert.equal(mgr.queuedBytes, 0);
            // Next video chunk still reports unplayable cleanly.
            mgr.playVideoChunk(Buffer.from("ABCD").toString("base64"), "video/mp4");
            assert.equal(mgr.playbackFailed, true);
            assert.equal(notifications.length, 1);
        }
    }

    // 4. processQueue() and appendNextChunk() guard corrupted chunkQueue/queuedBytes and frozen/throwing arrays.
    {
        const { LiveVideoOutputManager } = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
            atob,
            document: { getElementById: () => null },
            console: { log() {}, warn() {}, error() {} },
        });

        // 4a. processQueue() resets revoked/throwing-length chunkQueue without failing playback.
        for (const makeBad of [
            () => {
                const rev = Proxy.revocable([], {});
                rev.revoke();
                return rev.proxy;
            },
            () => null,
            () =>
                new Proxy([], {
                    get(target, prop, recv) {
                        if (prop === "length") throw new Error("pq len boom");
                        return Reflect.get(target, prop, recv);
                    },
                }),
        ]) {
            const mgr = new LiveVideoOutputManager();
            mgr.initialized = true;
            mgr.mediaSource = { readyState: "open" };
            mgr.sourceBuffer = { updating: false, buffered: { length: 0 }, appendBuffer() {} };
            mgr.chunkQueue = makeBad();
            mgr.queuedBytes = 12;
            mgr.processQueue();
            assert.equal(mgr.playbackFailed, false);
            assert.equal(mgr.chunkQueue.length, 0);
            assert.equal(mgr.queuedBytes, 0);
        }

        // 4b. appendNextChunk() heals NaN/negative/Infinity queuedBytes on normal dequeue and QuotaExceededError.
        for (const badQueued of [NaN, -10, Infinity, "bad"]) {
            const mgr = new LiveVideoOutputManager();
            mgr.initialized = true;
            mgr.mediaSource = { readyState: "open" };
            const appended = [];
            mgr.sourceBuffer = {
                updating: false,
                buffered: { length: 0 },
                appendBuffer(buf) {
                    appended.push(buf);
                },
            };
            mgr.chunkQueue = [new ArrayBuffer(8)];
            mgr.queuedBytes = badQueued;
            mgr.processQueue();
            assert.equal(appended.length, 1);
            assert.equal(mgr.queuedBytes, 0);
        }

        {
            const mgr = new LiveVideoOutputManager();
            mgr.chunkQueue = [new ArrayBuffer(8)];
            mgr.queuedBytes = NaN;
            mgr.trimBuffer = () => true;
            mgr.appendNextChunk({
                appendBuffer() {
                    throw Object.assign(new Error("quota"), { name: "QuotaExceededError" });
                },
            });
            assert.equal(mgr.chunkQueue.length, 1);
            assert.equal(mgr.queuedBytes, 8);
        }

        // 4c. Direct appendNextChunk() resets revoked/throwing-length chunkQueue without throwing.
        {
            const mgr = new LiveVideoOutputManager();
            const rev = Proxy.revocable([], {});
            rev.revoke();
            mgr.chunkQueue = rev.proxy;
            mgr.queuedBytes = 16;
            mgr.appendNextChunk({ appendBuffer() {} });
            assert.equal(mgr.chunkQueue.length, 0);
            assert.equal(mgr.queuedBytes, 0);
        }

        // 4d. Frozen chunkQueue in processQueue()/appendNextChunk() shifts cleanly and recovers on QuotaExceededError.
        {
            const mgr = new LiveVideoOutputManager();
            const chunkA = new Uint8Array([1, 2, 3, 4]).buffer;
            const chunkB = new Uint8Array([5, 6]).buffer;
            mgr.chunkQueue = Object.freeze([chunkA, chunkB]);
            mgr.queuedBytes = 6;
            const appended = [];
            mgr.appendNextChunk({
                appendBuffer(buf) {
                    appended.push(buf);
                },
            });
            assert.deepEqual(appended, [chunkA]);
            assert.equal(mgr.chunkQueue.length, 1);
            assert.equal(mgr.chunkQueue[0], chunkB);
            assert.equal(mgr.queuedBytes, 2);
        }

        // 4e. Proxy throwing on unshift() and drop-path shift() recovers cleanly during QuotaExceededError.
        {
            const mgr = new LiveVideoOutputManager();
            const chunkA = new Uint8Array([1, 2, 3, 4]).buffer;
            const chunkB = new Uint8Array([5, 6]).buffer;
            mgr.chunkQueue = new Proxy([chunkA, chunkB], {
                get(target, prop, recv) {
                    if (prop === "unshift") {
                        return () => {
                            throw new Error("unshift boom");
                        };
                    }
                    return Reflect.get(target, prop, recv);
                },
            });
            mgr.queuedBytes = 6;
            mgr.trimBuffer = () => true;
            mgr.appendNextChunk({
                appendBuffer() {
                    throw Object.assign(new Error("quota"), { name: "QuotaExceededError" });
                },
            });
            assert.equal(mgr.chunkQueue.length, 2);
            assert.equal(mgr.chunkQueue[0], chunkA);
            assert.equal(mgr.chunkQueue[1], chunkB);
            assert.equal(mgr.queuedBytes, 6);
        }
    }
});

test("G3RtcWebRtcManager.close, options readers, and startStatsPolling isolate hostile options, onSendersDropped, reports, and DOM writes", async () => {
    // 1. G3RtcWebRtcManager.close() guards revoked Proxy, throwing-getter, and primitive options.
    {
        const makeDom = () => {
            const elements = {
                "webrtc-fps": { textContent: "24.0" },
                "webrtc-packet-loss": { textContent: "7" },
                "webrtc-state": { textContent: "connected" },
            };
            return {
                elements,
                document: {
                    getElementById: (id) => elements[id] || null,
                },
            };
        };

        // 1a. Revoked Proxy options defaults keepLocalMedia=false and markClosed=true and completes teardown.
        {
            const { elements, document } = makeDom();
            const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
                document,
                clearInterval() {},
                clearTimeout() {},
                console: { log() {}, warn() {}, error() {} },
            });
            const videoEl = { srcObject: { id: "remote" } };
            const rtc = new G3RtcWebRtcManager(videoEl);
            let dcClosed = false;
            let pcClosed = false;
            let micStopped = false;
            let videoDetached = false;
            rtc.dataChannel = { close() { dcClosed = true; } };
            rtc.pc = { close() { pcClosed = true; } };
            rtc.remoteStream = { id: "remote" };
            rtc.stopMicrophone = () => { micStopped = true; };
            rtc.detachVideoStream = () => { videoDetached = true; };
            const rev = Proxy.revocable({}, {});
            rev.revoke();

            rtc.close(rev.proxy);
            assert.equal(dcClosed, true);
            assert.equal(pcClosed, true);
            assert.equal(micStopped, true);
            assert.equal(videoDetached, true);
            assert.equal(rtc.remoteStream, null);
            assert.equal(videoEl.srcObject, null);
            assert.equal(elements["webrtc-fps"].textContent, "--");
            assert.equal(elements["webrtc-packet-loss"].textContent, "0");
            assert.equal(elements["webrtc-state"].textContent, "closed");
        }

        // 1b. Throwing keepLocalMedia getter defaults to false while still reading markClosed=false.
        {
            const { elements, document } = makeDom();
            const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
                document,
                clearInterval() {},
                clearTimeout() {},
                console: { log() {}, warn() {}, error() {} },
            });
            const rtc = new G3RtcWebRtcManager(null);
            let micStopped = false;
            rtc.stopMicrophone = () => { micStopped = true; };
            rtc.close({
                get keepLocalMedia() {
                    throw new Error("keepLocalMedia boom");
                },
                markClosed: false,
            });
            assert.equal(micStopped, true);
            assert.equal(elements["webrtc-state"].textContent, "connected");
        }

        // 1c. Throwing markClosed getter defaults to true while honoring keepLocalMedia=true.
        {
            const { elements, document } = makeDom();
            const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
                document,
                clearInterval() {},
                clearTimeout() {},
                console: { log() {}, warn() {}, error() {} },
            });
            const rtc = new G3RtcWebRtcManager(null);
            let micStopped = false;
            let videoDetached = false;
            rtc.stopMicrophone = () => { micStopped = true; };
            rtc.detachVideoStream = () => { videoDetached = true; };
            rtc.close({
                keepLocalMedia: true,
                get markClosed() {
                    throw new Error("markClosed boom");
                },
            });
            assert.equal(micStopped, false);
            assert.equal(videoDetached, false);
            assert.equal(elements["webrtc-state"].textContent, "closed");
        }

        // 1d. Primitive options fall back to defaults without throwing.
        for (const badOpts of [false, 0, 123, "bad"]) {
            const { elements, document } = makeDom();
            const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
                document,
                clearInterval() {},
                clearTimeout() {},
                console: { log() {}, warn() {}, error() {} },
            });
            const rtc = new G3RtcWebRtcManager(null);
            rtc.remoteStream = { id: "remote" };
            rtc.close(badOpts);
            assert.equal(rtc.remoteStream, null);
            assert.equal(elements["webrtc-state"].textContent, "closed");
        }
    }

    // 2. G3RtcWebRtcManager.close() isolates hostile, null, non-iterable, throwing, and partial onSendersDropped.
    {
        const makeRtc = () => {
            const elements = {
                "webrtc-fps": { textContent: "30.0" },
                "webrtc-packet-loss": { textContent: "5" },
                "webrtc-state": { textContent: "connected" },
            };
            const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
                document: { getElementById: (id) => elements[id] || null },
                clearInterval() {},
                clearTimeout() {},
                console: { log() {}, warn() {}, error() {} },
            });
            const videoEl = { srcObject: { id: "remote" } };
            const rtc = new G3RtcWebRtcManager(videoEl);
            rtc.remoteStream = { id: "remote" };
            return { rtc, videoEl, elements };
        };

        // 2a. Null, primitive, non-iterable (with working clear), revoked Proxy, and throwing getter.
        for (const setup of [
            (rtc) => { rtc.onSendersDropped = null; },
            (rtc) => { rtc.onSendersDropped = 42; },
            (rtc) => {
                const rev = Proxy.revocable(new Set(), {});
                rev.revoke();
                rtc.onSendersDropped = rev.proxy;
            },
            (rtc) => {
                Object.defineProperty(rtc, "onSendersDropped", {
                    configurable: true,
                    get() {
                        throw new Error("onSendersDropped getter boom");
                    },
                });
            },
        ]) {
            const { rtc, videoEl, elements } = makeRtc();
            setup(rtc);
            rtc.close();
            assert.equal(rtc.remoteStream, null);
            assert.equal(videoEl.srcObject, null);
            assert.equal(elements["webrtc-fps"].textContent, "--");
            assert.equal(elements["webrtc-packet-loss"].textContent, "0");
            assert.equal(elements["webrtc-state"].textContent, "closed");
        }

        {
            const { rtc, videoEl, elements } = makeRtc();
            let cleared = false;
            rtc.onSendersDropped = {
                clear() {
                    cleared = true;
                },
            };
            rtc.close();
            assert.equal(cleared, true);
            assert.equal(rtc.remoteStream, null);
            assert.equal(videoEl.srcObject, null);
            assert.equal(elements["webrtc-state"].textContent, "closed");
        }

        // 2b. One-shot this.onSendersDropped getter is read only once and still invokes and clears callbacks.
        {
            const { rtc, videoEl, elements } = makeRtc();
            let cbCalls = 0;
            const backingSet = new Set([() => { cbCalls++; }]);
            let reads = 0;
            Object.defineProperty(rtc, "onSendersDropped", {
                configurable: true,
                get() {
                    reads++;
                    return reads === 1 ? backingSet : undefined;
                },
            });
            rtc.close();
            assert.equal(reads, 1);
            assert.equal(cbCalls, 1);
            assert.equal(backingSet.size, 0);
            assert.equal(rtc.remoteStream, null);
            assert.equal(videoEl.srcObject, null);
            assert.equal(elements["webrtc-state"].textContent, "closed");
        }

        // 2c. Partial-iteration error still runs yielded callbacks, calls clear(), and finishes teardown.
        {
            const { rtc, videoEl, elements } = makeRtc();
            let cbCalls = 0;
            let cleared = false;
            rtc.onSendersDropped = {
                [Symbol.iterator]() {
                    let step = 0;
                    return {
                        next() {
                            step++;
                            if (step === 1) return { value: () => { cbCalls++; }, done: false };
                            throw new Error("iterator boom");
                        },
                    };
                },
                clear() {
                    cleared = true;
                },
            };
            rtc.close();
            assert.equal(cbCalls, 1);
            assert.equal(cleared, true);
            assert.equal(rtc.remoteStream, null);
            assert.equal(videoEl.srcObject, null);
            assert.equal(elements["webrtc-fps"].textContent, "--");
            assert.equal(elements["webrtc-packet-loss"].textContent, "0");
            assert.equal(elements["webrtc-state"].textContent, "closed");
        }

        // 2d. Throwing clear() still runs yielded callbacks and finishes teardown.
        {
            const { rtc, videoEl, elements } = makeRtc();
            let cbCalls = 0;
            const badSet = new Set([() => { cbCalls++; }]);
            badSet.clear = () => {
                throw new Error("clear boom");
            };
            rtc.onSendersDropped = badSet;
            rtc.close();
            assert.equal(cbCalls, 1);
            assert.equal(rtc.remoteStream, null);
            assert.equal(videoEl.srcObject, null);
            assert.equal(elements["webrtc-fps"].textContent, "--");
            assert.equal(elements["webrtc-packet-loss"].textContent, "0");
            assert.equal(elements["webrtc-state"].textContent, "closed");
        }
    }

    // 3. initiateSession(), startWebcam(), and startCapture() guard revoked Proxy and throwing-getter options.
    {
        // 3a. G3RtcWebRtcManager.initiateSession() defaults wantsVideo=true and calls close({ keepLocalMedia: true }).
        for (const makeBadOpts of [
            () => {
                const rev = Proxy.revocable({}, {});
                rev.revoke();
                return rev.proxy;
            },
            () => ({
                get wantsVideo() {
                    throw new Error("wantsVideo boom");
                },
            }),
        ]) {
            const addedTransceivers = [];
            class FakePC {
                constructor() {
                    this.iceGatheringState = "complete";
                    this.localDescription = { sdp: "m=audio 9\r\na=mid:0\r\nm=video 9\r\na=mid:1\r\n" };
                }
                createDataChannel() {
                    return { close() {} };
                }
                addTransceiver(kind, init) {
                    const t = {
                        kind,
                        init,
                        mid: String(addedTransceivers.length),
                        sender: { replaceTrack: async () => {} },
                        receiver: { track: {} },
                    };
                    addedTransceivers.push(t);
                    return t;
                }
                async createOffer() {
                    return { type: "offer", sdp: this.localDescription.sdp };
                }
                async setLocalDescription(desc) {
                    this.localDescription = desc;
                }
                close() {}
            }
            const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
                RTCPeerConnection: FakePC,
                MediaStream: class {
                    constructor() {
                        this.id = "remote-1";
                    }
                    addTrack() {}
                },
                document: { getElementById: () => null },
                randomId: () => "uuid-1",
                clearInterval() {},
                clearTimeout() {},
                console: { log() {}, warn() {}, error() {} },
            });
            const rtc = new G3RtcWebRtcManager(null);
            const closeCalls = [];
            const origClose = rtc.close.bind(rtc);
            rtc.close = (opts) => {
                closeCalls.push(opts);
                return origClose(opts);
            };
            const offer = await rtc.initiateSession(makeBadOpts());
            assert.equal(typeof offer, "string");
            assert.deepEqual(JSON.parse(JSON.stringify(closeCalls)), [{ keepLocalMedia: true }]);
            assert.equal(
                addedTransceivers.some((t) => t.kind === "video" && t.init?.direction === "recvonly"),
                true
            );
            rtc.close();
        }

        // 3b & 3c. LiveVideoManager.startWebcam() and LiveScreenManager.startCapture() default sendFrames=true.
        for (const makeBadOpts of [
            () => {
                const rev = Proxy.revocable({}, {});
                rev.revoke();
                return rev.proxy;
            },
            () => ({
                get sendFrames() {
                    throw new Error("sendFrames boom");
                },
            }),
        ]) {
            let intervalStarts = 0;
            const makeStream = () => {
                const track = fakeTrack();
                return { getTracks: () => [track], getVideoTracks: () => [track] };
            };
            const { LiveVideoManager, LiveScreenManager } = loadScript(
                "live-media-manager.js",
                ["LiveVideoManager", "LiveScreenManager"],
                {
                    navigator: {
                        mediaDevices: {
                            getUserMedia: async () => makeStream(),
                            getDisplayMedia: async () => makeStream(),
                        },
                    },
                    setInterval: () => ++intervalStarts,
                    clearInterval() {},
                    console: { log() {}, warn() {}, error() {} },
                }
            );
            const cam = new LiveVideoManager(null, null);
            assert.equal(await cam.startWebcam(makeBadOpts()), true);
            assert.equal(intervalStarts, 1);
            cam.stopWebcam();

            const screen = new LiveScreenManager(null, null);
            assert.equal(await screen.startCapture(makeBadOpts()), true);
            assert.equal(intervalStarts, 2);
            screen.stopCapture();
        }
    }

    // 4. startStatsPolling() isolates per-report getter throws and per-element DOM throws.
    {
        // 4a. Throwing report getters and revoked Proxy reports do not drop subsequent valid reports.
        {
            let intervalFn = null;
            let now = 1000;
            const elements = {
                "download-speed": { textContent: "stale" },
                "upload-speed": { textContent: "stale" },
                "webrtc-fps": { textContent: "stale" },
                "webrtc-packet-loss": { textContent: "stale" },
            };
            const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
                performance: { now: () => now },
                setInterval: (fn) => {
                    intervalFn = fn;
                    return 1;
                },
                clearInterval() {},
                document: { getElementById: (id) => elements[id] || null },
                console: { log() {}, warn() {}, error() {} },
            });
            const revReport = Proxy.revocable({}, {});
            revReport.revoke();
            const reports = [
                {
                    get type() {
                        throw new Error("bad type getter");
                    },
                },
                revReport.proxy,
                {
                    type: "inbound-rtp",
                    get bytesReceived() {
                        throw new Error("bad bytesReceived getter");
                    },
                },
                {
                    type: "inbound-rtp",
                    kind: "video",
                    bytesReceived: 2048,
                    packetsLost: 3,
                    framesPerSecond: 29.5,
                },
                {
                    type: "outbound-rtp",
                    bytesSent: 4096,
                },
            ];
            const rtc = new G3RtcWebRtcManager(null);
            rtc.pc = {
                getStats: async () => reports,
            };
            rtc.startStatsPolling();
            now = 2000;
            await intervalFn();
            assert.equal(rtc.lastBytesReceived, 2048);
            assert.equal(rtc.lastBytesSent, 4096);
            assert.equal(elements["download-speed"].textContent, "2.00");
            assert.equal(elements["upload-speed"].textContent, "4.00");
            assert.equal(elements["webrtc-fps"].textContent, "29.5");
            assert.equal(elements["webrtc-packet-loss"].textContent, "3");
        }

        // 4b. Throwing #download-speed setter and throwing getElementById("upload-speed") still update remaining metrics.
        {
            let intervalFn = null;
            let now = 1000;
            const fpsEl = { textContent: "stale" };
            const lossEl = { textContent: "stale" };
            const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
                performance: { now: () => now },
                setInterval: (fn) => {
                    intervalFn = fn;
                    return 1;
                },
                clearInterval() {},
                document: {
                    getElementById(id) {
                        if (id === "download-speed") {
                            return {
                                set textContent(_v) {
                                    throw new Error("download-speed setter boom");
                                },
                            };
                        }
                        if (id === "upload-speed") {
                            throw new Error("upload-speed lookup boom");
                        }
                        if (id === "webrtc-fps") return fpsEl;
                        if (id === "webrtc-packet-loss") return lossEl;
                        return null;
                    },
                },
                console: { log() {}, warn() {}, error() {} },
            });
            const rtc = new G3RtcWebRtcManager(null);
            rtc.pc = {
                getStats: async () => [
                    { type: "inbound-rtp", kind: "video", bytesReceived: 2048, packetsLost: 2, framesPerSecond: 24 },
                    { type: "outbound-rtp", bytesSent: 1024 },
                ],
            };
            rtc.startStatsPolling();
            now = 2000;
            await intervalFn();
            assert.equal(fpsEl.textContent, "24.0");
            assert.equal(lossEl.textContent, "2");
        }
    }
});

test("connectMicrophone guards this.intervalMs inside cleanup try/catch and LiveAudioOutputManager single-reads audioContext and ready", async () => {
    function defineOneShotValue(target, prop, value) {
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

    function makeAudioTrack() {
        const track = {
            kind: "audio",
            readyState: "live",
            stopCalls: 0,
            stop() {
                this.stopCalls++;
                this.readyState = "ended";
            },
            addEventListener() {},
        };
        return track;
    }

    function makeAudioStream(track) {
        return {
            getTracks: () => [track],
            getAudioTracks: () => [track],
        };
    }

    // 1. LiveAudioInputManager.connectMicrophone() guards this.intervalMs inside cleanup try/catch.
    {
        // 1a. Throwing this.intervalMs getter releases live mic stream and AudioContext.
        {
            const track = makeAudioTrack();
            let ctxClosed = 0;
            const { LiveAudioInputManager } = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
                AudioContext: class {
                    constructor() {
                        this.state = "running";
                        this.audioWorklet = { addModule: async () => {} };
                    }
                    close() {
                        ctxClosed++;
                        this.state = "closed";
                        return Promise.resolve();
                    }
                },
                navigator: {
                    mediaDevices: {
                        getUserMedia: async () => makeAudioStream(track),
                    },
                },
                console: { log() {}, warn() {}, error() {} },
            });
            const mgr = new LiveAudioInputManager();
            Object.defineProperty(mgr, "intervalMs", {
                configurable: true,
                get() {
                    throw new Error("intervalMs getter boom");
                },
            });
            await assert.rejects(() => mgr.connectMicrophone(), /intervalMs getter boom/);
            assert.equal(track.readyState, "ended");
            assert.equal(track.stopCalls, 1);
            assert.equal(ctxClosed, 1);
            assert.equal(mgr.stream, null);
            assert.equal(mgr.audioContext, null);
        }

        // 1b. Throwing this.intervalMs setter releases live mic stream and AudioContext.
        {
            const track = makeAudioTrack();
            let ctxClosed = 0;
            const { LiveAudioInputManager } = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
                AudioContext: class {
                    constructor() {
                        this.state = "running";
                        this.audioWorklet = { addModule: async () => {} };
                    }
                    close() {
                        ctxClosed++;
                        this.state = "closed";
                        return Promise.resolve();
                    }
                },
                navigator: {
                    mediaDevices: {
                        getUserMedia: async () => makeAudioStream(track),
                    },
                },
                console: { log() {}, warn() {}, error() {} },
            });
            const mgr = new LiveAudioInputManager();
            Object.defineProperty(mgr, "intervalMs", {
                configurable: true,
                get() {
                    return 250;
                },
                set() {
                    throw new Error("intervalMs setter boom");
                },
            });
            await assert.rejects(() => mgr.connectMicrophone(), /intervalMs setter boom/);
            assert.equal(track.readyState, "ended");
            assert.equal(track.stopCalls, 1);
            assert.equal(ctxClosed, 1);
            assert.equal(mgr.stream, null);
            assert.equal(mgr.audioContext, null);
        }

        // 1c. Re-entrant disconnectMicrophone() inside this.intervalMs getter stops setup cleanly without leaking nodes/intervals.
        {
            const track = makeAudioTrack();
            let ctxClosed = 0;
            let sourceCreated = 0;
            let workletCreated = 0;
            let intervalsCreated = 0;
            const { LiveAudioInputManager } = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
                AudioContext: class {
                    constructor() {
                        this.state = "running";
                        this.audioWorklet = { addModule: async () => {} };
                    }
                    createMediaStreamSource() {
                        sourceCreated++;
                        return { connect() {} };
                    }
                    close() {
                        ctxClosed++;
                        this.state = "closed";
                        return Promise.resolve();
                    }
                },
                AudioWorkletNode: class {
                    constructor() {
                        workletCreated++;
                        this.port = { onmessage: null };
                    }
                    disconnect() {}
                },
                navigator: {
                    mediaDevices: {
                        getUserMedia: async () => makeAudioStream(track),
                    },
                },
                setInterval() {
                    intervalsCreated++;
                    return 1;
                },
                clearInterval() {},
                console: { log() {}, warn() {}, error() {} },
            });
            const mgr = new LiveAudioInputManager();
            let storedInterval = 200;
            Object.defineProperty(mgr, "intervalMs", {
                configurable: true,
                get() {
                    mgr.disconnectMicrophone();
                    return storedInterval;
                },
                set(v) {
                    storedInterval = v;
                },
            });
            await mgr.connectMicrophone();
            assert.equal(track.readyState, "ended");
            assert.equal(ctxClosed, 1);
            assert.equal(sourceCreated, 0);
            assert.equal(workletCreated, 0);
            assert.equal(intervalsCreated, 0);
            assert.equal(mgr.stream, null);
            assert.equal(mgr.processor, null);
            assert.equal(mgr.interval, null);
        }

        // 1d. Superseded throw in this.intervalMs getter does not tear down a newer generation's connection.
        {
            const track = makeAudioTrack();
            const newerTrack = makeAudioTrack();
            const { LiveAudioInputManager } = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
                AudioContext: class {
                    constructor() {
                        this.state = "running";
                        this.audioWorklet = { addModule: async () => {} };
                    }
                    close() {
                        this.state = "closed";
                        return Promise.resolve();
                    }
                },
                navigator: {
                    mediaDevices: {
                        getUserMedia: async () => makeAudioStream(track),
                    },
                },
                console: { log() {}, warn() {}, error() {} },
            });
            const mgr = new LiveAudioInputManager();
            Object.defineProperty(mgr, "intervalMs", {
                configurable: true,
                get() {
                    mgr.disconnectMicrophone();
                    mgr.stream = makeAudioStream(newerTrack);
                    throw new Error("stale intervalMs boom");
                },
            });
            await assert.rejects(() => mgr.connectMicrophone(), /stale intervalMs boom/);
            assert.equal(track.readyState, "ended");
            assert.equal(newerTrack.readyState, "live");
            assert.notEqual(mgr.stream, null);
            mgr.disconnectMicrophone();
        }
    }

    // 2. LiveAudioOutputManager single-reads this.audioContext and this.ready across lifecycle helpers.
    {
        // 2a. playAudioChunk() reads this.audioContext once and skips postMessage when that context closes before ready resolves.
        {
            const posted = [];
            const { LiveAudioOutputManager } = loadScript("live-media-manager.js", ["LiveAudioOutputManager"], {
                atob,
                console: { log() {}, warn() {}, error() {} },
            });
            const mgr = new LiveAudioOutputManager();
            const ac = { state: "running" };
            const ready = Promise.resolve({ port: { postMessage: (msg) => posted.push(msg) } });
            mgr.ready = ready;
            const acProbe = defineOneShotValue(mgr, "audioContext", ac);
            mgr.playAudioChunk(btoa("AAAA"));
            ac.state = "closed";
            await ready;
            await Promise.resolve();
            assert.equal(acProbe.reads, 1);
            assert.equal(posted.length, 0);
        }

        // 2b. playAudioChunk() with one-shot suspended this.audioContext reads it once and still calls resume().
        {
            const posted = [];
            let resumeCalls = 0;
            const { LiveAudioOutputManager } = loadScript("live-media-manager.js", ["LiveAudioOutputManager"], {
                atob,
                console: { log() {}, warn() {}, error() {} },
            });
            const mgr = new LiveAudioOutputManager();
            const ac = {
                state: "suspended",
                resume() {
                    resumeCalls++;
                    return Promise.resolve();
                },
            };
            const ready = Promise.resolve({ port: { postMessage: (msg) => posted.push(msg) } });
            mgr.ready = ready;
            const acProbe = defineOneShotValue(mgr, "audioContext", ac);
            mgr.playAudioChunk(btoa("AAAA"));
            await ready;
            await Promise.resolve();
            assert.equal(acProbe.reads, 1);
            assert.equal(resumeCalls, 1);
            assert.equal(posted.length, 1);
        }

        // 2c. playAudioChunk() on a fresh manager with a non-storing this.audioContext setter still resumes and enforces closed guard.
        {
            const posted = [];
            let resumeCalls = 0;
            let createdCtx = null;
            let resolveLoad = null;
            const { LiveAudioOutputManager } = loadScript("live-media-manager.js", ["LiveAudioOutputManager"], {
                atob,
                AudioContext: class {
                    constructor() {
                        createdCtx = this;
                        this.state = "suspended";
                        this.destination = {};
                        this.audioWorklet = {
                            addModule: () =>
                                new Promise((resolve) => {
                                    resolveLoad = resolve;
                                }),
                        };
                    }
                    resume() {
                        resumeCalls++;
                        return Promise.resolve();
                    }
                    close() {
                        this.state = "closed";
                        return Promise.resolve();
                    }
                },
                AudioWorkletNode: class {
                    constructor() {
                        this.port = { postMessage: (msg) => posted.push(msg) };
                    }
                    connect() {}
                },
                console: { log() {}, warn() {}, error() {} },
            });
            const mgr = new LiveAudioOutputManager();
            const acProbe = defineOneShotValue(mgr, "audioContext", null);
            mgr.playAudioChunk(btoa("AAAA"));
            assert.equal(acProbe.reads, 1);
            assert.equal(resumeCalls, 1);
            assert.ok(createdCtx);
            createdCtx.state = "closed";
            resolveLoad();
            await new Promise((r) => setTimeout(r, 0));
            assert.equal(posted.length, 0);
        }

        // 2d. resume() with one-shot suspended this.audioContext and one-shot this.ready reads each once, resumes, and builds no duplicate context.
        {
            let createdContexts = 0;
            let resumeCalls = 0;
            const { LiveAudioOutputManager } = loadScript("live-media-manager.js", ["LiveAudioOutputManager"], {
                AudioContext: class {
                    constructor() {
                        createdContexts++;
                        this.state = "running";
                        this.audioWorklet = { addModule: async () => {} };
                        this.destination = {};
                    }
                    close() {
                        this.state = "closed";
                        return Promise.resolve();
                    }
                },
                console: { log() {}, warn() {}, error() {} },
            });
            const mgr = new LiveAudioOutputManager();
            const suspendedAc = {
                state: "suspended",
                resume() {
                    resumeCalls++;
                    return Promise.resolve();
                },
                close() {
                    this.state = "closed";
                    return Promise.resolve();
                },
            };
            const workletNode = { port: { postMessage() {} }, disconnect() {} };
            mgr.workletNode = workletNode;
            const acProbe = defineOneShotValue(mgr, "audioContext", suspendedAc);
            const readyProbe = defineOneShotValue(mgr, "ready", Promise.resolve(workletNode));
            mgr.resume();
            assert.equal(acProbe.reads, 1);
            assert.equal(readyProbe.reads, 1);
            assert.equal(resumeCalls, 1);
            assert.equal(createdContexts, 0);
        }

        // 2e. resume() during an in-flight load with one-shot this.audioContext closes the in-flight context and rebuilds once.
        {
            let createdContexts = 0;
            let closeCalls = 0;
            const { LiveAudioOutputManager } = loadScript("live-media-manager.js", ["LiveAudioOutputManager"], {
                AudioContext: class {
                    constructor() {
                        createdContexts++;
                        this.state = "running";
                        this.audioWorklet = { addModule: async () => {} };
                        this.destination = {};
                    }
                    close() {
                        this.state = "closed";
                        return Promise.resolve();
                    }
                },
                AudioWorkletNode: class {
                    constructor() {
                        this.port = { postMessage() {} };
                    }
                    connect() {}
                    disconnect() {}
                },
                console: { log() {}, warn() {}, error() {} },
            });
            const mgr = new LiveAudioOutputManager();
            const inFlightAc = {
                state: "running",
                close() {
                    closeCalls++;
                    this.state = "closed";
                    return Promise.resolve();
                },
            };
            const acProbe = defineOneShotValue(mgr, "audioContext", inFlightAc);
            const readyProbe = defineOneShotValue(mgr, "ready", new Promise(() => {}));
            mgr.resume();
            assert.equal(acProbe.reads, 1);
            assert.equal(readyProbe.reads, 1);
            assert.equal(closeCalls, 1);
            assert.equal(createdContexts, 1);
            mgr.close();
        }

        // 2f. resume() and initializeAudioContext() with one-shot closed this.audioContext each read it once and pass it to close().
        {
            let createdContexts = 0;
            const { LiveAudioOutputManager } = loadScript("live-media-manager.js", ["LiveAudioOutputManager"], {
                AudioContext: class {
                    constructor() {
                        createdContexts++;
                        this.state = "running";
                        this.audioWorklet = { addModule: async () => {} };
                        this.destination = {};
                    }
                    close() {
                        this.state = "closed";
                        return Promise.resolve();
                    }
                },
                AudioWorkletNode: class {
                    constructor() {
                        this.port = { postMessage() {} };
                    }
                    connect() {}
                    disconnect() {}
                },
                console: { log() {}, warn() {}, error() {} },
            });

            const mgr1 = new LiveAudioOutputManager();
            const closedAc1 = { state: "closed" };
            const closeArgs1 = [];
            const origClose1 = mgr1.close.bind(mgr1);
            mgr1.close = (ctx) => {
                closeArgs1.push(ctx);
                return origClose1(ctx);
            };
            const acProbe1 = defineOneShotValue(mgr1, "audioContext", closedAc1);
            mgr1.resume();
            assert.equal(acProbe1.reads, 1);
            assert.deepEqual(closeArgs1, [closedAc1]);
            assert.equal(createdContexts, 1);
            origClose1();

            const mgr2 = new LiveAudioOutputManager();
            const closedAc2 = { state: "closed" };
            const closeArgs2 = [];
            const origClose2 = mgr2.close.bind(mgr2);
            mgr2.close = (ctx) => {
                closeArgs2.push(ctx);
                return origClose2(ctx);
            };
            const acProbe2 = defineOneShotValue(mgr2, "audioContext", closedAc2);
            const ready2 = mgr2.initializeAudioContext();
            ready2.catch(() => {});
            assert.equal(acProbe2.reads, 1);
            assert.deepEqual(closeArgs2, [closedAc2]);
            assert.equal(createdContexts, 2);
            origClose2();
        }

        // 2g. resumeContext() with one-shot suspended this.audioContext reads it once and calls resume().
        {
            let resumeCalls = 0;
            const { LiveAudioOutputManager } = loadScript("live-media-manager.js", ["LiveAudioOutputManager"], {
                console: { log() {}, warn() {}, error() {} },
            });
            const mgr = new LiveAudioOutputManager();
            const ac = {
                state: "suspended",
                resume() {
                    resumeCalls++;
                    return Promise.resolve();
                },
            };
            mgr.ready = Promise.resolve({ port: { postMessage() {} } });
            const acProbe = defineOneShotValue(mgr, "audioContext", ac);
            mgr.resumeContext();
            assert.equal(acProbe.reads, 1);
            assert.equal(resumeCalls, 1);
        }

        // 2h. initializeAudioContext() closes an orphaned live audioContext when this.ready is null before replacing it.
        {
            let orphanClosed = 0;
            let createdContexts = 0;
            const { LiveAudioOutputManager } = loadScript("live-media-manager.js", ["LiveAudioOutputManager"], {
                AudioContext: class {
                    constructor() {
                        createdContexts++;
                        this.state = "running";
                        this.audioWorklet = { addModule: async () => {} };
                        this.destination = {};
                    }
                    close() {
                        this.state = "closed";
                        return Promise.resolve();
                    }
                },
                AudioWorkletNode: class {
                    constructor() {
                        this.port = { postMessage() {} };
                    }
                    connect() {}
                    disconnect() {}
                },
                console: { log() {}, warn() {}, error() {} },
            });
            const mgr = new LiveAudioOutputManager();
            mgr.audioContext = {
                state: "suspended",
                close() {
                    orphanClosed++;
                    this.state = "closed";
                    return Promise.resolve();
                },
            };
            const ready = mgr.initializeAudioContext();
            ready.catch(() => {});
            assert.equal(orphanClosed, 1);
            assert.equal(createdContexts, 1);
            mgr.close();
        }
    }
});

test("G3RtcWebRtcManager, LiveFrameSource, LiveAudioInputManager, and onTrackEnded guard malformed track lists and null/throwing track entries", async () => {
    // 1. G3RtcWebRtcManager.attachVideoStream(): malformed streams reject without bumping
    //    videoGeneration, clobbering videoTrack, or invalidating an in-flight valid attach.
    {
        const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            console: { log() {}, warn() {}, error() {} },
        });
        const rtc = new G3RtcWebRtcManager();
        const existingTrack = fakeTrack("video");
        let resolveFirst;
        const replaced = [];
        rtc.videoSender = {
            replaceTrack: (t) => {
                replaced.push(t);
                if (t === existingTrack) {
                    return new Promise((r) => {
                        resolveFirst = r;
                    });
                }
                return Promise.resolve();
            },
        };

        const inFlight = rtc.attachVideoStream({ getVideoTracks: () => [existingTrack] });
        const genAfterStart = rtc.videoGeneration;
        assert.equal(rtc.videoTrack, existingTrack);

        const revokedTracks = Proxy.revocable([], {});
        revokedTracks.revoke();
        const badStreams = [
            42,
            {},
            { getVideoTracks: () => null },
            { getVideoTracks: () => ({}) },
            { getVideoTracks: () => revokedTracks.proxy },
            {
                getVideoTracks: () => {
                    throw new Error("getVideoTracks boom");
                },
            },
            {
                getVideoTracks: () => ({
                    [Symbol.iterator]: () => ({
                        next: () => 42,
                    }),
                }),
            },
        ];
        for (const bad of badStreams) {
            await assert.rejects(() => rtc.attachVideoStream(bad));
            assert.equal(rtc.videoGeneration, genAfterStart);
            assert.equal(rtc.videoTrack, existingTrack);
        }

        // Complete the in-flight attach; it must not have been invalidated.
        resolveFirst();
        await inFlight;
        assert.equal(rtc.videoTrack, existingTrack);

        // Stream with leading null entry still attaches the valid track.
        const secondTrack = fakeTrack("video");
        await rtc.attachVideoStream({ getVideoTracks: () => [null, "bad", secondTrack] });
        assert.equal(rtc.videoTrack, secondTrack);
        assert.deepStrictEqual(replaced, [existingTrack, secondTrack]);
    }

    // 2. G3RtcWebRtcManager.initiateSession(): malformed/throwing micStream and throwing
    //    track.readyState do not abort WebRTC setup; valid live tracks after null/ended still attach.
    {
        const makeRtcEnv = () => {
            const audioReplaced = [];
            const videoReplaced = [];
            const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
                console: { log() {}, warn() {}, error() {} },
                randomId: () => "group-1",
                MediaStream: class {
                    constructor() {
                        this.id = "remote-1";
                        this.tracks = [];
                    }
                    addTrack(t) {
                        this.tracks.push(t);
                    }
                },
                RTCPeerConnection: class {
                    constructor() {
                        this.iceGatheringState = "complete";
                        this.localDescription = { sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:0\r\n" };
                    }
                    createDataChannel() {
                        return { close() {} };
                    }
                    addTransceiver(kind, opts) {
                        const mid = kind === "audio" ? "0" : "1";
                        const target = kind === "audio" ? audioReplaced : videoReplaced;
                        return {
                            mid,
                            sender: {
                                replaceTrack: async (t) => {
                                    if (opts && opts.direction === "sendonly") target.push(t);
                                },
                            },
                            receiver: { track: { kind } },
                        };
                    }
                    setLocalDescription() {
                        return Promise.resolve();
                    }
                    close() {}
                },
            });
            return { G3RtcWebRtcManager, audioReplaced, videoReplaced };
        };

        // 2a. Throwing/malformed micStream and throwing videoTrack.readyState do not abort initiateSession().
        const revokedMic = Proxy.revocable([], {});
        revokedMic.revoke();
        const badMicStreams = [
            {},
            { getAudioTracks: () => null },
            { getAudioTracks: () => ({}) },
            { getAudioTracks: () => revokedMic.proxy },
            {
                getAudioTracks: () => {
                    throw new Error("getAudioTracks boom");
                },
            },
        ];
        for (const badMic of badMicStreams) {
            const { G3RtcWebRtcManager, audioReplaced, videoReplaced } = makeRtcEnv();
            const rtc = new G3RtcWebRtcManager(null);
            rtc.micStream = badMic;
            rtc.videoTrack = {
                get readyState() {
                    throw new Error("video readyState boom");
                },
            };
            const sdp = await rtc.initiateSession();
            assert.equal(typeof sdp, "string");
            assert.deepStrictEqual(audioReplaced, []);
            assert.deepStrictEqual(videoReplaced, []);
            rtc.close();
        }

        // 2b. micStream with [null, throwingReadyState, ended, live] skips bad entries and attaches live track.
        {
            const { G3RtcWebRtcManager, audioReplaced } = makeRtcEnv();
            const rtc = new G3RtcWebRtcManager(null);
            const throwingTrack = {
                get readyState() {
                    throw new Error("readyState boom");
                },
            };
            const endedTrack = fakeTrack("audio");
            endedTrack.readyState = "ended";
            const liveTrack = fakeTrack("audio");
            rtc.micStream = {
                getAudioTracks: () => [null, throwingTrack, endedTrack, liveTrack],
            };
            const sdp = await rtc.initiateSession();
            assert.equal(typeof sdp, "string");
            assert.deepStrictEqual(audioReplaced, [liveTrack]);
            rtc.close();
        }
    }

    // 3. LiveFrameSource._attach(): malformed track lists stop tracks and throw; null,
    //    missing-addEventListener, and throwing-readyState track entries are tolerated.
    {
        const { LiveVideoManager } = loadScript("live-media-manager.js", ["LiveVideoManager"], {
            console: { log() {}, warn() {}, error() {} },
        });

        // 3a. Non-iterable / null / revoked track lists throw and stop stream tracks.
        const revoked = Proxy.revocable([], {});
        revoked.revoke();
        for (const badList of [null, {}, revoked.proxy]) {
            const t = fakeTrack("video");
            const mgr = new LiveVideoManager({ srcObject: null }, null);
            assert.throws(
                () =>
                    mgr._attach(
                        {
                            getTracks: () => [t],
                            getVideoTracks: () => badList,
                        },
                        false
                    ),
                { name: "TypeError" }
            );
            assert.equal(t.readyState, "ended");
            assert.equal(mgr.stream, null);
        }

        // 3b. [null, trackWithoutAddEventListener, validTrack] attaches and reports validTrack end.
        {
            const endedCalls = [];
            const validTrack = fakeTrack("video");
            const partialTrack = { readyState: "live", stop() {} };
            const mgr = new LiveVideoManager({ srcObject: null }, null);
            mgr.onEnded = (tr) => endedCalls.push(tr);
            const ok = mgr._attach(
                {
                    getTracks: () => [validTrack],
                    getVideoTracks: () => [null, partialTrack, validTrack],
                },
                false
            );
            assert.equal(ok, true);
            validTrack.end();
            assert.deepStrictEqual(endedCalls, [validTrack]);
            assert.equal(mgr.stream, null);
        }

        // 3c. [throwingReadyStateTrack, endedTrack] still detects endedTrack and returns false.
        {
            const endedCalls = [];
            const throwingTrack = {
                get readyState() {
                    throw new Error("readyState boom");
                },
                stop() {},
            };
            const endedTrack = fakeTrack("video");
            endedTrack.readyState = "ended";
            const liveSibling = fakeTrack("video");
            const mgr = new LiveVideoManager({ srcObject: null }, null);
            mgr.onEnded = (tr) => endedCalls.push(tr);
            const ok = mgr._attach(
                {
                    getTracks: () => [endedTrack, liveSibling],
                    getVideoTracks: () => [throwingTrack, endedTrack],
                },
                false
            );
            assert.equal(ok, false);
            assert.equal(liveSibling.readyState, "ended");
            assert.deepStrictEqual(endedCalls, [endedTrack]);
            assert.equal(mgr.stream, null);
        }
    }

    // 4. LiveAudioInputManager.connectMicrophone() and G3RtcWebRtcManager.startMicrophone():
    //    handle null/throwing-readyState/missing-addEventListener entries and malformed lists.
    {
        const contexts = [];
        let nextStream;
        const { LiveAudioInputManager } = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
            console: { log() {}, warn() {}, error() {} },
            setInterval: () => 1,
            clearInterval: () => {},
            AudioContext: class {
                constructor() {
                    this.state = "running";
                    this.closed = false;
                    this.audioWorklet = { addModule: async () => {} };
                    contexts.push(this);
                }
                createMediaStreamSource() {
                    return { connect() {}, disconnect() {} };
                }
                close() {
                    this.closed = true;
                    this.state = "closed";
                    return Promise.resolve();
                }
            },
            AudioWorkletNode: class {
                constructor() {
                    this.port = { onmessage: null };
                }
                disconnect() {}
            },
            navigator: {
                mediaDevices: {
                    getUserMedia: async () => nextStream(),
                },
            },
        });

        // 4a. getAudioTracks() returning null rejects and closes context + stops stream tracks.
        const tBad = fakeTrack("audio");
        nextStream = () => ({ getTracks: () => [tBad], getAudioTracks: () => null });
        const aIn = new LiveAudioInputManager();
        await assert.rejects(() => aIn.connectMicrophone(), { name: "TypeError" });
        assert.equal(contexts[0].closed, true);
        assert.equal(tBad.readyState, "ended");
        assert.equal(aIn.stream, null);

        // 4b. [null, throwingReadyStateWithoutAddEventListener, liveTrack] succeeds and fires onMicrophoneEnded.
        const liveMic = fakeTrack("audio");
        const weirdTrack = {
            get readyState() {
                throw new Error("readyState boom");
            },
        };
        nextStream = () => ({
            getTracks: () => [liveMic],
            getAudioTracks: () => [null, weirdTrack, liveMic],
        });
        let micEnded = 0;
        aIn.onMicrophoneEnded = () => micEnded++;
        await aIn.connectMicrophone();
        liveMic.end();
        assert.equal(micEnded, 1);
        aIn.disconnectMicrophone();
    }

    {
        const replaced = [];
        const liveMic = fakeTrack("audio");
        const partialTrack = { readyState: "live" };
        const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            console: { log() {}, warn() {}, error() {} },
            navigator: {
                mediaDevices: {
                    getUserMedia: async () => ({
                        getTracks: () => [liveMic],
                        getAudioTracks: () => [null, partialTrack, liveMic],
                    }),
                },
            },
        });
        const rtc = new G3RtcWebRtcManager();
        rtc.audioSender = {
            replaceTrack: async (t) => {
                replaced.push(t);
            },
        };
        let ended = 0;
        rtc.onMicrophoneEnded = () => ended++;
        await rtc.startMicrophone();
        // partialTrack is a non-null object (first non-null track); liveMic listener still fires on end.
        assert.deepStrictEqual(replaced, [null, partialTrack]);
        liveMic.end();
        assert.equal(ended, 1);
        rtc.stopMicrophone();
    }

    // 5. onTrackEnded() and stopStreamTracks() handle null, non-iterable, revoked Proxy,
    //    non-function listener, and iterators returning non-object step results without hanging.
    {
        const { onTrackEnded, stopStreamTracks } = loadScript(
            "live-media-manager.js",
            ["onTrackEnded", "stopStreamTracks"],
            { console: { log() {}, warn() {}, error() {} } }
        );
        const revoked = Proxy.revocable([], {});
        revoked.revoke();
        const nonObjStepIterable = {
            [Symbol.iterator]: () => ({
                next: () => 42,
            }),
        };
        const validTrack = fakeTrack("video");
        let fired = 0;

        assert.doesNotThrow(() => onTrackEnded(null, () => {}));
        assert.doesNotThrow(() => onTrackEnded({}, () => {}));
        assert.doesNotThrow(() => onTrackEnded(revoked.proxy, () => {}));
        assert.doesNotThrow(() => onTrackEnded(nonObjStepIterable, () => {}));
        assert.doesNotThrow(() => onTrackEnded([validTrack], null));
        assert.doesNotThrow(() => onTrackEnded([null, { readyState: "live" }, validTrack], () => fired++));
        validTrack.end();
        assert.equal(fired, 1);

        assert.doesNotThrow(() => stopStreamTracks({ getTracks: () => nonObjStepIterable }, "test"));
    }
});

test("connectMicrophone, startMicrophone, and MicLevelMeter.start clean up local resources when resource-field setters throw", async () => {
    function makeTrack(kind = "audio") {
        return {
            kind,
            readyState: "live",
            stopped: 0,
            stop() {
                this.stopped++;
                this.readyState = "ended";
            },
            addEventListener() {},
        };
    }

    function makeStream(track) {
        return {
            getTracks: () => [track],
            getAudioTracks: () => [track],
        };
    }

    // 1. LiveAudioInputManager.connectMicrophone(): throwing this.audioContext and this.stream setters,
    //    frozen instance mid-connect, and throwing rollback accessors.
    {
        // 1a. Throwing this.audioContext setter closes the newly created AudioContext once.
        let ctxClosed = 0;
        const { LiveAudioInputManager } = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
            console: { log() {}, warn() {}, error() {} },
            AudioContext: class {
                constructor() {
                    this.state = "running";
                }
                close() {
                    ctxClosed++;
                    this.state = "closed";
                    return Promise.resolve();
                }
            },
        });
        const mgr = new LiveAudioInputManager();
        Object.defineProperty(mgr, "audioContext", {
            configurable: true,
            get() {
                return null;
            },
            set(v) {
                if (v !== null) throw new Error("audioContext setter boom");
            },
        });
        await assert.rejects(() => mgr.connectMicrophone(), /audioContext setter boom/);
        assert.equal(ctxClosed, 1);

        // Unconditional throwing setter that also stores the context before throwing still closes once and keeps error.
        let storedCtx = null;
        let storedClosed = 0;
        const { LiveAudioInputManager: LiveAudioInputManagerStored } = loadScript(
            "live-media-manager.js",
            ["LiveAudioInputManager"],
            {
                console: { log() {}, warn() {}, error() {} },
                AudioContext: class {
                    constructor() {
                        this.state = "running";
                    }
                    close() {
                        storedClosed++;
                        this.state = "closed";
                        return Promise.resolve();
                    }
                },
            }
        );
        const mgrStored = new LiveAudioInputManagerStored();
        let nonNullSeen = false;
        Object.defineProperty(mgrStored, "audioContext", {
            configurable: true,
            get() {
                return storedCtx;
            },
            set(v) {
                if (v !== null) {
                    nonNullSeen = true;
                    storedCtx = v;
                    throw new Error("store-then-throw audioContext");
                }
                if (nonNullSeen) throw new Error("rollback audioContext boom");
                storedCtx = null;
            },
        });
        await assert.rejects(() => mgrStored.connectMicrophone(), /store-then-throw audioContext/);
        assert.equal(storedClosed, 1);
    }

    {
        // 1b. Throwing this.stream setter stops granted mic tracks, clears this.audioContext, and closes context once.
        let ctxClosed = 0;
        const track = makeTrack("audio");
        const { LiveAudioInputManager } = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
            console: { log() {}, warn() {}, error() {} },
            AudioContext: class {
                constructor() {
                    this.state = "running";
                }
                close() {
                    ctxClosed++;
                    this.state = "closed";
                    return Promise.resolve();
                }
            },
            navigator: {
                mediaDevices: {
                    getUserMedia: async () => makeStream(track),
                },
            },
        });
        const mgr = new LiveAudioInputManager();
        Object.defineProperty(mgr, "stream", {
            configurable: true,
            get() {
                return null;
            },
            set(v) {
                if (v !== null) throw new Error("stream setter boom");
            },
        });
        await assert.rejects(() => mgr.connectMicrophone(), /stream setter boom/);
        assert.equal(track.readyState, "ended");
        assert.equal(track.stopped, 1);
        assert.equal(ctxClosed, 1);
        assert.equal(mgr.audioContext, null);
    }

    {
        // 1c. Freezing LiveAudioInputManager while getUserMedia is pending still stops tracks and closes context.
        let ctxClosed = 0;
        const track = makeTrack("audio");
        let mgr;
        const { LiveAudioInputManager } = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
            console: { log() {}, warn() {}, error() {} },
            AudioContext: class {
                constructor() {
                    this.state = "running";
                }
                close() {
                    ctxClosed++;
                    this.state = "closed";
                    return Promise.resolve();
                }
            },
            navigator: {
                mediaDevices: {
                    getUserMedia: async () => {
                        Object.freeze(mgr);
                        return makeStream(track);
                    },
                },
            },
        });
        mgr = new LiveAudioInputManager();
        await assert.rejects(() => mgr.connectMicrophone(), { name: "TypeError" });
        assert.equal(track.readyState, "ended");
        assert.equal(track.stopped, 1);
        assert.equal(ctxClosed, 1);
    }

    {
        // 1d. Throwing this.audioContext getter during getUserMedia rejection still closes local AudioContext.
        let ctxClosed = 0;
        let failRead = false;
        const { LiveAudioInputManager } = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
            console: { log() {}, warn() {}, error() {} },
            AudioContext: class {
                constructor() {
                    this.state = "running";
                }
                close() {
                    ctxClosed++;
                    this.state = "closed";
                    return Promise.resolve();
                }
            },
            navigator: {
                mediaDevices: {
                    getUserMedia: async () => {
                        failRead = true;
                        throw new Error("mic denied");
                    },
                },
            },
        });
        const mgr = new LiveAudioInputManager();
        let backingCtx = null;
        Object.defineProperty(mgr, "audioContext", {
            configurable: true,
            get() {
                if (failRead) throw new Error("audioContext getter boom");
                return backingCtx;
            },
            set(v) {
                backingCtx = v;
            },
        });
        await assert.rejects(() => mgr.connectMicrophone(), /mic denied/);
        assert.equal(ctxClosed, 1);
    }

    // 2. G3RtcWebRtcManager.startMicrophone(): throwing this.micStream setter, frozen instance, and rollback throws.
    {
        // 2a. Throwing this.micStream setter stops granted mic stream tracks.
        const track = makeTrack("audio");
        const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            console: { log() {}, warn() {}, error() {} },
            navigator: {
                mediaDevices: {
                    getUserMedia: async () => makeStream(track),
                },
            },
        });
        const rtc = new G3RtcWebRtcManager(null);
        Object.defineProperty(rtc, "micStream", {
            configurable: true,
            get() {
                return null;
            },
            set(v) {
                if (v !== null) throw new Error("micStream setter boom");
            },
        });
        await assert.rejects(() => rtc.startMicrophone(), /micStream setter boom/);
        assert.equal(track.readyState, "ended");
        assert.equal(track.stopped, 1);
    }

    {
        // 2b. Freezing G3RtcWebRtcManager while getUserMedia is pending stops tracks without masking TypeError.
        const track = makeTrack("audio");
        let rtc;
        const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            console: { log() {}, warn() {}, error() {} },
            navigator: {
                mediaDevices: {
                    getUserMedia: async () => {
                        Object.freeze(rtc);
                        return makeStream(track);
                    },
                },
            },
        });
        rtc = new G3RtcWebRtcManager(null);
        await assert.rejects(() => rtc.startMicrophone(), { name: "TypeError" });
        assert.equal(track.readyState, "ended");
        assert.equal(track.stopped, 1);
    }

    {
        // 2c. Throwing this.micStream getter during _replaceTrack failure still stops stream tracks and keeps original error.
        const track = makeTrack("audio");
        let failMicRead = false;
        let backingStream = null;
        const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            console: { log() {}, warn() {}, error() {} },
            navigator: {
                mediaDevices: {
                    getUserMedia: async () => makeStream(track),
                },
            },
        });
        const rtc = new G3RtcWebRtcManager(null);
        Object.defineProperty(rtc, "micStream", {
            configurable: true,
            get() {
                if (failMicRead) throw new Error("micStream getter boom");
                return backingStream;
            },
            set(v) {
                backingStream = v;
            },
        });
        rtc.audioSender = {
            replaceTrack: async (nextTrack) => {
                if (!nextTrack) return;
                failMicRead = true;
                throw new Error("replaceTrack boom");
            },
        };
        await assert.rejects(() => rtc.startMicrophone(), /replaceTrack boom/);
        assert.equal(track.readyState, "ended");
        assert.equal(track.stopped, 1);
    }

    // 3. MicLevelMeter.start(): throwing this.context setter, frozen instance after context set, and single close.
    {
        // 3a. Throwing this.context setter closes newly created AudioContext once and emits level 0.
        let ctxClosed = 0;
        const levels = [];
        const { MicLevelMeter } = loadScript("live-media-manager.js", ["MicLevelMeter"], {
            console: { log() {}, warn() {}, error() {} },
            AudioContext: class {
                constructor() {
                    this.state = "running";
                }
                close() {
                    ctxClosed++;
                    this.state = "closed";
                    return Promise.resolve();
                }
            },
        });
        const meter = new MicLevelMeter((level) => levels.push(level));
        Object.defineProperty(meter, "context", {
            configurable: true,
            get() {
                return null;
            },
            set(v) {
                if (v !== null) throw new Error("context setter boom");
            },
        });
        assert.throws(() => meter.start(makeStream(makeTrack("audio"))), /context setter boom/);
        assert.equal(ctxClosed, 1);
        assert.deepStrictEqual(levels, [0, 0]);
    }

    {
        // 3b. Store-then-throw this.context setter (where null rollback also throws) closes AudioContext once.
        let ctxClosed = 0;
        let stored = null;
        let nonNullSeen = false;
        const { MicLevelMeter } = loadScript("live-media-manager.js", ["MicLevelMeter"], {
            console: { log() {}, warn() {}, error() {} },
            AudioContext: class {
                constructor() {
                    this.state = "running";
                }
                close() {
                    ctxClosed++;
                    // Intentionally do not update state to verify single close.
                    return Promise.resolve();
                }
            },
        });
        const meter = new MicLevelMeter();
        Object.defineProperty(meter, "context", {
            configurable: true,
            get() {
                return stored;
            },
            set(v) {
                if (v !== null) {
                    nonNullSeen = true;
                    stored = v;
                    throw new Error("store-then-throw context");
                }
                if (nonNullSeen) throw new Error("rollback context boom");
                stored = null;
            },
        });
        assert.throws(() => meter.start(makeStream(makeTrack("audio"))), /store-then-throw context/);
        assert.equal(ctxClosed, 1);
    }

    {
        // 3c. Freezing MicLevelMeter inside createAnalyser() before throwing still closes AudioContext once.
        let ctxClosed = 0;
        let meter;
        const { MicLevelMeter } = loadScript("live-media-manager.js", ["MicLevelMeter"], {
            console: { log() {}, warn() {}, error() {} },
            AudioContext: class {
                constructor() {
                    this.state = "running";
                }
                createAnalyser() {
                    Object.freeze(meter);
                    throw new Error("analyser boom");
                }
                close() {
                    ctxClosed++;
                    return Promise.resolve();
                }
            },
        });
        meter = new MicLevelMeter();
        assert.throws(() => meter.start(makeStream(makeTrack("audio"))), /analyser boom/);
        assert.equal(ctxClosed, 1);
    }

    {
        // 3d. Normal createAnalyser() throw with a mock AudioContext whose close() leaves state='running' closes once.
        let ctxClosed = 0;
        const { MicLevelMeter } = loadScript("live-media-manager.js", ["MicLevelMeter"], {
            console: { log() {}, warn() {}, error() {} },
            AudioContext: class {
                constructor() {
                    this.state = "running";
                }
                createAnalyser() {
                    throw new Error("plain analyser boom");
                }
                close() {
                    ctxClosed++;
                    return Promise.resolve();
                }
            },
        });
        const meter = new MicLevelMeter();
        assert.throws(() => meter.start(makeStream(makeTrack("audio"))), /plain analyser boom/);
        assert.equal(ctxClosed, 1);
        assert.equal(meter.context, null);
    }
});

test("LiveFrameSource._attach, LiveVideoOutputManager.initMediaSource, and G3RtcWebRtcManager.initiateSession clean up on throwing resource-field setters", async () => {
    const makeVideoTrack = (readyState = "live") => {
        const track = {
            kind: "video",
            readyState,
            stopped: 0,
            addEventListener() {},
            stop() {
                this.stopped++;
                this.readyState = "ended";
            },
        };
        return track;
    };
    const makeStream = (...tracks) => ({
        getTracks: () => tracks,
        getVideoTracks: () => tracks.filter((t) => t.kind === "video"),
        getAudioTracks: () => tracks.filter((t) => t.kind === "audio"),
    });

    // 1. LiveFrameSource._attach(): throwing this.stream setter, frozen instance, rollback throws, and single stop.
    {
        // 1a. Throwing this.stream setter stops video tracks and rethrows original error.
        const { LiveVideoManager } = loadScript("live-media-manager.js", ["LiveVideoManager"], {
            console: { log() {}, warn() {}, error() {} },
        });
        const mgr = new LiveVideoManager(null, null);
        Object.defineProperty(mgr, "stream", {
            configurable: true,
            get() {
                return null;
            },
            set(v) {
                if (v !== null) throw new Error("stream setter boom");
            },
        });
        const track = makeVideoTrack();
        assert.throws(() => mgr._attach(makeStream(track), false), /stream setter boom/);
        assert.equal(track.stopped, 1);
        assert.equal(track.readyState, "ended");
    }

    {
        // 1b. Frozen LiveFrameSource stops video tracks and rethrows TypeError.
        const { LiveVideoManager } = loadScript("live-media-manager.js", ["LiveVideoManager"], {
            console: { log() {}, warn() {}, error() {} },
        });
        const mgr = Object.freeze(new LiveVideoManager(null, null));
        const track = makeVideoTrack();
        assert.throws(() => mgr._attach(makeStream(track), false), { name: "TypeError" });
        assert.equal(track.stopped, 1);
    }

    {
        // 1c. Store-then-throw this.stream setter with failing _detach() rollback still stops tracks once and keeps original error.
        const { LiveVideoManager } = loadScript("live-media-manager.js", ["LiveVideoManager"], {
            console: { log() {}, warn() {}, error() {} },
        });
        const mgr = new LiveVideoManager(null, null);
        let stored = null;
        Object.defineProperty(mgr, "stream", {
            configurable: true,
            get() {
                return stored;
            },
            set(v) {
                if (v !== null) {
                    stored = v;
                    throw new Error("store-then-throw stream");
                }
                throw new Error("rollback stream null boom");
            },
        });
        const track = makeVideoTrack();
        assert.throws(() => mgr._attach(makeStream(track), false), /store-then-throw stream/);
        assert.equal(track.stopped, 1);
    }

    {
        // 1d. Throwing this.stream getter in catch still stops tracks and keeps original preview error.
        const { LiveVideoManager } = loadScript("live-media-manager.js", ["LiveVideoManager"], {
            console: { log() {}, warn() {}, error() {} },
        });
        let failRead = false;
        let stored = null;
        const preview = {};
        Object.defineProperty(preview, "srcObject", {
            set() {
                failRead = true;
                throw new Error("srcObject boom");
            },
        });
        const mgr = new LiveVideoManager(preview, null);
        Object.defineProperty(mgr, "stream", {
            configurable: true,
            get() {
                if (failRead) throw new Error("stream getter boom");
                return stored;
            },
            set(v) {
                stored = v;
            },
        });
        const track = makeVideoTrack();
        assert.throws(() => mgr._attach(makeStream(track), false), /srcObject boom/);
        assert.equal(track.stopped, 1);
    }

    {
        // 1e. Ended video track when _detach() override throws falls back to prototype _detach(),
        //     stops both prior and new stream tracks, fires onEnded, and returns false.
        const { LiveVideoManager } = loadScript("live-media-manager.js", ["LiveVideoManager"], {
            console: { log() {}, warn() {}, error() {} },
        });
        const mgr = new LiveVideoManager(null, null);
        const priorTrack = makeVideoTrack("live");
        mgr.stream = makeStream(priorTrack);
        mgr._detach = () => {
            throw new Error("detach boom");
        };
        const endedCalls = [];
        mgr.onEnded = (track) => endedCalls.push(track);
        const endedTrack = makeVideoTrack("ended");
        const liveTrack = makeVideoTrack("live");
        assert.equal(mgr._attach(makeStream(endedTrack, liveTrack), false), false);
        assert.equal(mgr.stream, null);
        assert.equal(priorTrack.stopped, 1);
        assert.equal(endedTrack.stopped, 1);
        assert.equal(liveTrack.stopped, 1);
        assert.deepEqual(endedCalls, [endedTrack]);
    }

    {
        // 1f. Normal preview error detaches cleanly and stops video tracks exactly once.
        const { LiveVideoManager } = loadScript("live-media-manager.js", ["LiveVideoManager"], {
            console: { log() {}, warn() {}, error() {} },
        });
        const preview = {};
        Object.defineProperty(preview, "srcObject", {
            set() {
                throw new Error("plain srcObject boom");
            },
        });
        const mgr = new LiveVideoManager(preview, null);
        const track = makeVideoTrack();
        assert.throws(() => mgr._attach(makeStream(track), false), /plain srcObject boom/);
        assert.equal(track.stopped, 1);
        assert.equal(mgr.stream, null);
    }

    // 2. LiveVideoOutputManager.initMediaSource(): throwing mediaSource/objectUrl setters and frozen instance revoke blob URL.
    const makeVideoOutputHarness = (onCreateObjectUrl) => {
        const revoked = [];
        let nextUrlId = 1;
        const video = {
            style: {},
            src: "",
            addEventListener() {},
            removeAttribute() {},
            play() {
                return Promise.resolve();
            },
        };
        class FakeMediaSource {
            static isTypeSupported() {
                return true;
            }
            addEventListener() {}
        }
        const ctx = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
            console: { log() {}, warn() {}, error() {} },
            document: {
                getElementById(id) {
                    return id === "video_player" ? video : null;
                },
            },
            MediaSource: FakeMediaSource,
            URL: {
                createObjectURL(ms) {
                    const url = `blob:test-${nextUrlId++}`;
                    if (onCreateObjectUrl) onCreateObjectUrl(url, ms);
                    return url;
                },
                revokeObjectURL(url) {
                    revoked.push(url);
                },
            },
        });
        return { LiveVideoOutputManager: ctx.LiveVideoOutputManager, revoked, video };
    };

    {
        // 2a. Throwing this.mediaSource setter revokes newly created blob URL and rethrows original error.
        const { LiveVideoOutputManager, revoked } = makeVideoOutputHarness();
        const mgr = new LiveVideoOutputManager();
        Object.defineProperty(mgr, "mediaSource", {
            configurable: true,
            get() {
                return null;
            },
            set(v) {
                if (v !== null) throw new Error("mediaSource setter boom");
            },
        });
        assert.throws(() => mgr.initMediaSource(), /mediaSource setter boom/);
        assert.deepStrictEqual(revoked, ["blob:test-1"]);
        assert.equal(mgr.objectUrl, null);
    }

    {
        // 2b. Throwing this.objectUrl setter resets this.mediaSource, revokes blob URL, and rethrows original error.
        const { LiveVideoOutputManager, revoked } = makeVideoOutputHarness();
        const mgr = new LiveVideoOutputManager();
        Object.defineProperty(mgr, "objectUrl", {
            configurable: true,
            get() {
                return null;
            },
            set(v) {
                if (v !== null) throw new Error("objectUrl setter boom");
            },
        });
        assert.throws(() => mgr.initMediaSource(), /objectUrl setter boom/);
        assert.deepStrictEqual(revoked, ["blob:test-1"]);
        assert.equal(mgr.mediaSource, null);
    }

    {
        // 2c. Store-then-throw this.mediaSource setter with throwing rollback still revokes blob URL and keeps original error.
        const { LiveVideoOutputManager, revoked } = makeVideoOutputHarness();
        const mgr = new LiveVideoOutputManager();
        let storedMs = null;
        let seenNonNull = false;
        Object.defineProperty(mgr, "mediaSource", {
            configurable: true,
            get() {
                if (seenNonNull) throw new Error("mediaSource rollback getter boom");
                return storedMs;
            },
            set(v) {
                if (v !== null) {
                    seenNonNull = true;
                    storedMs = v;
                    throw new Error("store-then-throw mediaSource");
                }
                storedMs = null;
            },
        });
        assert.throws(() => mgr.initMediaSource(), /store-then-throw mediaSource/);
        assert.deepStrictEqual(revoked, ["blob:test-1"]);
    }

    {
        // 2d. Freezing LiveVideoOutputManager inside URL.createObjectURL() revokes blob URL and rethrows TypeError.
        let mgr;
        const { LiveVideoOutputManager, revoked } = makeVideoOutputHarness(() => {
            Object.freeze(mgr);
        });
        mgr = new LiveVideoOutputManager();
        assert.throws(() => mgr.initMediaSource(), { name: "TypeError" });
        assert.deepStrictEqual(revoked, ["blob:test-1"]);
    }

    // 3. G3RtcWebRtcManager.initiateSession(): throwing pc/dataChannel setters, frozen instance, and close() failure fallback.
    const makeRtcHarness = (hooks = {}) => {
        const createdPcs = [];
        const createdChannels = [];
        class FakePeerConnection {
            constructor() {
                this.closed = 0;
                this.iceGatheringState = "complete";
                this.localDescription = { sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:0" };
                createdPcs.push(this);
                if (hooks.onCreatePc) hooks.onCreatePc(this);
            }
            createDataChannel(label) {
                const ch = {
                    label,
                    closed: 0,
                    close() {
                        this.closed++;
                    },
                };
                createdChannels.push(ch);
                return ch;
            }
            addTransceiver(kind) {
                return {
                    mid: kind === "audio" ? "0" : "1",
                    sender: {
                        replaceTrack: async () => {},
                    },
                    receiver: {
                        track: { kind },
                    },
                };
            }
            async setLocalDescription() {
                if (hooks.onSetLocalDescription) return await hooks.onSetLocalDescription(this);
            }
            close() {
                this.closed++;
            }
        }
        class FakeMediaStream {
            constructor() {
                this.id = "remote-stream";
                this.tracks = [];
            }
            addTrack(track) {
                this.tracks.push(track);
            }
        }
        const ctx = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            console: { log() {}, warn() {}, error() {} },
            RTCPeerConnection: FakePeerConnection,
            MediaStream: FakeMediaStream,
            randomId: () => "group-1",
            setTimeout,
            clearTimeout,
            setInterval,
            clearInterval,
        });
        return { G3RtcWebRtcManager: ctx.G3RtcWebRtcManager, createdPcs, createdChannels };
    };

    {
        // 3a. Throwing this.pc setter closes newly created RTCPeerConnection once and rejects with original error.
        const { G3RtcWebRtcManager, createdPcs } = makeRtcHarness();
        const rtc = new G3RtcWebRtcManager(null);
        Object.defineProperty(rtc, "pc", {
            configurable: true,
            get() {
                return null;
            },
            set(v) {
                if (v !== null) throw new Error("pc setter boom");
            },
        });
        await assert.rejects(() => rtc.initiateSession(), /pc setter boom/);
        assert.equal(createdPcs.length, 1);
        assert.equal(createdPcs[0].closed, 1);
    }

    {
        // 3b. Store-then-throw this.pc setter (with throwing null rollback) closes pc once and keeps original error.
        const { G3RtcWebRtcManager, createdPcs } = makeRtcHarness();
        const rtc = new G3RtcWebRtcManager(null);
        let storedPc = null;
        let seenNonNull = false;
        Object.defineProperty(rtc, "pc", {
            configurable: true,
            get() {
                return storedPc;
            },
            set(v) {
                if (v !== null) {
                    seenNonNull = true;
                    storedPc = v;
                    throw new Error("store-then-throw pc");
                }
                if (seenNonNull) throw new Error("pc rollback boom");
                storedPc = null;
            },
        });
        await assert.rejects(() => rtc.initiateSession(), /store-then-throw pc/);
        assert.equal(createdPcs.length, 1);
        assert.equal(createdPcs[0].closed, 1);
    }

    {
        // 3c. Freezing G3RtcWebRtcManager inside RTCPeerConnection constructor closes pc once and rejects with TypeError.
        let rtc;
        const { G3RtcWebRtcManager, createdPcs } = makeRtcHarness({
            onCreatePc() {
                Object.freeze(rtc);
            },
        });
        rtc = new G3RtcWebRtcManager(null);
        await assert.rejects(() => rtc.initiateSession(), { name: "TypeError" });
        assert.equal(createdPcs.length, 1);
        assert.equal(createdPcs[0].closed, 1);
    }

    {
        // 3d. Throwing this.dataChannel setter closes both createdDataChannel and pc once and preserves original error.
        const { G3RtcWebRtcManager, createdPcs, createdChannels } = makeRtcHarness();
        const rtc = new G3RtcWebRtcManager(null);
        Object.defineProperty(rtc, "dataChannel", {
            configurable: true,
            get() {
                return null;
            },
            set(v) {
                if (v !== null) throw new Error("dataChannel setter boom");
            },
        });
        await assert.rejects(() => rtc.initiateSession(), /dataChannel setter boom/);
        assert.equal(createdChannels.length, 1);
        assert.equal(createdChannels[0].closed, 1);
        assert.equal(createdPcs.length, 1);
        assert.equal(createdPcs[0].closed, 1);
        assert.equal(rtc.pc, null);
    }

    {
        // 3e. setLocalDescription failure where close() throws before closing pc still closes dataChannel and pc once.
        let failCloseField = false;
        const { G3RtcWebRtcManager, createdPcs, createdChannels } = makeRtcHarness({
            onSetLocalDescription() {
                failCloseField = true;
                throw new Error("sld boom");
            },
        });
        const rtc = new G3RtcWebRtcManager(null);
        let hasConnected = false;
        Object.defineProperty(rtc, "hasConnected", {
            configurable: true,
            get() {
                return hasConnected;
            },
            set(v) {
                if (failCloseField) throw new Error("hasConnected setter boom");
                hasConnected = v;
            },
        });
        await assert.rejects(() => rtc.initiateSession(), /sld boom/);
        assert.equal(createdChannels.length, 1);
        assert.equal(createdChannels[0].closed, 1);
        assert.equal(createdPcs.length, 1);
        assert.equal(createdPcs[0].closed, 1);
        assert.equal(rtc.pc, null);
        assert.equal(rtc.dataChannel, null);
    }

    {
        // 3f. setLocalDescription failure where close() throws AFTER closing pc does NOT double-close pc or dataChannel.
        let failAfterPcClose = false;
        const { G3RtcWebRtcManager, createdPcs, createdChannels } = makeRtcHarness({
            onSetLocalDescription() {
                failAfterPcClose = true;
                throw new Error("sld boom after close");
            },
        });
        const rtc = new G3RtcWebRtcManager(null);
        let audioSender = null;
        Object.defineProperty(rtc, "audioSender", {
            configurable: true,
            get() {
                return audioSender;
            },
            set(v) {
                if (failAfterPcClose && v === null) throw new Error("audioSender null boom");
                audioSender = v;
            },
        });
        await assert.rejects(() => rtc.initiateSession(), /sld boom after close/);
        assert.equal(createdChannels.length, 1);
        assert.equal(createdChannels[0].closed, 1);
        assert.equal(createdPcs.length, 1);
        assert.equal(createdPcs[0].closed, 1);
        assert.equal(rtc.pc, null);
        assert.equal(rtc.dataChannel, null);
    }

    {
        // 3g. Superseded initiateSession() (close() called mid-await) does not double-close pc or dataChannel.
        let rtc;
        const { G3RtcWebRtcManager, createdPcs, createdChannels } = makeRtcHarness({
            onSetLocalDescription() {
                rtc.close({ keepLocalMedia: true });
            },
        });
        rtc = new G3RtcWebRtcManager(null);
        await assert.rejects(() => rtc.initiateSession(), /WebRTC session was closed/);
        assert.equal(createdChannels.length, 1);
        assert.equal(createdChannels[0].closed, 1);
        assert.equal(createdPcs.length, 1);
        assert.equal(createdPcs[0].closed, 1);
    }
});

test("timer and animation-frame setters cancel scheduled handles and preserve cleanup on throw", async () => {
    // 1. LiveAudioInputManager.connectMicrophone() & disconnectMicrophone(): throwing this.interval setter.
    const makeAudioInputHarness = ({ firstId = 0, throwClear = false } = {}) => {
        let nextId = firstId;
        const scheduled = [];
        const cleared = [];
        const contexts = [];
        const processors = [];
        const tracks = [];

        class FakeAudioContext {
            constructor() {
                this.state = "running";
                this.closed = 0;
                this.audioWorklet = {
                    addModule: async () => {},
                };
                contexts.push(this);
            }
            createMediaStreamSource() {
                return { connect() {} };
            }
            close() {
                this.closed++;
                this.state = "closed";
                return Promise.resolve();
            }
        }

        class FakeAudioWorkletNode {
            constructor() {
                this.port = { onmessage: null };
                this.disconnected = 0;
                processors.push(this);
            }
            disconnect() {
                this.disconnected++;
            }
        }

        const makeStream = () => {
            const track = {
                readyState: "live",
                stopped: 0,
                addEventListener() {},
                stop() {
                    this.stopped++;
                    this.readyState = "ended";
                },
            };
            tracks.push(track);
            return {
                getTracks: () => [track],
                getAudioTracks: () => [track],
            };
        };

        const { LiveAudioInputManager } = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
            AudioContext: FakeAudioContext,
            AudioWorkletNode: FakeAudioWorkletNode,
            navigator: {
                mediaDevices: {
                    getUserMedia: async () => makeStream(),
                },
            },
            setInterval: (fn) => {
                const id = nextId++;
                scheduled.push({ id, fn });
                return id;
            },
            clearInterval: (id) => {
                cleared.push(id);
                if (throwClear) throw new Error("clearInterval boom");
            },
            console: { log() {}, warn() {}, error() {} },
        });
        return { LiveAudioInputManager, scheduled, cleared, contexts, processors, tracks };
    };

    {
        // 1a. Non-null throwing this.interval setter (including timer ID 0) clears interval and tears down mic.
        const h = makeAudioInputHarness({ firstId: 0 });
        const mgr = new h.LiveAudioInputManager();
        Object.defineProperty(mgr, "interval", {
            configurable: true,
            get() {
                return null;
            },
            set(v) {
                if (v !== null) throw new Error("interval setter boom");
            },
        });
        await assert.rejects(() => mgr.connectMicrophone(), /interval setter boom/);
        assert.deepEqual(h.scheduled.map((s) => s.id), [0]);
        assert.deepEqual(h.cleared, [0]);
        assert.equal(h.tracks[0].stopped, 1);
        assert.equal(h.processors[0].disconnected, 1);
        assert.equal(h.processors[0].port.onmessage, null);
        assert.equal(h.contexts[0].closed, 1);
        assert.equal(mgr.stream, null);
        assert.equal(mgr.processor, null);
        assert.equal(mgr.audioContext, null);
    }

    {
        // 1b. All-writes throwing this.interval setter does not abort disconnectMicrophone() or mask the original error.
        const h = makeAudioInputHarness({ firstId: 7 });
        const mgr = new h.LiveAudioInputManager();
        Object.defineProperty(mgr, "interval", {
            configurable: true,
            get() {
                return null;
            },
            set() {
                throw new Error("all-writes interval boom");
            },
        });
        await assert.rejects(() => mgr.connectMicrophone(), /all-writes interval boom/);
        assert.deepEqual(h.cleared, [7]);
        assert.equal(h.tracks[0].stopped, 1);
        assert.equal(h.processors[0].disconnected, 1);
        assert.equal(h.contexts[0].closed, 1);
        assert.equal(mgr.stream, null);
        assert.equal(mgr.audioContext, null);
    }

    {
        // 1c. Backing-store-before-throw clears stored interval and calls clearInterval() once.
        const h = makeAudioInputHarness({ firstId: 11 });
        const mgr = new h.LiveAudioInputManager();
        let stored = null;
        Object.defineProperty(mgr, "interval", {
            configurable: true,
            get() {
                return stored;
            },
            set(v) {
                stored = v;
                if (v !== null) throw new Error("store-then-throw interval");
            },
        });
        await assert.rejects(() => mgr.connectMicrophone(), /store-then-throw interval/);
        assert.deepEqual(h.cleared, [11]);
        assert.equal(stored, null);
        assert.equal(h.tracks[0].stopped, 1);
        assert.equal(h.contexts[0].closed, 1);
    }

    {
        // 1d. Throwing clearInterval() during rollback does not mask the original setter error.
        const h = makeAudioInputHarness({ firstId: 0, throwClear: true });
        const mgr = new h.LiveAudioInputManager();
        Object.defineProperty(mgr, "interval", {
            configurable: true,
            get() {
                return null;
            },
            set() {
                throw new Error("original interval error");
            },
        });
        await assert.rejects(() => mgr.connectMicrophone(), /original interval error/);
        assert.deepEqual(h.cleared, [0]);
        assert.equal(h.tracks[0].stopped, 1);
        assert.equal(h.contexts[0].closed, 1);
    }

    // 2. MicLevelMeter.start(), onFrame(), and stop(): throwing this.frame setter.
    const makeMeterHarness = ({ firstId = 0, throwCancel = false } = {}) => {
        let nextId = firstId;
        const scheduled = [];
        const cancelled = [];
        const contexts = [];
        const errors = [];

        class FakeAudioContext {
            constructor() {
                this.state = "running";
                this.closed = 0;
                contexts.push(this);
            }
            createAnalyser() {
                return {
                    fftSize: 512,
                    getFloatTimeDomainData(arr) {
                        arr.fill(0.1);
                    },
                };
            }
            createMediaStreamSource() {
                return { connect() {} };
            }
            close() {
                this.closed++;
                this.state = "closed";
                return Promise.resolve();
            }
        }

        const { MicLevelMeter } = loadScript("live-media-manager.js", ["MicLevelMeter"], {
            AudioContext: FakeAudioContext,
            Float32Array,
            requestAnimationFrame: (fn) => {
                const id = nextId++;
                scheduled.push({ id, fn });
                return id;
            },
            cancelAnimationFrame: (id) => {
                cancelled.push(id);
                if (throwCancel) throw new Error("cancelAnimationFrame boom");
            },
            console: { log() {}, warn() {}, error: (...args) => errors.push(args.join(" ")) },
        });
        return { MicLevelMeter, scheduled, cancelled, contexts, errors };
    };

    {
        // 2a. Throwing this.frame setter on all writes during start() (including rAF ID 0) cancels frame, closes context, and emits 0.
        const h = makeMeterHarness({ firstId: 0 });
        const levels = [];
        const meter = new h.MicLevelMeter((level) => levels.push(level));
        Object.defineProperty(meter, "frame", {
            configurable: true,
            get() {
                return null;
            },
            set() {
                throw new Error("frame setter boom");
            },
        });
        assert.throws(() => meter.start({}), /frame setter boom/);
        assert.deepEqual(h.scheduled.map((s) => s.id), [0]);
        assert.deepEqual(h.cancelled, [0]);
        assert.equal(h.contexts[0].closed, 1);
        assert.equal(meter.context, null);
        assert.equal(levels.at(-1), 0);
    }

    {
        // 2b. Throwing this.frame setter on a later onFrame tick cancels the newly scheduled frame and stops the meter cleanly.
        const h = makeMeterHarness({ firstId: 3 });
        const levels = [];
        const meter = new h.MicLevelMeter((level) => levels.push(level));
        let stored = null;
        let failFrameWrites = false;
        Object.defineProperty(meter, "frame", {
            configurable: true,
            get() {
                return stored;
            },
            set(v) {
                if (failFrameWrites) throw new Error("tick frame setter boom");
                stored = v;
            },
        });
        meter.start({});
        assert.equal(h.scheduled.length, 1);
        assert.equal(stored, 3);
        failFrameWrites = true;
        h.scheduled[0].fn();
        assert.equal(h.scheduled.length, 2);
        assert.deepEqual(h.cancelled, [4, 3]);
        assert.equal(h.contexts[0].closed, 1);
        assert.equal(meter.context, null);
        assert.equal(levels.at(-1), 0);
        assert.ok(h.errors.some((msg) => msg.includes("Error in MicLevelMeter tick:")));
    }

    {
        // 2c. Backing-store-before-throw cancels frame once and clears backing store.
        const h = makeMeterHarness({ firstId: 5 });
        const meter = new h.MicLevelMeter(() => {});
        let stored = null;
        Object.defineProperty(meter, "frame", {
            configurable: true,
            get() {
                return stored;
            },
            set(v) {
                stored = v;
                if (v !== null) throw new Error("store-then-throw frame");
            },
        });
        assert.throws(() => meter.start({}), /store-then-throw frame/);
        assert.deepEqual(h.cancelled, [5]);
        assert.equal(stored, null);
        assert.equal(h.contexts[0].closed, 1);
    }

    {
        // 2d. Throwing cancelAnimationFrame() during rollback does not mask the original setter error.
        const h = makeMeterHarness({ firstId: 0, throwCancel: true });
        const meter = new h.MicLevelMeter(() => {});
        Object.defineProperty(meter, "frame", {
            configurable: true,
            get() {
                return null;
            },
            set() {
                throw new Error("original frame error");
            },
        });
        assert.throws(() => meter.start({}), /original frame error/);
        assert.deepEqual(h.cancelled, [0]);
        assert.equal(h.contexts[0].closed, 1);
    }

    // 3. LiveFrameSource.startSendingFrames(), _attach(), and _detach(): throwing this.interval setter.
    const makeVideoHarness = ({ firstId = 0, throwClear = false } = {}) => {
        let nextId = firstId;
        const scheduled = [];
        const cleared = [];
        const { LiveVideoManager } = loadScript("live-media-manager.js", ["LiveVideoManager"], {
            setInterval: (fn) => {
                const id = nextId++;
                scheduled.push({ id, fn });
                return id;
            },
            clearInterval: (id) => {
                cleared.push(id);
                if (throwClear) throw new Error("clearInterval boom");
            },
            console: { log() {}, warn() {}, error() {} },
        });
        const makeStream = () => {
            const track = {
                readyState: "live",
                stopped: 0,
                addEventListener() {},
                stop() {
                    this.stopped++;
                    this.readyState = "ended";
                },
            };
            return {
                track,
                getTracks: () => [track],
                getVideoTracks: () => [track],
            };
        };
        return { LiveVideoManager, scheduled, cleared, makeStream };
    };

    {
        // 3a. Direct startSendingFrames() clears interval (including ID 0), handles backing-store-before-throw, and isolates clearInterval throws.
        const h1 = makeVideoHarness({ firstId: 0 });
        const mgr1 = new h1.LiveVideoManager(null, null);
        mgr1.stream = h1.makeStream();
        Object.defineProperty(mgr1, "interval", {
            configurable: true,
            get() {
                return null;
            },
            set() {
                throw new Error("video interval setter boom");
            },
        });
        assert.throws(() => mgr1.startSendingFrames(), /video interval setter boom/);
        assert.deepEqual(h1.cleared, [0]);

        const h2 = makeVideoHarness({ firstId: 9 });
        const mgr2 = new h2.LiveVideoManager(null, null);
        mgr2.stream = h2.makeStream();
        let stored = null;
        Object.defineProperty(mgr2, "interval", {
            configurable: true,
            get() {
                return stored;
            },
            set(v) {
                stored = v;
                if (v !== null) throw new Error("video store-then-throw");
            },
        });
        assert.throws(() => mgr2.startSendingFrames(), /video store-then-throw/);
        assert.deepEqual(h2.cleared, [9]);
        assert.equal(stored, null);

        const h3 = makeVideoHarness({ firstId: 0, throwClear: true });
        const mgr3 = new h3.LiveVideoManager(null, null);
        mgr3.stream = h3.makeStream();
        Object.defineProperty(mgr3, "interval", {
            configurable: true,
            get() {
                return null;
            },
            set() {
                throw new Error("original video interval error");
            },
        });
        assert.throws(() => mgr3.startSendingFrames(), /original video interval error/);
        assert.deepEqual(h3.cleared, [0]);
    }

    {
        // 3b. _attach(stream, true) with all-writes throwing this.interval setter clears interval, detaches stream & preview, and stops tracks.
        const h = makeVideoHarness({ firstId: 4 });
        const preview = { srcObject: null };
        const mgr = new h.LiveVideoManager(preview, null);
        Object.defineProperty(mgr, "interval", {
            configurable: true,
            get() {
                return null;
            },
            set() {
                throw new Error("attach interval setter boom");
            },
        });
        const stream = h.makeStream();
        assert.throws(() => mgr._attach(stream, true), /attach interval setter boom/);
        assert.deepEqual(h.cleared, [4]);
        assert.equal(mgr.stream, null);
        assert.equal(preview.srcObject, null);
        assert.equal(stream.track.stopped, 1);
    }

    {
        // 3c. _detach() on a frozen idle LiveFrameSource does not throw on non-writable this.interval.
        const h = makeVideoHarness();
        const mgr = Object.freeze(new h.LiveVideoManager(null, null));
        assert.doesNotThrow(() => mgr._detach());
    }

    // 4 & 5. G3RtcWebRtcManager.startStatsPolling(), stopStatsPolling(), completeSession(), and clearConnectTimer().
    const makeWebRtcTimerHarness = ({
        firstIntervalId = 0,
        firstTimeoutId = 0,
        throwClearInterval = false,
        throwClearTimeout = false,
    } = {}) => {
        let nextIntervalId = firstIntervalId;
        let nextTimeoutId = firstTimeoutId;
        const intervals = [];
        const clearedIntervals = [];
        const timeouts = [];
        const clearedTimeouts = [];

        const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            performance: { now: () => 1000 },
            setInterval: (fn, ms) => {
                const id = nextIntervalId++;
                intervals.push({ id, fn, ms });
                return id;
            },
            clearInterval: (id) => {
                clearedIntervals.push(id);
                if (throwClearInterval) throw new Error("clearInterval boom");
            },
            setTimeout: (fn, ms) => {
                const id = nextTimeoutId++;
                timeouts.push({ id, fn, ms });
                return id;
            },
            clearTimeout: (id) => {
                clearedTimeouts.push(id);
                if (throwClearTimeout) throw new Error("clearTimeout boom");
            },
            console: { log() {}, warn() {}, error() {} },
        });
        return { G3RtcWebRtcManager, intervals, clearedIntervals, timeouts, clearedTimeouts };
    };

    {
        // 4a. Throwing this.statsInterval setter on all writes (including ID 0) clears interval and allows close() to finish teardown.
        const h = makeWebRtcTimerHarness({ firstIntervalId: 0 });
        const rtc = new h.G3RtcWebRtcManager(null);
        const pc = { closed: 0, close() { this.closed++; } };
        const dc = { closed: 0, close() { this.closed++; } };
        rtc.pc = pc;
        rtc.dataChannel = dc;
        Object.defineProperty(rtc, "statsInterval", {
            configurable: true,
            get() {
                return null;
            },
            set() {
                throw new Error("statsInterval setter boom");
            },
        });
        assert.throws(() => rtc.startStatsPolling(), /statsInterval setter boom/);
        assert.deepEqual(h.clearedIntervals, [0]);
        assert.doesNotThrow(() => rtc.close());
        assert.equal(dc.closed, 1);
        assert.equal(pc.closed, 1);
    }

    {
        // 4b. Backing-store-before-throw clears stored statsInterval once, and throwing clearInterval does not mask setter error.
        const h1 = makeWebRtcTimerHarness({ firstIntervalId: 6 });
        const rtc1 = new h1.G3RtcWebRtcManager(null);
        let stored = null;
        Object.defineProperty(rtc1, "statsInterval", {
            configurable: true,
            get() {
                return stored;
            },
            set(v) {
                stored = v;
                if (v !== null) throw new Error("stats store-then-throw");
            },
        });
        assert.throws(() => rtc1.startStatsPolling(), /stats store-then-throw/);
        assert.deepEqual(h1.clearedIntervals, [6]);
        assert.equal(stored, null);

        const h2 = makeWebRtcTimerHarness({ firstIntervalId: 0, throwClearInterval: true });
        const rtc2 = new h2.G3RtcWebRtcManager(null);
        Object.defineProperty(rtc2, "statsInterval", {
            configurable: true,
            get() {
                return null;
            },
            set() {
                throw new Error("original stats error");
            },
        });
        assert.throws(() => rtc2.startStatsPolling(), /original stats error/);
        assert.deepEqual(h2.clearedIntervals, [0]);
    }

    {
        // 5a. completeSession() throwing this.connectTimer setter on all writes (including ID 0) clears timeout and lets close() tear down cleanly.
        const h = makeWebRtcTimerHarness({ firstIntervalId: 10, firstTimeoutId: 0 });
        const rtc = new h.G3RtcWebRtcManager(null);
        const pc = {
            connectionState: "connecting",
            closed: 0,
            setRemoteDescription: async () => {},
            close() {
                this.closed++;
            },
        };
        const dc = { closed: 0, close() { this.closed++; } };
        rtc.pc = pc;
        rtc.dataChannel = dc;
        Object.defineProperty(rtc, "connectTimer", {
            configurable: true,
            get() {
                return null;
            },
            set() {
                throw new Error("connectTimer setter boom");
            },
        });
        await assert.rejects(() => rtc.completeSession("v=0\r\n"), /connectTimer setter boom/);
        assert.deepEqual(h.clearedTimeouts, [0]);
        assert.doesNotThrow(() => rtc.close());
        assert.deepEqual(h.clearedIntervals, [10]);
        assert.equal(dc.closed, 1);
        assert.equal(pc.closed, 1);
    }

    {
        // 5b. completeSession() backing-store-before-throw clears connectTimer once, and throwing clearTimeout does not mask setter error.
        const h1 = makeWebRtcTimerHarness({ firstTimeoutId: 12 });
        const rtc1 = new h1.G3RtcWebRtcManager(null);
        rtc1.pc = { connectionState: "connecting", setRemoteDescription: async () => {} };
        let stored = null;
        Object.defineProperty(rtc1, "connectTimer", {
            configurable: true,
            get() {
                return stored;
            },
            set(v) {
                stored = v;
                if (v !== null) throw new Error("connectTimer store-then-throw");
            },
        });
        await assert.rejects(() => rtc1.completeSession("v=0\r\n"), /connectTimer store-then-throw/);
        assert.deepEqual(h1.clearedTimeouts, [12]);
        assert.equal(stored, null);

        const h2 = makeWebRtcTimerHarness({ firstTimeoutId: 0, throwClearTimeout: true });
        const rtc2 = new h2.G3RtcWebRtcManager(null);
        rtc2.pc = { connectionState: "connecting", setRemoteDescription: async () => {} };
        Object.defineProperty(rtc2, "connectTimer", {
            configurable: true,
            get() {
                return null;
            },
            set() {
                throw new Error("original connectTimer error");
            },
        });
        await assert.rejects(() => rtc2.completeSession("v=0\r\n"), /original connectTimer error/);
        assert.deepEqual(h2.clearedTimeouts, [0]);
    }

    {
        // 5c. Fired connectTimer callback tolerates throwing this.connectTimer setter and does not clobber a newer timer.
        const h = makeWebRtcTimerHarness({ firstTimeoutId: 20 });
        const rtc = new h.G3RtcWebRtcManager(null);
        let failed = 0;
        rtc.onConnectionFailed = () => {
            failed++;
        };
        rtc.pc = { connectionState: "connecting", setRemoteDescription: async () => {} };
        await rtc.completeSession("v=0\r\n");
        assert.equal(h.timeouts.length, 1);

        // Stale timer firing after a newer connectTimer was installed preserves the newer ID.
        rtc.connectTimer = 999;
        h.timeouts[0].fn();
        assert.equal(rtc.connectTimer, 999);
        assert.equal(failed, 1);

        // Throwing setter during callback reset still runs _failConnection().
        rtc.hasConnected = false;
        Object.defineProperty(rtc, "connectTimer", {
            configurable: true,
            get() {
                return 20;
            },
            set() {
                throw new Error("callback reset boom");
            },
        });
        assert.doesNotThrow(() => h.timeouts[0].fn());
        assert.equal(failed, 2);
    }
});

test("LiveAudioOutputManager._initializeAudioContext guards throwing resource setters and failure cleanup", async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    const makeHarness = ({
        holdAddModule = true,
        noWorklet = false,
        refuseContexts = false,
        syncThrowAddModule = false,
        throwConnect = false,
        throwDisconnect = false,
        throwClearHandler = false,
        keepStateOnClose = false,
    } = {}) => {
        const contexts = [];
        const nodes = [];
        const pendingLoads = [];
        const errors = [];
        let now = 1000;

        class FakeAudioContext {
            constructor() {
                if (refuseContexts) throw new Error("AudioContext refused");
                this.state = "suspended";
                this.destination = { kind: "dest" };
                this.closeCalls = 0;
                this.audioWorklet = noWorklet
                    ? undefined
                    : {
                          addModule: () => {
                              if (syncThrowAddModule) throw new Error("sync addModule boom");
                              if (holdAddModule) {
                                  return new Promise((resolve, reject) => {
                                      pendingLoads.push({ resolve, reject });
                                  });
                              }
                              return Promise.resolve();
                          },
                      };
                contexts.push(this);
            }
            resume() {
                this.state = "running";
                return Promise.resolve();
            }
            close() {
                this.closeCalls++;
                if (!keepStateOnClose) this.state = "closed";
                return Promise.resolve();
            }
        }

        class FakeWorkletNode {
            constructor(ctx) {
                this.context = ctx;
                this.connected = false;
                this.disconnectCalls = 0;
                this._handler = null;
                this.port = { postMessage() {} };
                Object.defineProperty(this, "onprocessorerror", {
                    configurable: true,
                    get() {
                        return this._handler;
                    },
                    set(v) {
                        if (v === null && throwClearHandler) {
                            throw new Error("clear onprocessorerror boom");
                        }
                        this._handler = v;
                    },
                });
                nodes.push(this);
            }
            connect() {
                if (throwConnect) throw new Error("connect boom");
                this.connected = true;
            }
            disconnect() {
                this.disconnectCalls++;
                if (throwDisconnect) throw new Error("disconnect boom");
            }
        }

        const { LiveAudioOutputManager } = loadScript("live-media-manager.js", ["LiveAudioOutputManager"], {
            window: { AudioContext: FakeAudioContext, atob },
            AudioWorkletNode: FakeWorkletNode,
            performance: { now: () => now },
            console: {
                log() {},
                warn() {},
                error: (...args) => errors.push(args),
            },
        });
        return {
            manager: new LiveAudioOutputManager(),
            contexts,
            nodes,
            pendingLoads,
            errors,
            advance: (ms) => {
                now += ms;
            },
        };
    };

    try {
        // 1a. Frozen instance closes AudioContext once and prevents loaded.then from creating/connecting a node
        //     whether addModule resolves, rejects, or audioWorklet is absent.
        for (const mode of ["resolve", "reject", "noWorklet"]) {
            const h = makeHarness({ holdAddModule: mode !== "noWorklet", noWorklet: mode === "noWorklet", keepStateOnClose: true });
            Object.freeze(h.manager);
            assert.throws(() => h.manager.initializeAudioContext(), { name: "TypeError" });
            assert.equal(h.contexts.length, 1);
            assert.equal(h.contexts[0].closeCalls, 1);
            if (mode === "resolve") h.pendingLoads[0].resolve();
            if (mode === "reject") h.pendingLoads[0].reject(new Error("503"));
            await settle();
            await settle();
            assert.equal(h.nodes.length, 0);
            assert.equal(h.contexts[0].closeCalls, 1);
            assert.equal(h.errors.length, 0);
        }

        // 1b. Store-then-throw this.audioContext setter rolls back stored context and closes once;
        //     throwing rollback getter does not mask the original setter error.
        {
            const h1 = makeHarness({ keepStateOnClose: true });
            let storedCtx = null;
            Object.defineProperty(h1.manager, "audioContext", {
                configurable: true,
                get() {
                    return storedCtx;
                },
                set(v) {
                    storedCtx = v;
                    if (v !== null) throw new Error("audioContext store-then-throw");
                },
            });
            assert.throws(() => h1.manager.initializeAudioContext(), /audioContext store-then-throw/);
            assert.equal(storedCtx, null);
            assert.equal(h1.contexts[0].closeCalls, 1);
            h1.pendingLoads[0].resolve();
            await settle();
            assert.equal(h1.nodes.length, 0);
            assert.equal(h1.contexts[0].closeCalls, 1);

            const h2 = makeHarness({ keepStateOnClose: true });
            let readCount = 0;
            Object.defineProperty(h2.manager, "audioContext", {
                configurable: true,
                get() {
                    readCount++;
                    if (readCount > 1) throw new Error("rollback getter boom");
                    return null;
                },
                set() {
                    throw new Error("original audioContext boom");
                },
            });
            assert.throws(() => h2.manager.initializeAudioContext(), /original audioContext boom/);
            assert.equal(h2.contexts[0].closeCalls, 1);
            h2.pendingLoads[0].resolve();
            await settle();
            assert.equal(h2.nodes.length, 0);
            assert.equal(h2.contexts[0].closeCalls, 1);
        }

        // 1c. Throwing this.ready setter (plain & store-then-throw) rolls back this.audioContext and this.ready,
        //     closes AudioContext once, suppresses node creation, and leaves manager reusable.
        {
            const h = makeHarness({ keepStateOnClose: true });
            let storedReady = null;
            let failReadySet = true;
            Object.defineProperty(h.manager, "ready", {
                configurable: true,
                get() {
                    return storedReady;
                },
                set(v) {
                    storedReady = v;
                    if (failReadySet && v !== null) throw new Error("ready setter boom");
                },
            });
            assert.throws(() => h.manager.initializeAudioContext(), /ready setter boom/);
            assert.equal(h.manager.audioContext, null);
            assert.equal(storedReady, null);
            assert.equal(h.contexts[0].closeCalls, 1);
            h.pendingLoads[0].resolve();
            await settle();
            assert.equal(h.nodes.length, 0);
            assert.equal(h.contexts[0].closeCalls, 1);

            // Recovery once setter succeeds:
            failReadySet = false;
            const ready = h.manager.initializeAudioContext();
            h.pendingLoads[1].resolve();
            const node = await ready;
            assert.equal(node, h.nodes[0]);
            assert.equal(h.manager.audioContext, h.contexts[1]);
        }

        // 1d. Orphan currentAudioContext is still closed if clearing this.audioContext = null throws.
        {
            const h = makeHarness();
            const orphan = {
                state: "running",
                closeCalls: 0,
                close() {
                    this.closeCalls++;
                    this.state = "closed";
                    return Promise.resolve();
                },
            };
            Object.defineProperty(h.manager, "audioContext", {
                configurable: true,
                get() {
                    return orphan;
                },
                set() {
                    throw new Error("orphan clear boom");
                },
            });
            assert.throws(() => h.manager.initializeAudioContext(), /orphan clear boom/);
            assert.equal(orphan.closeCalls, 1);
        }

        // 1e. Frozen instance when AudioContext ctor or sync addModule throws still returns a rejected promise
        //     and closes any created context without throwing synchronously.
        {
            const h1 = makeHarness({ refuseContexts: true });
            Object.freeze(h1.manager);
            const p1 = h1.manager.initializeAudioContext();
            await assert.rejects(() => p1, /AudioContext refused/);

            const h2 = makeHarness({ syncThrowAddModule: true });
            Object.freeze(h2.manager);
            const p2 = h2.manager.initializeAudioContext();
            await assert.rejects(() => p2, /sync addModule boom/);
            assert.equal(h2.contexts[0].closeCalls, 1);
        }

        // 2a. workletNode.connect() throw clears onprocessorerror, calls disconnect(), closes AudioContext, and backs off.
        {
            const h = makeHarness({ throwConnect: true });
            const ready = h.manager.initializeAudioContext();
            h.pendingLoads[0].resolve();
            await assert.rejects(() => ready, /connect boom/);
            await settle();
            assert.equal(h.nodes.length, 1);
            assert.equal(h.nodes[0].onprocessorerror, null);
            assert.equal(h.nodes[0].disconnectCalls, 1);
            assert.equal(h.contexts[0].closeCalls, 1);
            assert.equal(h.manager.audioContext, null);
            assert.equal(h.manager.ready, null);
            assert.equal(h.manager.workletNode, null);
            assert.equal(h.manager.failed, ready);
        }

        // 2b. Throwing this.workletNode setter (plain, store-then-throw, and with throwing disconnect/onprocessorerror)
        //     rolls back workletNode, releases node, closes AudioContext once, and preserves original error.
        {
            const h1 = makeHarness({ keepStateOnClose: true });
            let storedNode = null;
            Object.defineProperty(h1.manager, "workletNode", {
                configurable: true,
                get() {
                    return storedNode;
                },
                set(v) {
                    storedNode = v;
                    if (v !== null) throw new Error("workletNode store-then-throw");
                },
            });
            const p1 = h1.manager.initializeAudioContext();
            h1.pendingLoads[0].resolve();
            await assert.rejects(() => p1, /workletNode store-then-throw/);
            await settle();
            assert.equal(storedNode, null);
            assert.equal(h1.nodes[0].connected, true);
            assert.equal(h1.nodes[0].onprocessorerror, null);
            assert.equal(h1.nodes[0].disconnectCalls, 1);
            assert.equal(h1.contexts[0].closeCalls, 1);
            assert.equal(h1.manager.audioContext, null);
            assert.equal(h1.manager.ready, null);

            const h2 = makeHarness({ throwClearHandler: true, throwDisconnect: true });
            Object.defineProperty(h2.manager, "workletNode", {
                configurable: true,
                get() {
                    return null;
                },
                set() {
                    throw new Error("original workletNode boom");
                },
            });
            const p2 = h2.manager.initializeAudioContext();
            h2.pendingLoads[0].resolve();
            await assert.rejects(() => p2, /original workletNode boom/);
            await settle();
            assert.equal(h2.nodes[0].disconnectCalls, 1);
            assert.equal(h2.contexts[0].closeCalls, 1);
        }

        // 2c. Throwing subsequent state setters (startedAt, failed, retryDelayMs) and mid-load Object.freeze
        //     roll back this.workletNode, clear onprocessorerror, disconnect node, and close AudioContext cleanly.
        for (const prop of ["startedAt", "failed", "retryDelayMs"]) {
            const h = makeHarness({ keepStateOnClose: true });
            Object.defineProperty(h.manager, prop, {
                configurable: true,
                get() {
                    return prop === "failed" ? null : 0;
                },
                set() {
                    throw new Error(`${prop} setter boom`);
                },
            });
            const ready = h.manager.initializeAudioContext();
            h.pendingLoads[0].resolve();
            await assert.rejects(() => ready, new RegExp(`${prop} setter boom`));
            await settle();
            assert.equal(h.manager.workletNode, null);
            assert.equal(h.nodes[0].onprocessorerror, null);
            assert.equal(h.nodes[0].disconnectCalls, 1);
            assert.equal(h.contexts[0].closeCalls, 1);
            assert.equal(h.manager.audioContext, null);
            assert.equal(h.manager.ready, null);
        }
        {
            const h = makeHarness({ keepStateOnClose: true });
            const ready = h.manager.initializeAudioContext();
            Object.freeze(h.manager);
            h.pendingLoads[0].resolve();
            await assert.rejects(() => ready, { name: "TypeError" });
            await settle();
            assert.equal(h.nodes[0].onprocessorerror, null);
            assert.equal(h.nodes[0].disconnectCalls, 1);
            assert.equal(h.contexts[0].closeCalls, 1);
        }

        // 2d. Externally closed context mid-load on throwing generation setter still clears audioContext/ready
        //     and suppresses error logs and backoff.
        {
            const h = makeHarness();
            const ready = h.manager.initializeAudioContext();
            Object.defineProperty(h.manager, "generation", {
                configurable: true,
                get() {
                    return 0;
                },
                set() {
                    throw new Error("generation setter boom");
                },
            });
            h.contexts[0].state = "closed";
            h.pendingLoads[0].resolve();
            await assert.rejects(() => ready, /Audio context closed during initialization/);
            await settle();
            assert.equal(h.manager.audioContext, null);
            assert.equal(h.manager.ready, null);
            assert.equal(h.manager.failed, null);
            assert.equal(h.nodes.length, 0);
            assert.equal(h.errors.length, 0);
        }

        // 3a/3b/3c. ready.catch() isolates throwing audioContext, ready, and backOff setters and still closes context.
        {
            const h1 = makeHarness({ keepStateOnClose: true });
            const ready1 = h1.manager.initializeAudioContext();
            const ctx1 = h1.contexts[0];
            Object.defineProperty(h1.manager, "audioContext", {
                configurable: true,
                get() {
                    return ctx1;
                },
                set() {
                    throw new Error("catch audioContext boom");
                },
            });
            h1.pendingLoads[0].reject(new Error("load failed 1"));
            await assert.rejects(() => ready1, /load failed 1/);
            await settle();
            assert.equal(h1.manager.ready, null);
            assert.equal(h1.manager.failed, ready1);
            assert.equal(ctx1.closeCalls, 1);

            const h2 = makeHarness({ keepStateOnClose: true });
            const ready2 = h2.manager.initializeAudioContext();
            Object.defineProperty(h2.manager, "ready", {
                configurable: true,
                get() {
                    return ready2;
                },
                set() {
                    throw new Error("catch ready boom");
                },
            });
            h2.pendingLoads[0].reject(new Error("load failed 2"));
            await assert.rejects(() => ready2, /load failed 2/);
            await settle();
            assert.equal(h2.manager.audioContext, null);
            assert.equal(h2.manager.failed, ready2);
            assert.equal(h2.contexts[0].closeCalls, 1);

            const h3 = makeHarness({ keepStateOnClose: true });
            const ready3 = h3.manager.initializeAudioContext();
            Object.freeze(h3.manager);
            h3.pendingLoads[0].reject(new Error("load failed 3"));
            await assert.rejects(() => ready3, /load failed 3/);
            await settle();
            assert.equal(h3.contexts[0].closeCalls, 1);
        }

        // 3d. Throwing this.generation getter in ready.catch clears matching audioContext/ready without clobbering
        //     a newer session, closes AudioContext once, and leaves zero unhandled rejections.
        {
            const h1 = makeHarness({ keepStateOnClose: true });
            const ready1 = h1.manager.initializeAudioContext();
            Object.defineProperty(h1.manager, "generation", {
                configurable: true,
                get() {
                    throw new Error("generation getter boom");
                },
            });
            h1.pendingLoads[0].reject(new Error("load failed gen"));
            await assert.rejects(() => ready1, /load failed gen/);
            await settle();
            assert.equal(h1.manager.audioContext, null);
            assert.equal(h1.manager.ready, null);
            assert.equal(h1.contexts[0].closeCalls, 1);

            const h2 = makeHarness({ keepStateOnClose: true });
            const ready2 = h2.manager.initializeAudioContext();
            const newerCtx = { state: "running", close() {} };
            const newerReady = Promise.resolve();
            h2.manager.audioContext = newerCtx;
            h2.manager.ready = newerReady;
            Object.defineProperty(h2.manager, "generation", {
                configurable: true,
                get() {
                    throw new Error("generation getter boom 2");
                },
            });
            h2.pendingLoads[0].reject(new Error("load failed gen 2"));
            await assert.rejects(() => ready2, /load failed gen 2/);
            await settle();
            assert.equal(h2.manager.audioContext, newerCtx);
            assert.equal(h2.manager.ready, newerReady);
            assert.equal(h2.contexts[0].closeCalls, 1);
        }

        // 3e. Throwing overridden _closeAudioContext still falls back to closeAudioContext without masking errors
        //     or leaving unhandled rejections.
        {
            const h1 = makeHarness({ keepStateOnClose: true });
            h1.manager._closeAudioContext = () => {
                throw new Error("custom close boom");
            };
            Object.defineProperty(h1.manager, "audioContext", {
                configurable: true,
                get() {
                    return null;
                },
                set() {
                    throw new Error("outer audioContext boom");
                },
            });
            assert.throws(() => h1.manager.initializeAudioContext(), /outer audioContext boom/);
            assert.equal(h1.contexts[0].closeCalls, 1);

            const h2 = makeHarness({ keepStateOnClose: true });
            const ready2 = h2.manager.initializeAudioContext();
            h2.manager._closeAudioContext = () => {
                throw new Error("custom close boom 2");
            };
            h2.pendingLoads[0].reject(new Error("load failed custom close"));
            await assert.rejects(() => ready2, /load failed custom close/);
            await settle();
            assert.equal(h2.contexts[0].closeCalls, 1);
        }

        await settle();
        assert.deepEqual(unhandled, []);
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
});

test("LiveAudioOutputManager.close and LiveAudioInputManager.disconnectMicrophone guard throwing accessors and frozen instances", () => {
    const clearedIntervals = [];
    const { LiveAudioOutputManager, LiveAudioInputManager } = loadScript(
        "live-media-manager.js",
        ["LiveAudioOutputManager", "LiveAudioInputManager"],
        {
            clearInterval: (id) => clearedIntervals.push(id),
        }
    );

    const makeOutputFixture = () => {
        const mgr = new LiveAudioOutputManager();
        const messages = [];
        let disconnected = 0;
        let closeCalls = 0;
        const workletNode = {
            onprocessorerror: () => {},
            port: {
                postMessage(msg) {
                    messages.push(msg);
                },
            },
            disconnect() {
                disconnected++;
            },
        };
        const audioContext = {
            state: "running",
            close() {
                closeCalls++;
                this.state = "closed";
                return Promise.resolve();
            },
        };
        mgr.workletNode = workletNode;
        mgr.audioContext = audioContext;
        mgr.ready = Promise.resolve(workletNode);
        mgr.failed = Promise.resolve(workletNode);
        mgr.retryAt = 1234;
        mgr.retryDelayMs = 2000;
        mgr.crashDelayMs = 4000;
        mgr.startedAt = 500;
        mgr.crashReported = true;
        return {
            mgr,
            workletNode,
            audioContext,
            messages,
            get disconnected() {
                return disconnected;
            },
            get closeCalls() {
                return closeCalls;
            },
        };
    };

    // 1a. LiveAudioOutputManager.close(): throwing generation getter and setter.
    for (const mode of ["get", "set"]) {
        const f = makeOutputFixture();
        Object.defineProperty(f.mgr, "generation", {
            configurable: true,
            get() {
                if (mode === "get") throw new Error("generation getter boom");
                return 0;
            },
            set() {
                if (mode === "set") throw new Error("generation setter boom");
            },
        });
        assert.doesNotThrow(() => f.mgr.close(), `output close generation ${mode}`);
        assert.equal(f.workletNode.onprocessorerror, null);
        assert.deepEqual(f.messages, ["clear"]);
        assert.equal(f.disconnected, 1);
        assert.equal(f.closeCalls, 1);
        assert.equal(f.mgr.workletNode, null);
        assert.equal(f.mgr.audioContext, null);
        assert.equal(f.mgr.ready, null);
        assert.equal(f.mgr.failed, null);
        assert.equal(f.mgr.retryAt, 0);
        assert.equal(f.mgr.retryDelayMs, 0);
        assert.equal(f.mgr.crashDelayMs, 0);
        assert.equal(f.mgr.startedAt, 0);
        assert.equal(f.mgr.crashReported, false);
    }

    // 1b. LiveAudioOutputManager.close(): throwing workletNode / audioContext getters, plus cachedAudioContext.
    {
        const f1 = makeOutputFixture();
        Object.defineProperty(f1.mgr, "workletNode", {
            configurable: true,
            get() {
                throw new Error("workletNode getter boom");
            },
            set() {},
        });
        assert.doesNotThrow(() => f1.mgr.close());
        assert.equal(f1.mgr.generation, 1);
        assert.equal(f1.closeCalls, 1);
        assert.equal(f1.mgr.audioContext, null);
        assert.equal(f1.mgr.ready, null);

        const f2 = makeOutputFixture();
        Object.defineProperty(f2.mgr, "audioContext", {
            configurable: true,
            get() {
                throw new Error("audioContext getter boom");
            },
            set() {},
        });
        assert.doesNotThrow(() => f2.mgr.close());
        assert.equal(f2.mgr.generation, 1);
        assert.equal(f2.workletNode.onprocessorerror, null);
        assert.equal(f2.disconnected, 1);
        assert.equal(f2.mgr.workletNode, null);
        assert.equal(f2.mgr.ready, null);

        const f3 = makeOutputFixture();
        let audioContextReads = 0;
        Object.defineProperty(f3.mgr, "audioContext", {
            configurable: true,
            get() {
                audioContextReads++;
                throw new Error("should not read audioContext when cached");
            },
            set() {},
        });
        assert.doesNotThrow(() => f3.mgr.close(f3.audioContext));
        assert.equal(audioContextReads, 0);
        assert.deepEqual(f3.messages, ["clear"]);
        assert.equal(f3.disconnected, 1);
        assert.equal(f3.closeCalls, 1);
    }

    // 1c. LiveAudioOutputManager.close(): throwing setter on each reset field still cleans up everything else.
    const outputFields = [
        ["workletNode", null],
        ["audioContext", null],
        ["ready", null],
        ["failed", null],
        ["retryAt", 0],
        ["retryDelayMs", 0],
        ["crashDelayMs", 0],
        ["startedAt", 0],
        ["crashReported", false],
    ];
    for (const [prop] of outputFields) {
        const f = makeOutputFixture();
        const initial = f.mgr[prop];
        Object.defineProperty(f.mgr, prop, {
            configurable: true,
            get() {
                return initial;
            },
            set() {
                throw new Error(`${prop} setter boom`);
            },
        });
        assert.doesNotThrow(() => f.mgr.close(), `output close ${prop} setter`);
        assert.equal(f.mgr.generation, 1);
        assert.equal(f.workletNode.onprocessorerror, null);
        assert.deepEqual(f.messages, ["clear"]);
        assert.equal(f.disconnected, 1);
        assert.equal(f.closeCalls, 1);
        for (const [other, expected] of outputFields) {
            if (other !== prop) {
                assert.equal(f.mgr[other], expected, `output close reset ${other} when ${prop} throws`);
            }
        }
    }

    // 1d. Frozen LiveAudioOutputManager still releases workletNode and audioContext.
    {
        const f = makeOutputFixture();
        Object.freeze(f.mgr);
        assert.doesNotThrow(() => f.mgr.close());
        assert.equal(f.workletNode.onprocessorerror, null);
        assert.deepEqual(f.messages, ["clear"]);
        assert.equal(f.disconnected, 1);
        assert.equal(f.closeCalls, 1);
    }

    // 1e. Throwing overridden _closeAudioContext falls back to closeAudioContext().
    {
        const f1 = makeOutputFixture();
        f1.mgr._closeAudioContext = () => {
            throw new Error("custom _closeAudioContext boom");
        };
        assert.doesNotThrow(() => f1.mgr.close());
        assert.equal(f1.disconnected, 1);
        assert.equal(f1.closeCalls, 1);

        const f2 = makeOutputFixture();
        Object.defineProperty(f2.mgr, "_closeAudioContext", {
            configurable: true,
            get() {
                throw new Error("_closeAudioContext getter boom");
            },
        });
        assert.doesNotThrow(() => f2.mgr.close());
        assert.equal(f2.disconnected, 1);
        assert.equal(f2.closeCalls, 1);
    }

    // 1f. One-shot workletNode.port and port.postMessage getters are each read once with port as receiver.
    {
        const f = makeOutputFixture();
        let portReads = 0;
        let postMessageReads = 0;
        let postMessageThis = null;
        const port = {};
        Object.defineProperty(port, "postMessage", {
            configurable: true,
            get() {
                postMessageReads++;
                if (postMessageReads > 1) throw new Error("postMessage read twice");
                return function postMessage(msg) {
                    postMessageThis = this;
                    f.messages.push(msg);
                };
            },
        });
        Object.defineProperty(f.workletNode, "port", {
            configurable: true,
            get() {
                portReads++;
                if (portReads > 1) throw new Error("port read twice");
                return port;
            },
        });
        assert.doesNotThrow(() => f.mgr.close());
        assert.equal(portReads, 1);
        assert.equal(postMessageReads, 1);
        assert.equal(postMessageThis, port);
        assert.deepEqual(f.messages, ["clear"]);
        assert.equal(f.disconnected, 1);
        assert.equal(f.closeCalls, 1);
    }

    const makeInputFixture = (intervalId = 0) => {
        const mgr = new LiveAudioInputManager();
        const track = fakeTrack();
        let disconnected = 0;
        let closeCalls = 0;
        const stream = { getTracks: () => [track] };
        const processor = {
            port: { onmessage: () => {} },
            disconnect() {
                disconnected++;
            },
        };
        const audioContext = {
            state: "running",
            close() {
                closeCalls++;
                this.state = "closed";
                return Promise.resolve();
            },
        };
        mgr.stream = stream;
        mgr.processor = processor;
        mgr.audioContext = audioContext;
        mgr.pcmData = [1, 2, 3];
        mgr.interval = intervalId;
        return {
            mgr,
            track,
            stream,
            processor,
            audioContext,
            get disconnected() {
                return disconnected;
            },
            get closeCalls() {
                return closeCalls;
            },
        };
    };

    // 2a. LiveAudioInputManager.disconnectMicrophone(): throwing generation getter and setter.
    for (const mode of ["get", "set"]) {
        clearedIntervals.length = 0;
        const f = makeInputFixture(0);
        Object.defineProperty(f.mgr, "generation", {
            configurable: true,
            get() {
                if (mode === "get") throw new Error("generation getter boom");
                return 0;
            },
            set() {
                if (mode === "set") throw new Error("generation setter boom");
            },
        });
        assert.doesNotThrow(() => f.mgr.disconnectMicrophone(), `input disconnect generation ${mode}`);
        assert.deepEqual(clearedIntervals, [0]);
        assert.equal(f.track.readyState, "ended");
        assert.equal(f.processor.port.onmessage, null);
        assert.equal(f.disconnected, 1);
        assert.equal(f.closeCalls, 1);
        assert.equal(f.mgr.stream, null);
        assert.equal(f.mgr.processor, null);
        assert.equal(f.mgr.audioContext, null);
        assert.equal(f.mgr.pcmData.length, 0);
        assert.equal(f.mgr.interval, null);
    }

    // 2b. LiveAudioInputManager.disconnectMicrophone(): throwing getter on each resource field releases all others.
    for (const prop of ["stream", "processor", "audioContext", "interval"]) {
        clearedIntervals.length = 0;
        const f = makeInputFixture(0);
        Object.defineProperty(f.mgr, prop, {
            configurable: true,
            get() {
                throw new Error(`${prop} getter boom`);
            },
            set() {},
        });
        assert.doesNotThrow(() => f.mgr.disconnectMicrophone(), `input disconnect ${prop} getter`);
        assert.equal(f.mgr.generation, 1);
        if (prop !== "interval") assert.deepEqual(clearedIntervals, [0]);
        if (prop !== "stream") assert.equal(f.track.readyState, "ended");
        if (prop !== "processor") {
            assert.equal(f.processor.port.onmessage, null);
            assert.equal(f.disconnected, 1);
        }
        if (prop !== "audioContext") assert.equal(f.closeCalls, 1);
        assert.equal(f.mgr.pcmData.length, 0);
    }

    // 2c. LiveAudioInputManager.disconnectMicrophone(): throwing setter on each field still releases all resources.
    for (const prop of ["stream", "processor", "audioContext", "pcmData", "interval"]) {
        clearedIntervals.length = 0;
        const f = makeInputFixture(0);
        const initial = f.mgr[prop];
        Object.defineProperty(f.mgr, prop, {
            configurable: true,
            get() {
                return initial;
            },
            set() {
                throw new Error(`${prop} setter boom`);
            },
        });
        assert.doesNotThrow(() => f.mgr.disconnectMicrophone(), `input disconnect ${prop} setter`);
        assert.equal(f.mgr.generation, 1);
        assert.deepEqual(clearedIntervals, [0]);
        assert.equal(f.track.readyState, "ended");
        assert.equal(f.processor.port.onmessage, null);
        assert.equal(f.disconnected, 1);
        assert.equal(f.closeCalls, 1);
        if (prop !== "stream") assert.equal(f.mgr.stream, null);
        if (prop !== "processor") assert.equal(f.mgr.processor, null);
        if (prop !== "audioContext") assert.equal(f.mgr.audioContext, null);
        if (prop !== "pcmData") assert.equal(f.mgr.pcmData.length, 0);
        if (prop !== "interval") assert.equal(f.mgr.interval, null);
    }

    // 2d. Frozen LiveAudioInputManager still clears interval (including ID 0), stops tracks, disconnects processor, and closes context.
    {
        clearedIntervals.length = 0;
        const f = makeInputFixture(0);
        Object.freeze(f.mgr);
        assert.doesNotThrow(() => f.mgr.disconnectMicrophone());
        assert.deepEqual(clearedIntervals, [0]);
        assert.equal(f.track.readyState, "ended");
        assert.equal(f.processor.port.onmessage, null);
        assert.equal(f.disconnected, 1);
        assert.equal(f.closeCalls, 1);
    }

    // 2e. Throwing overridden _closeAudioContext in disconnectMicrophone() and _releaseConnectResources() falls back cleanly.
    {
        clearedIntervals.length = 0;
        const f1 = makeInputFixture(42);
        f1.mgr._closeAudioContext = () => {
            throw new Error("custom input _closeAudioContext boom");
        };
        assert.doesNotThrow(() => f1.mgr.disconnectMicrophone());
        assert.deepEqual(clearedIntervals, [42]);
        assert.equal(f1.track.readyState, "ended");
        assert.equal(f1.disconnected, 1);
        assert.equal(f1.closeCalls, 1);

        const f2 = makeInputFixture(43);
        f2.mgr._closeAudioContext = () => {
            throw new Error("custom release _closeAudioContext boom");
        };
        assert.doesNotThrow(() => f2.mgr._releaseConnectResources(f2.audioContext, f2.stream));
        assert.equal(f2.track.readyState, "ended");
        assert.equal(f2.closeCalls, 1);
    }
});

test("G3RtcWebRtcManager.startStatsPolling(), completeSession() connectTimer, _failConnection(), and onTrackEnded() isolate throwing accessors and iterators", async () => {
    const warnings = [];
    const elements = new Map();
    for (const id of ["webrtc-state", "download-speed", "upload-speed", "webrtc-fps", "webrtc-packet-loss"]) {
        elements.set(id, { textContent: "" });
    }
    let statsFn = null;
    let timerFn = null;
    const { G3RtcWebRtcManager, onTrackEnded } = loadScript(
        "live-media-manager.js",
        ["G3RtcWebRtcManager", "onTrackEnded"],
        {
            setInterval: (fn) => {
                statsFn = fn;
                return 1;
            },
            clearInterval() {},
            setTimeout: (fn) => {
                timerFn = fn;
                return 2;
            },
            clearTimeout() {},
            document: {
                getElementById: (id) => elements.get(id) || null,
            },
            console: {
                log() {},
                warn(...args) {
                    warnings.push(args.map((a) => (a && a.message) || String(a)).join(" "));
                },
                error() {},
            },
        }
    );

    // 1. startStatsPolling() catches throwing this.pc getter inside async setInterval and recovers on later ticks.
    {
        warnings.length = 0;
        const rtc = new G3RtcWebRtcManager(null);
        let throwPc = true;
        const validPc = {
            getStats: async () =>
                new Map([
                    ["in", { type: "inbound-rtp", kind: "video", bytesReceived: 2048, packetsLost: 1, framesPerSecond: 24 }],
                    ["out", { type: "outbound-rtp", bytesSent: 1024 }],
                ]),
        };
        Object.defineProperty(rtc, "pc", {
            configurable: true,
            get() {
                if (throwPc) throw new Error("pc getter boom");
                return validPc;
            },
        });
        rtc.startStatsPolling();
        assert.equal(typeof statsFn, "function");
        await assert.doesNotReject(() => statsFn());
        assert.ok(warnings.some((w) => w.includes("pc getter boom")));

        throwPc = false;
        await assert.doesNotReject(() => statsFn());
        assert.equal(elements.get("webrtc-fps").textContent, "24.0");
        assert.equal(elements.get("webrtc-packet-loss").textContent, "1");
    }

    // 2a. completeSession() connectTimer catches throwing this.pc and this.hasConnected getters without failing connection.
    for (const prop of ["pc", "hasConnected"]) {
        warnings.length = 0;
        timerFn = null;
        let failedCalls = 0;
        const rtc = new G3RtcWebRtcManager(null);
        rtc.onConnectionFailed = () => {
            failedCalls++;
        };
        rtc.pc = {
            connectionState: "connecting",
            setRemoteDescription: async () => {},
        };
        await rtc.completeSession("v=0\r\n");
        assert.equal(typeof timerFn, "function");
        Object.defineProperty(rtc, prop, {
            configurable: true,
            get() {
                throw new Error(`${prop} timer getter boom`);
            },
        });
        assert.doesNotThrow(() => timerFn(), `connectTimer throwing ${prop} getter`);
        assert.equal(failedCalls, 0);
        assert.ok(warnings.some((w) => w.includes(`${prop} timer getter boom`)));
    }

    // 2b. completeSession() connectTimer catches throwing overridden _failConnection().
    {
        warnings.length = 0;
        timerFn = null;
        const rtc = new G3RtcWebRtcManager(null);
        rtc.pc = {
            connectionState: "connecting",
            setRemoteDescription: async () => {},
        };
        await rtc.completeSession("v=0\r\n");
        rtc._failConnection = () => {
            throw new Error("custom _failConnection boom");
        };
        assert.doesNotThrow(() => timerFn());
        assert.ok(warnings.some((w) => w.includes("custom _failConnection boom")));
    }

    // 2c. Frozen instance and throwing inConnectionFailed setter still report failed state and onConnectionFailed.
    for (const mode of ["frozen", "throwing-setter"]) {
        timerFn = null;
        elements.get("webrtc-state").textContent = "connecting";
        let failedCalls = 0;
        const rtc = new G3RtcWebRtcManager(null);
        rtc.onConnectionFailed = () => {
            failedCalls++;
        };
        rtc.pc = {
            connectionState: "connecting",
            setRemoteDescription: async () => {},
        };
        await rtc.completeSession("v=0\r\n");
        if (mode === "frozen") {
            Object.freeze(rtc);
        } else {
            Object.defineProperty(rtc, "inConnectionFailed", {
                configurable: true,
                get() {
                    return false;
                },
                set() {
                    throw new Error("inConnectionFailed setter boom");
                },
            });
        }
        assert.doesNotThrow(() => timerFn(), `connectTimer ${mode}`);
        assert.equal(elements.get("webrtc-state").textContent, "failed");
        assert.equal(failedCalls, 1);
    }

    // 3a. onTrackEnded() isolates throwing array slot getters and throwing `in` trap while wiring valid siblings.
    {
        const sibling1 = fakeTrack();
        let ended1 = 0;
        const throwingSlotArr = new Proxy([fakeTrack(), sibling1], {
            get(target, prop, recv) {
                if (prop === "0") throw new Error("slot 0 getter boom");
                return Reflect.get(target, prop, recv);
            },
        });
        assert.doesNotThrow(() => onTrackEnded(throwingSlotArr, () => ended1++));
        sibling1.end();
        assert.equal(ended1, 1);

        const sibling2 = fakeTrack();
        let ended2 = 0;
        const throwingHasArr = new Proxy([fakeTrack(), sibling2], {
            has(target, prop) {
                if (prop === "0") throw new Error("has 0 trap boom");
                return Reflect.has(target, prop);
            },
        });
        assert.doesNotThrow(() => onTrackEnded(throwingHasArr, () => ended2++));
        sibling2.end();
        assert.equal(ended2, 1);
    }

    // 3b. onTrackEnded() isolates throwing iterable creation, next getter, next() call, and step.done / step.value getters.
    {
        const throwingIterCall = {
            [Symbol.iterator]() {
                throw new Error("iterator call boom");
            },
        };
        assert.doesNotThrow(() => onTrackEnded(throwingIterCall, () => {}));

        const throwingNextGetter = {
            [Symbol.iterator]() {
                return {
                    get next() {
                        throw new Error("next getter boom");
                    },
                };
            },
        };
        assert.doesNotThrow(() => onTrackEnded(throwingNextGetter, () => {}));

        const beforeNextThrow = fakeTrack();
        let endedBeforeNext = 0;
        let stepCount = 0;
        const throwingNextCall = {
            [Symbol.iterator]() {
                return {
                    next() {
                        stepCount++;
                        if (stepCount === 1) return { done: false, value: beforeNextThrow };
                        throw new Error("iterator next boom");
                    },
                };
            },
        };
        assert.doesNotThrow(() => onTrackEnded(throwingNextCall, () => endedBeforeNext++));
        beforeNextThrow.end();
        assert.equal(endedBeforeNext, 1);

        const throwingDoneStep = {
            [Symbol.iterator]() {
                return {
                    next() {
                        return {
                            get done() {
                                throw new Error("step.done boom");
                            },
                        };
                    },
                };
            },
        };
        assert.doesNotThrow(() => onTrackEnded(throwingDoneStep, () => {}));

        const throwingValueStep = {
            [Symbol.iterator]() {
                return {
                    next() {
                        return {
                            done: false,
                            get value() {
                                throw new Error("step.value boom");
                            },
                        };
                    },
                };
            },
        };
        assert.doesNotThrow(() => onTrackEnded(throwingValueStep, () => {}));
    }

    // 3c. onTrackEnded() still propagates track.addEventListener throws as expected by callers.
    {
        const badTrack = fakeTrack();
        badTrack.addEventListener = () => {
            throw new Error("addEventListener still propagates");
        };
        assert.throws(() => onTrackEnded([badTrack], () => {}), /addEventListener still propagates/);
    }
});

test("G3RtcWebRtcManager close/stopMicrophone/detachVideoStream and LiveVideoManager/LiveScreenManager/LiveFrameSource teardown isolate throwing accessors and frozen instances", () => {
    const makeDom = () => {
        const videoPlayer = { srcObject: { id: "fallback-video" } };
        const elements = {
            video_player: videoPlayer,
            "webrtc-fps": { textContent: "30.0" },
            "webrtc-packet-loss": { textContent: "5" },
            "webrtc-state": { textContent: "connected" },
        };
        return {
            videoPlayer,
            elements,
            document: {
                getElementById(id) {
                    return Object.prototype.hasOwnProperty.call(elements, id) ? elements[id] : null;
                },
            },
        };
    };

    const makeTrack = () => {
        const track = {
            readyState: "live",
            stopped: 0,
            stop() {
                track.stopped++;
                track.readyState = "ended";
            },
        };
        return track;
    };

    const makeStream = (...tracks) => ({
        getTracks() {
            return tracks;
        },
        getVideoTracks() {
            return tracks;
        },
        getAudioTracks() {
            return tracks;
        },
    });

    // 1. G3RtcWebRtcManager.close() finishes teardown on frozen instance, throwing accessors, and throwing helper overrides.
    {
        const { elements, document } = makeDom();
        const clearedIntervals = [];
        const clearedTimeouts = [];
        const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            document,
            clearInterval(id) {
                clearedIntervals.push(id);
            },
            clearTimeout(id) {
                clearedTimeouts.push(id);
            },
            console: { log() {}, warn() {}, error() {} },
        });
        const videoEl = { srcObject: { id: "remote-stream" } };
        const rtc = new G3RtcWebRtcManager(videoEl);
        const micTrack = makeTrack();
        let audioCleared = 0;
        let videoCleared = 0;
        let dcClosed = 0;
        let pcClosed = 0;
        let waiterCalled = 0;
        rtc.statsInterval = 0;
        rtc.connectTimer = 0;
        rtc.hasConnected = true;
        rtc.micStream = makeStream(micTrack);
        rtc.audioSender = {
            replaceTrack: async (t) => {
                if (t === null) audioCleared++;
            },
        };
        rtc.videoSender = {
            replaceTrack: async (t) => {
                if (t === null) videoCleared++;
            },
        };
        rtc.dataChannel = {
            close() {
                dcClosed++;
            },
        };
        rtc.pc = {
            close() {
                pcClosed++;
            },
        };
        rtc.remoteStream = { id: "remote-stream" };
        rtc.onSendersDropped.add(() => {
            waiterCalled++;
        });
        Object.freeze(rtc);

        assert.doesNotThrow(() => rtc.close());
        assert.deepEqual(clearedIntervals, [0]);
        assert.deepEqual(clearedTimeouts, [0]);
        assert.equal(micTrack.stopped, 1);
        assert.equal(audioCleared, 1);
        assert.equal(videoCleared, 1);
        assert.equal(dcClosed, 1);
        assert.equal(pcClosed, 1);
        assert.equal(waiterCalled, 1);
        assert.equal(rtc.onSendersDropped.size, 0);
        assert.equal(videoEl.srcObject, null);
        assert.equal(elements["webrtc-fps"].textContent, "--");
        assert.equal(elements["webrtc-packet-loss"].textContent, "0");
        assert.equal(elements["webrtc-state"].textContent, "closed");
    }

    // 1b. G3RtcWebRtcManager.close() isolates throwing getters/setters on every field and throwing method overrides.
    {
        const { videoPlayer, elements, document } = makeDom();
        const clearedIntervals = [];
        const clearedTimeouts = [];
        const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            document,
            clearInterval(id) {
                clearedIntervals.push(id);
            },
            clearTimeout(id) {
                clearedTimeouts.push(id);
            },
            console: { log() {}, warn() {}, error() {} },
        });
        const rtc = new G3RtcWebRtcManager(null);
        const micTrack = makeTrack();
        let audioCleared = 0;
        let videoCleared = 0;
        let dcClosed = 0;
        let pcClosed = 0;
        let waiterCalled = 0;
        const dc = {
            close() {
                dcClosed++;
            },
        };
        const pc = {
            close() {
                pcClosed++;
            },
        };
        rtc.statsInterval = 11;
        rtc.connectTimer = 22;
        rtc.micStream = makeStream(micTrack);
        rtc.audioSender = {
            replaceTrack: async (t) => {
                if (t === null) audioCleared++;
            },
        };
        rtc.videoSender = {
            replaceTrack: async (t) => {
                if (t === null) videoCleared++;
            },
        };
        rtc.onSendersDropped.add(() => {
            waiterCalled++;
        });
        rtc.stopStatsPolling = () => {
            throw new Error("stopStatsPolling boom");
        };
        rtc.clearConnectTimer = () => {
            throw new Error("clearConnectTimer boom");
        };
        rtc.stopMicrophone = () => {
            throw new Error("stopMicrophone boom");
        };
        rtc.detachVideoStream = () => {
            throw new Error("detachVideoStream boom");
        };
        for (const [prop, value] of [
            ["hasConnected", true],
            ["dataChannel", dc],
            ["pc", pc],
            ["audioSender", rtc.audioSender],
            ["videoSender", rtc.videoSender],
            ["remoteStream", { id: "r" }],
        ]) {
            Object.defineProperty(rtc, prop, {
                configurable: true,
                get() {
                    return value;
                },
                set() {
                    throw new Error(`${prop} setter boom`);
                },
            });
        }
        Object.defineProperty(rtc, "videoPlayerElement", {
            configurable: true,
            get() {
                throw new Error("videoPlayerElement getter boom");
            },
        });
        Object.defineProperty(rtc, "inConnectionFailed", {
            configurable: true,
            get() {
                throw new Error("inConnectionFailed getter boom");
            },
        });

        assert.doesNotThrow(() => rtc.close());
        assert.deepEqual(clearedIntervals, [11]);
        assert.deepEqual(clearedTimeouts, [22]);
        assert.equal(micTrack.stopped, 1);
        assert.equal(audioCleared, 1);
        assert.equal(videoCleared, 1);
        assert.equal(dcClosed, 1);
        assert.equal(pcClosed, 1);
        assert.equal(waiterCalled, 1);
        assert.equal(videoPlayer.srcObject, null);
        assert.equal(elements["webrtc-fps"].textContent, "--");
        assert.equal(elements["webrtc-packet-loss"].textContent, "0");
        assert.equal(elements["webrtc-state"].textContent, "closed");
    }

    // 1c. Throwing dataChannel/pc getters still close the surviving sibling and clear DOM/metrics.
    {
        const { elements, document } = makeDom();
        const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            document,
            clearInterval() {},
            clearTimeout() {},
            console: { log() {}, warn() {}, error() {} },
        });
        const rtc = new G3RtcWebRtcManager(null);
        let pcClosed = 0;
        rtc.pc = {
            close() {
                pcClosed++;
            },
        };
        Object.defineProperty(rtc, "dataChannel", {
            configurable: true,
            get() {
                throw new Error("dataChannel getter boom");
            },
            set() {
                throw new Error("dataChannel setter boom");
            },
        });
        assert.doesNotThrow(() => rtc.close());
        assert.equal(pcClosed, 1);
        assert.equal(rtc.pc, null);
        assert.equal(elements["webrtc-state"].textContent, "closed");
    }

    // 1d. Frozen instance calling close() synchronously inside _failConnection() preserves "failed" state,
    //     and a subsequent close() after _failConnection() finishes still marks "closed".
    {
        const { elements, document } = makeDom();
        const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            document,
            clearInterval() {},
            clearTimeout() {},
            console: { log() {}, warn() {}, error() {} },
        });
        const rtc = new G3RtcWebRtcManager(null);
        let pcClosed = 0;
        rtc.pc = {
            close() {
                pcClosed++;
            },
        };
        rtc.onConnectionFailed = () => {
            rtc.close();
        };
        Object.freeze(rtc);

        assert.doesNotThrow(() => rtc._failConnection());
        assert.equal(pcClosed, 1);
        assert.equal(elements["webrtc-state"].textContent, "failed");

        assert.doesNotThrow(() => rtc.close());
        assert.equal(elements["webrtc-state"].textContent, "closed");
    }

    // 2. G3RtcWebRtcManager.stopMicrophone() and detachVideoStream() isolate throwing accessors and _clearSenderTrack overrides.
    {
        const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            console: { log() {}, warn() {}, error() {} },
        });
        const rtc = new G3RtcWebRtcManager(null);
        const micTrack = makeTrack();
        let audioCleared = 0;
        let videoCleared = 0;
        const stream = makeStream(micTrack);
        const audioSender = {
            replaceTrack: async (t) => {
                if (t === null) audioCleared++;
            },
        };
        const videoSender = {
            replaceTrack: async (t) => {
                if (t === null) videoCleared++;
            },
        };
        Object.defineProperty(rtc, "micGeneration", {
            configurable: true,
            get() {
                throw new Error("micGeneration getter boom");
            },
            set() {
                throw new Error("micGeneration setter boom");
            },
        });
        Object.defineProperty(rtc, "micStream", {
            configurable: true,
            get() {
                return stream;
            },
            set() {
                throw new Error("micStream setter boom");
            },
        });
        Object.defineProperty(rtc, "audioSender", {
            configurable: true,
            get() {
                return audioSender;
            },
        });
        Object.defineProperty(rtc, "videoGeneration", {
            configurable: true,
            get() {
                throw new Error("videoGeneration getter boom");
            },
            set() {
                throw new Error("videoGeneration setter boom");
            },
        });
        Object.defineProperty(rtc, "videoTrack", {
            configurable: true,
            get() {
                return {};
            },
            set() {
                throw new Error("videoTrack setter boom");
            },
        });
        Object.defineProperty(rtc, "videoSender", {
            configurable: true,
            get() {
                return videoSender;
            },
        });
        rtc._clearSenderTrack = () => {
            throw new Error("_clearSenderTrack override boom");
        };

        assert.doesNotThrow(() => rtc.stopMicrophone());
        assert.equal(micTrack.stopped, 1);
        assert.equal(audioCleared, 1);

        assert.doesNotThrow(() => rtc.detachVideoStream());
        assert.equal(videoCleared, 1);

        // Throwing micStream/audioSender/videoSender getters do not throw.
        const rtcBadGetters = new G3RtcWebRtcManager(null);
        for (const prop of ["micStream", "audioSender", "videoSender"]) {
            Object.defineProperty(rtcBadGetters, prop, {
                configurable: true,
                get() {
                    throw new Error(`${prop} getter boom`);
                },
            });
        }
        assert.doesNotThrow(() => rtcBadGetters.stopMicrophone());
        assert.doesNotThrow(() => rtcBadGetters.detachVideoStream());
    }

    // 3. LiveVideoManager.stopWebcam(), LiveScreenManager.stopCapture(), and LiveFrameSource._detach()
    //    isolate frozen instances, throwing generation/stream/previewVideoElement accessors, and throwing _detach overrides.
    {
        const clearedIntervals = [];
        const { LiveVideoManager, LiveScreenManager } = loadScript(
            "live-media-manager.js",
            ["LiveVideoManager", "LiveScreenManager"],
            {
                clearInterval(id) {
                    clearedIntervals.push(id);
                },
                console: { log() {}, warn() {}, error() {} },
            }
        );

        // 3a. Frozen LiveVideoManager & LiveScreenManager clear interval (including ID 0), preview srcObject, and stop tracks.
        const camTrack = makeTrack();
        const camStream = makeStream(camTrack);
        const camPreview = { srcObject: camStream };
        const cam = new LiveVideoManager(camPreview, null);
        cam.interval = 0;
        cam.stream = camStream;
        Object.freeze(cam);

        assert.doesNotThrow(() => cam.stopWebcam());
        assert.deepEqual(clearedIntervals, [0]);
        assert.equal(camPreview.srcObject, null);
        assert.equal(camTrack.stopped, 1);

        const scrTrack = makeTrack();
        const scrStream = makeStream(scrTrack);
        const scrPreview = { srcObject: scrStream };
        const scr = new LiveScreenManager(scrPreview, null);
        scr.interval = 7;
        scr.stream = scrStream;
        Object.freeze(scr);

        assert.doesNotThrow(() => scr.stopCapture());
        assert.deepEqual(clearedIntervals, [0, 7]);
        assert.equal(scrPreview.srcObject, null);
        assert.equal(scrTrack.stopped, 1);

        // 3b. Throwing generation/stream/previewVideoElement accessors and throwing _detach override still stop tracks.
        const camTrack2 = makeTrack();
        const camStream2 = makeStream(camTrack2);
        const cam2 = new LiveVideoManager(null, null);
        Object.defineProperty(cam2, "generation", {
            configurable: true,
            get() {
                throw new Error("generation getter boom");
            },
            set() {
                throw new Error("generation setter boom");
            },
        });
        Object.defineProperty(cam2, "stream", {
            configurable: true,
            get() {
                return camStream2;
            },
            set() {
                throw new Error("stream setter boom");
            },
        });
        Object.defineProperty(cam2, "previewVideoElement", {
            configurable: true,
            get() {
                throw new Error("previewVideoElement getter boom");
            },
        });
        cam2._detach = () => {
            throw new Error("cam _detach override boom");
        };
        assert.doesNotThrow(() => cam2.stopWebcam());
        assert.equal(camTrack2.stopped, 1);

        const scrTrack2 = makeTrack();
        const scrStream2 = makeStream(scrTrack2);
        const scr2 = new LiveScreenManager(null, null);
        scr2.stream = scrStream2;
        scr2._detach = () => {
            throw new Error("scr _detach override boom");
        };
        assert.doesNotThrow(() => scr2.stopCapture());
        assert.equal(scrTrack2.stopped, 1);
        assert.equal(scr2.stream, null);

        // 3c. Throwing stream getter in _detach() still clears interval and returns cleanly.
        const cam3 = new LiveVideoManager(null, null);
        cam3.interval = 9;
        Object.defineProperty(cam3, "stream", {
            configurable: true,
            get() {
                throw new Error("stream getter boom");
            },
            set() {
                throw new Error("stream setter boom");
            },
        });
        assert.doesNotThrow(() => cam3._detach());
        assert.deepEqual(clearedIntervals, [0, 7, 9]);
    }
});

test("LiveVideoOutputManager resetPlayer/initMediaSource and LiveAudioOutputManager processorFailed/clear/backOff guard throwing accessors, thenables, and negative backoff", async () => {
    const settle = () => new Promise((r) => setTimeout(r, 0));

    // 1. LiveVideoOutputManager.resetPlayer() & clearRecordedChunks()
    {
        const makeVideoEnv = (objectUrl) => {
            const revoked = [];
            let paused = 0;
            let loaded = 0;
            const removedVideoAttrs = [];
            const removedImgAttrs = [];
            const img = {
                style: { display: "block" },
                removeAttribute(name) {
                    removedImgAttrs.push(name);
                },
            };
            const video = {
                style: { display: "none" },
                src: objectUrl,
                getAttribute(name) {
                    return name === "src" ? this.src : null;
                },
                pause() {
                    paused++;
                },
                removeAttribute(name) {
                    removedVideoAttrs.push(name);
                    if (name === "src") this.src = "";
                },
                load() {
                    loaded++;
                },
            };
            const bitrateEl = { textContent: "1200 kbps" };
            const ctx = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
                URL: {
                    revokeObjectURL(url) {
                        revoked.push(url);
                    },
                },
                document: {
                    getElementById(id) {
                        if (id === "video_player") return video;
                        if (id === "avatar_frame_img") return img;
                        if (id === "recommended-video-bitrate") return bitrateEl;
                        return null;
                    },
                },
                console: { log() {}, warn() {}, error() {} },
            });
            return {
                LiveVideoOutputManager: ctx.LiveVideoOutputManager,
                revoked,
                img,
                video,
                bitrateEl,
                removedVideoAttrs,
                removedImgAttrs,
                stats: () => ({ paused, loaded }),
            };
        };

        // 1a. Frozen LiveVideoOutputManager completes full resetPlayer() teardown without throwing.
        const env1 = makeVideoEnv("blob:frozen-reset");
        const vo1 = new env1.LiveVideoOutputManager();
        let aborted = 0;
        let ended = 0;
        vo1.sourceBuffer = {
            updating: true,
            abort() {
                aborted++;
            },
        };
        vo1.mediaSource = {
            readyState: "open",
            endOfStream() {
                ended++;
            },
        };
        vo1.objectUrl = "blob:frozen-reset";
        vo1.recordedChunks = [new Uint8Array([1, 2])];
        Object.freeze(vo1);

        assert.doesNotThrow(() => vo1.resetPlayer());
        assert.equal(aborted, 1);
        assert.equal(ended, 1);
        assert.equal(env1.img.style.display, "none");
        assert.deepEqual(env1.removedImgAttrs, ["src"]);
        assert.equal(env1.video.style.display, "block");
        assert.deepEqual(env1.stats(), { paused: 1, loaded: 1 });
        assert.deepEqual(env1.removedVideoAttrs, ["src"]);
        assert.deepEqual(env1.revoked, ["blob:frozen-reset"]);
        assert.equal(env1.bitrateEl.textContent, "--");

        // 1b. Throwing field setters and throwing clearRecordedChunks/hideAvatarFrame overrides still complete teardown.
        const env2 = makeVideoEnv("blob:accessor-reset");
        const vo2 = new env2.LiveVideoOutputManager();
        let ended2 = 0;
        const ms2 = {
            readyState: "open",
            endOfStream() {
                ended2++;
            },
        };
        vo2.mediaSource = ms2;
        vo2.objectUrl = "blob:accessor-reset";
        vo2.initialized = true;
        vo2.playbackFailed = true;
        vo2.unplayableDetail = "bad";
        vo2.chunkQueue = [new ArrayBuffer(4)];
        vo2.queuedBytes = 4;
        vo2.recordedChunks = [new Uint8Array([3])];
        vo2.finishedRecordings = [new Blob()];
        vo2.recordedBytes = 10;
        vo2.recordingLimitReached = true;
        Object.defineProperty(vo2, "sourceBuffer", {
            configurable: true,
            get() {
                throw new Error("sourceBuffer getter boom");
            },
            set() {
                throw new Error("sourceBuffer setter boom");
            },
        });
        Object.defineProperty(vo2, "initialized", {
            configurable: true,
            get() {
                return true;
            },
            set() {
                throw new Error("initialized setter boom");
            },
        });
        Object.defineProperty(vo2, "recordedChunks", {
            configurable: true,
            get() {
                return [];
            },
            set() {
                throw new Error("recordedChunks setter boom");
            },
        });
        vo2.clearRecordedChunks = () => {
            throw new Error("clearRecordedChunks override boom");
        };
        vo2.hideAvatarFrame = () => {
            throw new Error("hideAvatarFrame override boom");
        };

        assert.doesNotThrow(() => vo2.resetPlayer());
        assert.equal(ended2, 1);
        assert.equal(vo2.mediaSource, null);
        assert.equal(vo2.objectUrl, null);
        assert.equal(vo2.playbackFailed, false);
        assert.equal(vo2.unplayableDetail, null);
        assert.equal(vo2.chunkQueue.length, 0);
        assert.equal(vo2.queuedBytes, 0);
        assert.equal(vo2.finishedRecordings.length, 0);
        assert.equal(vo2.recordedBytes, 0);
        assert.equal(vo2.recordingLimitReached, false);
        assert.equal(env2.img.style.display, "none");
        assert.deepEqual(env2.removedImgAttrs, ["src"]);
        assert.deepEqual(env2.stats(), { paused: 1, loaded: 1 });
        assert.deepEqual(env2.revoked, ["blob:accessor-reset"]);
        assert.equal(env2.bitrateEl.textContent, "--");

        // 1c. Direct clearRecordedChunks() on frozen instance and throwing setter still clears remaining fields.
        const vo3 = new env1.LiveVideoOutputManager();
        vo3.recordedBytes = 123;
        vo3.recordingLimitReached = true;
        Object.freeze(vo3);
        assert.doesNotThrow(() => vo3.clearRecordedChunks());

        const vo4 = new env1.LiveVideoOutputManager();
        vo4.finishedRecordings = [new Blob()];
        vo4.recordedBytes = 99;
        vo4.recordingLimitReached = true;
        Object.defineProperty(vo4, "recordedChunks", {
            configurable: true,
            get() {
                return [];
            },
            set() {
                throw new Error("recordedChunks boom");
            },
        });
        assert.doesNotThrow(() => vo4.clearRecordedChunks());
        assert.equal(vo4.finishedRecordings.length, 0);
        assert.equal(vo4.recordedBytes, 0);
        assert.equal(vo4.recordingLimitReached, false);
    }

    // 2. LiveVideoOutputManager.initMediaSource()
    {
        const makeInitEnv = ({ hasVideo = true } = {}) => {
            const revoked = [];
            let nextId = 1;
            const removedImgAttrs = [];
            const img = {
                style: { display: "block" },
                removeAttribute(name) {
                    removedImgAttrs.push(name);
                },
            };
            const video = {
                style: { display: "none" },
                src: "",
                addEventListener() {},
                removeAttribute() {},
                play() {
                    return Promise.resolve();
                },
            };
            class FakeMediaSource {
                static isTypeSupported() {
                    return true;
                }
                addEventListener() {}
            }
            const ctx = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
                MediaSource: FakeMediaSource,
                URL: {
                    createObjectURL() {
                        return `blob:new-${nextId++}`;
                    },
                    revokeObjectURL(url) {
                        revoked.push(url);
                    },
                },
                document: {
                    getElementById(id) {
                        if (id === "video_player") return hasVideo ? video : null;
                        if (id === "avatar_frame_img") return img;
                        return null;
                    },
                },
                console: { log() {}, warn() {}, error() {} },
            });
            return { LiveVideoOutputManager: ctx.LiveVideoOutputManager, revoked, img, video, removedImgAttrs };
        };

        // 2a. Frozen instance revokes prior objectUrl and hides avatar frame cleanly when video is missing,
        //     and still revokes both prior and newly created URLs before failing new setup when video exists.
        const env1 = makeInitEnv({ hasVideo: false });
        const vo1 = new env1.LiveVideoOutputManager();
        vo1.objectUrl = "blob:prior-frozen";
        vo1.recordedChunks = [new Uint8Array([1])];
        Object.freeze(vo1);
        assert.doesNotThrow(() => vo1.initMediaSource());
        assert.deepEqual(env1.revoked, ["blob:prior-frozen"]);
        assert.equal(env1.img.style.display, "none");
        assert.deepEqual(env1.removedImgAttrs, ["src"]);

        const env1b = makeInitEnv({ hasVideo: true });
        const vo1b = new env1b.LiveVideoOutputManager();
        vo1b.objectUrl = "blob:prior-frozen-setup";
        vo1b.recordedChunks = [new Uint8Array([1])];
        Object.freeze(vo1b);
        assert.throws(() => vo1b.initMediaSource(), { name: "TypeError" });
        assert.deepEqual(env1b.revoked, ["blob:prior-frozen-setup", "blob:new-1"]);
        assert.equal(env1b.img.style.display, "none");
        assert.deepEqual(env1b.removedImgAttrs, ["src"]);

        // 2b. Throwing finishRecording/hideAvatarFrame overrides and reset-field setters still revoke prior URL,
        //     hide avatar frame, and start the new stream cleanly.
        const env2 = makeInitEnv({ hasVideo: true });
        const vo2 = new env2.LiveVideoOutputManager();
        vo2.objectUrl = "blob:prior-overrides";
        vo2.finishRecording = () => {
            throw new Error("finishRecording boom");
        };
        vo2.hideAvatarFrame = () => {
            throw new Error("hideAvatarFrame boom");
        };
        Object.defineProperty(vo2, "chunkQueue", {
            configurable: true,
            get() {
                return [];
            },
            set() {
                throw new Error("chunkQueue setter boom");
            },
        });
        Object.defineProperty(vo2, "playbackFailed", {
            configurable: true,
            get() {
                return false;
            },
            set() {
                throw new Error("playbackFailed setter boom");
            },
        });
        assert.doesNotThrow(() => vo2.initMediaSource());
        assert.deepEqual(env2.revoked, ["blob:prior-overrides"]);
        assert.equal(env2.img.style.display, "none");
        assert.deepEqual(env2.removedImgAttrs, ["src"]);
        assert.equal(vo2.objectUrl, "blob:new-1");
        assert.equal(env2.video.src, "blob:new-1");

        // 2c. Throwing previous objectUrl getter does not abort hiding avatar frame or starting the new stream.
        const env3 = makeInitEnv({ hasVideo: true });
        const vo3 = new env3.LiveVideoOutputManager();
        let storedUrl = null;
        let urlReads = 0;
        Object.defineProperty(vo3, "objectUrl", {
            configurable: true,
            get() {
                urlReads++;
                if (urlReads === 1) throw new Error("objectUrl getter boom");
                return storedUrl;
            },
            set(v) {
                storedUrl = v;
            },
        });
        assert.doesNotThrow(() => vo3.initMediaSource());
        assert.equal(env3.img.style.display, "none");
        assert.equal(storedUrl, "blob:new-1");
        assert.equal(env3.video.src, "blob:new-1");
    }

    // 3. LiveAudioOutputManager.processorFailed() & reportFailure()
    {
        const fake = { now: 10000 };
        const { LiveAudioOutputManager } = loadScript("live-media-manager.js", ["LiveAudioOutputManager"], {
            performance: { now: () => fake.now },
            console: { log() {}, warn() {}, error() {} },
        });

        // 3a. Frozen instance disconnects workletNode, closes AudioContext, preserves onprocessorerror,
        //     and invokes onPlayerError (while frozen crashReported=true suppresses duplicate report).
        const reports1 = [];
        let ctx1Closed = 0;
        let node1Disconnected = 0;
        const onErr1 = () => {};
        const node1 = {
            onprocessorerror: onErr1,
            disconnect() {
                node1Disconnected++;
            },
        };
        const out1 = new LiveAudioOutputManager();
        out1.workletNode = node1;
        out1.audioContext = {
            state: "running",
            close() {
                ctx1Closed++;
                return Promise.resolve();
            },
        };
        out1.onPlayerError = (msg) => reports1.push(msg);
        Object.freeze(out1);

        assert.doesNotThrow(() => out1.processorFailed(node1, { type: "processorerror" }));
        assert.equal(node1Disconnected, 1);
        assert.equal(node1.onprocessorerror, onErr1);
        assert.equal(ctx1Closed, 1);
        assert.equal(reports1.length, 1);
        assert.match(reports1[0], /audio player stopped/);

        const reportsAlready = [];
        const outAlready = new LiveAudioOutputManager();
        outAlready.crashReported = true;
        outAlready.onPlayerError = (msg) => reportsAlready.push(msg);
        Object.freeze(outAlready);
        assert.doesNotThrow(() => outAlready.reportFailure("Already reported."));
        assert.equal(reportsAlready.length, 0);

        // 3b. Throwing field accessors and _closeAudioContext/reportFailure overrides still disconnect node,
        //     close AudioContext via fallback, update writable fields, and invoke onPlayerError.
        const reports2 = [];
        let ctx2Closed = 0;
        let node2Disconnected = 0;
        const node2 = {
            disconnect() {
                node2Disconnected++;
                throw new Error("disconnect boom");
            },
        };
        const ctx2 = {
            state: "running",
            close() {
                ctx2Closed++;
                return Promise.resolve();
            },
        };
        const out2 = new LiveAudioOutputManager();
        out2.audioContext = ctx2;
        out2.onPlayerError = (msg) => reports2.push(msg);
        Object.defineProperty(out2, "workletNode", {
            configurable: true,
            get() {
                return node2;
            },
            set() {
                throw new Error("workletNode setter boom");
            },
        });
        Object.defineProperty(out2, "generation", {
            configurable: true,
            get() {
                throw new Error("generation getter boom");
            },
            set() {
                throw new Error("generation setter boom");
            },
        });
        Object.defineProperty(out2, "startedAt", {
            configurable: true,
            get() {
                throw new Error("startedAt getter boom");
            },
        });
        Object.defineProperty(out2, "crashDelayMs", {
            configurable: true,
            get() {
                throw new Error("crashDelayMs getter boom");
            },
            set() {
                throw new Error("crashDelayMs setter boom");
            },
        });
        Object.defineProperty(out2, "crashReported", {
            configurable: true,
            get() {
                return false;
            },
            set() {
                throw new Error("crashReported setter boom");
            },
        });
        out2._closeAudioContext = () => {
            throw new Error("_closeAudioContext override boom");
        };
        out2.reportFailure = () => {
            throw new Error("reportFailure override boom");
        };

        assert.doesNotThrow(() => out2.processorFailed(node2, { type: "processorerror" }));
        assert.equal(node2Disconnected, 1);
        assert.equal(ctx2Closed, 1);
        assert.equal(out2.audioContext, null);
        assert.equal(out2.ready, null);
        assert.equal(out2.retryAt, 11000);
        assert.equal(reports2.length, 1);

        // 3c. Throwing workletNode getter returns cleanly even when workletNode argument is null.
        const out3 = new LiveAudioOutputManager();
        Object.defineProperty(out3, "workletNode", {
            configurable: true,
            get() {
                throw new Error("workletNode getter boom");
            },
        });
        assert.doesNotThrow(() => out3.processorFailed(null, { type: "processorerror" }));
        assert.equal(out3.generation, 0);

        // 3d. Non-positive and non-finite crashDelayMs clamp to 1000 ms (never negative or in the past).
        for (const badDelay of [-500, -1, 0, NaN, -Infinity, Infinity, "bad"]) {
            const outBad = new LiveAudioOutputManager();
            const n = {};
            outBad.workletNode = n;
            outBad.startedAt = fake.now;
            outBad.crashDelayMs = badDelay;
            assert.doesNotThrow(() => outBad.processorFailed(n, { type: "processorerror" }));
            assert.equal(outBad.crashDelayMs, 1000, `crashDelayMs clamped for ${String(badDelay)}`);
            assert.equal(outBad.retryAt, fake.now + 1000, `retryAt in future for ${String(badDelay)}`);
        }
    }

    // 4. LiveAudioOutputManager.clear() & backOff()
    {
        const fake = { now: 20000 };
        const { LiveAudioOutputManager } = loadScript("live-media-manager.js", ["LiveAudioOutputManager"], {
            performance: { now: () => fake.now },
            console: { log() {}, warn() {}, error() {} },
        });

        // 4a. Non-thenable ready, throwing ready.then getter, throwing then(), and undefined-returning thenable.
        for (const badReady of [
            { notAThenable: true },
            42,
            "not-a-promise",
            {
                get then() {
                    throw new Error("then getter boom");
                },
            },
            {
                then() {
                    throw new Error("then call boom");
                },
            },
        ]) {
            const out = new LiveAudioOutputManager();
            out.ready = badReady;
            assert.doesNotThrow(() => out.clear());
        }

        // One-shot then getter reads .then once and custom thenable returning undefined still posts "clear".
        const posted = [];
        let thenReads = 0;
        const outOneShot = new LiveAudioOutputManager();
        outOneShot.audioContext = { state: "running" };
        outOneShot.ready = {
            get then() {
                thenReads++;
                if (thenReads > 1) throw new Error("second then read boom");
                return (onFulfilled) => {
                    onFulfilled({
                        port: {
                            postMessage(msg) {
                                posted.push(msg);
                            },
                        },
                    });
                    return undefined;
                };
            },
        };
        assert.doesNotThrow(() => outOneShot.clear());
        assert.equal(thenReads, 1);
        assert.deepEqual(posted, ["clear"]);

        // 4b. Throwing ready, audioContext, and generation getters (sync and async) plus bad workletNode/port.
        const outThrowReady = new LiveAudioOutputManager();
        Object.defineProperty(outThrowReady, "ready", {
            configurable: true,
            get() {
                throw new Error("ready getter boom");
            },
        });
        assert.doesNotThrow(() => outThrowReady.clear());

        const outThrowGenSync = new LiveAudioOutputManager();
        outThrowGenSync.ready = Promise.resolve({ port: { postMessage() {} } });
        Object.defineProperty(outThrowGenSync, "generation", {
            configurable: true,
            get() {
                throw new Error("sync generation getter boom");
            },
        });
        assert.doesNotThrow(() => outThrowGenSync.clear());

        const outThrowGenAsync = new LiveAudioOutputManager();
        let genReads = 0;
        Object.defineProperty(outThrowGenAsync, "generation", {
            configurable: true,
            get() {
                genReads++;
                if (genReads > 1) throw new Error("async generation getter boom");
                return 0;
            },
        });
        let asyncPosted = 0;
        outThrowGenAsync.ready = Promise.resolve({
            port: {
                postMessage() {
                    asyncPosted++;
                },
            },
        });
        assert.doesNotThrow(() => outThrowGenAsync.clear());
        await settle();
        assert.equal(asyncPosted, 0);

        const outBadNode = new LiveAudioOutputManager();
        outBadNode.ready = Promise.resolve(null);
        assert.doesNotThrow(() => outBadNode.clear());
        await settle();

        const outThrowPort = new LiveAudioOutputManager();
        outThrowPort.ready = Promise.resolve({
            port: {
                postMessage() {
                    throw new Error("postMessage boom");
                },
            },
        });
        assert.doesNotThrow(() => outThrowPort.clear());
        await settle();

        // 4c. backOff() clamps non-positive/non-finite delays to 1000 ms and tolerates frozen/throwing accessors.
        for (const badDelay of [-500, -1, 0, NaN, -Infinity, Infinity, "bad"]) {
            const outBad = new LiveAudioOutputManager();
            outBad.retryDelayMs = badDelay;
            const failed = Promise.reject(new Error("init boom"));
            failed.catch(() => {});
            assert.doesNotThrow(() => outBad.backOff(failed));
            assert.equal(outBad.retryDelayMs, 1000, `retryDelayMs clamped for ${String(badDelay)}`);
            assert.equal(outBad.retryAt, fake.now + 1000, `retryAt in future for ${String(badDelay)}`);
            assert.equal(outBad.failed, failed);
        }

        const outFrozen = new LiveAudioOutputManager();
        Object.freeze(outFrozen);
        const failedFrozen = Promise.reject(new Error("frozen boom"));
        failedFrozen.catch(() => {});
        assert.doesNotThrow(() => outFrozen.backOff(failedFrozen));

        const outThrowDelay = new LiveAudioOutputManager();
        Object.defineProperty(outThrowDelay, "retryDelayMs", {
            configurable: true,
            get() {
                throw new Error("retryDelayMs getter boom");
            },
            set() {
                throw new Error("retryDelayMs setter boom");
            },
        });
        const failedThrow = Promise.reject(new Error("throw boom"));
        failedThrow.catch(() => {});
        assert.doesNotThrow(() => outThrowDelay.backOff(failedThrow));
        assert.equal(outThrowDelay.retryAt, fake.now + 1000);
        assert.equal(outThrowDelay.failed, failedThrow);
    }
});

test("MicLevelMeter.stop, LiveScreenManager.startCapture, G3RtcWebRtcManager.startMicrophone, and LiveAudioInputManager.connectMicrophone guard accessors and stream leaks", async () => {
    const makeTrack = (kind = "audio", readyState = "live") => {
        const track = {
            kind,
            readyState,
            stopped: 0,
            stop() {
                this.stopped++;
                this.readyState = "ended";
            },
            addEventListener() {},
        };
        return track;
    };
    const makeStream = (...tracks) => ({
        getTracks: () => tracks,
        getAudioTracks: () => tracks.filter((t) => t.kind === "audio"),
        getVideoTracks: () => tracks.filter((t) => t.kind === "video"),
    });

    // 1. MicLevelMeter.stop(): frozen instance, throwing context/stopping/_emitLevel/onLevel accessors,
    //    and re-entrant stop() on a frozen instance.
    {
        const cancelled = [];
        const errors = [];
        const { MicLevelMeter } = loadScript("live-media-manager.js", ["MicLevelMeter"], {
            cancelAnimationFrame: (id) => cancelled.push(id),
            console: {
                log() {},
                warn() {},
                error(...args) {
                    errors.push(args.join(" "));
                },
            },
        });

        // 1a. Frozen instance still cancels frame, closes AudioContext, emits 0 once, and blocks re-entrant recursion.
        let closed = 0;
        const levels = [];
        const meterFrozen = new MicLevelMeter((level) => {
            levels.push(level);
            if (levels.length === 1) meterFrozen.stop();
        });
        meterFrozen.frame = 0;
        meterFrozen.context = {
            state: "running",
            close() {
                closed++;
                this.state = "closed";
                return Promise.resolve();
            },
        };
        Object.freeze(meterFrozen);
        assert.doesNotThrow(() => meterFrozen.stop());
        assert.deepStrictEqual(cancelled, [0, 0]);
        assert.equal(closed, 1);
        assert.deepStrictEqual(levels, [0]);
        // Subsequent stop() after the first returns emits 0 again (WeakSet cleaned up in finally).
        assert.doesNotThrow(() => meterFrozen.stop());
        assert.deepStrictEqual(levels, [0, 0]);

        // 1b. Throwing context getter still emits 0; throwing context setter still closes AudioContext and emits 0.
        const levelsThrowGetter = [];
        const meterThrowGetter = new MicLevelMeter((level) => levelsThrowGetter.push(level));
        Object.defineProperty(meterThrowGetter, "context", {
            configurable: true,
            get() {
                throw new Error("context getter boom");
            },
        });
        assert.doesNotThrow(() => meterThrowGetter.stop());
        assert.deepStrictEqual(levelsThrowGetter, [0]);

        let closedOnSetter = 0;
        const levelsThrowSetter = [];
        const meterThrowSetter = new MicLevelMeter((level) => levelsThrowSetter.push(level));
        const ctxSetter = {
            state: "running",
            close() {
                closedOnSetter++;
                this.state = "closed";
                return Promise.resolve();
            },
        };
        Object.defineProperty(meterThrowSetter, "context", {
            configurable: true,
            get() {
                return ctxSetter;
            },
            set() {
                throw new Error("context setter boom");
            },
        });
        assert.doesNotThrow(() => meterThrowSetter.stop());
        assert.equal(closedOnSetter, 1);
        assert.deepStrictEqual(levelsThrowSetter, [0]);

        // 1c. Throwing stopping getter/setter still closes AudioContext, emits 0, and prevents recursion.
        let closedOnStopping = 0;
        const levelsStopping = [];
        const meterStopping = new MicLevelMeter((level) => {
            levelsStopping.push(level);
            if (levelsStopping.length === 1) meterStopping.stop();
        });
        meterStopping.context = {
            state: "running",
            close() {
                closedOnStopping++;
                this.state = "closed";
                return Promise.resolve();
            },
        };
        Object.defineProperty(meterStopping, "stopping", {
            configurable: true,
            get() {
                throw new Error("stopping getter boom");
            },
            set() {
                throw new Error("stopping setter boom");
            },
        });
        assert.doesNotThrow(() => meterStopping.stop());
        assert.equal(closedOnStopping, 1);
        assert.deepStrictEqual(levelsStopping, [0]);

        // 1d. Overridden throwing/non-function _emitLevel still leaves stop() non-throwing and logs / falls back.
        const levelsFallback = [];
        const meterNonFnEmit = new MicLevelMeter((level) => levelsFallback.push(level));
        meterNonFnEmit._emitLevel = "not-a-function";
        assert.doesNotThrow(() => meterNonFnEmit.stop());
        assert.deepStrictEqual(levelsFallback, [0]);

        const meterThrowEmit = new MicLevelMeter(() => {});
        meterThrowEmit._emitLevel = () => {
            throw new Error("emit override boom");
        };
        assert.doesNotThrow(() => meterThrowEmit.stop());
        assert.ok(errors.some((e) => e.includes("Error in MicLevelMeter stop:")));
    }

    // 2. LiveScreenManager.startCapture(): stops newly granted screen stream when _detach() or generation getter throws.
    {
        const track1 = makeTrack("video");
        const track2 = makeTrack("video");
        const track3 = makeTrack("video");
        const track4 = makeTrack("video");
        let pickQueue = [makeStream(track2), makeStream(track3), makeStream(track4)];
        const { LiveScreenManager } = loadScript("live-media-manager.js", ["LiveScreenManager"], {
            navigator: {
                mediaDevices: {
                    getDisplayMedia: async () => {
                        const next = pickQueue.shift();
                        if (next instanceof Error) throw next;
                        return next;
                    },
                },
            },
            console: { log() {}, warn() {}, error() {} },
        });

        // 2a. Throwing overridden _detach() stops the newly picked stream before rethrowing.
        const scr1 = new LiveScreenManager(null, null);
        scr1.stream = makeStream(track1);
        scr1._detach = () => {
            throw new Error("detach override boom");
        };
        await assert.rejects(() => scr1.startCapture(), /detach override boom/);
        assert.equal(track2.readyState, "ended");
        assert.equal(track2.stopped, 1);

        // 2b. Throwing generation getter after getDisplayMedia settles stops the picked stream before rethrowing.
        const scr2 = new LiveScreenManager(null, null);
        let genReads = 0;
        let genVal = 0;
        Object.defineProperty(scr2, "generation", {
            configurable: true,
            get() {
                genReads++;
                if (genReads >= 2) throw new Error("screen generation boom");
                return genVal;
            },
            set(v) {
                genVal = v;
            },
        });
        await assert.rejects(() => scr2.startCapture(), /screen generation boom/);
        assert.equal(track3.readyState, "ended");
        assert.equal(track3.stopped, 1);

        // 2c. Throwing generation getter during getDisplayMedia rejection preserves the picker error.
        pickQueue = [new Error("picker cancelled")];
        const scr3 = new LiveScreenManager(null, null);
        let errGenReads = 0;
        let errGenVal = 0;
        Object.defineProperty(scr3, "generation", {
            configurable: true,
            get() {
                errGenReads++;
                if (errGenReads >= 2) throw new Error("screen catch generation boom");
                return errGenVal;
            },
            set(v) {
                errGenVal = v;
            },
        });
        await assert.rejects(() => scr3.startCapture(), /picker cancelled/);
    }

    // 3. G3RtcWebRtcManager.startMicrophone(): stops stream on silent/mismatched micStream, throwing getters,
    //    and throwing audioSender getter; preserves original error when micGeneration throws in catch.
    {
        const makeRtcHarness = (getUserMediaImpl) => {
            const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
                navigator: {
                    mediaDevices: {
                        getUserMedia: getUserMediaImpl,
                    },
                },
                console: { log() {}, warn() {}, error() {} },
            });
            return G3RtcWebRtcManager;
        };

        // 3a. Silent/non-storing micStream setter stops granted stream instead of leaking it.
        const silentTrack = makeTrack("audio");
        let replaced = 0;
        const RtcA = makeRtcHarness(async () => makeStream(silentTrack));
        const rtcA = new RtcA(null);
        rtcA.audioSender = {
            replaceTrack: async (nextTrack) => {
                if (nextTrack) replaced++;
            },
        };
        Object.defineProperty(rtcA, "micStream", {
            configurable: true,
            get() {
                return null;
            },
            set() {},
        });
        await assert.doesNotReject(() => rtcA.startMicrophone());
        assert.equal(silentTrack.readyState, "ended");
        assert.equal(silentTrack.stopped, 1);
        assert.equal(replaced, 0);

        // 3b. Throwing micGeneration getter after getUserMedia stops granted stream.
        const genTrack1 = makeTrack("audio");
        const RtcB = makeRtcHarness(async () => makeStream(genTrack1));
        const rtcB = new RtcB(null);
        let bReads = 0;
        let bVal = 0;
        Object.defineProperty(rtcB, "micGeneration", {
            configurable: true,
            get() {
                bReads++;
                // Read 1 in stopMicrophone() ++, Read 2 in startMicrophone() const generation, Read 3 after gUM.
                if (bReads >= 3) throw new Error("micGeneration after gUM boom");
                return bVal;
            },
            set(v) {
                bVal = v;
            },
        });
        await assert.rejects(() => rtcB.startMicrophone(), /micGeneration after gUM boom/);
        assert.equal(genTrack1.readyState, "ended");
        assert.equal(genTrack1.stopped, 1);

        // 3c. Throwing micGeneration getter after this.micStream = stream clears micStream and stops stream.
        const genTrack2 = makeTrack("audio");
        const RtcC = makeRtcHarness(async () => makeStream(genTrack2));
        const rtcC = new RtcC(null);
        let cReads = 0;
        let cVal = 0;
        Object.defineProperty(rtcC, "micGeneration", {
            configurable: true,
            get() {
                cReads++;
                // Read 1 stopMicrophone++, Read 2 const generation, Read 3 after gUM, Read 4 after micStream set.
                if (cReads >= 4) throw new Error("micGeneration post-set boom");
                return cVal;
            },
            set(v) {
                cVal = v;
            },
        });
        await assert.rejects(() => rtcC.startMicrophone(), /micGeneration post-set boom/);
        assert.equal(genTrack2.readyState, "ended");
        assert.equal(genTrack2.stopped, 1);
        assert.equal(rtcC.micStream, null);

        // 3d. Throwing micStream getter on post-set verification stops granted stream.
        const readThrowTrack = makeTrack("audio");
        const RtcD = makeRtcHarness(async () => makeStream(readThrowTrack));
        const rtcD = new RtcD(null);
        let dBacking = null;
        let dSet = false;
        Object.defineProperty(rtcD, "micStream", {
            configurable: true,
            get() {
                if (dSet) throw new Error("micStream post-set getter boom");
                return dBacking;
            },
            set(v) {
                dBacking = v;
                if (v) dSet = true;
            },
        });
        await assert.rejects(() => rtcD.startMicrophone(), /micStream post-set getter boom/);
        assert.equal(readThrowTrack.readyState, "ended");
        assert.equal(readThrowTrack.stopped, 1);

        // 3e. Throwing audioSender getter after micStream set clears micStream and stops stream.
        const senderThrowTrack = makeTrack("audio");
        const RtcE = makeRtcHarness(async () => makeStream(senderThrowTrack));
        const rtcE = new RtcE(null);
        let eReads = 0;
        Object.defineProperty(rtcE, "audioSender", {
            configurable: true,
            get() {
                eReads++;
                // Read 1 in stopMicrophone(); Read 2 in startMicrophone() throws.
                if (eReads >= 2) throw new Error("audioSender getter boom");
                return null;
            },
            set() {},
        });
        await assert.rejects(() => rtcE.startMicrophone(), /audioSender getter boom/);
        assert.equal(senderThrowTrack.readyState, "ended");
        assert.equal(senderThrowTrack.stopped, 1);
        assert.equal(rtcE.micStream, null);

        // 3f. Throwing micGeneration getter in getUserMedia and _replaceTrack catch preserves original errors.
        const RtcF1 = makeRtcHarness(async () => {
            throw new Error("gum denied");
        });
        const rtcF1 = new RtcF1(null);
        let f1Reads = 0;
        let f1Val = 0;
        Object.defineProperty(rtcF1, "micGeneration", {
            configurable: true,
            get() {
                f1Reads++;
                if (f1Reads >= 3) throw new Error("catch gen boom");
                return f1Val;
            },
            set(v) {
                f1Val = v;
            },
        });
        await assert.rejects(() => rtcF1.startMicrophone(), /gum denied/);

        const f2Track = makeTrack("audio");
        const RtcF2 = makeRtcHarness(async () => makeStream(f2Track));
        const rtcF2 = new RtcF2(null);
        let f2FailGen = false;
        let f2Val = 0;
        Object.defineProperty(rtcF2, "micGeneration", {
            configurable: true,
            get() {
                if (f2FailGen) throw new Error("replace catch gen boom");
                return f2Val;
            },
            set(v) {
                f2Val = v;
            },
        });
        rtcF2.audioSender = {
            replaceTrack: async (nextTrack) => {
                if (!nextTrack) return;
                f2FailGen = true;
                throw new Error("replaceTrack failed");
            },
        };
        await assert.rejects(() => rtcF2.startMicrophone(), /replaceTrack failed/);
        assert.equal(f2Track.readyState, "ended");
        assert.equal(rtcF2.micStream, null);
    }

    // 4. LiveAudioInputManager.connectMicrophone(): guards throwing this.generation at every post-await
    //    check and catch block without leaking AudioContext, MediaStream, processor, or interval.
    {
        const runScenario = async (scenario) => {
            let ctxClosed = 0;
            let procDisconnected = 0;
            let clearedIntervals = 0;
            let nextIntervalId = 10;
            const track = makeTrack("audio");
            let streamToReturn = makeStream(track);
            if (scenario.badAudioTracksBeforeModule) {
                streamToReturn = {
                    getTracks: () => [track],
                    getAudioTracks() {
                        throw new Error("pre-module getAudioTracks boom");
                    },
                };
            } else if (scenario.badAudioTracksAfterModule) {
                let calls = 0;
                streamToReturn = {
                    getTracks: () => [track],
                    getAudioTracks() {
                        calls++;
                        if (calls >= 2) throw new Error("post-module getAudioTracks boom");
                        return [track];
                    },
                };
            }
            const { LiveAudioInputManager } = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
                AudioContext: class {
                    constructor() {
                        this.state = "running";
                        this.audioWorklet = {
                            addModule: async () => {
                                if (scenario.addModuleFail) throw new Error("addModule boom");
                            },
                        };
                    }
                    createMediaStreamSource() {
                        if (scenario.createSourceFail) throw new Error("createSource boom");
                        return { connect() {} };
                    }
                    close() {
                        ctxClosed++;
                        this.state = "closed";
                        return Promise.resolve();
                    }
                },
                AudioWorkletNode: class {
                    constructor() {
                        this.port = { onmessage: null };
                        this.onprocessorerror = null;
                    }
                    disconnect() {
                        procDisconnected++;
                    }
                },
                navigator: {
                    mediaDevices: {
                        getUserMedia: async () => {
                            if (scenario.gumFail) throw new Error("gum boom");
                            return streamToReturn;
                        },
                    },
                },
                setInterval: () => {
                    if (scenario.setIntervalFail) throw new Error("setInterval boom");
                    return nextIntervalId++;
                },
                clearInterval: () => {
                    clearedIntervals++;
                },
                console: { log() {}, warn() {}, error() {} },
            });

            const mgr = new LiveAudioInputManager();
            if (scenario.silentStreamSetter) {
                Object.defineProperty(mgr, "stream", {
                    configurable: true,
                    get() {
                        return null;
                    },
                    set() {},
                });
            }
            let genReads = 0;
            let genVal = 0;
            Object.defineProperty(mgr, "generation", {
                configurable: true,
                get() {
                    genReads++;
                    if (genReads >= scenario.throwOnGenRead) {
                        throw new Error(`generation boom @${scenario.throwOnGenRead}`);
                    }
                    return genVal;
                },
                set(v) {
                    genVal = v;
                },
            });

            await assert.rejects(() => mgr.connectMicrophone(), scenario.expectedError, scenario.name);
            assert.equal(ctxClosed, 1, `${scenario.name}: AudioContext closed once`);
            if (!scenario.gumFail) {
                assert.equal(track.readyState, "ended", `${scenario.name}: mic track stopped`);
                assert.equal(track.stopped, 1, `${scenario.name}: mic track stopped once`);
            }
            if (scenario.expectProcDisconnected) {
                assert.equal(procDisconnected, 1, `${scenario.name}: processor disconnected`);
            }
            if (!scenario.silentStreamSetter) {
                assert.equal(mgr.stream, null, `${scenario.name}: stream cleared`);
            }
            assert.equal(mgr.audioContext, null, `${scenario.name}: audioContext cleared`);
            assert.equal(mgr.processor, null, `${scenario.name}: processor cleared`);
            assert.equal(mgr.interval, null, `${scenario.name}: interval cleared`);
            assert.equal(clearedIntervals, 0, `${scenario.name}: no leaked interval`);
        };

        // Read 1: initial disconnectMicrophone() ++, Read 2: const generation = this.generation.
        // Read 3: after getUserMedia (or in getUserMedia catch).
        // Read 4: after this.stream = stream (or in pre-module getAudioTracks catch).
        // Read 5: after addModule (or in addModule catch).
        // Read 6: in post-module getAudioTracks catch or inside wiring try block (after intervalMs).
        // Read 7: in wiring catch block.
        const scenarios = [
            {
                name: "getUserMedia catch throwing generation",
                gumFail: true,
                throwOnGenRead: 3,
                expectedError: /gum boom/,
            },
            {
                name: "post-getUserMedia throwing generation",
                throwOnGenRead: 3,
                expectedError: /generation boom @3/,
            },
            {
                name: "post-stream-set throwing generation",
                throwOnGenRead: 4,
                expectedError: /generation boom @4/,
            },
            {
                name: "post-stream-set throwing generation with silent stream setter",
                silentStreamSetter: true,
                throwOnGenRead: 4,
                expectedError: /generation boom @4/,
            },
            {
                name: "pre-module getAudioTracks catch throwing generation",
                badAudioTracksBeforeModule: true,
                throwOnGenRead: 5,
                expectedError: /pre-module getAudioTracks boom/,
            },
            {
                name: "addModule catch throwing generation",
                addModuleFail: true,
                throwOnGenRead: 5,
                expectedError: /addModule boom/,
            },
            {
                name: "post-addModule throwing generation",
                throwOnGenRead: 5,
                expectedError: /generation boom @5/,
            },
            {
                name: "post-module getAudioTracks catch throwing generation",
                badAudioTracksAfterModule: true,
                throwOnGenRead: 6,
                expectedError: /post-module getAudioTracks boom/,
            },
            {
                name: "wiring block throwing generation",
                throwOnGenRead: 6,
                expectedError: /generation boom @6/,
            },
            {
                name: "wiring catch throwing generation after processor created",
                setIntervalFail: true,
                throwOnGenRead: 7,
                expectProcDisconnected: true,
                expectedError: /setInterval boom/,
            },
        ];
        for (const scenario of scenarios) {
            await runScenario(scenario);
        }
    }
});

test("G3RtcWebRtcManager onconnectionstatechange, waitForIceGathering checkState, and completeSession playVideoElement callback guard throwing accessors", async () => {
    const stateEl = { textContent: "" };
    const clearedTimers = [];
    const scheduledTimers = [];
    let nextTimerId = 100;
    const warnings = [];
    const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
        randomId: () => "group-1",
        document: {
            getElementById: (id) => (id === "webrtc-state" ? stateEl : null),
        },
        MediaStream: class {
            constructor() {
                this.id = "remote-stream";
                this.tracks = [];
            }
            addTrack(t) {
                this.tracks.push(t);
            }
        },
        RTCPeerConnection: class {
            constructor() {
                this.connectionState = "new";
                this.iceGatheringState = "complete";
                this.localDescription = { sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:0\r\n" };
                this.onconnectionstatechange = null;
                this._listeners = new Map();
            }
            createDataChannel() {
                return { close() {} };
            }
            addTransceiver(kind) {
                return {
                    mid: kind === "audio" ? "0" : "1",
                    sender: { replaceTrack: async () => {} },
                    receiver: { track: { kind, readyState: "live", stop() {} } },
                };
            }
            async setLocalDescription() {}
            async setRemoteDescription() {}
            addEventListener(type, fn) {
                if (!this._listeners.has(type)) this._listeners.set(type, new Set());
                this._listeners.get(type).add(fn);
            }
            removeEventListener(type, fn) {
                this._listeners.get(type)?.delete(fn);
            }
            emit(type) {
                for (const fn of [...(this._listeners.get(type) || [])]) fn();
            }
            close() {
                this.connectionState = "closed";
            }
        },
        setTimeout: (fn, ms) => {
            const id = nextTimerId++;
            scheduledTimers.push({ id, fn, ms });
            return id;
        },
        clearTimeout: (id) => {
            clearedTimers.push(id);
        },
        setInterval: () => 500,
        clearInterval: () => {},
        console: {
            log() {},
            warn: (...args) => warnings.push(args.map(String).join(" ")),
            error() {},
        },
    });

    // 1. onconnectionstatechange: throwing this.hasConnected setter / frozen instance still clears connectTimer,
    //    throwing this.pc getter returns cleanly, and throwing clearConnectTimer/_failConnection overrides are isolated.
    {
        const mgr = new G3RtcWebRtcManager(null);
        await mgr.initiateSession();
        const pc = mgr.pc;
        mgr.connectTimer = 777;

        // 1a. Frozen instance (hasConnected write throws in strict mode) on "connected":
        //     still updates UI state and clears connectTimer without throwing.
        Object.freeze(mgr);
        pc.connectionState = "connected";
        assert.doesNotThrow(() => pc.onconnectionstatechange());
        assert.equal(stateEl.textContent, "connected");
        assert.ok(clearedTimers.includes(777), "connectTimer cleared on frozen instance");
    }
    {
        const mgr = new G3RtcWebRtcManager(null);
        await mgr.initiateSession();
        const pc = mgr.pc;
        mgr.connectTimer = 778;
        Object.defineProperty(mgr, "hasConnected", {
            configurable: true,
            get() {
                return false;
            },
            set() {
                throw new Error("hasConnected setter boom");
            },
        });
        mgr.clearConnectTimer = () => {
            throw new Error("clearConnectTimer override boom");
        };
        pc.connectionState = "connected";
        assert.doesNotThrow(() => pc.onconnectionstatechange());
        assert.equal(stateEl.textContent, "connected");
        assert.ok(clearedTimers.includes(778), "prototype clearConnectTimer fallback ran on connected");
        assert.equal(mgr.connectTimer, null);

        // 1b. "failed" state with throwing clearConnectTimer and _failConnection overrides.
        mgr.connectTimer = 779;
        mgr._failConnection = () => {
            throw new Error("_failConnection override boom");
        };
        pc.connectionState = "failed";
        assert.doesNotThrow(() => pc.onconnectionstatechange());
        assert.ok(clearedTimers.includes(779), "prototype clearConnectTimer fallback ran on failed");
        assert.equal(mgr.connectTimer, null);

        // 1c. Throwing this.pc getter inside onconnectionstatechange returns quietly.
        Object.defineProperty(mgr, "pc", {
            configurable: true,
            get() {
                throw new Error("pc getter boom");
            },
        });
        pc.connectionState = "connected";
        assert.doesNotThrow(() => pc.onconnectionstatechange());
    }

    // 2. waitForIceGathering() checkState: throwing this.pc getter finishes cleanly instead of
    //    throwing out of icegatheringstatechange and hanging until timeout.
    {
        const mgr = new G3RtcWebRtcManager(null);
        await mgr.initiateSession();
        const pc = mgr.pc;
        pc.iceGatheringState = "gathering";
        const waitPromise = mgr.waitForIceGathering(3000);
        const timerEntry = scheduledTimers[scheduledTimers.length - 1];
        Object.defineProperty(mgr, "pc", {
            configurable: true,
            get() {
                throw new Error("pc getter boom in checkState");
            },
        });
        assert.doesNotThrow(() => pc.emit("icegatheringstatechange"));
        await waitPromise;
        assert.ok(clearedTimers.includes(timerEntry.id), "ICE gathering timer cleared when pc getter threw");
        assert.equal(pc._listeners.get("icegatheringstatechange")?.size ?? 0, 0, "listener removed");
    }

    // 3. completeSession() playVideoElement error callback: throwing this.pc getter on async
    //    video.play() rejection does not cause an unhandled rejection (and sync throw does not break).
    {
        let rejectPlay;
        const videoEl = {
            srcObject: null,
            removeAttribute() {},
            play() {
                return new Promise((_, reject) => {
                    rejectPlay = reject;
                });
            },
        };
        const mgr = new G3RtcWebRtcManager(videoEl);
        let autoplayBlockedCount = 0;
        mgr.onAutoplayBlocked = () => {
            autoplayBlockedCount++;
        };
        await mgr.initiateSession();
        await mgr.completeSession("v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n");
        Object.defineProperty(mgr, "pc", {
            configurable: true,
            get() {
                throw new Error("pc getter boom in play callback");
            },
        });

        let unhandled = null;
        const onUnhandled = (reason) => {
            unhandled = reason;
        };
        process.on("unhandledRejection", onUnhandled);
        try {
            rejectPlay(Object.assign(new Error("blocked"), { name: "NotAllowedError" }));
            await new Promise((r) => setImmediate(r));
            await new Promise((r) => setImmediate(r));
        } finally {
            process.off("unhandledRejection", onUnhandled);
        }
        assert.equal(unhandled, null, "no unhandled rejection when this.pc getter throws in play error callback");
        assert.equal(autoplayBlockedCount, 0, "stale/unreadable pc skips onAutoplayBlocked");
    }
});

test("MicLevelMeter onFrame and LiveFrameSource/G3RtcWebRtcManager onTrackEnded guard throwing accessors", async () => {
    // 1. MicLevelMeter.start() onFrame: throwing this.context getter before or during tick stops meter,
    //    closes the local AudioContext, and falls back to MicLevelMeter.prototype.stop if stop() throws.
    {
        const errors = [];
        const contexts = [];
        let rafQueue = [];
        let nextFrameId = 100;

        class FakeAudioContext {
            constructor() {
                this.state = "running";
                this.closed = 0;
                contexts.push(this);
            }
            createAnalyser() {
                return {
                    fftSize: 512,
                    getFloatTimeDomainData(arr) {
                        arr.fill(0.25);
                    },
                };
            }
            createMediaStreamSource() {
                return { connect() {} };
            }
            close() {
                this.closed++;
                this.state = "closed";
                return Promise.resolve();
            }
        }

        const { MicLevelMeter } = loadScript("live-media-manager.js", ["MicLevelMeter"], {
            window: { AudioContext: FakeAudioContext },
            requestAnimationFrame: (cb) => {
                const id = nextFrameId++;
                rafQueue.push({ id, cb });
                return id;
            },
            cancelAnimationFrame: (id) => {
                rafQueue = rafQueue.filter((entry) => entry.id !== id);
            },
            console: {
                log() {},
                warn() {},
                error: (...args) => errors.push(args.map(String).join(" ")),
            },
        });

        // 1a. Throwing this.context getter on entry to onFrame stops meter and closes local context.
        const levels1 = [];
        const meter1 = new MicLevelMeter((level) => levels1.push(level));
        meter1.start({});
        const ctx1 = contexts[0];
        const frame1 = rafQueue.shift();
        Object.defineProperty(meter1, "context", {
            configurable: true,
            get() {
                throw new Error("context getter boom on entry");
            },
            set() {},
        });
        assert.doesNotThrow(() => frame1.cb());
        assert.equal(ctx1.closed, 1, "local AudioContext closed when this.context throws on entry");
        assert.equal(meter1.frame, null, "frame cleared on entry throw");
        assert.equal(levels1.at(-1), 0, "stop emitted level 0 on entry throw");
        assert.equal(rafQueue.length, 0, "no new rAF scheduled");

        // 1b. Throwing this.context getter during runTick (and in catch) + throwing stop() override
        //     still closes the local context and falls back to prototype stop().
        const levels2 = [];
        let tickCount = 0;
        let throwContext = false;
        const meter2 = new MicLevelMeter((level) => {
            levels2.push(level);
            tickCount++;
            if (tickCount === 3) {
                throwContext = true;
            }
        });
        meter2.start({});
        const ctx2 = contexts[1];
        const frame2 = rafQueue.shift();
        Object.defineProperty(meter2, "context", {
            configurable: true,
            get() {
                if (throwContext) throw new Error("context getter boom mid-tick");
                return ctx2;
            },
            set() {},
        });
        meter2.stop = () => {
            throw new Error("stop override boom");
        };
        assert.doesNotThrow(() => frame2.cb());
        assert.equal(ctx2.closed, 1, "local AudioContext closed when this.context throws in runTick/catch");
        assert.equal(meter2.frame, null, "frame cleared via prototype stop fallback");
        assert.equal(levels2.at(-1), 0, "prototype stop emitted level 0");
        assert.equal(rafQueue.length, 0, "no new rAF scheduled after catch");

        // 1c. Throwing stop() override on a non-throwing tick error still runs prototype stop() and closes context.
        const levels3 = [];
        let calls3 = 0;
        const meter3 = new MicLevelMeter((level) => {
            levels3.push(level);
            calls3++;
            if (calls3 === 3) throw new Error("onLevel boom");
        });
        meter3.start({});
        const ctx3 = contexts[2];
        const frame3 = rafQueue.shift();
        meter3.stop = () => {
            throw new Error("stop override boom 3");
        };
        assert.doesNotThrow(() => frame3.cb());
        assert.equal(ctx3.closed, 1, "AudioContext closed via prototype stop fallback");
        assert.equal(meter3.context, null, "context cleared via prototype stop fallback");
        assert.equal(meter3.frame, null, "frame cleared via prototype stop fallback");
        assert.equal(levels3.at(-1), 0, "prototype stop emitted level 0");
        assert.ok(errors.length >= 3);
    }

    // 2. LiveFrameSource._attach() onTrackEnded: throwing this.stream getter returns cleanly without
    //    throwing out of the track "ended" listener; throwing _detach override falls back to prototype _detach.
    {
        const { LiveVideoManager } = loadScript("live-media-manager.js", ["LiveVideoManager"], {
            setInterval: () => 42,
            clearInterval: () => {},
        });

        const makeStreamWithEnded = () => {
            const endedListeners = [];
            let stopped = 0;
            const track = {
                readyState: "live",
                addEventListener(type, fn) {
                    if (type === "ended") endedListeners.push(fn);
                },
                stop() {
                    stopped++;
                    this.readyState = "ended";
                },
            };
            const stream = {
                getTracks: () => [track],
                getVideoTracks: () => [track],
            };
            return {
                stream,
                track,
                fireEnded() {
                    for (const fn of [...endedListeners]) fn();
                },
                get stopped() {
                    return stopped;
                },
            };
        };

        // 2a. Throwing this.stream getter inside onTrackEnded does not escape uncaught.
        const previewA = { srcObject: null };
        const mgrA = new LiveVideoManager(previewA, null);
        let endedCallsA = 0;
        mgrA.onEnded = () => {
            endedCallsA++;
        };
        const mediaA = makeStreamWithEnded();
        assert.equal(mgrA._attach(mediaA.stream, false), true);
        Object.defineProperty(mgrA, "stream", {
            configurable: true,
            get() {
                throw new Error("stream getter boom");
            },
        });
        assert.doesNotThrow(() => mediaA.fireEnded());
        assert.equal(endedCallsA, 0, "unreadable this.stream treated as stale and skips onEnded");

        // 2b. Throwing _detach() override inside onTrackEnded falls back to LiveFrameSource.prototype._detach()
        //     and still fires onEnded.
        const previewB = { srcObject: null };
        const mgrB = new LiveVideoManager(previewB, null);
        const endedTracksB = [];
        mgrB.onEnded = (track) => {
            endedTracksB.push(track);
        };
        const mediaB = makeStreamWithEnded();
        assert.equal(mgrB._attach(mediaB.stream, true), true);
        mgrB._detach = () => {
            throw new Error("_detach override boom");
        };
        assert.doesNotThrow(() => mediaB.fireEnded());
        assert.equal(mgrB.stream, null, "prototype _detach cleared stream");
        assert.equal(previewB.srcObject, null, "prototype _detach cleared preview srcObject");
        assert.equal(mediaB.stopped, 1, "prototype _detach stopped video track");
        assert.deepEqual(endedTracksB, [mediaB.track], "onEnded still fired after prototype _detach fallback");
    }

    // 3. G3RtcWebRtcManager.startMicrophone() onTrackEnded: throwing this.micStream getter returns cleanly
    //    without throwing out of the audio track "ended" listener.
    {
        const endedListeners = [];
        const audioTrack = {
            readyState: "live",
            addEventListener(type, fn) {
                if (type === "ended") endedListeners.push(fn);
            },
            stop() {
                this.readyState = "ended";
            },
        };
        const micStream = {
            getTracks: () => [audioTrack],
            getAudioTracks: () => [audioTrack],
        };
        const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            navigator: {
                mediaDevices: {
                    getUserMedia: async () => micStream,
                },
            },
        });

        const rtc = new G3RtcWebRtcManager(null);
        let micEndedCalls = 0;
        rtc.onMicrophoneEnded = () => {
            micEndedCalls++;
        };
        await rtc.startMicrophone();
        Object.defineProperty(rtc, "micStream", {
            configurable: true,
            get() {
                throw new Error("micStream getter boom");
            },
        });
        assert.doesNotThrow(() => {
            for (const fn of [...endedListeners]) fn();
        });
        assert.equal(micEndedCalls, 0, "unreadable this.micStream treated as stale and skips onMicrophoneEnded");
    }
});

test("LiveVideoOutputManager sourceopen, updateend, playVideoElement, and play callbacks guard throwing accessors", async () => {
    const createHarness = ({ addSourceBufferError = null, playBehavior = "resolve" } = {}) => {
        const msListeners = {};
        const sbListeners = {};
        const videoListeners = {};
        const errors = [];
        const warnings = [];
        let addSourceBufferCalls = 0;
        let rejectPlay = null;

        const sourceBuffer = {
            updating: false,
            buffered: { length: 1, start: () => 0, end: () => 10 },
            addEventListener(type, fn) {
                (sbListeners[type] ||= []).push(fn);
            },
            appendBuffer() {},
        };

        class FakeMediaSource {
            static isTypeSupported() {
                return true;
            }
            constructor() {
                this.readyState = "open";
            }
            addEventListener(type, fn) {
                (msListeners[type] ||= []).push(fn);
            }
            addSourceBuffer() {
                addSourceBufferCalls++;
                if (addSourceBufferError) throw addSourceBufferError;
                return sourceBuffer;
            }
        }

        const videoEl = {
            style: {},
            src: "",
            srcObject: null,
            currentTime: 0,
            addEventListener(type, fn) {
                (videoListeners[type] ||= []).push(fn);
            },
            play() {
                if (playBehavior === "syncThrow") {
                    const err = new Error("blocked");
                    err.name = "NotAllowedError";
                    throw err;
                }
                if (playBehavior === "asyncReject") {
                    return new Promise((_, reject) => {
                        rejectPlay = reject;
                    });
                }
                return Promise.resolve();
            },
        };

        const { LiveVideoOutputManager } = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
            MediaSource: FakeMediaSource,
            URL: {
                createObjectURL: () => "blob:video-test",
                revokeObjectURL: () => {},
            },
            document: {
                getElementById: (id) => (id === "video_player" ? videoEl : null),
            },
            console: {
                log() {},
                warn: (...args) => warnings.push(args),
                error: (...args) => errors.push(args),
            },
        });

        const mgr = new LiveVideoOutputManager();
        return {
            mgr,
            sourceBuffer,
            videoEl,
            warnings,
            errors,
            get addSourceBufferCalls() {
                return addSourceBufferCalls;
            },
            fireSourceOpen() {
                for (const fn of [...(msListeners.sourceopen || [])]) fn();
            },
            fireUpdateEnd() {
                for (const fn of [...(sbListeners.updateend || [])]) fn();
            },
            fireVideoPlay() {
                for (const fn of [...(videoListeners.play || [])]) fn();
            },
            rejectPlay(err) {
                if (rejectPlay) rejectPlay(err);
            },
        };
    };

    // 1a. sourceopen: throwing mediaSource, sourceBuffer, playbackFailed, or unplayableDetail getters
    //     return cleanly without throwing or calling addSourceBuffer()/markUnplayable().
    for (const field of ["mediaSource", "sourceBuffer", "playbackFailed", "unplayableDetail"]) {
        const h = createHarness();
        let markCalls = 0;
        h.mgr.markUnplayable = () => {
            markCalls++;
        };
        h.mgr.initMediaSource();
        Object.defineProperty(h.mgr, field, {
            configurable: true,
            get() {
                throw new Error(`${field} getter boom`);
            },
        });
        assert.doesNotThrow(() => h.fireSourceOpen(), `sourceopen tolerates throwing ${field} getter`);
        assert.equal(h.addSourceBufferCalls, 0, `${field} throw skips addSourceBuffer`);
        assert.equal(markCalls, 0, `${field} throw skips markUnplayable`);
    }

    // 1b. sourceopen catch: throwing markUnplayable override falls back to prototype markUnplayable,
    //     and a frozen instance (throwing unplayableDetail setter) does not escape uncaught.
    {
        const hOverride = createHarness({ addSourceBufferError: new Error("addSB boom") });
        const playbackErrors = [];
        hOverride.mgr.onPlaybackError = (msg) => playbackErrors.push(msg);
        hOverride.mgr.initMediaSource();
        hOverride.mgr.chunkQueue.push(new ArrayBuffer(4));
        hOverride.mgr.queuedBytes = 4;
        hOverride.mgr.markUnplayable = () => {
            throw new Error("markUnplayable override boom");
        };
        assert.doesNotThrow(() => hOverride.fireSourceOpen());
        assert.ok(
            typeof hOverride.mgr.unplayableDetail === "string" &&
                hOverride.mgr.unplayableDetail.includes("addSB boom"),
            "prototype markUnplayable recorded unplayableDetail"
        );
        assert.equal(hOverride.mgr.playbackFailed, true, "prototype markUnplayable triggered failPlayback");
        assert.equal(playbackErrors.length, 1, "onPlaybackError fired once");

        const hFrozen = createHarness({ addSourceBufferError: new Error("frozen addSB boom") });
        hFrozen.mgr.initMediaSource();
        Object.freeze(hFrozen.mgr);
        assert.doesNotThrow(() => hFrozen.fireSourceOpen(), "frozen instance does not throw out of sourceopen");
        assert.ok(
            hFrozen.errors.some((args) => String(args[0]).includes("frozen addSB boom")),
            "frozen sourceopen error was still logged"
        );
    }

    // 2. updateend: throwing this.sourceBuffer getter, throwing processQueue override, and throwing
    //    this.playbackFailed inside processQueue() do not escape uncaught.
    {
        const hSb = createHarness();
        let processCalls = 0;
        hSb.mgr.initMediaSource();
        hSb.fireSourceOpen();
        hSb.mgr.processQueue = () => {
            processCalls++;
        };
        Object.defineProperty(hSb.mgr, "sourceBuffer", {
            configurable: true,
            get() {
                throw new Error("sourceBuffer getter boom");
            },
        });
        assert.doesNotThrow(() => hSb.fireUpdateEnd());
        assert.equal(processCalls, 0, "unreadable sourceBuffer skips processQueue");

        const hProcThrow = createHarness();
        hProcThrow.mgr.initMediaSource();
        hProcThrow.fireSourceOpen();
        hProcThrow.mgr.processQueue = () => {
            throw new Error("processQueue override boom");
        };
        assert.doesNotThrow(() => hProcThrow.fireUpdateEnd());
        assert.ok(
            hProcThrow.warnings.some((args) => String(args[0]).includes("updateend processQueue warning")),
            "updateend warning logged for processQueue throw"
        );

        const hPfThrow = createHarness();
        hPfThrow.mgr.initMediaSource();
        hPfThrow.fireSourceOpen();
        Object.defineProperty(hPfThrow.mgr, "playbackFailed", {
            configurable: true,
            get() {
                throw new Error("playbackFailed getter boom");
            },
        });
        assert.doesNotThrow(() => hPfThrow.fireUpdateEnd());
        assert.ok(
            hPfThrow.warnings.some((args) => String(args[0]).includes("updateend processQueue warning")),
            "updateend warning logged for playbackFailed getter throw inside processQueue"
        );
    }

    // 3. playVideoElement error callback: throwing mediaSource or playbackFailed getter on async
    //    video.play() rejection does not cause an unhandled rejection or fire onAutoplayBlocked.
    for (const field of ["mediaSource", "playbackFailed"]) {
        const unhandled = [];
        const onUnhandled = (reason) => unhandled.push(reason);
        process.on("unhandledRejection", onUnhandled);
        try {
            const h = createHarness({ playBehavior: "asyncReject" });
            let autoplayBlocked = 0;
            h.mgr.onAutoplayBlocked = () => {
                autoplayBlocked++;
            };
            h.mgr.initMediaSource();
            Object.defineProperty(h.mgr, field, {
                configurable: true,
                get() {
                    throw new Error(`play ${field} boom`);
                },
            });
            const err = new Error("Autoplay blocked");
            err.name = "NotAllowedError";
            h.rejectPlay(err);
            await new Promise((r) => setImmediate(r));
            await new Promise((r) => setTimeout(r, 10));
            assert.equal(unhandled.length, 0, `no unhandledRejection for throwing ${field} getter`);
            assert.equal(autoplayBlocked, 0, `throwing ${field} getter does not invoke onAutoplayBlocked`);
        } finally {
            process.off("unhandledRejection", onUnhandled);
        }
    }

    // 4. attachVideoListeners() "play" listener: throwing this.playbackFailed getter is caught
    //    inside the listener and leaves video.currentTime untouched.
    {
        const h = createHarness();
        h.mgr.attachVideoListeners(h.videoEl);
        h.mgr.sourceBuffer = h.sourceBuffer;
        h.videoEl.currentTime = 0;
        Object.defineProperty(h.mgr, "playbackFailed", {
            configurable: true,
            get() {
                throw new Error("play listener playbackFailed boom");
            },
        });
        assert.doesNotThrow(() => h.fireVideoPlay());
        assert.equal(h.videoEl.currentTime, 0, "throwing playbackFailed getter skips live-edge seek");
    }
});

test("startWebcam, LiveAudioInputManager callbacks, and attachVideoStream catch guard throwing accessors", async () => {
    // 1a. LiveVideoManager.startWebcam(): throwing this.generation getter after getUserMedia()
    //     stops the granted camera stream tracks and rejects with the getter error.
    {
        let resolveGum;
        const gumPromise = new Promise((resolve) => {
            resolveGum = resolve;
        });
        const videoTrack = fakeTrack();
        const stream = { getTracks: () => [videoTrack], getVideoTracks: () => [videoTrack] };
        const { LiveVideoManager } = loadScript("live-media-manager.js", ["LiveVideoManager"], {
            navigator: {
                mediaDevices: {
                    getUserMedia: () => gumPromise,
                },
            },
        });
        const video = new LiveVideoManager(null, null);
        const startPromise = video.startWebcam({ sendFrames: false });
        Object.defineProperty(video, "generation", {
            configurable: true,
            get() {
                throw new Error("webcam generation getter boom");
            },
        });
        resolveGum(stream);
        await assert.rejects(startPromise, /webcam generation getter boom/);
        assert.equal(videoTrack.readyState, "ended", "granted camera track stopped on generation getter throw");
        assert.equal(video.stream, null, "stream not attached");
    }

    // 1b. LiveVideoManager.startWebcam(): throwing this.generation getter when getUserMedia()
    //     rejects preserves the original getUserMedia() error instead of masking it.
    {
        let rejectGum;
        const gumPromise = new Promise((_, reject) => {
            rejectGum = reject;
        });
        const { LiveVideoManager } = loadScript("live-media-manager.js", ["LiveVideoManager"], {
            navigator: {
                mediaDevices: {
                    getUserMedia: () => gumPromise,
                },
            },
        });
        const video = new LiveVideoManager(null, null);
        const startPromise = video.startWebcam({ sendFrames: false });
        Object.defineProperty(video, "generation", {
            configurable: true,
            get() {
                throw new Error("webcam catch generation getter boom");
            },
        });
        rejectGum(new Error("camera permission denied"));
        await assert.rejects(startPromise, /camera permission denied/);
    }

    // 2. LiveAudioInputManager.connectMicrophone(): throwing this.processor or this.stream
    //    getters inside onprocessorerror, port.onmessage, and onTrackEnded do not throw uncaught.
    {
        const processors = [];
        const intervals = [];
        const audioTrack = fakeTrack();
        const stream = { getTracks: () => [audioTrack], getAudioTracks: () => [audioTrack] };
        class FakeAudioContext {
            constructor() {
                this.state = "running";
                this.audioWorklet = { addModule: async () => {} };
            }
            createMediaStreamSource() {
                return { connect() {} };
            }
            close() {
                this.state = "closed";
                return Promise.resolve();
            }
        }
        class FakeAudioWorkletNode {
            constructor() {
                this.port = { onmessage: null, postMessage() {} };
                this.onprocessorerror = null;
                processors.push(this);
            }
            disconnect() {}
        }
        const { LiveAudioInputManager } = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
            AudioContext: FakeAudioContext,
            AudioWorkletNode: FakeAudioWorkletNode,
            navigator: {
                mediaDevices: {
                    getUserMedia: async () => stream,
                },
            },
            setInterval(fn) {
                const id = intervals.length + 1;
                intervals.push(fn);
                return id;
            },
            clearInterval() {},
        });

        const mic = new LiveAudioInputManager();
        let failedCalls = 0;
        let endedCalls = 0;
        let chunkCalls = 0;
        mic.onMicrophoneFailed = () => {
            failedCalls++;
        };
        mic.onMicrophoneEnded = () => {
            endedCalls++;
        };
        mic.onNewAudioRecordingChunk = () => {
            chunkCalls++;
        };

        await mic.connectMicrophone();
        assert.equal(processors.length, 1);
        const proc = processors[0];

        Object.defineProperty(mic, "processor", {
            configurable: true,
            get() {
                throw new Error("processor getter boom");
            },
        });
        Object.defineProperty(mic, "stream", {
            configurable: true,
            get() {
                throw new Error("stream getter boom");
            },
        });

        assert.doesNotThrow(() => proc.onprocessorerror(new Error("worklet boom")));
        assert.equal(failedCalls, 0, "unreadable this.processor skips onMicrophoneFailed");

        assert.doesNotThrow(() => proc.port.onmessage({ data: new Int16Array([100, 200]) }));
        assert.equal(mic.pcmData.length, 0, "unreadable this.processor skips buffering PCM");
        assert.equal(chunkCalls, 0, "unreadable this.processor skips chunk callback");

        assert.doesNotThrow(() => audioTrack.end());
        assert.equal(endedCalls, 0, "unreadable this.stream skips onMicrophoneEnded");

        mic.disconnectMicrophone();
    }

    // 3a. G3RtcWebRtcManager.attachVideoStream(): throwing this.videoGeneration getter in catch
    //     rolls back this.videoTrack and preserves the original _replaceTrack() error.
    {
        const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {});
        const rtc = new G3RtcWebRtcManager(null);
        let rejectReplace;
        rtc.videoSender = {
            replaceTrack: () =>
                new Promise((_, reject) => {
                    rejectReplace = reject;
                }),
        };
        const track = fakeTrack();
        const stream = { getVideoTracks: () => [track] };
        const attachPromise = rtc.attachVideoStream(stream);
        assert.equal(rtc.videoTrack, track);
        Object.defineProperty(rtc, "videoGeneration", {
            configurable: true,
            get() {
                throw new Error("videoGeneration getter boom");
            },
        });
        rejectReplace(new Error("replaceTrack failed"));
        await assert.rejects(attachPromise, /replaceTrack failed/);
        assert.equal(rtc.videoTrack, null, "failed track rolled back even when videoGeneration throws");
    }

    // 3b. G3RtcWebRtcManager.attachVideoStream(): throwing this.videoTrack getter, throwing
    //     setter, or frozen instance in catch does not mask the original _replaceTrack() error.
    for (const mode of ["getter", "setter", "frozen"]) {
        const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {});
        const rtc = new G3RtcWebRtcManager(null);
        let rejectReplace;
        rtc.videoSender = {
            replaceTrack: () =>
                new Promise((_, reject) => {
                    rejectReplace = reject;
                }),
        };
        const track = fakeTrack();
        const stream = { getVideoTracks: () => [track] };
        const attachPromise = rtc.attachVideoStream(stream);
        if (mode === "getter") {
            Object.defineProperty(rtc, "videoTrack", {
                configurable: true,
                get() {
                    throw new Error("videoTrack getter boom");
                },
            });
        } else if (mode === "setter") {
            let stored = track;
            Object.defineProperty(rtc, "videoTrack", {
                configurable: true,
                get() {
                    return stored;
                },
                set() {
                    throw new Error("videoTrack setter boom");
                },
            });
        } else {
            Object.freeze(rtc);
        }
        rejectReplace(new Error(`replaceTrack ${mode} boom`));
        await assert.rejects(attachPromise, new RegExp(`replaceTrack ${mode} boom`));
    }

    // 3c. G3RtcWebRtcManager.attachVideoStream(): superseded catch reads videoGeneration once,
    //     returns cleanly without touching videoTrack, and throwing videoSender rolls back videoTrack.
    {
        const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {});
        const rtc = new G3RtcWebRtcManager(null);
        let rejectReplace;
        rtc.videoSender = {
            replaceTrack: () =>
                new Promise((_, reject) => {
                    rejectReplace = reject;
                }),
        };
        const track1 = fakeTrack();
        const attachPromise = rtc.attachVideoStream({ getVideoTracks: () => [track1] });
        let genReads = 0;
        let videoTrackReads = 0;
        const newerTrack = fakeTrack();
        Object.defineProperty(rtc, "videoGeneration", {
            configurable: true,
            get() {
                genReads++;
                return 2; // Superseded
            },
        });
        Object.defineProperty(rtc, "videoTrack", {
            configurable: true,
            get() {
                videoTrackReads++;
                return newerTrack;
            },
            set() {
                throw new Error("must not overwrite newer videoTrack");
            },
        });
        rejectReplace(new Error("stale replaceTrack failure"));
        await assert.doesNotReject(attachPromise);
        assert.equal(genReads, 1, "videoGeneration read once in catch");
        assert.equal(videoTrackReads, 0, "videoTrack untouched when superseded");

        const rtcSenderThrow = new G3RtcWebRtcManager(null);
        Object.defineProperty(rtcSenderThrow, "videoSender", {
            configurable: true,
            get() {
                throw new Error("videoSender getter boom");
            },
        });
        const track2 = fakeTrack();
        await assert.rejects(
            rtcSenderThrow.attachVideoStream({ getVideoTracks: () => [track2] }),
            /videoSender getter boom/
        );
        assert.equal(rtcSenderThrow.videoTrack, null, "videoTrack rolled back when videoSender throws");
    }
});

test("setInterval callbacks guard throwing accessors and overrides in LiveAudioInputManager.recordChunk() and LiveFrameSource.captureFrameB64()/newFrame()", async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
        const fakeTrack = (kind = "audio") => ({
            kind,
            readyState: "live",
            stop() {
                this.readyState = "ended";
            },
            addEventListener() {},
        });
        const makeAudioEnv = (overrides = {}) => {
            const errors = [];
            let tick = null;
            const track = fakeTrack("audio");
            const stream = {
                getTracks: () => [track],
                getAudioTracks: () => [track],
            };
            const g = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
                btoa,
                setInterval: (fn) => {
                    tick = fn;
                    return 1;
                },
                clearInterval() {},
                AudioContext: class {
                    constructor() {
                        this.state = "running";
                        this.audioWorklet = { addModule: async () => {} };
                    }
                    createMediaStreamSource() {
                        return { connect() {} };
                    }
                    close() {
                        return Promise.resolve();
                    }
                },
                AudioWorkletNode: class {
                    constructor() {
                        this.port = { onmessage: null };
                    }
                    connect() {}
                    disconnect() {}
                },
                navigator: {
                    mediaDevices: { getUserMedia: async () => stream },
                },
                console: {
                    log() {},
                    warn() {},
                    error: (...args) => errors.push(args),
                },
                ...overrides,
            });
            return { ...g, errors, getTick: () => tick };
        };

        // 1a. LiveAudioInputManager.recordChunk(): throwing pcmData getter does not escape recordChunk() or setInterval tick.
        {
            const env = makeAudioEnv();
            const mgr = new env.LiveAudioInputManager();
            await mgr.connectMicrophone();
            Object.defineProperty(mgr, "pcmData", {
                configurable: true,
                get() {
                    throw new Error("pcmData getter boom");
                },
            });
            assert.doesNotThrow(() => mgr.recordChunk());
            assert.doesNotThrow(() => env.getTick()());
            mgr.disconnectMicrophone();
        }

        // 1b. LiveAudioInputManager.recordChunk(): throwing pcmData setter and frozen instance tolerate
        //     non-array/throwing-length pcmData, deliver valid samples without replaying, and survive frozen pcmData.
        for (const mode of ["setter", "frozen"]) {
            const env = makeAudioEnv();
            const mgr = new env.LiveAudioInputManager();
            const sent = [];
            mgr.onNewAudioRecordingChunk = (chunk) => sent.push(chunk);
            const samples = [100, -200];
            if (mode === "setter") {
                let stored = samples;
                Object.defineProperty(mgr, "pcmData", {
                    configurable: true,
                    get() {
                        return stored;
                    },
                    set() {
                        throw new Error("pcmData setter boom");
                    },
                });
                assert.doesNotThrow(() => mgr.recordChunk());
                assert.equal(sent.length, 1);
                assert.equal(samples.length, 0, "mutable pcmData drained in-place when setter throws");
                assert.doesNotThrow(() => mgr.recordChunk());
                assert.equal(sent.length, 1, "second tick does not replay drained samples");

                // Non-array and throwing-length pcmData with throwing setter do not throw.
                stored = null;
                assert.doesNotThrow(() => mgr.recordChunk());
                stored = new Proxy([], {
                    get(target, prop) {
                        if (prop === "length") throw new Error("length boom");
                        return Reflect.get(target, prop);
                    },
                });
                assert.doesNotThrow(() => mgr.recordChunk());

                // Frozen pcmData array with throwing setter delivers without throwing.
                stored = Object.freeze([300, -400]);
                assert.doesNotThrow(() => mgr.recordChunk());
                assert.equal(sent.length, 2);
            } else {
                mgr.pcmData = samples;
                Object.freeze(mgr);
                assert.doesNotThrow(() => mgr.recordChunk());
                assert.equal(sent.length, 1);
                assert.equal(samples.length, 0, "mutable pcmData drained in-place on frozen instance");
                assert.doesNotThrow(() => mgr.recordChunk());
                assert.equal(sent.length, 1, "second tick does not replay on frozen instance");

                // Non-array pcmData on frozen instance does not throw.
                const mgrNonArr = new env.LiveAudioInputManager();
                mgrNonArr.pcmData = null;
                Object.freeze(mgrNonArr);
                assert.doesNotThrow(() => mgrNonArr.recordChunk());

                // ArrayBuffer allocation failure on frozen instance drains mutable pcmData and does not throw.
                const allocEnv = makeAudioEnv({
                    ArrayBuffer: class {
                        constructor() {
                            throw new RangeError("alloc boom");
                        }
                    },
                });
                const allocMgr = new allocEnv.LiveAudioInputManager();
                const allocSamples = [10, 20];
                allocMgr.pcmData = allocSamples;
                Object.freeze(allocMgr);
                assert.doesNotThrow(() => allocMgr.recordChunk());
                assert.equal(allocSamples.length, 0, "mutable pcmData drained on allocation failure");
            }
        }

        // 1c. LiveAudioInputManager.recordChunk(): throwing/rejecting/non-function/one-shot newAudioRecording overrides.
        {
            const env = makeAudioEnv();
            const mgr = new env.LiveAudioInputManager();
            mgr.pcmData = [1, 2];
            Object.defineProperty(mgr, "newAudioRecording", {
                configurable: true,
                get() {
                    throw new Error("newAudioRecording getter boom");
                },
            });
            assert.doesNotThrow(() => mgr.recordChunk());
            assert.equal(mgr.pcmData.length, 0);

            mgr.pcmData = [3, 4];
            Object.defineProperty(mgr, "newAudioRecording", {
                configurable: true,
                writable: true,
                value: () => {
                    throw new Error("newAudioRecording sync boom");
                },
            });
            assert.doesNotThrow(() => mgr.recordChunk());

            mgr.pcmData = [5, 6];
            mgr.newAudioRecording = () => Promise.reject(new Error("newAudioRecording async boom"));
            assert.doesNotThrow(() => mgr.recordChunk());

            mgr.pcmData = [7, 8];
            mgr.newAudioRecording = null;
            assert.doesNotThrow(() => mgr.recordChunk());

            // One-shot getter read once with bound `this` and encoded base64 payload.
            let reads = 0;
            let receivedThis = null;
            let receivedPayload = null;
            mgr.pcmData = [100, -200];
            Object.defineProperty(mgr, "newAudioRecording", {
                configurable: true,
                get() {
                    reads++;
                    if (reads > 1) throw new Error("unexpected second read");
                    return function (b64) {
                        receivedThis = this;
                        receivedPayload = b64;
                    };
                },
            });
            assert.doesNotThrow(() => mgr.recordChunk());
            assert.equal(reads, 1);
            assert.equal(receivedThis, mgr);
            assert.equal(typeof receivedPayload, "string");
            assert.ok(receivedPayload.length > 0);
        }

        // 1d. LiveAudioInputManager.connectMicrophone() setInterval isolates throwing/rejecting/non-function
        //     recordChunk overrides and btoa failures on timer ticks.
        {
            let btoaFail = false;
            const env = makeAudioEnv({
                btoa: (s) => {
                    if (btoaFail) throw new Error("tick btoa boom");
                    return btoa(s);
                },
            });
            const mgr = new env.LiveAudioInputManager();
            await mgr.connectMicrophone();
            const tick = env.getTick();

            // btoa throw is caught on timer tick (while direct recordChunk() still throws).
            btoaFail = true;
            mgr.pcmData = [11, 22];
            assert.doesNotThrow(() => tick());
            assert.equal(mgr.pcmData.length, 0);
            btoaFail = false;

            Object.defineProperty(mgr, "recordChunk", {
                configurable: true,
                get() {
                    throw new Error("recordChunk getter boom");
                },
            });
            assert.doesNotThrow(() => tick());

            Object.defineProperty(mgr, "recordChunk", {
                configurable: true,
                writable: true,
                value: () => {
                    throw new Error("recordChunk sync boom");
                },
            });
            assert.doesNotThrow(() => tick());

            mgr.recordChunk = () => Promise.reject(new Error("recordChunk async boom"));
            assert.doesNotThrow(() => tick());

            mgr.recordChunk = null;
            assert.doesNotThrow(() => tick());
            mgr.disconnectMicrophone();
        }

        // 2a. LiveFrameSource.captureFrameB64(): throwing getters on previewVideoElement, previewCanvasElement,
        //     ctx, and stream return "" without escaping captureFrameB64(), newFrame(), or setInterval ticks.
        for (const field of ["previewVideoElement", "previewCanvasElement", "ctx", "stream"]) {
            const errors = [];
            let tick = null;
            const track = fakeTrack("video");
            const stream = {
                getTracks: () => [track],
                getVideoTracks: () => [track],
            };
            const { LiveVideoManager } = loadScript("live-media-manager.js", ["LiveVideoManager"], {
                setInterval: (fn) => {
                    tick = fn;
                    return 1;
                },
                clearInterval() {},
                navigator: {
                    mediaDevices: { getUserMedia: async () => stream },
                },
                console: {
                    log() {},
                    warn() {},
                    error: (...args) => errors.push(args),
                },
            });
            const video = { videoWidth: 160, videoHeight: 120, srcObject: null };
            const ctx = { drawImage() {} };
            const canvas = {
                width: 0,
                height: 0,
                getContext: () => ctx,
                toDataURL: () => "data:image/jpeg;base64,QUJD",
            };
            const cam = new LiveVideoManager(video, canvas);
            const frames = [];
            cam.onNewFrame = (f) => frames.push(f);
            await cam.startWebcam({ sendFrames: true });
            Object.defineProperty(cam, field, {
                configurable: true,
                get() {
                    throw new Error(`${field} getter boom`);
                },
            });
            assert.equal(cam.captureFrameB64(), "", `captureFrameB64 returns "" when ${field} getter throws`);
            assert.doesNotThrow(() => cam.newFrame());
            assert.doesNotThrow(() => tick());
            assert.equal(frames.length, 0);
            assert.ok(errors.length >= 1, `logged capture error for throwing ${field}`);
            cam.stopWebcam();
        }

        // 2b. LiveFrameSource.newFrame() and startSendingFrames() setInterval isolate throwing/rejecting/
        //     non-function/non-string captureFrameB64 and newFrame overrides and preserve one-shot getters.
        {
            const errors = [];
            let tick = null;
            const track = fakeTrack("video");
            const stream = {
                getTracks: () => [track],
                getVideoTracks: () => [track],
            };
            const { LiveVideoManager } = loadScript("live-media-manager.js", ["LiveVideoManager"], {
                setInterval: (fn) => {
                    tick = fn;
                    return 1;
                },
                clearInterval() {},
                navigator: {
                    mediaDevices: { getUserMedia: async () => stream },
                },
                console: {
                    log() {},
                    warn() {},
                    error: (...args) => errors.push(args),
                },
            });
            const video = { videoWidth: 160, videoHeight: 120, srcObject: null };
            const canvas = {
                width: 0,
                height: 0,
                getContext: () => ({ drawImage() {} }),
                toDataURL: () => "data:image/jpeg;base64,QUJD",
            };
            const cam = new LiveVideoManager(video, canvas);
            const frames = [];
            cam.onNewFrame = (f) => frames.push(f);
            await cam.startWebcam({ sendFrames: true });

            // Throwing captureFrameB64 getter, sync throw, rejecting async, non-function, non-string return.
            Object.defineProperty(cam, "captureFrameB64", {
                configurable: true,
                get() {
                    throw new Error("captureFrameB64 getter boom");
                },
            });
            assert.doesNotThrow(() => cam.newFrame());
            assert.doesNotThrow(() => tick());

            Object.defineProperty(cam, "captureFrameB64", {
                configurable: true,
                writable: true,
                value: () => {
                    throw new Error("captureFrameB64 sync boom");
                },
            });
            assert.doesNotThrow(() => cam.newFrame());

            cam.captureFrameB64 = () => Promise.reject(new Error("captureFrameB64 async boom"));
            assert.doesNotThrow(() => cam.newFrame());

            cam.captureFrameB64 = null;
            assert.doesNotThrow(() => cam.newFrame());

            cam.captureFrameB64 = () => ({ notAString: true });
            assert.doesNotThrow(() => cam.newFrame());
            assert.equal(frames.length, 0);

            // One-shot captureFrameB64 getter read once with bound `this`.
            let captureReads = 0;
            let captureThis = null;
            Object.defineProperty(cam, "captureFrameB64", {
                configurable: true,
                get() {
                    captureReads++;
                    if (captureReads > 1) throw new Error("unexpected second captureFrameB64 read");
                    return function () {
                        captureThis = this;
                        return "WFlZ";
                    };
                },
            });
            assert.doesNotThrow(() => cam.newFrame());
            assert.equal(captureReads, 1);
            assert.equal(captureThis, cam);
            assert.deepEqual(frames, ["WFlZ"]);

            // startSendingFrames() setInterval isolates throwing/rejecting/non-function newFrame overrides.
            Object.defineProperty(cam, "newFrame", {
                configurable: true,
                get() {
                    throw new Error("newFrame getter boom");
                },
            });
            assert.doesNotThrow(() => tick());

            Object.defineProperty(cam, "newFrame", {
                configurable: true,
                writable: true,
                value: () => {
                    throw new Error("newFrame sync boom");
                },
            });
            assert.doesNotThrow(() => tick());

            cam.newFrame = () => Promise.reject(new Error("newFrame async boom"));
            assert.doesNotThrow(() => tick());

            cam.newFrame = null;
            assert.doesNotThrow(() => tick());

            cam.stopWebcam();
        }

        await new Promise((r) => setImmediate(r));
        assert.equal(unhandled.length, 0, `unexpected unhandled rejections: ${unhandled.map(String).join(", ")}`);
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
});

test("LiveAudioOutputManager onprocessorerror isolates throwing, non-function, and getter-throwing processorFailed overrides with prototype fallback", async () => {
    const makeHarness = ({ consoleError = () => {} } = {}) => {
        let createdCtx = null;
        let createdNode = null;
        const { LiveAudioOutputManager } = loadScript("live-media-manager.js", ["LiveAudioOutputManager"], {
            AudioContext: class {
                constructor() {
                    this.state = "running";
                    this.destination = {};
                    this.closed = 0;
                    this.audioWorklet = { addModule: async () => {} };
                    createdCtx = this;
                }
                close() {
                    this.closed++;
                    this.state = "closed";
                    return Promise.resolve();
                }
            },
            AudioWorkletNode: class {
                constructor() {
                    this.port = { postMessage() {} };
                    this.disconnected = false;
                    createdNode = this;
                }
                connect() {}
                disconnect() {
                    this.disconnected = true;
                }
            },
            console: {
                log() {},
                warn() {},
                error: consoleError,
            },
        });
        return {
            LiveAudioOutputManager,
            getCtx: () => createdCtx,
            getNode: () => createdNode,
        };
    };

    for (const mode of ["throw", "getter", "null"]) {
        const { LiveAudioOutputManager, getCtx, getNode } = makeHarness();
        const out = new LiveAudioOutputManager();
        const playerErrors = [];
        out.onPlayerError = (msg) => playerErrors.push(msg);
        await out.initializeAudioContext();
        const ctx = getCtx();
        const node = getNode();

        if (mode === "throw") {
            out.processorFailed = () => {
                throw new Error("processorFailed override boom");
            };
        } else if (mode === "getter") {
            Object.defineProperty(out, "processorFailed", {
                configurable: true,
                get() {
                    throw new Error("processorFailed getter boom");
                },
            });
        } else {
            out.processorFailed = null;
        }

        assert.doesNotThrow(() => node.onprocessorerror({ message: "worklet crash" }));
        assert.equal(node.disconnected, true, `mode=${mode}: node disconnected`);
        assert.equal(ctx.closed, 1, `mode=${mode}: AudioContext closed`);
        assert.equal(out.audioContext, null, `mode=${mode}: audioContext cleared`);
        assert.equal(out.workletNode, null, `mode=${mode}: workletNode cleared`);
        assert.equal(out.ready, null, `mode=${mode}: ready cleared`);
        assert.notEqual(out.failed, null, `mode=${mode}: failed backoff armed`);
        assert.equal(playerErrors.length, 1, `mode=${mode}: onPlayerError notified`);
    }

    // One-shot non-throwing processorFailed override runs once with bound `this` and skips prototype fallback.
    {
        const { LiveAudioOutputManager, getCtx, getNode } = makeHarness();
        const out = new LiveAudioOutputManager();
        await out.initializeAudioContext();
        const ctx = getCtx();
        const node = getNode();
        let reads = 0;
        const calls = [];
        Object.defineProperty(out, "processorFailed", {
            configurable: true,
            get() {
                reads++;
                if (reads > 1) throw new Error("unexpected second processorFailed read");
                return function (w, ev) {
                    calls.push({ self: this, w, ev });
                };
            },
        });
        const event = { message: "custom" };
        assert.doesNotThrow(() => node.onprocessorerror(event));
        assert.equal(reads, 1);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].self, out);
        assert.equal(calls[0].w, node);
        assert.equal(calls[0].ev, event);
        assert.equal(ctx.closed, 0);
        assert.equal(out.workletNode, node);
    }

    // If prototype processorFailed itself throws (e.g. console.error throws), onprocessorerror does not escape or loop.
    {
        let errorCalls = 0;
        const { LiveAudioOutputManager, getNode } = makeHarness({
            consoleError: () => {
                errorCalls++;
                throw new Error("console.error boom");
            },
        });
        const out = new LiveAudioOutputManager();
        await out.initializeAudioContext();
        const node = getNode();
        assert.doesNotThrow(() => node.onprocessorerror({ message: "crash" }));
        assert.equal(errorCalls, 1);
    }
});

test("LiveAudioOutputManager.resume(), resumeContext(), playAudioChunk(), and _initializeAudioContext() isolate throwing accessors and helper overrides", async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    const makeHarness = ({ holdAddModule = false, failAddModule = false } = {}) => {
        const contexts = [];
        const nodes = [];
        const pendingLoads = [];
        const errors = [];
        const warnings = [];
        let now = 1000;

        class FakeAudioContext {
            constructor() {
                this.state = "suspended";
                this.destination = { kind: "dest" };
                this.closeCalls = 0;
                this.resumeCalls = 0;
                this.audioWorklet = {
                    addModule: () => {
                        if (failAddModule) return Promise.reject(new Error("addModule fail"));
                        if (holdAddModule) {
                            return new Promise((resolve, reject) => {
                                pendingLoads.push({ resolve, reject });
                            });
                        }
                        return Promise.resolve();
                    },
                };
                contexts.push(this);
            }
            resume() {
                this.resumeCalls++;
                this.state = "running";
                return Promise.resolve();
            }
            close() {
                this.closeCalls++;
                this.state = "closed";
                return Promise.resolve();
            }
        }

        class FakeWorkletNode {
            constructor() {
                this.port = { messages: [], postMessage: (msg) => this.port.messages.push(msg) };
                this.disconnectCalls = 0;
                nodes.push(this);
            }
            connect() {}
            disconnect() {
                this.disconnectCalls++;
            }
        }

        const { LiveAudioOutputManager } = loadScript("live-media-manager.js", ["LiveAudioOutputManager"], {
            window: { AudioContext: FakeAudioContext, atob },
            AudioWorkletNode: FakeWorkletNode,
            performance: { now: () => now },
            console: {
                log() {},
                warn: (...args) => warnings.push(args.map(String).join(" ")),
                error: (...args) => errors.push(args.map(String).join(" ")),
            },
        });
        return { manager: new LiveAudioOutputManager(), contexts, nodes, pendingLoads, errors, warnings };
    };

    try {
        // 1. Throwing, getter-throwing, and non-function _closeAudioContext overrides in _initializeAudioContext()
        //    fall back to closeAudioContext(), close the orphan context, and do not throw out of resumeContext/playAudioChunk/initializeAudioContext.
        for (const mode of ["throw", "getter", "nonFunction"]) {
            for (const entry of ["resumeContext", "playAudioChunk", "initializeAudioContext"]) {
                const h = makeHarness();
                const orphan = {
                    state: "running",
                    closeCalls: 0,
                    close() {
                        this.closeCalls++;
                        this.state = "closed";
                        return Promise.resolve();
                    },
                };
                h.manager.audioContext = orphan;
                if (mode === "throw") {
                    h.manager._closeAudioContext = () => {
                        throw new Error("_closeAudioContext boom");
                    };
                } else if (mode === "getter") {
                    Object.defineProperty(h.manager, "_closeAudioContext", {
                        configurable: true,
                        get() {
                            throw new Error("_closeAudioContext getter boom");
                        },
                    });
                } else {
                    h.manager._closeAudioContext = null;
                }

                if (entry === "resumeContext") {
                    assert.doesNotThrow(() => h.manager.resumeContext());
                } else if (entry === "playAudioChunk") {
                    assert.doesNotThrow(() => h.manager.playAudioChunk(btoa("AAAA")));
                } else {
                    await assert.doesNotReject(() => h.manager.initializeAudioContext());
                }
                await settle();
                assert.equal(orphan.closeCalls, 1, `mode=${mode} entry=${entry}: orphan closed via fallback`);
                assert.equal(h.contexts.length, 1, `mode=${mode} entry=${entry}: rebuilt new context`);
            }
        }

        // 1b. When both this.audioContext = null and this._closeAudioContext throw, orphan is still closed,
        //     initializeAudioContext preserves the original setter error, and resumeContext/playAudioChunk stay non-fatal.
        {
            const h = makeHarness();
            const orphan = {
                state: "running",
                closeCalls: 0,
                close() {
                    this.closeCalls++;
                    this.state = "closed";
                    return Promise.resolve();
                },
            };
            Object.defineProperty(h.manager, "audioContext", {
                configurable: true,
                get() {
                    return orphan;
                },
                set() {
                    throw new Error("orphan clear boom");
                },
            });
            h.manager._closeAudioContext = () => {
                throw new Error("_closeAudioContext boom");
            };
            assert.throws(() => h.manager.initializeAudioContext(), /orphan clear boom/);
            assert.equal(orphan.closeCalls, 1);

            orphan.state = "running";
            assert.doesNotThrow(() => h.manager.resumeContext());
            assert.equal(orphan.closeCalls, 2);

            orphan.state = "running";
            const playerErrors = [];
            h.manager.onPlayerError = (msg) => playerErrors.push(msg);
            assert.doesNotThrow(() => h.manager.playAudioChunk(btoa("AAAA")));
            assert.equal(orphan.closeCalls, 3);
            assert.equal(playerErrors.length, 1);
        }

        // 2. Throwing, getter-throwing, and non-function close() overrides in resume() and _initializeAudioContext()
        //    fall back to prototype close() so closed/in-flight contexts still tear down and rebuild.
        for (const mode of ["throw", "getter", "nonFunction"]) {
            // 2a. Externally closed context via resume() and _initializeAudioContext().
            for (const via of ["resume", "init"]) {
                const h = makeHarness();
                const closedCtx = { state: "closed", closeCalls: 0, close() { this.closeCalls++; } };
                const oldNode = { onprocessorerror: () => {}, disconnectCalls: 0, disconnect() { this.disconnectCalls++; } };
                h.manager.audioContext = closedCtx;
                h.manager.workletNode = oldNode;
                h.manager.ready = Promise.resolve(oldNode);
                if (mode === "throw") {
                    h.manager.close = () => {
                        throw new Error("close override boom");
                    };
                } else if (mode === "getter") {
                    Object.defineProperty(h.manager, "close", {
                        configurable: true,
                        get() {
                            throw new Error("close getter boom");
                        },
                    });
                } else {
                    h.manager.close = "bad";
                }

                if (via === "resume") {
                    assert.doesNotThrow(() => h.manager.resume());
                } else {
                    await assert.doesNotReject(() => h.manager.initializeAudioContext());
                }
                await settle();
                assert.equal(oldNode.disconnectCalls, 1, `mode=${mode} via=${via}: old worklet disconnected`);
                assert.equal(h.contexts.length, 1, `mode=${mode} via=${via}: rebuilt new context`);
            }

            // 2b. In-flight worklet load (ready && !workletNode) in resume().
            const h2 = makeHarness({ holdAddModule: true });
            h2.manager.resume();
            const firstCtx = h2.contexts[0];
            if (mode === "throw") {
                h2.manager.close = () => {
                    throw new Error("close override boom");
                };
            } else if (mode === "getter") {
                Object.defineProperty(h2.manager, "close", {
                    configurable: true,
                    get() {
                        throw new Error("close getter boom");
                    },
                });
            } else {
                h2.manager.close = null;
            }
            assert.doesNotThrow(() => h2.manager.resume());
            assert.equal(firstCtx.closeCalls, 1, `mode=${mode}: in-flight context closed via fallback`);
            assert.equal(h2.contexts.length, 2, `mode=${mode}: started replacement context`);
        }

        // 3. resume() and resumeContext() survive throwing accessors, frozen instances, bad thenables,
        //    and throwing resumeContext/_resumeAudioContext/_initializeAudioContext overrides without leaking contexts.
        {
            const hFrozen = makeHarness();
            Object.freeze(hFrozen.manager);
            assert.doesNotThrow(() => hFrozen.manager.resume());
            assert.doesNotThrow(() => hFrozen.manager.resumeContext());
            assert.equal(hFrozen.contexts.length, 2);
            assert.equal(hFrozen.contexts[0].closeCalls, 1);
            assert.equal(hFrozen.contexts[1].closeCalls, 1);

            const hGetters = makeHarness();
            for (const prop of ["audioContext", "ready", "workletNode", "failed"]) {
                Object.defineProperty(hGetters.manager, prop, {
                    configurable: true,
                    get() {
                        throw new Error(`${prop} getter boom`);
                    },
                    set() {},
                });
            }
            assert.doesNotThrow(() => hGetters.manager.resume());

            const hSetters = makeHarness();
            hSetters.manager.failed = Promise.resolve();
            hSetters.manager.retryAt = 99999;
            hSetters.manager.retryDelayMs = 5000;
            hSetters.manager.crashDelayMs = 4000;
            hSetters.manager.crashReported = true;
            Object.defineProperty(hSetters.manager, "generation", {
                configurable: true,
                get() {
                    return 1;
                },
                set() {
                    throw new Error("generation setter boom");
                },
            });
            assert.doesNotThrow(() => hSetters.manager.resume());
            assert.equal(hSetters.manager.failed, null);
            assert.equal(hSetters.manager.retryAt, 0);
            assert.equal(hSetters.manager.retryDelayMs, 0);
            assert.equal(hSetters.manager.crashDelayMs, 0);
            assert.equal(hSetters.manager.crashReported, false);

            // Throwing resumeContext and _resumeAudioContext overrides fall back to prototype methods.
            const hOverrides = makeHarness();
            hOverrides.manager.resumeContext = () => {
                throw new Error("resumeContext override boom");
            };
            hOverrides.manager._resumeAudioContext = () => {
                throw new Error("_resumeAudioContext override boom");
            };
            assert.doesNotThrow(() => hOverrides.manager.resume());
            await settle();
            assert.equal(hOverrides.contexts.length, 1);
            assert.equal(hOverrides.contexts[0].resumeCalls, 1);

            // Throwing _initializeAudioContext override and bad ready thenable in resumeContext().
            const hBadInit = makeHarness();
            hBadInit.manager._initializeAudioContext = () => {
                throw new Error("_initializeAudioContext boom");
            };
            assert.doesNotThrow(() => hBadInit.manager.resumeContext());

            hBadInit.manager._initializeAudioContext = () => ({
                ready: {
                    get catch() {
                        throw new Error("catch getter boom");
                    },
                },
                get audioContext() {
                    throw new Error("init audioContext getter boom");
                },
            });
            assert.doesNotThrow(() => hBadInit.manager.resumeContext());
        }

        // 4. playAudioChunk() stays non-fatal on frozen instances, throwing setters, throwing generation getter
        //    (suppressing rejection on ready), throwing _resumeAudioContext, and throwing reportFailure overrides.
        {
            const hFrozen = makeHarness();
            const playerErrors = [];
            hFrozen.manager.onPlayerError = (msg) => playerErrors.push(msg);
            Object.freeze(hFrozen.manager);
            assert.doesNotThrow(() => hFrozen.manager.playAudioChunk(btoa("AAAA")));
            assert.equal(hFrozen.contexts.length, 1);
            assert.equal(hFrozen.contexts[0].closeCalls, 1);
            assert.equal(playerErrors.length, 1);

            // Throwing generation getter with rejecting ready promise: no throw, no unhandledRejection, reports failure.
            const hGen = makeHarness({ failAddModule: true });
            const genErrors = [];
            hGen.manager.onPlayerError = (msg) => genErrors.push(msg);
            const rejectedReady = Promise.reject(new Error("rejected ready"));
            hGen.manager._initializeAudioContext = () => ({ ready: rejectedReady, audioContext: null });
            Object.defineProperty(hGen.manager, "generation", {
                configurable: true,
                get() {
                    throw new Error("generation getter boom");
                },
            });
            hGen.manager.reportFailure = () => {
                throw new Error("reportFailure override boom");
            };
            assert.doesNotThrow(() => hGen.manager.playAudioChunk(btoa("AAAA")));
            await settle();
            assert.equal(genErrors.length, 1);

            // Throwing _resumeAudioContext override in playAudioChunk() falls back to prototype and resumes context.
            const hResume = makeHarness();
            hResume.manager._resumeAudioContext = () => {
                throw new Error("_resumeAudioContext boom");
            };
            assert.doesNotThrow(() => hResume.manager.playAudioChunk(btoa("AAAA")));
            await settle();
            assert.equal(hResume.contexts.length, 1);
            assert.equal(hResume.contexts[0].resumeCalls, 1);
            assert.equal(hResume.nodes[0].port.messages.length, 1);

            // Async ready rejection with throwing reportFailure override still notifies onPlayerError via fallback.
            const hAsyncFail = makeHarness({ failAddModule: true });
            const asyncErrors = [];
            hAsyncFail.manager.onPlayerError = (msg) => asyncErrors.push(msg);
            hAsyncFail.manager.reportFailure = () => {
                throw new Error("reportFailure async boom");
            };
            assert.doesNotThrow(() => hAsyncFail.manager.playAudioChunk(btoa("AAAA")));
            await settle();
            assert.equal(asyncErrors.length, 1);
        }

        assert.deepEqual(unhandled, []);
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
});

test("G3RtcWebRtcManager.completeSession(), startStatsPolling(), and _failConnection() isolate throwing helper overrides with prototype fallbacks", async () => {
    const warnings = [];
    const clearedIntervals = [];
    const clearedTimeouts = [];
    let nextIntervalId = 500;
    let nextTimeoutId = 900;
    const timeouts = [];
    const stateEl = { textContent: "idle" };
    const elements = new Map([
        ["webrtc-state", stateEl],
        ["webrtc-fps", { textContent: "--" }],
        ["webrtc-packet-loss", { textContent: "0" }],
    ]);

    class FakeRTCPeerConnection {
        constructor() {
            this.connectionState = "new";
            this.iceGatheringState = "complete";
            this.localDescription = { sdp: "v=0\r\n" };
            this.onconnectionstatechange = null;
        }
        createDataChannel() {
            return { close() {} };
        }
        addTransceiver() {
            return {
                mid: "0",
                sender: { replaceTrack: async () => {} },
                receiver: { track: { id: "remote-track" } },
            };
        }
        async setLocalDescription() {}
        async setRemoteDescription() {}
        addEventListener() {}
        removeEventListener() {}
        close() {}
    }

    class FakeMediaStream {
        constructor() {
            this.id = "remote-stream";
            this.tracks = [];
        }
        addTrack(track) {
            this.tracks.push(track);
        }
    }

    const { G3RtcWebRtcManager } = loadScript(
        "live-media-manager.js",
        ["G3RtcWebRtcManager"],
        {
            RTCPeerConnection: FakeRTCPeerConnection,
            MediaStream: FakeMediaStream,
            randomId: () => "group-1",
            document: {
                getElementById(id) {
                    return elements.get(id) || null;
                },
            },
            performance: { now: () => 1000 },
            setInterval() {
                return nextIntervalId++;
            },
            clearInterval(id) {
                clearedIntervals.push(id);
            },
            setTimeout(fn, delay) {
                const id = nextTimeoutId++;
                timeouts.push({ id, fn, delay });
                return id;
            },
            clearTimeout(id) {
                clearedTimeouts.push(id);
            },
            console: {
                log() {},
                warn(...args) {
                    warnings.push(args.map(String).join(" "));
                },
                error() {},
            },
        }
    );

    const installBrokenOverride = (obj, prop, mode) => {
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
        } else if (mode === "non-function") {
            obj[prop] = "not-a-function";
        }
    };

    // 1. completeSession() clears statsInterval and connectTimer via prototype fallback when
    //    pc.connectionState throws or is "failed"/"closed", and before arming a new timer/polling.
    for (const scenario of ["state-throws", "failed", "closed", "connecting"]) {
        for (const mode of ["throw", "getter", "non-function"]) {
            clearedIntervals.length = 0;
            clearedTimeouts.length = 0;
            timeouts.length = 0;
            const rtc = new G3RtcWebRtcManager(null);
            rtc.statsInterval = 301;
            rtc.connectTimer = 401;
            const pc = {
                setRemoteDescription: async () => {},
            };
            if (scenario === "state-throws") {
                Object.defineProperty(pc, "connectionState", {
                    get() {
                        throw new Error("connectionState read boom");
                    },
                });
            } else {
                pc.connectionState = scenario;
            }
            rtc.pc = pc;
            installBrokenOverride(rtc, "stopStatsPolling", mode);
            installBrokenOverride(rtc, "clearConnectTimer", mode);

            await assert.doesNotReject(
                () => rtc.completeSession("v=0\r\n"),
                `completeSession ${scenario} (${mode})`
            );
            assert.ok(
                clearedIntervals.includes(301),
                `statsInterval 301 cleared in ${scenario} (${mode})`
            );
            assert.ok(
                clearedTimeouts.includes(401),
                `connectTimer 401 cleared in ${scenario} (${mode})`
            );
            if (scenario === "connecting") {
                assert.notEqual(rtc.statsInterval, null);
                assert.notEqual(rtc.statsInterval, 301);
                assert.equal(timeouts.length, 1);
                assert.equal(rtc.connectTimer, timeouts[0].id);
            } else {
                assert.equal(rtc.statsInterval, null);
                assert.equal(rtc.connectTimer, null);
                assert.equal(timeouts.length, 0);
            }
        }
    }

    // 2. initiateSession() onconnectionstatechange "failed" falls back to prototype._failConnection
    //    on throwing override, throwing getter, and non-function override (preserving "failed" across close()).
    for (const mode of ["throw", "getter", "non-function"]) {
        warnings.length = 0;
        clearedTimeouts.length = 0;
        stateEl.textContent = "connecting";
        const rtc = new G3RtcWebRtcManager(null);
        let failedCount = 0;
        rtc.onConnectionFailed = () => {
            failedCount++;
            rtc.close();
        };
        await rtc.initiateSession();
        const pc = rtc.pc;
        rtc.connectTimer = 410;
        installBrokenOverride(rtc, "clearConnectTimer", mode);
        installBrokenOverride(rtc, "_failConnection", mode);

        pc.connectionState = "failed";
        assert.doesNotThrow(() => pc.onconnectionstatechange(), `onconnectionstatechange failed (${mode})`);
        assert.ok(clearedTimeouts.includes(410), `connectTimer cleared on failed (${mode})`);
        assert.equal(stateEl.textContent, "failed", `#webrtc-state kept failed (${mode})`);
        assert.equal(failedCount, 1, `onConnectionFailed invoked via fallback (${mode})`);
        assert.ok(
            warnings.some((w) => w.includes("connectionState failure handler error:")),
            `warning logged on failed (${mode})`
        );
    }

    // 3. completeSession() connect timeout callback falls back to prototype._failConnection
    //    on throwing override, throwing getter, and non-function override.
    for (const mode of ["throw", "getter", "non-function"]) {
        warnings.length = 0;
        timeouts.length = 0;
        stateEl.textContent = "connecting";
        const rtc = new G3RtcWebRtcManager(null);
        let failedCount = 0;
        rtc.onConnectionFailed = () => {
            failedCount++;
            rtc.close();
        };
        rtc.pc = {
            connectionState: "connecting",
            setRemoteDescription: async () => {},
        };
        await rtc.completeSession("v=0\r\n");
        assert.equal(timeouts.length, 1);
        installBrokenOverride(rtc, "_failConnection", mode);

        assert.doesNotThrow(() => timeouts[0].fn(), `connect timeout (${mode})`);
        assert.equal(stateEl.textContent, "failed", `#webrtc-state kept failed on timeout (${mode})`);
        assert.equal(failedCount, 1, `onConnectionFailed invoked on timeout (${mode})`);
        assert.ok(
            warnings.some((w) => w.includes("connect timeout failure handler error:")),
            `warning logged on timeout (${mode})`
        );
    }

    // 4. Prototype itself throwing does not double-run when no instance override is installed.
    {
        const origFail = G3RtcWebRtcManager.prototype._failConnection;
        const origClear = G3RtcWebRtcManager.prototype.clearConnectTimer;
        let protoFailCalls = 0;
        let protoClearCalls = 0;
        try {
            G3RtcWebRtcManager.prototype._failConnection = function () {
                protoFailCalls++;
                throw new Error("proto _failConnection boom");
            };
            G3RtcWebRtcManager.prototype.clearConnectTimer = function () {
                protoClearCalls++;
                throw new Error("proto clearConnectTimer boom");
            };
            const rtc = new G3RtcWebRtcManager(null);
            await rtc.initiateSession();
            const pc = rtc.pc;
            protoFailCalls = 0;
            protoClearCalls = 0;
            pc.connectionState = "failed";
            assert.doesNotThrow(() => pc.onconnectionstatechange());
            assert.equal(protoFailCalls, 1, "prototype _failConnection ran once");
            assert.equal(protoClearCalls, 1, "prototype clearConnectTimer ran once");
        } finally {
            G3RtcWebRtcManager.prototype._failConnection = origFail;
            G3RtcWebRtcManager.prototype.clearConnectTimer = origClear;
        }
    }
});

test("LiveVideoOutputManager isolates throwing accessors, frozen instances, and helper overrides in failure and recording paths", () => {
    const installBrokenOverride = (target, name, mode) => {
        if (mode === "throw") {
            target[name] = () => {
                throw new Error(`${name} override boom`);
            };
        } else if (mode === "getter") {
            Object.defineProperty(target, name, {
                configurable: true,
                get() {
                    throw new Error(`${name} getter boom`);
                },
            });
        } else {
            target[name] = "not-a-function";
        }
    };

    class FakeBlob {
        constructor(parts, opts) {
            this.parts = Array.from(parts);
            this.type = opts?.type;
        }
    }

    const createEnv = ({ hasVideo = true, mseSupported = true } = {}) => {
        const errors = [];
        const warnings = [];
        const video = {
            style: { display: "none" },
            src: "",
            currentTime: 0,
            addEventListener() {},
            removeAttribute() {},
            play() {
                return Promise.resolve();
            },
        };
        class FakeMediaSource {
            static isTypeSupported() {
                return mseSupported;
            }
            constructor() {
                this.readyState = "open";
            }
            addEventListener() {}
        }
        const ctx = loadScript("live-media-manager.js", ["LiveVideoOutputManager"], {
            atob,
            Blob: FakeBlob,
            MediaSource: mseSupported ? FakeMediaSource : undefined,
            URL: {
                createObjectURL() {
                    return "blob:video";
                },
                revokeObjectURL() {},
            },
            document: {
                getElementById(id) {
                    if (id === "video_player") return hasVideo ? video : null;
                    return null;
                },
            },
            console: {
                log() {},
                warn(...args) {
                    warnings.push(args);
                },
                error(...args) {
                    errors.push(args);
                },
            },
        });
        return { LiveVideoOutputManager: ctx.LiveVideoOutputManager, errors, warnings };
    };

    // 1. failPlayback() guards throwing setters/getters and frozen instances, draining mutable queues in-place
    //    and still setting playbackFailed and firing onPlaybackError.
    {
        const env = createEnv();
        const mgr = new env.LiveVideoOutputManager();
        const queued = [new ArrayBuffer(4)];
        const playbackErrors = [];
        mgr.onPlaybackError = (msg) => playbackErrors.push(msg);
        mgr.queuedBytes = 4;
        Object.defineProperty(mgr, "chunkQueue", {
            configurable: true,
            get() {
                return queued;
            },
            set() {
                throw new Error("chunkQueue setter boom");
            },
        });
        assert.doesNotThrow(() => mgr.failPlayback("decode boom", "Video stopped."));
        assert.equal(queued.length, 0, "mutable chunkQueue drained in-place when setter throws");
        assert.equal(mgr.queuedBytes, 0);
        assert.equal(mgr.playbackFailed, true);
        assert.deepEqual(playbackErrors, ["Video stopped."]);

        const mgrDualThrow = new env.LiveVideoOutputManager();
        const dualErrors = [];
        mgrDualThrow.onPlaybackError = (msg) => dualErrors.push(msg);
        Object.defineProperty(mgrDualThrow, "chunkQueue", {
            configurable: true,
            get() {
                throw new Error("chunkQueue getter boom");
            },
            set() {
                throw new Error("chunkQueue setter boom");
            },
        });
        Object.defineProperty(mgrDualThrow, "queuedBytes", {
            configurable: true,
            get() {
                return 8;
            },
            set() {
                throw new Error("queuedBytes setter boom");
            },
        });
        Object.defineProperty(mgrDualThrow, "playbackFailed", {
            configurable: true,
            get() {
                throw new Error("playbackFailed getter boom");
            },
            set() {
                throw new Error("playbackFailed setter boom");
            },
        });
        assert.doesNotThrow(() => mgrDualThrow.failPlayback("all accessors throw", "Video failed."));
        assert.deepEqual(dualErrors, ["Video failed."]);

        const frozen = new env.LiveVideoOutputManager();
        const frozenErrors = [];
        frozen.chunkQueue = [new ArrayBuffer(6)];
        frozen.queuedBytes = 6;
        frozen.onPlaybackError = (msg) => frozenErrors.push(msg);
        Object.freeze(frozen);
        assert.doesNotThrow(() => frozen.failPlayback("frozen fail", "Frozen error."));
        assert.equal(frozen.chunkQueue.length, 0, "frozen instance drains mutable chunkQueue in-place");
        assert.deepEqual(frozenErrors, ["Frozen error."]);

        const frozenAlready = new env.LiveVideoOutputManager();
        const alreadyErrors = [];
        frozenAlready.playbackFailed = true;
        frozenAlready.onPlaybackError = (msg) => alreadyErrors.push(msg);
        Object.freeze(frozenAlready);
        assert.doesNotThrow(() => frozenAlready.failPlayback("dup", "Should not fire."));
        assert.equal(alreadyErrors.length, 0);
    }

    // 2. markUnplayable() guards throwing accessors, frozen instances, and broken failPlayback overrides,
    //    and initMediaSource() with unsupported MSE does not throw on a frozen instance.
    {
        const env = createEnv({ mseSupported: false });
        const mgr = new env.LiveVideoOutputManager();
        const errors = [];
        mgr.onPlaybackError = (msg) => errors.push(msg);
        mgr.chunkQueue = [new ArrayBuffer(4)];
        Object.defineProperty(mgr, "unplayableDetail", {
            configurable: true,
            get() {
                return null;
            },
            set() {
                throw new Error("unplayableDetail setter boom");
            },
        });
        assert.doesNotThrow(() => mgr.markUnplayable("unsupported codec"));
        assert.equal(mgr.playbackFailed, true);
        assert.equal(mgr.chunkQueue.length, 0);
        assert.equal(errors.length, 1);

        for (const mode of ["throw", "getter", "non-function"]) {
            const m = new env.LiveVideoOutputManager();
            const errs = [];
            m.onPlaybackError = (msg) => errs.push(msg);
            m.chunkQueue = [new ArrayBuffer(4)];
            installBrokenOverride(m, "failPlayback", mode);
            assert.doesNotThrow(() => m.markUnplayable(`bad codec (${mode})`), `markUnplayable (${mode})`);
            assert.equal(m.playbackFailed, true, `markUnplayable fallback set playbackFailed (${mode})`);
            assert.equal(m.chunkQueue.length, 0, `markUnplayable fallback drained queue (${mode})`);
            assert.equal(errs.length, 1, `markUnplayable fallback invoked onPlaybackError (${mode})`);
        }

        const frozenUnsupported = new env.LiveVideoOutputManager();
        const frozenPlaybackErrors = [];
        frozenUnsupported.onPlaybackError = (msg) => frozenPlaybackErrors.push(msg);
        Object.freeze(frozenUnsupported);
        env.errors.length = 0;
        assert.doesNotThrow(() => frozenUnsupported.initMediaSource());
        assert.equal(frozenPlaybackErrors.length, 0, "empty queue does not fire onPlaybackError");
        assert.ok(
            env.errors.some((args) => String(args[0]).includes("Media Source Extensions can't play")),
            "frozen markUnplayable still logged unplayable detail"
        );

        const throwingQueue = new env.LiveVideoOutputManager();
        Object.defineProperty(throwingQueue, "chunkQueue", {
            configurable: true,
            get() {
                throw new Error("chunkQueue getter boom");
            },
            set() {
                throw new Error("chunkQueue setter boom");
            },
        });
        assert.doesNotThrow(() => throwingQueue.markUnplayable("bad queue"));
    }

    // 3. processQueue() (non-open readyState and catch path), playVideoChunk(), and initMediaSource()
    //    isolate broken failPlayback/markUnplayable overrides and frozen instances without double-running prototype.
    {
        for (const mode of ["throw", "getter", "non-function"]) {
            // 3a. Non-open MediaSource readyState preserves "MediaSource is ended" detail via prototype fallback.
            const envEnded = createEnv();
            const mEnded = new envEnded.LiveVideoOutputManager();
            const endedErrors = [];
            mEnded.onPlaybackError = (msg) => endedErrors.push(msg);
            mEnded.initialized = true;
            mEnded.sourceBuffer = { updating: false };
            mEnded.mediaSource = { readyState: "ended" };
            mEnded.chunkQueue = [new ArrayBuffer(4)];
            installBrokenOverride(mEnded, "failPlayback", mode);
            assert.doesNotThrow(() => mEnded.processQueue(), `processQueue non-open (${mode})`);
            assert.equal(mEnded.playbackFailed, true, `non-open playbackFailed (${mode})`);
            assert.equal(mEnded.chunkQueue.length, 0, `non-open queue drained (${mode})`);
            assert.equal(endedErrors.length, 1, `non-open onPlaybackError (${mode})`);
            assert.ok(
                envEnded.errors.some((args) => String(args[0]) === "MediaSource is ended"),
                `non-open preserved readyState detail (${mode})`
            );

            // 3b. appendBuffer() throw in processQueue() catch falls back to prototype failPlayback.
            const envCatch = createEnv();
            const mCatch = new envCatch.LiveVideoOutputManager();
            const catchErrors = [];
            mCatch.onPlaybackError = (msg) => catchErrors.push(msg);
            mCatch.initialized = true;
            mCatch.mediaSource = { readyState: "open" };
            mCatch.sourceBuffer = {
                updating: false,
                buffered: { length: 0 },
                appendBuffer() {
                    throw new Error("append fatal");
                },
            };
            mCatch.chunkQueue = [new ArrayBuffer(4)];
            mCatch.queuedBytes = 4;
            installBrokenOverride(mCatch, "failPlayback", mode);
            assert.doesNotThrow(() => mCatch.processQueue(), `processQueue catch (${mode})`);
            assert.equal(mCatch.playbackFailed, true, `catch playbackFailed (${mode})`);
            assert.equal(mCatch.chunkQueue.length, 0, `catch queue drained (${mode})`);
            assert.equal(catchErrors.length, 1, `catch onPlaybackError (${mode})`);

            // 3c. playVideoChunk() unplayableDetail and queue overflow paths fall back to prototype failPlayback.
            const envChunk = createEnv();
            const mUnplayable = new envChunk.LiveVideoOutputManager();
            const unpErrors = [];
            mUnplayable.onPlaybackError = (msg) => unpErrors.push(msg);
            mUnplayable.unplayableDetail = "codec missing";
            installBrokenOverride(mUnplayable, "failPlayback", mode);
            assert.doesNotThrow(() => mUnplayable.playVideoChunk("AQIDBA==", "video/mp4"));
            assert.equal(mUnplayable.playbackFailed, true);
            assert.equal(unpErrors.length, 1);

            const mOverflow = new envChunk.LiveVideoOutputManager();
            const ovfErrors = [];
            mOverflow.onPlaybackError = (msg) => ovfErrors.push(msg);
            mOverflow.maxQueuedBytes = 2;
            installBrokenOverride(mOverflow, "failPlayback", mode);
            assert.doesNotThrow(() => mOverflow.playVideoChunk("AQIDBA==", "video/mp4"));
            assert.equal(mOverflow.playbackFailed, true);
            assert.equal(ovfErrors.length, 1);
        }

        // 3d. Frozen instance inside processQueue() catch does not throw and still reports onPlaybackError.
        const envFrozen = createEnv();
        const mFrozen = new envFrozen.LiveVideoOutputManager();
        const frozenErrs = [];
        mFrozen.onPlaybackError = (msg) => frozenErrs.push(msg);
        mFrozen.initialized = true;
        mFrozen.mediaSource = { readyState: "open" };
        mFrozen.sourceBuffer = {
            updating: false,
            buffered: { length: 0 },
            appendBuffer() {
                throw new Error("frozen append boom");
            },
        };
        mFrozen.chunkQueue = [new ArrayBuffer(4)];
        mFrozen.queuedBytes = 4;
        Object.freeze(mFrozen);
        assert.doesNotThrow(() => mFrozen.processQueue());
        assert.equal(mFrozen.chunkQueue.length, 0);
        assert.equal(frozenErrs.length, 1);

        // 3e. Monkey-patched prototype failPlayback throwing does not double-run.
        const envProto = createEnv();
        const origFail = envProto.LiveVideoOutputManager.prototype.failPlayback;
        let protoCalls = 0;
        try {
            envProto.LiveVideoOutputManager.prototype.failPlayback = function () {
                protoCalls++;
                throw new Error("proto failPlayback boom");
            };
            const mProto = new envProto.LiveVideoOutputManager();
            mProto.initialized = true;
            mProto.sourceBuffer = { updating: false };
            mProto.mediaSource = { readyState: "ended" };
            assert.doesNotThrow(() => mProto.processQueue());
            assert.equal(protoCalls, 1, "prototype failPlayback ran once");
        } finally {
            envProto.LiveVideoOutputManager.prototype.failPlayback = origFail;
        }
    }

    // 4. _finishRecording(), finishRecording(), getRecordings(), and recordChunk() limit path
    //    isolate frozen instances, throwing accessors, and broken overrides.
    {
        const env = createEnv();
        const chunk1 = new Uint8Array([1, 2, 3]).buffer;
        const chunk2 = new Uint8Array([4, 5]).buffer;
        const priorBlob = new FakeBlob([chunk1], { type: "video/mp4" });

        // 4a. Frozen instance with mutable arrays finalizes, drains recordedChunks in-place, and avoids duplicates.
        const mFrozenMut = new env.LiveVideoOutputManager();
        mFrozenMut.recordedChunks = [chunk1];
        mFrozenMut.finishedRecordings = [priorBlob];
        Object.freeze(mFrozenMut);
        const recs1 = mFrozenMut.getRecordings();
        assert.equal(recs1.length, 2);
        assert.equal(recs1[0], priorBlob);
        assert.deepEqual(recs1[1].parts, [chunk1]);
        assert.equal(mFrozenMut.recordedChunks.length, 0, "mutable recordedChunks drained in-place");
        const recs1Again = mFrozenMut.getRecordings();
        assert.equal(recs1Again.length, 2, "second getRecordings() does not duplicate finalized chunk");

        // 4b. Frozen instance with frozen recordedChunks and frozen finishedRecordings still returns finalized blobs.
        const mFrozenAll = new env.LiveVideoOutputManager();
        mFrozenAll.recordedChunks = Object.freeze([chunk2]);
        mFrozenAll.finishedRecordings = Object.freeze([priorBlob]);
        Object.freeze(mFrozenAll);
        const recsFrozen = mFrozenAll.getRecordings();
        assert.equal(recsFrozen.length, 2);
        assert.equal(recsFrozen[0], priorBlob);
        assert.deepEqual(recsFrozen[1].parts, [chunk2]);

        // 4c. Frozen instance with empty recordedChunks and corrupted non-array finishedRecordings returns [].
        const mFrozenBad = new env.LiveVideoOutputManager();
        mFrozenBad.recordedChunks = [];
        mFrozenBad.finishedRecordings = "corrupted";
        Object.freeze(mFrozenBad);
        const recsBad = mFrozenBad.getRecordings();
        assert.ok(Array.isArray(recsBad) && recsBad.length === 0);

        // 4d. Throwing recordedChunks and finishedRecordings getters/setters never throw out of getRecordings().
        const mThrowGet = new env.LiveVideoOutputManager();
        Object.defineProperty(mThrowGet, "recordedChunks", {
            configurable: true,
            get() {
                throw new Error("recordedChunks getter boom");
            },
            set() {
                throw new Error("recordedChunks setter boom");
            },
        });
        Object.defineProperty(mThrowGet, "finishedRecordings", {
            configurable: true,
            get() {
                throw new Error("finishedRecordings getter boom");
            },
            set() {
                throw new Error("finishedRecordings setter boom");
            },
        });
        const recsThrowGet = mThrowGet.getRecordings();
        assert.ok(Array.isArray(recsThrowGet) && recsThrowGet.length === 0);

        const mThrowSet = new env.LiveVideoOutputManager();
        const mutChunks = [chunk2];
        Object.defineProperty(mThrowSet, "recordedChunks", {
            configurable: true,
            get() {
                return mutChunks;
            },
            set() {
                throw new Error("recordedChunks setter boom");
            },
        });
        Object.defineProperty(mThrowSet, "finishedRecordings", {
            configurable: true,
            get() {
                throw new Error("finishedRecordings getter boom");
            },
            set() {
                throw new Error("finishedRecordings setter boom");
            },
        });
        const recsThrowSet = mThrowSet.getRecordings();
        assert.equal(recsThrowSet.length, 1);
        assert.deepEqual(recsThrowSet[0].parts, [chunk2]);
        assert.equal(mutChunks.length, 0);

        // 4e. Broken _finishRecording overrides in getRecordings()/finishRecording() and broken finishRecording
        //     override in recordChunk() fall back to prototype and preserve onRecordingLimit.
        for (const mode of ["throw", "getter", "non-function"]) {
            const mGet = new env.LiveVideoOutputManager();
            mGet.recordedChunks = [chunk1];
            installBrokenOverride(mGet, "_finishRecording", mode);
            const recs = mGet.getRecordings();
            assert.equal(recs.length, 1, `getRecordings fallback (${mode})`);
            assert.deepEqual(recs[0].parts, [chunk1]);

            const mLimit = new env.LiveVideoOutputManager();
            const limitMsgs = [];
            mLimit.onRecordingLimit = (msg) => limitMsgs.push(msg);
            mLimit.maxRecordedBytes = 4;
            mLimit.recordedChunks = [chunk1];
            mLimit.recordedBytes = 3;
            installBrokenOverride(mLimit, "finishRecording", mode);
            assert.doesNotThrow(() => mLimit.recordChunk(chunk2), `recordChunk limit fallback (${mode})`);
            assert.equal(mLimit.finishedRecordings.length, 1, `recordChunk finalized via fallback (${mode})`);
            assert.equal(limitMsgs.length, 1, `onRecordingLimit still fired (${mode})`);
        }
    }
});

test("initiateSession closes unowned pc/dataChannel on failure and connectMicrophone releases owned resources on generation bump", async () => {
    const makeRtcHarness = ({ onSetLocalDescription = null } = {}) => {
        const createdPcs = [];
        const createdChannels = [];
        const stateLabels = [];
        const document = {
            getElementById(id) {
                if (id !== "webrtc-state") return null;
                return {
                    set textContent(v) {
                        stateLabels.push(v);
                    },
                };
            },
        };
        class FakeRTCPeerConnection {
            constructor() {
                this.iceGatheringState = "complete";
                this.closed = 0;
                this.transceivers = 0;
                this.localDescription = { sdp: "v=0\r\n" };
                createdPcs.push(this);
            }
            createDataChannel() {
                const dc = {
                    closed: 0,
                    close() {
                        this.closed++;
                    },
                };
                createdChannels.push(dc);
                return dc;
            }
            addTransceiver() {
                this.transceivers++;
                return {
                    mid: String(this.transceivers),
                    sender: { replaceTrack: async () => {} },
                    receiver: { track: { kind: "audio", readyState: "live", stop() {} } },
                };
            }
            async setLocalDescription() {
                if (onSetLocalDescription) return onSetLocalDescription(this);
            }
            close() {
                this.closed++;
            }
        }
        const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            document,
            randomId: () => "group-1",
            RTCPeerConnection: FakeRTCPeerConnection,
            MediaStream: class {
                constructor() {
                    this.id = "recv-1";
                }
                addTrack() {}
            },
            clearInterval() {},
            clearTimeout() {},
            console: { log() {}, warn() {}, error() {} },
        });
        return { G3RtcWebRtcManager, createdPcs, createdChannels, stateLabels };
    };

    // 1a. Non-storing pc setter rejects immediately, closes pc once, and creates no dataChannel/transceivers.
    {
        const { G3RtcWebRtcManager, createdPcs, createdChannels, stateLabels } = makeRtcHarness();
        const rtc = new G3RtcWebRtcManager(null);
        Object.defineProperty(rtc, "pc", {
            configurable: true,
            get() {
                return null;
            },
            set() {},
        });
        await assert.rejects(() => rtc.initiateSession(), /The WebRTC session was closed/);
        assert.equal(createdPcs.length, 1);
        assert.equal(createdPcs[0].closed, 1);
        assert.equal(createdChannels.length, 0);
        assert.equal(createdPcs[0].transceivers, 0);
        assert.ok(!stateLabels.includes("negotiating"));
    }

    // 1b. Throwing pc getter right after this.pc = pc closes pc once and preserves the getter error.
    {
        const { G3RtcWebRtcManager, createdPcs, createdChannels } = makeRtcHarness();
        const rtc = new G3RtcWebRtcManager(null);
        let storedPc = null;
        Object.defineProperty(rtc, "pc", {
            configurable: true,
            get() {
                if (storedPc) throw new Error("pc getter boom");
                return null;
            },
            set(v) {
                storedPc = v;
            },
        });
        await assert.rejects(() => rtc.initiateSession(), /pc getter boom/);
        assert.equal(createdPcs.length, 1);
        assert.equal(createdPcs[0].closed, 1);
        assert.equal(createdChannels.length, 0);
    }

    // 1c. Non-storing dataChannel setter closes both createdDataChannel and pc once when setLocalDescription fails.
    {
        const { G3RtcWebRtcManager, createdPcs, createdChannels } = makeRtcHarness({
            onSetLocalDescription() {
                throw new Error("sld fail with silent dc");
            },
        });
        const rtc = new G3RtcWebRtcManager(null);
        Object.defineProperty(rtc, "dataChannel", {
            configurable: true,
            get() {
                return null;
            },
            set() {},
        });
        await assert.rejects(() => rtc.initiateSession(), /sld fail with silent dc/);
        assert.equal(createdChannels.length, 1);
        assert.equal(createdChannels[0].closed, 1);
        assert.equal(createdPcs.length, 1);
        assert.equal(createdPcs[0].closed, 1);
    }

    // 1d. Non-storing dataChannel setter closes createdDataChannel once when superseded by close() mid-await.
    {
        let rtc;
        const { G3RtcWebRtcManager, createdPcs, createdChannels } = makeRtcHarness({
            onSetLocalDescription() {
                rtc.close({ keepLocalMedia: true });
            },
        });
        rtc = new G3RtcWebRtcManager(null);
        Object.defineProperty(rtc, "dataChannel", {
            configurable: true,
            get() {
                return null;
            },
            set() {},
        });
        await assert.rejects(() => rtc.initiateSession(), /The WebRTC session was closed/);
        assert.equal(createdChannels.length, 1);
        assert.equal(createdChannels[0].closed, 1);
        assert.equal(createdPcs.length, 1);
        assert.equal(createdPcs[0].closed, 1);
    }

    // 1e. dataChannel getter that begins throwing after assignment still closes createdDataChannel and pc once.
    {
        let breakDcGetter = false;
        const { G3RtcWebRtcManager, createdPcs, createdChannels } = makeRtcHarness({
            onSetLocalDescription() {
                breakDcGetter = true;
                throw new Error("sld fail after dc getter breaks");
            },
        });
        const rtc = new G3RtcWebRtcManager(null);
        let storedDc = null;
        Object.defineProperty(rtc, "dataChannel", {
            configurable: true,
            get() {
                if (breakDcGetter) throw new Error("dc getter broke");
                return storedDc;
            },
            set(v) {
                storedDc = v;
            },
        });
        await assert.rejects(() => rtc.initiateSession(), /sld fail after dc getter breaks/);
        assert.equal(createdChannels.length, 1);
        assert.equal(createdChannels[0].closed, 1);
        assert.equal(createdPcs.length, 1);
        assert.equal(createdPcs[0].closed, 1);
    }

    // 2. LiveAudioInputManager.connectMicrophone() releases still-owned resources on direct generation bumps.
    const makeAudioInputHarness = ({ onAddModule = null } = {}) => {
        const contexts = [];
        const tracks = [];
        const processors = [];
        let intervalsScheduled = 0;
        let intervalsCleared = 0;
        class FakeAudioContext {
            constructor() {
                this.state = "running";
                this.closed = 0;
                this.audioWorklet = {
                    addModule: async () => {
                        if (onAddModule) return onAddModule(this);
                    },
                };
                contexts.push(this);
            }
            createMediaStreamSource() {
                return { connect() {} };
            }
            close() {
                this.closed++;
                this.state = "closed";
                return Promise.resolve();
            }
        }
        class FakeAudioWorkletNode {
            constructor() {
                this.port = { onmessage: null };
                this.disconnected = 0;
                processors.push(this);
            }
            connect() {}
            disconnect() {
                this.disconnected++;
            }
        }
        const { LiveAudioInputManager } = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
            AudioContext: FakeAudioContext,
            AudioWorkletNode: FakeAudioWorkletNode,
            setInterval: () => ++intervalsScheduled,
            clearInterval: () => {
                intervalsCleared++;
            },
            navigator: {
                mediaDevices: {
                    getUserMedia: async () => {
                        const track = {
                            kind: "audio",
                            readyState: "live",
                            stopped: 0,
                            stop() {
                                this.stopped++;
                                this.readyState = "ended";
                            },
                            addEventListener() {},
                        };
                        tracks.push(track);
                        return {
                            getTracks: () => [track],
                            getAudioTracks: () => [track],
                        };
                    },
                },
            },
            console: { log() {}, warn() {}, error() {} },
        });
        return {
            LiveAudioInputManager,
            contexts,
            tracks,
            processors,
            getIntervalsScheduled: () => intervalsScheduled,
            getIntervalsCleared: () => intervalsCleared,
        };
    };

    // 2a. intervalMs getter bumps generation without disconnectMicrophone() -> releases audioContext and stream.
    {
        const env = makeAudioInputHarness();
        const mgr = new env.LiveAudioInputManager();
        Object.defineProperty(mgr, "intervalMs", {
            configurable: true,
            get() {
                mgr.generation++;
                return 250;
            },
            set() {},
        });
        await mgr.connectMicrophone();
        assert.equal(env.contexts.length, 1);
        assert.equal(env.contexts[0].closed, 1);
        assert.equal(env.tracks.length, 1);
        assert.equal(env.tracks[0].stopped, 1);
        assert.equal(mgr.audioContext, null);
        assert.equal(mgr.stream, null);
        assert.equal(env.processors.length, 0);
        assert.equal(env.getIntervalsScheduled(), 0);
    }

    // 2b. intervalMs setter bumps generation and throws -> catch still releases audioContext and stream.
    {
        const env = makeAudioInputHarness();
        const mgr = new env.LiveAudioInputManager();
        Object.defineProperty(mgr, "intervalMs", {
            configurable: true,
            get() {
                return 250;
            },
            set() {
                mgr.generation++;
                throw new Error("intervalMs setter boom");
            },
        });
        await assert.rejects(() => mgr.connectMicrophone(), /intervalMs setter boom/);
        assert.equal(env.contexts[0].closed, 1);
        assert.equal(env.tracks[0].stopped, 1);
        assert.equal(mgr.audioContext, null);
        assert.equal(mgr.stream, null);
    }

    // 2c. Direct generation++ during addModule() (both resolve and reject) releases audioContext and stream.
    for (const shouldReject of [false, true]) {
        let mgr;
        const env = makeAudioInputHarness({
            onAddModule() {
                mgr.generation++;
                if (shouldReject) throw new Error("module load failed");
            },
        });
        mgr = new env.LiveAudioInputManager();
        await mgr.connectMicrophone();
        assert.equal(env.contexts[0].closed, 1, `addModule reject=${shouldReject} closes context`);
        assert.equal(env.tracks[0].stopped, 1, `addModule reject=${shouldReject} stops track`);
        assert.equal(mgr.audioContext, null);
        assert.equal(mgr.stream, null);
    }

    // 2d. stream setter stores stream and bumps generation without disconnectMicrophone() -> releases both.
    {
        const env = makeAudioInputHarness();
        const mgr = new env.LiveAudioInputManager();
        let storedStream = null;
        Object.defineProperty(mgr, "stream", {
            configurable: true,
            get() {
                return storedStream;
            },
            set(v) {
                storedStream = v;
                if (v) mgr.generation++;
            },
        });
        await mgr.connectMicrophone();
        assert.equal(env.contexts[0].closed, 1);
        assert.equal(env.tracks[0].stopped, 1);
        assert.equal(mgr.audioContext, null);
        assert.equal(mgr.stream, null);
    }

    // 2e. intervalMs calling disconnectMicrophone() does not double-close context or double-stop track.
    {
        const env = makeAudioInputHarness();
        const mgr = new env.LiveAudioInputManager();
        Object.defineProperty(mgr, "intervalMs", {
            configurable: true,
            get() {
                mgr.disconnectMicrophone();
                return 250;
            },
            set() {},
        });
        await mgr.connectMicrophone();
        assert.equal(env.contexts[0].closed, 1);
        assert.equal(env.tracks[0].stopped, 1);
    }

    // 2f. interval setter bumps generation and throws after processor was stored -> disconnects processor and releases all.
    {
        const env = makeAudioInputHarness();
        const mgr = new env.LiveAudioInputManager();
        Object.defineProperty(mgr, "interval", {
            configurable: true,
            get() {
                return null;
            },
            set(v) {
                if (v !== null) {
                    mgr.generation++;
                    throw new Error("interval setter boom");
                }
            },
        });
        await assert.rejects(() => mgr.connectMicrophone(), /interval setter boom/);
        assert.equal(env.processors.length, 1);
        assert.equal(env.processors[0].disconnected, 1);
        assert.equal(env.processors[0].port.onmessage, null);
        assert.equal(mgr.processor, null);
        assert.equal(env.contexts[0].closed, 1);
        assert.equal(env.tracks[0].stopped, 1);
        assert.equal(mgr.audioContext, null);
        assert.equal(mgr.stream, null);
        assert.equal(env.getIntervalsCleared(), 1);
    }

    // 2g. Broken _releaseConnectResources override during generation bump still releases via prototype fallback.
    {
        const env = makeAudioInputHarness();
        const mgr = new env.LiveAudioInputManager();
        mgr._releaseConnectResources = () => {
            throw new Error("release override boom");
        };
        Object.defineProperty(mgr, "intervalMs", {
            configurable: true,
            get() {
                mgr.generation++;
                return 250;
            },
            set() {},
        });
        await mgr.connectMicrophone();
        assert.equal(env.contexts[0].closed, 1);
        assert.equal(env.tracks[0].stopped, 1);
        assert.equal(mgr.audioContext, null);
        assert.equal(mgr.stream, null);
    }
});

test("LiveFrameSource._attach() falls back to prototype _detach() on endedTrack when _detach override fails", async () => {
    const makeVideoTrack = (readyState = "live") => ({
        kind: "video",
        readyState,
        stopped: 0,
        addEventListener() {},
        stop() {
            this.stopped++;
            this.readyState = "ended";
        },
    });
    const makeStream = (...tracks) => ({
        getTracks: () => tracks,
        getVideoTracks: () => tracks.filter((t) => t.kind === "video"),
        getAudioTracks: () => tracks.filter((t) => t.kind === "audio"),
    });

    // 1. Direct _attach(endedStream) with throwing override, throwing getter, or non-function _detach
    //    detaches prior stream/interval/preview via prototype, stops new tracks, fires onEnded, and returns false.
    for (const mode of ["throw", "getter-throw", "non-function"]) {
        const clearedIntervals = [];
        const { LiveVideoManager } = loadScript("live-media-manager.js", ["LiveVideoManager"], {
            console: { log() {}, warn() {}, error() {} },
            setInterval: () => 42,
            clearInterval: (id) => clearedIntervals.push(id),
        });
        const preview = { srcObject: null };
        const mgr = new LiveVideoManager(preview, null);
        const priorTrack = makeVideoTrack("live");
        const priorStream = makeStream(priorTrack);
        assert.equal(mgr._attach(priorStream, true), true, mode);
        assert.equal(mgr.stream, priorStream, mode);
        assert.equal(preview.srcObject, priorStream, mode);
        assert.equal(mgr.interval, 42, mode);

        if (mode === "throw") {
            mgr._detach = () => {
                throw new Error("_detach override boom");
            };
        } else if (mode === "getter-throw") {
            Object.defineProperty(mgr, "_detach", {
                configurable: true,
                get() {
                    throw new Error("_detach getter boom");
                },
            });
        } else {
            mgr._detach = null;
        }

        const endedTrack = makeVideoTrack("ended");
        const liveSibling = makeVideoTrack("live");
        const endedCalls = [];
        mgr.onEnded = (track) => endedCalls.push(track);

        assert.equal(mgr._attach(makeStream(endedTrack, liveSibling), true), false, mode);
        assert.equal(mgr.stream, null, mode);
        assert.equal(mgr.interval, null, mode);
        assert.equal(preview.srcObject, null, mode);
        assert.deepEqual(clearedIntervals, [42], mode);
        assert.equal(priorTrack.stopped, 1, mode);
        assert.equal(endedTrack.stopped, 1, mode);
        assert.equal(liveSibling.stopped, 1, mode);
        assert.deepEqual(endedCalls, [endedTrack], mode);
    }

    // 2. startWebcam() receiving an already-ended track resolves to false and invokes onEnded
    //    even when _detach is overridden to throw.
    {
        const endedTrack = makeVideoTrack("ended");
        const liveSibling = makeVideoTrack("live");
        const { LiveVideoManager } = loadScript("live-media-manager.js", ["LiveVideoManager"], {
            console: { log() {}, warn() {}, error() {} },
            navigator: {
                mediaDevices: {
                    getUserMedia: async () => makeStream(endedTrack, liveSibling),
                },
            },
        });
        const mgr = new LiveVideoManager(null, null);
        mgr._detach = () => {
            throw new Error("webcam _detach override boom");
        };
        const endedCalls = [];
        mgr.onEnded = (track) => endedCalls.push(track);

        assert.equal(await mgr.startWebcam({ sendFrames: true }), false);
        assert.equal(mgr.stream, null);
        assert.equal(endedTrack.stopped, 1);
        assert.equal(liveSibling.stopped, 1);
        assert.deepEqual(endedCalls, [endedTrack]);
    }

    // 3. One-shot _detach getter returning a custom function runs once without invoking prototype fallback.
    {
        const { LiveVideoManager } = loadScript("live-media-manager.js", ["LiveVideoManager"], {
            console: { log() {}, warn() {}, error() {} },
        });
        const mgr = new LiveVideoManager(null, null);
        let reads = 0;
        let customCalls = 0;
        Object.defineProperty(mgr, "_detach", {
            configurable: true,
            get() {
                reads++;
                if (reads > 1) throw new Error("double read");
                return () => {
                    customCalls++;
                };
            },
        });
        const endedTrack = makeVideoTrack("ended");
        const endedCalls = [];
        mgr.onEnded = (track) => endedCalls.push(track);
        assert.equal(mgr._attach(makeStream(endedTrack), false), false);
        assert.equal(reads, 1);
        assert.equal(customCalls, 1);
        assert.equal(endedTrack.stopped, 1);
        assert.deepEqual(endedCalls, [endedTrack]);
    }
});

test("connectMicrophone, initiateSession, and LiveFrameSource._attach fall back to prototype teardown on broken overrides", async () => {
    const makeTrack = (kind = "audio", extra = {}) => ({
        kind,
        readyState: "live",
        stopped: 0,
        addEventListener() {},
        stop() {
            this.stopped++;
            this.readyState = "ended";
        },
        ...extra,
    });
    const makeStream = (...tracks) => ({
        getTracks: () => tracks,
        getAudioTracks: () => tracks.filter((t) => t.kind === "audio"),
        getVideoTracks: () => tracks.filter((t) => t.kind === "video"),
    });
    const applyOverride = (obj, prop, mode) => {
        if (mode === "throw") {
            obj[prop] = () => {
                throw new Error(`${prop} override boom`);
            };
        } else if (mode === "getter-throw") {
            Object.defineProperty(obj, prop, {
                configurable: true,
                get() {
                    throw new Error(`${prop} getter boom`);
                },
            });
        } else {
            obj[prop] = null;
        }
    };

    // 1. LiveAudioInputManager.connectMicrophone(): broken _releaseConnectResources & disconnectMicrophone overrides
    //    still close AudioContext, stop mic stream, and preserve the original error / superseded return.
    for (const mode of ["throw", "getter-throw", "non-fn"]) {
        // 1a. Throwing this.audioContext setter closes audioContext once via prototype fallback.
        {
            const closedContexts = [];
            const { LiveAudioInputManager } = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
                AudioContext: class {
                    constructor() {
                        this.state = "running";
                        this.closed = 0;
                    }
                    close() {
                        this.closed++;
                        this.state = "closed";
                        closedContexts.push(this);
                        return Promise.resolve();
                    }
                },
                navigator: { mediaDevices: { getUserMedia: async () => makeStream() } },
                console: { log() {}, warn() {}, error() {} },
            });
            const mgr = new LiveAudioInputManager();
            Object.defineProperty(mgr, "audioContext", {
                configurable: true,
                get() {
                    return null;
                },
                set(v) {
                    if (v !== null) throw new Error("audioContext setter boom");
                },
            });
            applyOverride(mgr, "_releaseConnectResources", mode);
            await assert.rejects(() => mgr.connectMicrophone(), /audioContext setter boom/, mode);
            assert.equal(closedContexts.length, 1, mode);
            assert.equal(closedContexts[0].closed, 1, mode);
        }

        // 1b. Superseded getUserMedia rejection resolves quietly and closes audioContext once.
        {
            const closedContexts = [];
            let rejectPrompt;
            const { LiveAudioInputManager } = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
                AudioContext: class {
                    constructor() {
                        this.state = "running";
                        this.closed = 0;
                    }
                    close() {
                        this.closed++;
                        this.state = "closed";
                        closedContexts.push(this);
                        return Promise.resolve();
                    }
                },
                navigator: {
                    mediaDevices: {
                        getUserMedia: () =>
                            new Promise((_, reject) => {
                                rejectPrompt = reject;
                            }),
                    },
                },
                console: { log() {}, warn() {}, error() {} },
            });
            const mgr = new LiveAudioInputManager();
            applyOverride(mgr, "_releaseConnectResources", mode);
            const p = mgr.connectMicrophone();
            mgr.generation++;
            rejectPrompt(new Error("permission denied"));
            await p;
            assert.equal(closedContexts.length, 1, mode);
            assert.equal(closedContexts[0].closed, 1, mode);
        }

        // 1c. Superseded getUserMedia grant resolves quietly, closes audioContext, and stops mic stream.
        {
            const closedContexts = [];
            const track = makeTrack("audio");
            let resolvePrompt;
            const { LiveAudioInputManager } = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
                AudioContext: class {
                    constructor() {
                        this.state = "running";
                        this.closed = 0;
                    }
                    close() {
                        this.closed++;
                        this.state = "closed";
                        closedContexts.push(this);
                        return Promise.resolve();
                    }
                },
                navigator: {
                    mediaDevices: {
                        getUserMedia: () =>
                            new Promise((resolve) => {
                                resolvePrompt = resolve;
                            }),
                    },
                },
                console: { log() {}, warn() {}, error() {} },
            });
            const mgr = new LiveAudioInputManager();
            applyOverride(mgr, "_releaseConnectResources", mode);
            const p = mgr.connectMicrophone();
            mgr.generation++;
            resolvePrompt(makeStream(track));
            await p;
            assert.equal(closedContexts.length, 1, mode);
            assert.equal(closedContexts[0].closed, 1, mode);
            assert.equal(track.stopped, 1, mode);
            assert.equal(track.readyState, "ended", mode);
        }

        // 1d. Throwing this.generation getter after getUserMedia and throwing this.stream setter release resources.
        {
            const closedContexts = [];
            const track = makeTrack("audio");
            let genReads = 0;
            const { LiveAudioInputManager } = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
                AudioContext: class {
                    constructor() {
                        this.state = "running";
                        this.closed = 0;
                    }
                    close() {
                        this.closed++;
                        this.state = "closed";
                        closedContexts.push(this);
                        return Promise.resolve();
                    }
                },
                navigator: {
                    mediaDevices: {
                        getUserMedia: async () => makeStream(track),
                    },
                },
                console: { log() {}, warn() {}, error() {} },
            });
            const mgr = new LiveAudioInputManager();
            Object.defineProperty(mgr, "generation", {
                configurable: true,
                get() {
                    genReads++;
                    if (genReads >= 3) throw new Error("gen after mic boom");
                    return 0;
                },
                set() {},
            });
            applyOverride(mgr, "_releaseConnectResources", mode);
            await assert.rejects(() => mgr.connectMicrophone(), /gen after mic boom/, mode);
            assert.equal(closedContexts.length, 1, mode);
            assert.equal(track.stopped, 1, mode);
        }

        {
            const closedContexts = [];
            const track = makeTrack("audio");
            const { LiveAudioInputManager } = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
                AudioContext: class {
                    constructor() {
                        this.state = "running";
                        this.closed = 0;
                    }
                    close() {
                        this.closed++;
                        this.state = "closed";
                        closedContexts.push(this);
                        return Promise.resolve();
                    }
                },
                navigator: {
                    mediaDevices: {
                        getUserMedia: async () => makeStream(track),
                    },
                },
                console: { log() {}, warn() {}, error() {} },
            });
            const mgr = new LiveAudioInputManager();
            Object.defineProperty(mgr, "stream", {
                configurable: true,
                get() {
                    return null;
                },
                set(v) {
                    if (v !== null) throw new Error("stream setter boom");
                },
            });
            applyOverride(mgr, "_releaseConnectResources", mode);
            await assert.rejects(() => mgr.connectMicrophone(), /stream setter boom/, mode);
            assert.equal(closedContexts.length, 1, mode);
            assert.equal(track.stopped, 1, mode);
        }

        // 1e. cleanupOnFailure() with broken disconnectMicrophone and _releaseConnectResources overrides
        //     still closes audioContext, stops mic stream, clears state, and preserves addModule error.
        {
            const closedContexts = [];
            const track = makeTrack("audio");
            const { LiveAudioInputManager } = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
                AudioContext: class {
                    constructor() {
                        this.state = "running";
                        this.closed = 0;
                        this.audioWorklet = {
                            addModule: async () => {
                                applyOverride(mgr, "disconnectMicrophone", mode);
                                applyOverride(mgr, "_releaseConnectResources", mode);
                                throw new Error("addModule failed");
                            },
                        };
                    }
                    close() {
                        this.closed++;
                        this.state = "closed";
                        closedContexts.push(this);
                        return Promise.resolve();
                    }
                },
                navigator: {
                    mediaDevices: {
                        getUserMedia: async () => makeStream(track),
                    },
                },
                console: { log() {}, warn() {}, error() {} },
            });
            const mgr = new LiveAudioInputManager();
            await assert.rejects(() => mgr.connectMicrophone(), /addModule failed/, mode);
            assert.equal(closedContexts.length, 1, mode);
            assert.equal(closedContexts[0].closed, 1, mode);
            assert.equal(track.stopped, 1, mode);
            assert.equal(mgr.stream, null, mode);
            assert.equal(mgr.audioContext, null, mode);
        }

        // 1f. cleanupOnFailure() with silent stream setter and broken _releaseConnectResources override
        //     falls back to prototype _releaseConnectResources and stops the local stream.
        {
            const closedContexts = [];
            const track = makeTrack("audio");
            const { LiveAudioInputManager } = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
                AudioContext: class {
                    constructor() {
                        this.state = "running";
                        this.closed = 0;
                        this.audioWorklet = {
                            addModule: async () => {
                                throw new Error("addModule failed with silent stream");
                            },
                        };
                    }
                    close() {
                        this.closed++;
                        this.state = "closed";
                        closedContexts.push(this);
                        return Promise.resolve();
                    }
                },
                navigator: {
                    mediaDevices: {
                        getUserMedia: async () => makeStream(track),
                    },
                },
                console: { log() {}, warn() {}, error() {} },
            });
            const mgr = new LiveAudioInputManager();
            Object.defineProperty(mgr, "stream", {
                configurable: true,
                get() {
                    return null;
                },
                set() {},
            });
            applyOverride(mgr, "_releaseConnectResources", mode);
            await assert.rejects(() => mgr.connectMicrophone(), /addModule failed with silent stream/, mode);
            assert.equal(closedContexts.length, 1, mode);
            assert.equal(closedContexts[0].closed, 1, mode);
            assert.equal(track.stopped, 1, mode);
        }
    }

    // 1g. Prototype _releaseConnectResources itself throwing is not double-invoked.
    {
        let protoCalls = 0;
        const { LiveAudioInputManager } = loadScript("live-media-manager.js", ["LiveAudioInputManager"], {
            AudioContext: class {
                constructor() {
                    this.state = "running";
                }
                close() {
                    return Promise.resolve();
                }
            },
            navigator: {
                mediaDevices: {
                    getUserMedia: async () => {
                        throw new Error("gum failed");
                    },
                },
            },
            console: { log() {}, warn() {}, error() {} },
        });
        LiveAudioInputManager.prototype._releaseConnectResources = function () {
            protoCalls++;
            throw new Error("proto release boom");
        };
        const mgr = new LiveAudioInputManager();
        await assert.rejects(() => mgr.connectMicrophone(), /gum failed/);
        assert.equal(protoCalls, 1);
    }

    // 2. G3RtcWebRtcManager.initiateSession() catch: broken close overrides fall back to prototype.close,
    //    clearing senders, remoteStream, onSendersDropped waiters, videoEl.srcObject, metrics, and #webrtc-state.
    for (const mode of ["throw", "getter-throw", "non-fn"]) {
        const domText = new Map();
        const createdPcs = [];
        const createdChannels = [];
        const videoEl = { srcObject: { id: "stale-remote" } };
        let rtc;
        const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            randomId: () => "group-1",
            RTCPeerConnection: class {
                constructor() {
                    this.closed = 0;
                    createdPcs.push(this);
                }
                createDataChannel() {
                    const dc = {
                        closed: 0,
                        close() {
                            this.closed++;
                        },
                    };
                    createdChannels.push(dc);
                    return dc;
                }
                addTransceiver(kind) {
                    return { sender: { kind, replaceTrack: async () => {} }, receiver: { track: { kind } } };
                }
                async setLocalDescription() {
                    applyOverride(rtc, "close", mode);
                    throw new Error("setLocalDescription boom");
                }
                close() {
                    this.closed++;
                }
            },
            MediaStream: class {
                constructor() {
                    this.id = "remote-1";
                }
                addTrack() {}
            },
            document: {
                getElementById: (id) => ({
                    set textContent(v) {
                        domText.set(id, v);
                    },
                }),
            },
            clearInterval() {},
            clearTimeout() {},
            console: { log() {}, warn() {}, error() {} },
        });
        rtc = new G3RtcWebRtcManager(videoEl);
        let waiterFired = 0;
        rtc.onSendersDropped.add(() => {
            waiterFired++;
        });
        await assert.rejects(() => rtc.initiateSession({ wantsVideo: true }), /setLocalDescription boom/, mode);
        assert.equal(createdPcs.length, 1, mode);
        assert.equal(createdPcs[0].closed, 1, mode);
        assert.equal(createdChannels.length, 1, mode);
        assert.equal(createdChannels[0].closed, 1, mode);
        assert.equal(rtc.pc, null, mode);
        assert.equal(rtc.dataChannel, null, mode);
        assert.equal(rtc.audioSender, null, mode);
        assert.equal(rtc.videoSender, null, mode);
        assert.equal(rtc.remoteStream, null, mode);
        assert.equal(waiterFired, 1, mode);
        assert.equal(videoEl.srcObject, null, mode);
        assert.equal(domText.get("webrtc-fps"), "--", mode);
        assert.equal(domText.get("webrtc-packet-loss"), "0", mode);
        assert.equal(domText.get("webrtc-state"), "closed", mode);
    }

    // 2b. Prototype close() itself throwing is not double-invoked and local pc/dataChannel still close once.
    {
        const createdPcs = [];
        const createdChannels = [];
        let protoCloseCalls = 0;
        const { G3RtcWebRtcManager } = loadScript("live-media-manager.js", ["G3RtcWebRtcManager"], {
            randomId: () => "group-1",
            RTCPeerConnection: class {
                constructor() {
                    this.closed = 0;
                    createdPcs.push(this);
                }
                createDataChannel() {
                    const dc = {
                        closed: 0,
                        close() {
                            this.closed++;
                        },
                    };
                    createdChannels.push(dc);
                    return dc;
                }
                addTransceiver(kind) {
                    return { sender: { kind, replaceTrack: async () => {} }, receiver: { track: { kind } } };
                }
                async setLocalDescription() {
                    throw new Error("sld boom proto close");
                }
                close() {
                    this.closed++;
                }
            },
            MediaStream: class {
                constructor() {
                    this.id = "remote-1";
                }
                addTrack() {}
            },
            document: { getElementById: () => null },
            console: { log() {}, warn() {}, error() {} },
        });
        const origProtoClose = G3RtcWebRtcManager.prototype.close;
        let firstCall = true;
        G3RtcWebRtcManager.prototype.close = function (...args) {
            if (firstCall) {
                firstCall = false;
                return origProtoClose.apply(this, args);
            }
            protoCloseCalls++;
            throw new Error("proto close boom");
        };
        const rtc = new G3RtcWebRtcManager(null);
        await assert.rejects(() => rtc.initiateSession({ wantsVideo: true }), /sld boom proto close/);
        assert.equal(protoCloseCalls, 1);
        assert.equal(createdPcs[0].closed, 1);
        assert.equal(createdChannels[0].closed, 1);
        assert.equal(rtc.pc, null);
        assert.equal(rtc.dataChannel, null);
    }

    // 3. LiveFrameSource._attach() catch: broken _detach overrides fall back to prototype._detach,
    //    clearing setInterval, stream, previewVideoElement.srcObject, and stopping tracks once.
    for (const mode of ["throw", "getter-throw", "non-fn"]) {
        const activeIntervals = new Set();
        let nextId = 1;
        const { LiveVideoManager } = loadScript("live-media-manager.js", ["LiveVideoManager"], {
            setInterval: () => {
                const id = nextId++;
                activeIntervals.add(id);
                return id;
            },
            clearInterval: (id) => {
                activeIntervals.delete(id);
            },
            console: { log() {}, warn() {}, error() {} },
        });
        const preview = { srcObject: null };
        const cam = new LiveVideoManager(preview, null);
        applyOverride(cam, "_detach", mode);
        const track = makeTrack("video", {
            addEventListener() {
                throw new Error("addEventListener boom");
            },
        });
        const stream = makeStream(track);
        assert.throws(() => cam._attach(stream, true), /addEventListener boom/, mode);
        assert.equal(activeIntervals.size, 0, mode);
        assert.equal(cam.interval, null, mode);
        assert.equal(cam.stream, null, mode);
        assert.equal(preview.srcObject, null, mode);
        assert.equal(track.stopped, 1, mode);
    }

    // 3b. Prototype _detach() itself throwing is not double-invoked and video tracks still stop once.
    {
        let protoDetachCalls = 0;
        const { LiveVideoManager } = loadScript("live-media-manager.js", ["LiveVideoManager"], {
            setInterval: () => 7,
            clearInterval() {},
            console: { log() {}, warn() {}, error() {} },
        });
        const cam = new LiveVideoManager({ srcObject: null }, null);
        const protoOwner = Object.getPrototypeOf(Object.getPrototypeOf(cam));
        protoOwner._detach = function () {
            protoDetachCalls++;
            throw new Error("proto detach boom");
        };
        const track = makeTrack("video", {
            addEventListener() {
                throw new Error("addEventListener proto boom");
            },
        });
        assert.throws(() => cam._attach(makeStream(track), true), /addEventListener proto boom/);
        assert.equal(protoDetachCalls, 1);
        assert.equal(track.stopped, 1);
    }
});
