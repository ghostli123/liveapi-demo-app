// Runs the example pages of the agent skill (.agents/skills/gemini-live-webrtc/)
// with fake browser objects.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const EXAMPLES = path.join(__dirname, "../../.agents/skills/gemini-live-webrtc/examples");

/** Loads a page's inline script; `pcs` and `sockets` collect what it creates. */
function loadPage(file) {
    const script = fs.readFileSync(path.join(EXAMPLES, file), "utf8").match(/<script>(.*)<\/script>/s)[1];
    const elements = {};
    const pcs = [];
    const sockets = [];
    const track = { stop() {} };
    vm.runInNewContext(script, {
        document: {
            getElementById: (id) => (elements[id] ??= { textContent: "", async play() {} }),
        },
        navigator: {
            mediaDevices: {
                getUserMedia: async () => ({
                    getTracks: () => [track],
                    getAudioTracks: () => [track],
                    getVideoTracks: () => [track],
                }),
            },
        },
        MediaStream: class {},
        RTCPeerConnection: class {
            iceGatheringState = "complete";
            localDescription = { sdp: "offer" };
            constructor() {
                pcs.push(this);
            }
            addTransceiver() {
                return { sender: {}, receiver: { track } };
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
            send() {}
            close() {}
        },
    });
    return { elements, pcs, sockets };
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
