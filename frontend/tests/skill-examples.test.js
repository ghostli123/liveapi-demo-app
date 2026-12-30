// Runs the example pages of the agent skill (.agents/skills/gemini-live-webrtc/)
// with fake browser objects.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const EXAMPLES = path.join(__dirname, "../../.agents/skills/gemini-live-webrtc/examples");

function fakeTrack(name) {
    return {
        name,
        live: true,
        stop() {
            this.live = false;
        },
    };
}

/**
 * Loads a page's inline script; `pcs`, `sockets` and `tracks` collect what it creates.
 * `prompt`, if given, is awaited before the screen picker returns a track.
 */
function loadPage(file, { prompt } = {}) {
    const script = fs.readFileSync(path.join(EXAMPLES, file), "utf8").match(/<script>(.*)<\/script>/s)[1];
    const elements = {};
    const pcs = [];
    const sockets = [];
    const tracks = [];
    const newTrack = (name) => {
        tracks.push(fakeTrack(name));
        return tracks.at(-1);
    };
    vm.runInNewContext(script, {
        TextDecoder,
        document: {
            getElementById: (id) => (elements[id] ??= { textContent: "", async play() {} }),
        },
        navigator: {
            mediaDevices: {
                getUserMedia: async () => {
                    const [mic, camera] = [newTrack("mic"), newTrack("camera")];
                    return {
                        getTracks: () => [mic, camera],
                        getAudioTracks: () => [mic],
                        getVideoTracks: () => [camera],
                    };
                },
                getDisplayMedia: async () => {
                    await prompt;
                    const screen = newTrack("screen");
                    return { getVideoTracks: () => [screen] };
                },
            },
        },
        MediaStream: class {},
        RTCPeerConnection: class {
            iceGatheringState = "complete";
            localDescription = { sdp: "offer" };
            senders = [];
            constructor() {
                pcs.push(this);
            }
            addTransceiver(track) {
                const sender = {
                    track,
                    async replaceTrack(newTrack) {
                        this.track = newTrack;
                    },
                };
                this.senders.push(sender);
                return { sender, receiver: { track: {} } };
            }
            async setLocalDescription() {}
            async setRemoteDescription(description) {
                this.remoteDescription = description;
            }
            close() {}
        },
        WebSocket: class {
            constructor() {
                sockets.push(this);
            }
            binaryType = "blob";
            sent = [];
            send(message) {
                this.sent.push(JSON.parse(message));
            }
            close() {}
        },
    });
    return { elements, pcs, sockets, tracks };
}

for (const file of ["voice-quickstart.html", "avatar-camera-tools.html"]) {
    test(`${file} gives the answer's candidates a foundation, which Firefox needs`, async () => {
        const { elements, pcs, sockets } = loadPage(file);
        await elements.start.onclick();
        const answerSdp = "v=0\r\na=candidate: 1 udp 1 192.0.2.1 19305 typ host\r\na=candidate:7 1 tcp 2 192.0.2.1 19305 typ host\r\n";
        await sockets[0].onmessage({
            data: JSON.stringify({ setupComplete: { sessionId: "s", rtcSetupComplete: { answerSdp } } }),
        });
        assert.equal(pcs[0].remoteDescription.type, "answer");
        assert.equal(pcs[0].remoteDescription.sdp, answerSdp.replace("candidate: 1", "candidate:0 1"));
    });
}

/** Delivers a binary frame as a browser would; reading a Blob takes `readMs`. */
function deliver(socket, message, readMs) {
    const bytes = new TextEncoder().encode(JSON.stringify(message));
    const blob = { text: () => new Promise((resolve) => setTimeout(resolve, readMs, JSON.stringify(message))) };
    return socket.onmessage({ data: socket.binaryType === "arraybuffer" ? bytes.buffer : blob });
}

for (const file of ["voice-quickstart.html", "avatar-camera-tools.html"]) {
    test(`${file} handles binary messages in the order they arrive`, async () => {
        const { elements, sockets } = loadPage(file);
        await elements.start.onclick();
        const transcript = (text) => ({ serverContent: { outputTranscription: { text } } });
        await Promise.all([
            deliver(sockets[0], transcript("première"), 20),
            deliver(sockets[0], transcript("second"), 0),
        ]);
        assert.equal(elements.log.textContent, "[model] première\n[model] second\n");
    });
}

/** The live tracks, and what the newest peer connection sends as video. */
const media = ({ tracks, pcs }) => ({
    live: tracks.filter((track) => track.live).map((track) => track.name),
    video: pcs.at(-1).senders[1].track.name,
});

for (const file of ["voice-quickstart.html", "avatar-camera-tools.html"]) {
    test(`${file} offers Stop only once there is something to stop`, async () => {
        const { elements } = loadPage(file);
        const started = elements.start.onclick();
        assert.notEqual(elements.stop.disabled, false);
        await started;
        assert.equal(elements.stop.disabled, false);
    });
}

test("voice-quickstart.html opens no session after Stop while it connects", async () => {
    const page = loadPage("voice-quickstart.html");
    const started = page.elements.start.onclick();
    while (page.pcs.length === 0) await Promise.resolve();
    page.elements.stop.onclick();
    await started;
    assert.equal(page.sockets.length, 0);
    assert.deepEqual(page.tracks.filter((track) => track.live), []);
});

test("avatar-camera-tools.html opens no session after Stop during a reconnect", async () => {
    const page = loadPage("avatar-camera-tools.html");
    await page.elements.start.onclick();
    const reconnected = page.elements.reconnect.onclick();
    page.elements.stop.onclick();
    await reconnected;
    assert.equal(page.sockets.length, 1);
    assert.deepEqual(media(page).live, []);
});

test("avatar-camera-tools.html keeps the shared screen across a reconnect and ends it on Stop", async () => {
    const page = loadPage("avatar-camera-tools.html");
    await page.elements.start.onclick();
    await page.elements.screen.onclick();
    assert.equal(media(page).video, "screen");
    await page.elements.reconnect.onclick();
    assert.equal(page.pcs.length, 2);
    assert.deepEqual(media(page), { live: ["mic", "camera", "screen"], video: "screen" });
    page.elements.stop.onclick();
    assert.deepEqual(media(page).live, []);
});

test("avatar-camera-tools.html goes back to the camera when the browser ends the screen share", async () => {
    const page = loadPage("avatar-camera-tools.html");
    await page.elements.start.onclick();
    await page.elements.screen.onclick();
    const screen = page.tracks.at(-1);
    screen.live = false;
    await screen.onended();
    assert.equal(media(page).video, "camera");
    await page.elements.reconnect.onclick();
    assert.equal(media(page).video, "camera");
});

test("avatar-camera-tools.html drops a screen picked after Stop", async () => {
    let pick;
    const prompt = new Promise((resolve) => (pick = resolve));
    const page = loadPage("avatar-camera-tools.html", { prompt });
    await page.elements.start.onclick();
    const shared = page.elements.screen.onclick();
    page.elements.stop.onclick();
    pick();
    await shared;
    assert.equal(page.tracks.at(-1).name, "screen");
    assert.deepEqual(media(page).live, []);
});

test("avatar-camera-tools.html can resume a dropped session until Stop", async () => {
    const { elements, sockets } = loadPage("avatar-camera-tools.html");
    await elements.start.onclick();
    const rtcSetupComplete = { answerSdp: "" };
    await sockets[0].onmessage({ data: JSON.stringify({ setupComplete: { rtcSetupComplete } }) });
    await sockets[0].onmessage({
        data: JSON.stringify({ sessionResumptionUpdate: { resumable: true, newHandle: "h1" } }),
    });
    sockets[0].onclose({ code: 1011, reason: "Internal" });
    assert.equal(elements.send.disabled, true);
    assert.equal(elements.reconnect.disabled, false);
    await elements.reconnect.onclick();
    sockets[1].onopen();
    assert.equal(sockets[1].sent[0].setup.session_resumption.handle, "h1");
    elements.stop.onclick();
    assert.equal(elements.reconnect.disabled, true);
});
