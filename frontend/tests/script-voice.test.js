// script.js: Branded voice (recordings and files) and avatar images.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
    FakeGeminiLiveAPI, fakeElement, fakeStorage, loadApp, loadSession, flush, plainJson, recordDialogs,
} = require("./script-helpers");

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
 * `timers` holds the intervals script.js started.
 */
function fakeRecordingDevices({ deferStop = false } = {}) {
    const prompts = [];
    const recorders = [];
    const timers = [];
    const getUserMedia = (constraints) =>
        new Promise((resolve, reject) => {
            const track = { stopped: false, stop() { this.stopped = true; }, getSettings: () => ({ deviceId: "usb" }) };
            const stream = { track, getTracks: () => [track] };
            prompts.push({
                constraints,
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
            setInterval: (callback, ms) => timers.push({ callback, ms }) - 1,
            clearInterval: (id) => {
                if (timers[id]) timers[id].cleared = true;
            },
        },
    };
}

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

test("closing the voice dialog focuses the button that opened it, also in Safari, where a click doesn't", () => {
    const { context, element, document } = loadApp();
    context.openModal();
    assert.equal(document.activeElement, element("newVoiceName"));
    context.closeModal();
    assert.equal(document.activeElement, element("createVoiceBtn"));
    element("text-message").focus();
    context.closeModal(); // Already closed: leaves the focus alone.
    assert.equal(document.activeElement, element("text-message"));
});

test("a branded voice is recorded with the microphone picked in the menu, or any before one can be picked", async () => {
    const devices = fakeRecordingDevices();
    const { context, element } = loadApp(devices.globals);
    context.openModal();
    element("newVoiceName").value = "Kai";

    element("audioSource").value = ""; // As before the user grants access.
    context.handleRecordClick();
    element("audioSource").value = "headset";
    context.handleRecordClick();
    assert.deepEqual(plainJson(devices.prompts.map((prompt) => prompt.constraints)), [
        { audio: true },
        { audio: { deviceId: { exact: "headset" } } },
    ]);
});

test("allowing the microphone for a recording lists the devices, with the one in use selected", async () => {
    const devices = fakeRecordingDevices();
    let allowed = false;
    devices.globals.navigator.mediaDevices.enumerateDevices = async () =>
        ["built-in", "usb"].map((name) => ({
            kind: "audioinput",
            deviceId: allowed ? name : "",
            label: allowed ? name : "",
        }));
    const { context, element, document } = loadApp({ ...devices.globals, requestAnimationFrame: () => 0 });
    document.createElement = () => fakeElement("");
    await context.refreshDeviceLists();
    assert.equal(element("audioSource").value, "");

    context.openModal();
    element("newVoiceName").value = "Kai";
    const click = context.handleRecordClick();
    allowed = true;
    devices.prompts[0].grant();
    await click;
    await flush();
    assert.equal(element("audioSource").value, "usb");

    context.closeModal();
    await flush();
    await context.refreshDeviceLists();
    assert.equal(element("audioSource").value, "usb"); // For the session's first start too.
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
    assert.equal(recordButtonParts[0].translate, false);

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

/** A FileReader that reads a Blob-like `{ type, size, bytes }` as a data URL. */
class FakeFileReader {
    async readAsDataURL(blob) {
        const bytes = blob instanceof Blob ? Buffer.from(await blob.arrayBuffer()) : Buffer.from(blob.bytes);
        this.result = `data:${blob.type};base64,${bytes.toString("base64")}`;
        this.onloadend();
    }
}

// How each kind of image starts. JPEG_BASE64 is JPEG as the page sends it.
const JPEG = "\xff\xd8\xff";
const PNG = "\x89PNG";
const WEBP = "RIFF\0\0\0\0WEBP";
const JPEG_BASE64 = "/9j/";

/** An image file with this content (a character per byte); `more` can change its size. */
function imageFile(name, content, more = {}) {
    const bytes = Buffer.from(content, "latin1");
    return { name, size: bytes.length, bytes, slice: (start, end) => new Blob([bytes.subarray(start, end)]), ...more };
}

/** An OfflineAudioContext whose decoded audio lasts `durationS`: silence for `silentS`, then samples of `level`. */
function fakeOfflineAudioContext(durationS, silentS = 0, level = 0.5) {
    const decoded = new Float32Array(Math.round(durationS * 24000)).fill(level, Math.round(silentS * 24000));
    let offset = 0;
    return class {
        constructor(channels, length, sampleRate) {
            this.length = length;
            this.sampleRate = sampleRate;
        }
        async decodeAudioData() {
            return {
                duration: durationS,
                length: decoded.length,
                sampleRate: 24000,
                numberOfChannels: 1,
                getChannelData: () => decoded,
            };
        }
        createBufferSource() {
            return { connect() {}, start: (...args) => (offset = Math.round((args[1] || 0) * 24000)) };
        }
        async startRendering() {
            const samples = new Float32Array(this.length);
            samples.set(decoded.subarray(offset, offset + this.length));
            return { numberOfChannels: 1, length: this.length, sampleRate: this.sampleRate, getChannelData: () => samples };
        }
    };
}

test("a voice file is cut to the 20 s the Live API asks for, and the dialog says so", async () => {
    for (const [durationS, sampleS, note] of [
        [300, 20, "Only its first 20 s are used as the sample. "],
        [20, 20, ""],
        [12, 12, ""],
    ]) {
        const { context, element } = loadApp({ OfflineAudioContext: fakeOfflineAudioContext(durationS), FileReader: FakeFileReader });
        const input = { value: "long.wav", files: [{ name: "long.wav", arrayBuffer: async () => new ArrayBuffer(8) }] };
        await context.handleAudioFileInputChange({ target: input });
        assert.equal(input.value, "");
        assert.equal(
            element("dialogMessage").textContent,
            `Branded voice "long.wav" is selected. ${note}It applies from the next connection.`
        );
        assert.equal(element("fileName").textContent, `File: long.wav (${sampleS}.0 s)`);
        const wav = Buffer.from(context.AppState.customVoiceBase64, "base64");
        assert.equal(wav.length, 44 + sampleS * 24000 * 2);
    }
});

test("silence at the start of a long voice file is skipped, and the dialog says so", async () => {
    const used = (seconds) => `Branded voice "a.wav" is selected. The ${seconds} s after the silence at its start are used as the sample. It applies from the next connection.`;
    const whole = 'Branded voice "a.wav" is selected. It applies from the next connection.';
    for (const [durationS, silentS, level, sampleS, leadInS, message] of [
        [36, 21, 0.5, 15.2, 0.2, used("15.2")],
        [60, 21, 0.003, 20, 0.2, used("20.0")], // Quiet speech, -50 dBFS.
        [23, 21, 0.5, 2.2, 0.2, '"a.wav" is 2.2 s long without the silence at its start. It is selected, but a sample of at least 10 s gives a more faithful voice.'],
        [15, 8, 0.5, 15, 8, whole], // Fits, so it is sent whole.
    ]) {
        const { context, element } = loadApp({
            OfflineAudioContext: fakeOfflineAudioContext(durationS, silentS, level),
            FileReader: FakeFileReader,
        });
        await context.handleAudioFileInputChange({ target: { files: [{ name: "a.wav", arrayBuffer: async () => new ArrayBuffer(8) }] } });
        assert.equal(element("dialogMessage").textContent, message);
        const wav = Buffer.from(context.AppState.customVoiceBase64, "base64");
        const samples = Array.from({ length: (wav.length - 44) / 2 }, (_, i) => wav.readInt16LE(44 + 2 * i));
        assert.ok(Math.abs(samples.length / 24000 - sampleS) < 0.001, `${samples.length / 24000} s`);
        assert.ok(Math.abs(samples.findIndex((sample) => sample !== 0) / 24000 - leadInS) < 0.001);
    }
});

test("a voice file or recording that is all silence is refused", async () => {
    const devices = fakeRecordingDevices();
    const { context, element } = loadApp({
        ...devices.globals,
        OfflineAudioContext: fakeOfflineAudioContext(12, 0, 0.0001), // A muted microphone's noise, -80 dBFS.
        FileReader: FakeFileReader,
        Blob,
    });
    const dialogs = recordDialogs(context);
    await context.handleAudioFileInputChange({ target: { files: [{ name: "a.wav", arrayBuffer: async () => new ArrayBuffer(8) }] } });

    context.openModal();
    element("newVoiceName").value = "Kai";
    const click = context.handleRecordClick();
    devices.prompts[0].grant();
    await click;
    context.stopRecording();
    await flush();
    await flush();
    assert.deepEqual(dialogs, [
        'Could not use "a.wav" as a voice sample: it contains only silence.',
        "Could not process the recording: it contains only silence.",
    ]);
    assert.equal(context.AppState.customVoiceBase64, "");
    assert.equal(element("newVoiceName").value, "Kai"); // Kept for another take.
});

test("an avatar image too large or of an unsupported type is refused and the previous avatar kept", async () => {
    const { context, element } = loadApp({ FileReader: FakeFileReader });
    const choose = async (file) => {
        await context.handleAvatarFileInputChange({ target: { value: file.name, files: [file] } });
        return element("dialogMessage").textContent;
    };
    assert.equal(
        await choose(imageFile("big.png", PNG, { size: 20 * 1024 * 1024 + 1 })),
        'Could not use "big.png" as the avatar: it is 20.1 MB; images are limited to 20 MB.'
    );
    assert.equal(
        await choose(imageFile("face.gif", "GIF89a")),
        'Could not use "face.gif" as the avatar: its content isn\'t a PNG, JPEG or WebP image.'
    );
    assert.deepEqual(plainJson(context.AppState.customAvatar), { image: "", mimeType: "image/png" });
    await choose(imageFile("face.jpg", JPEG));
    assert.deepEqual(plainJson(context.AppState.customAvatar), { image: JPEG_BASE64, mimeType: "image/jpeg" });
    assert.equal(element("avatarName").textContent, "Avatar: face.jpg");
});

test("an avatar image's type comes from its content, not from its name", async () => {
    const { context, element } = loadApp({ FileReader: FakeFileReader });
    const dialogs = recordDialogs(context);
    const type = "image/jpeg"; // What browsers say about any photo.jpg.
    for (const [content, mimeType] of [[WEBP, "image/webp"], [PNG, "image/png"], [JPEG, "image/jpeg"]]) {
        const file = imageFile("photo.jpg", content, { type });
        await context.handleAvatarFileInputChange({ target: { files: [file] } });
        assert.equal(context.AppState.customAvatar.mimeType, mimeType);
    }
    assert.deepEqual(dialogs, []);
    for (const content of ["\0\0\0\x18ftypheic", "\0\0\0\x20ftypavif", "<!doctype html>", "RIFF\0\0\0\0WAVE"]) {
        await context.handleAvatarFileInputChange({ target: { files: [imageFile("photo.jpg", content, { type })] } });
        assert.deepEqual(dialogs.splice(0), [
            'Could not use "photo.jpg" as the avatar: its content isn\'t a PNG, JPEG or WebP image.',
        ]);
        assert.equal(context.AppState.customAvatar.image, JPEG_BASE64);
        assert.equal(element("avatarName").textContent, "Avatar: photo.jpg");
    }
});

test("avatar images over 2 MB are scaled down to 1.2 megapixels; a JPEG stays one, others become PNG", async () => {
    const calls = [];
    const { context, element } = loadApp({
        FileReader: FakeFileReader,
        createImageBitmap: async (blob) => {
            if (!blob.width) throw new Error("The source image could not be decoded.");
            return { width: blob.width, height: blob.height, close: () => calls.push("closed") };
        },
        OffscreenCanvas: class {
            constructor(width, height) {
                Object.assign(this, { width, height });
            }
            getContext() {
                return { drawImage: (bitmap, ...rect) => calls.push(rect.join()) };
            }
            async convertToBlob({ type }) {
                return { type, size: 3, bytes: "abc" };
            }
        },
    });
    context.canReadCanvas = () => true;
    const dialogs = recordDialogs(context);
    const choose = async (name, content, width, height, size = 2_000_001) => {
        const file = imageFile(name, content, { size, width, height });
        await context.handleAvatarFileInputChange({ target: { value: name, files: [file] } });
        const { image, mimeType } = context.AppState.customAvatar;
        return [Buffer.from(image, "base64").toString("latin1"), mimeType, element("avatarName").textContent];
    };
    assert.deepEqual(await choose("photo.jpg", JPEG, 3024, 4032), [
        "abc", "image/jpeg", "Avatar: photo.jpg (scaled to 960x1280)",
    ]);
    assert.deepEqual(calls.splice(0), ["0,0,960,1280", "closed"]);
    assert.deepEqual(await choose("wide.webp", WEBP, 3840, 2160), [
        "abc", "image/png", "Avatar: wide.webp (scaled to 1478x831)",
    ]);
    // Never enlarged: a big file of few pixels is only encoded again.
    assert.deepEqual(await choose("few.png", PNG, 704, 1280), [
        "abc", "image/png", "Avatar: few.png (scaled to 704x1280)",
    ]);
    calls.length = 0;
    assert.deepEqual(await choose("small.webp", WEBP, 3840, 2160, 2_000_000), [
        WEBP, "image/webp", "Avatar: small.webp",
    ]);
    assert.deepEqual(calls, []);
    assert.deepEqual(dialogs, []);
    // A damaged image keeps the avatar chosen before.
    assert.deepEqual(await choose("bad.png", PNG, 0, 0), [WEBP, "image/webp", "Avatar: small.webp"]);
    assert.deepEqual(dialogs.splice(0), [
        'Could not use "bad.png" as the avatar: The source image could not be decoded.',
    ]);
    // Nor does noise from a browser that keeps the page from reading the scaled image replace it.
    context.canReadCanvas = () => false;
    assert.deepEqual(await choose("photo.jpg", JPEG, 3024, 4032), [WEBP, "image/webp", "Avatar: small.webp"]);
    assert.match(dialogs[0], /^Could not use "photo.jpg" as the avatar: images over 2 MB have to be scaled down, and /);
});

test("the sample avatar is a file in the repo, small enough to send in every setup message on a slow link", async () => {
    const { context } = loadApp({
        FileReader: FakeFileReader,
        fetch: async (url) => {
            const bytes = fs.readFileSync(path.join(__dirname, "../..", url));
            return { ok: true, blob: async () => new Blob([bytes]) };
        },
    });
    const dialogs = recordDialogs(context);
    await context.useSampleAvatar();
    assert.deepEqual(dialogs, []);
    const { image, mimeType } = context.AppState.customAvatar;
    assert.equal(mimeType, "image/jpeg");
    assert.equal(Buffer.from(image, "base64").toString("hex", 0, 3), "ffd8ff"); // A JPEG, as its type says.
    assert.ok(image.length < 300_000, `${image.length} characters of base64`); // 8 s at 300 kbit/s.
});

test("an empty avatar image is refused and keeps the previous avatar", async () => {
        const { context, element } = loadApp({
        FileReader: FakeFileReader,
        fetch: async () => ({ ok: true, blob: async () => new Blob([]) }),
    });
    const dialogs = recordDialogs(context);
    element("avatarStockLink").hidden = true;
    element("avatarName").textContent = "Avatar: Piper (stock)";

    await context.handleAvatarFileInputChange({ target: { files: [imageFile("empty.png", "")] } });
    assert.deepEqual(dialogs.splice(0), ['Could not use "empty.png" as the avatar: the image is empty.']);
    assert.deepEqual(plainJson(context.AppState.customAvatar), { image: "", mimeType: "image/png" });
    assert.equal(element("avatarName").textContent, "Avatar: Piper (stock)");
    assert.equal(element("avatarStockLink").hidden, true);

    await context.handleAvatarFileInputChange({ target: { files: [imageFile("face.jpg", JPEG)] } });
    assert.equal(element("avatarStockLink").hidden, false);
    await context.useSampleAvatar();
    assert.deepEqual(dialogs.splice(0), ["Could not load the sample avatar image: the image is empty."]);
    assert.deepEqual(plainJson(context.AppState.customAvatar), { image: JPEG_BASE64, mimeType: "image/jpeg" });
    assert.equal(element("avatarName").textContent, "Avatar: face.jpg");
});

test("an empty voice file, or one over the size limit, is refused before it is read", async () => {
    for (const [size, reason] of [
        [0, "the file is empty."],
        [200 * 1024 * 1024 + 1, "it is 200.1 MB; files are limited to 200 MB."],
    ]) {
        const { context, element } = loadApp({ OfflineAudioContext: fakeOfflineAudioContext(12), FileReader: FakeFileReader });
        let read = false;
        const file = {
            name: "voice.wav",
            size,
            arrayBuffer: async () => {
                read = true;
                return new ArrayBuffer(8);
            },
        };
        await context.handleAudioFileInputChange({ target: { value: file.name, files: [file] } });
        assert.equal(read, false);
        assert.equal(element("dialogMessage").textContent, `Could not use "voice.wav" as a voice sample: ${reason}`);
        assert.equal(context.AppState.customVoiceBase64, "");
    }
});

test("the avatar image and the selected voice come back after a reload, until another choice", async () => {
    const items = new Map();
    const load = async () => {
        const app = loadApp({
            OfflineAudioContext: fakeOfflineAudioContext(12),
            FileReader: FakeFileReader,
            sessionStorage: fakeStorage(items),
        });
        await app.context.restoreSettings();
        return app;
    };
    const first = await load();
    const image = imageFile("face.jpg", JPEG);
    await first.context.handleAvatarFileInputChange({ target: { files: [image] } });
    const voice = { name: "ann.wav", arrayBuffer: async () => new ArrayBuffer(8) };
    await first.context.handleAudioFileInputChange({ target: { files: [voice] } });

    const second = await load();
    assert.deepEqual(plainJson(second.context.AppState.customAvatar), { image: JPEG_BASE64, mimeType: "image/jpeg" });
    assert.equal(second.element("avatarName").textContent, "Avatar: face.jpg");
    assert.equal(second.element("avatarStockLink").hidden, false);
    assert.ok(second.context.AppState.customVoiceBase64.length > 0);
    assert.equal(second.context.AppState.customVoiceBase64, first.context.AppState.customVoiceBase64);
    assert.equal(second.element("voice-dropdown").value, "custom-1");
    assert.equal(second.element("voiceName").disabled, true);
    assert.equal(second.element("fileName").textContent, "File: ann.wav (12.0 s)");

    second.context.useStockAvatar();
    second.element("voice-dropdown").value = "";
    second.context.selectBrandedVoice();
    const third = await load();
    assert.deepEqual(plainJson(third.context.AppState.customAvatar), { image: "", mimeType: "image/png" });
    assert.equal(third.context.AppState.customVoiceBase64, "");
});

test("a screen reader hears of an avatar the user picks, and of a file only while it takes long to read", async () => {
    const timers = [];
    const { context } = loadApp({
        FileReader: FakeFileReader,
        setTimeout: (callback, ms) => timers.push({ callback, ms }),
    });
    const announced = [];
    context.announce = (text) => announced.push(text);
    const pick = (file) => context.handleAvatarFileInputChange({ target: { value: file.name, files: [file] } });
    const slow = pick(imageFile("slow.jpg", JPEG));
    assert.equal(timers[0].ms, 1000);
    timers[0].callback();
    await slow;
    await pick(imageFile("quick.jpg", JPEG));
    timers[1].callback();
    context.useStockAvatar();
    assert.deepEqual(announced, [
        "Reading slow.jpg...", "Avatar: slow.jpg", "Avatar: quick.jpg", "Avatar: Piper (stock)",
    ]);
    context.showCustomAvatar({ image: "", mimeType: "image/png" }, "Avatar: kept.jpg"); // As after a reload.
    assert.equal(announced.length, 4);
});

test("the last avatar choice wins over a slower earlier one, which shows no dialog", async () => {
    let download = Promise.withResolvers();
    const { context, element } = loadApp({ FileReader: FakeFileReader, fetch: () => download.promise });
    const dialogs = recordDialogs(context);

    // "Use the sample image", then a file picked while the sample downloads.
    const sample = context.useSampleAvatar();
    assert.equal(element("avatarName").textContent, "Reading the sample image...");
    const file = imageFile("face.jpg", JPEG);
    const upload = context.handleAvatarFileInputChange({ target: { value: file.name, files: [file] } });
    assert.equal(element("avatarName").textContent, "Reading face.jpg...");
    await upload;
    download.resolve({ ok: true, blob: async () => new Blob([Buffer.from(PNG, "latin1")]) });
    await sample;
    assert.deepEqual(plainJson(context.AppState.customAvatar), { image: JPEG_BASE64, mimeType: "image/jpeg" });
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
    const file = imageFile("face.jpg", JPEG);
    await context.handleAvatarFileInputChange({ target: { value: file.name, files: [file] } });
    assert.equal(element("avatarName").textContent, "Avatar: face.jpg");
    assert.equal(avatars.length, 1);

    context.connectBtnClick();
    assert.deepEqual(plainJson(avatars.slice(1)), [[JPEG_BASE64, "image/jpeg"]]);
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
    const note = () => element("fileName").textContent;
    const pick = (file) => context.handleAudioFileInputChange({ target: { value: file.name, files: [file] } });
    const slowFile = (name) => {
        const read = Promise.withResolvers();
        return { read, file: { name, size: 8, arrayBuffer: () => read.promise } };
    };

    const slow = slowFile("slow.wav");
    const first = pick(slow.file);
    assert.equal(note(), "Reading slow.wav...");
    await pick({ name: "fast.wav", size: 8, arrayBuffer: async () => new ArrayBuffer(8) });
    slow.read.resolve(new ArrayBuffer(8));
    await first;
    assert.deepEqual(added, ["fast.wav"]);
    assert.equal(dropdown.value, "custom-1");
    assert.equal(note(), "File: fast.wav (12.0 s)");

    // A voice picked from the dropdown while a file is read stays selected.
    const later = slowFile("later.wav");
    const second = pick(later.file);
    assert.equal(note(), "Reading later.wav...");
    const choose = (value) => {
        dropdown.value = value;
        for (const listener of dropdown.listeners.change) listener({ target: dropdown });
    };
    choose("");
    assert.equal(note(), ""); // The note is about the selected voice.
    later.read.resolve(new ArrayBuffer(8));
    await second;
    assert.deepEqual(added, ["fast.wav"]);
    assert.equal(dropdown.value, "");
    assert.equal(context.AppState.customVoiceBase64, "");
    assert.equal(dialogs.length, 1);
    assert.match(dialogs[0], /^Branded voice "fast.wav" is selected/);
    assert.equal(note(), "");
    choose("custom-1");
    assert.equal(note(), "File: fast.wav (12.0 s)");

    // A file that can't be read puts the note back; a take recorded meanwhile has none.
    const bad = slowFile("bad.wav");
    const third = pick(bad.file);
    bad.read.reject(new Error("gone"));
    await third;
    assert.equal(note(), "File: fast.wav (12.0 s)");
    pick(slowFile("never.wav").file);
    context.addBrandedVoice("Kai", "take");
    assert.equal(note(), "");
});

test("a recording stops itself at the sample limit and is kept, cut to the limit", async () => {
    const devices = fakeRecordingDevices();
    const { timers } = devices;
    const renders = [];
    const OfflineAudioContext = class extends fakeOfflineAudioContext(20.02) {
        async startRendering() {
            renders.push(this.length);
            const samples = new Float32Array(1); // The length asked for is what matters here.
            return { numberOfChannels: 1, length: 1, sampleRate: this.sampleRate, getChannelData: () => samples };
        }
    };
    const { context, element } = loadApp({ ...devices.globals, OfflineAudioContext, FileReader: FakeFileReader, Blob });
    context.openModal();
    element("newVoiceName").value = "Kai";
    const click = context.handleRecordClick();
    devices.prompts[0].grant();
    await click;
    context.AppState.recordingStartTime -= 19000;
    timers[0].callback();
    assert.equal(devices.recorders[0].state, "recording");
    context.AppState.recordingStartTime -= 1000;
    timers[0].callback();
    assert.equal(devices.recorders[0].state, "inactive");
    assert.equal(context.AppState.isRecording, false);
    await flush();
    assert.equal(devices.prompts[0].track.stopped, true);
    assert.deepEqual(renders, [20 * 24000]);
    assert.ok(context.AppState.customVoiceBase64.length > 0);
    assert.equal(
        element("dialogMessage").textContent,
        'Recording stopped at the 20 s limit. New branded voice "Kai" has been created and selected. ' +
            "It applies from the next connection."
    );
});

test("the dialog counts a recording's seconds, and Stop waits for 10 without a message", async () => {
    const devices = fakeRecordingDevices();
    const now = { ms: 5000 };
    const { context, element } = loadApp({ ...devices.globals, performance: { now: () => now.ms } });
    const dialogs = recordDialogs(context);
    context.openModal();
    element("newVoiceName").value = "Kai";
    const click = context.handleRecordClick();
    devices.prompts[0].grant();
    await click;
    const announced = [];
    const status = element("recordStatus");
    let text = status.textContent;
    Object.defineProperty(status, "textContent", {
        get: () => text,
        set(value) {
            text = value;
            announced.push(value);
        },
    });
    const shown = () => [element("recordTime").textContent, element("recordButton").attributes["aria-disabled"], text];
    const at = (seconds) => {
        now.ms = 5000 + seconds * 1000;
        devices.timers[0].callback();
        return shown();
    };

    assert.deepEqual(shown(), ["0 s of 20", "true", "Recording. You can stop after 10 seconds."]);
    assert.deepEqual(at(7.9), ["7 s of 20", "true", "Recording. You can stop after 10 seconds."]);
    await context.handleRecordClick();
    assert.equal(devices.recorders[0].state, "recording");
    assert.deepEqual(at(10), ["10 s of 20", "false", "Recording. You can stop now."]);
    assert.deepEqual(at(11), ["11 s of 20", "false", "Recording. You can stop now."]);
    await context.handleRecordClick();
    assert.equal(devices.recorders[0].state, "inactive");
    assert.equal(element("recordTime").textContent, "");
    // A screen reader hears each state once, not every second.
    assert.deepEqual(announced, ["Recording. You can stop now.", "Processing recorded sample..."]);
    assert.deepEqual(dialogs, []);
    context.closeModal();
});

test("closing the dialog cancels the recording's timer", async () => {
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

test("a take gets the name as corrected meanwhile, or the one it started with if that was cleared", async () => {
    for (const [typed, saved] of [["  ", "Kai"], [" Kai 2 ", "Kai 2"]]) await recordRenamed(typed, saved);
});

async function recordRenamed(typed, saved) {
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

    element("newVoiceName").value = typed;
    await context.handleRecordClick();
    assert.equal(devices.recorders[0].state, "inactive");
    assert.equal(context.AppState.isRecording, false);
    await flush();
    assert.equal(devices.prompts[0].track.stopped, true);
    assert.ok(context.AppState.customVoiceBase64.length > 0);
    assert.deepEqual(voices, [saved]);
    assert.ok(element("dialogMessage").textContent.startsWith(`New branded voice "${saved}" has been created`));

    // Starting a take still needs a name.
    context.openModal();
    await context.handleRecordClick();
    assert.equal(devices.prompts.length, 1);
    assert.equal(element("dialogMessage").textContent, "Please enter a name for the reference voice.");
}

test("recording a branded voice ends an open turn and silences the session's mic until the take ends", async () => {
    for (const transport of ["websocket", "webrtc"]) {
        for (const end of ["stop", "close", "mic ended"]) {
            const devices = fakeRecordingDevices();
            const { context, element } = loadApp({ ...devices.globals, performance });
            const { AppState } = context;
            const api = AppState.geminiLiveApi;
            const track = { enabled: true, getSettings: () => ({}) };
            const stream = { getAudioTracks: () => [track], getTracks: () => [track] };
            api.transportMode = transport;
            api.webRtcManager = { micStream: transport === "webrtc" ? stream : null };
            AppState.liveAudioInputManager.stream = transport === "websocket" ? stream : null;
            AppState.liveAudioInputManager.recordChunk = () => api.sent.push(["audio", track.enabled]);
            api.isSetupComplete = true;
            AppState.userTurnActive = true;

            context.openModal();
            element("newVoiceName").value = "Kai";
            const click = context.handleRecordClick();
            assert.equal(track.enabled, true, "the mic stays on while the permission prompt is open");
            devices.prompts[0].grant();
            await click;
            const label = `${transport}, ${end}`;
            assert.equal(track.enabled, false, label);
            // What the mic had captured goes out before the turn ends.
            const buffered = transport === "websocket" ? [["audio", true]] : [];
            assert.deepEqual(plainJson(api.sent), [...buffered, ["activity", false]], label);

            if (end === "stop") {
                AppState.recordingStartTime -= 11000; // Past the 10 s minimum.
                await context.handleRecordClick();
            } else if (end === "close") {
                context.closeModal();
            } else {
                devices.recorders[0].stop();
                await flush();
            }
            assert.equal(track.enabled, true, label);
        }
    }
});

test("the model is silent while a branded voice records, and the avatar keeps the user's own mute", async () => {
    for (const userMuted of [false, true]) {
        const devices = fakeRecordingDevices();
        const { context, element } = loadApp({ ...devices.globals, performance });
        const player = context.AppState.liveAudioOutputManager;
        const avatar = element("video_player");
        avatar.muted = userMuted;
        context.openModal();
        element("newVoiceName").value = "Kai";
        const click = context.handleRecordClick();
        assert.ok(!player.muted, "the model is heard while the permission prompt is open");
        assert.equal(avatar.muted, userMuted);
        devices.prompts[0].grant();
        await click;
        assert.equal(player.muted, true);
        assert.equal(avatar.muted, true);

        context.AppState.recordingStartTime -= 11000; // Past the 10 s minimum.
        await context.handleRecordClick(); // Stop, then close while the take is processed.
        assert.equal(player.muted, false);
        assert.equal(avatar.muted, userMuted);
        context.closeModal();
        assert.equal(avatar.muted, userMuted);
    }
});

test("a mic restarted while a branded voice records, as by a WebSocket fallback, starts silent", async () => {
    const { context, element, api, mic } = loadSession();
    const { AppState } = context;
    AppState.liveVideoOutputManager.initMediaSource = () => {};
    element("micBtn").hidden = false; // The mic is on.
    AppState.isRecording = true;
    api.onTransportFallback();
    const track = { enabled: true, getSettings: () => ({}) };
    AppState.liveAudioInputManager.stream = { getAudioTracks: () => [track], getTracks: () => [track] };
    mic.starts[0]();
    await flush();
    assert.equal(track.enabled, false);
    context.closeModal();
    assert.equal(track.enabled, true);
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

test("a refused recording prompt says how to allow the microphone", async () => {
    const devices = fakeRecordingDevices();
    const { context, element } = loadApp(devices.globals);
    const dialogs = recordDialogs(context);
    context.openModal();
    element("newVoiceName").value = "Anna";
    const click = context.handleRecordClick();
    devices.prompts[0].deny();
    await click;
    assert.equal(dialogs.length, 1);
    assert.match(dialogs[0], /^Could not start recording: access to the microphone is blocked\. Allow it in /);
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

test("a failing MediaRecorder.start() leaves no timer or cancel handle", async () => {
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
    assert.equal(devices.timers.length, 0);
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

test("a recording that can't be decoded is reported and can be repeated", async () => {
    let decodeError;
    const devices = fakeRecordingDevices();
    const { context, element } = loadApp({
        ...devices.globals,
        OfflineAudioContext: class {
            async decodeAudioData() {
                throw decodeError;
            }
        },
        Blob,
    });
    const dialogs = recordDialogs(context);
    for (const [error, reason] of [
        [new Error("Unable to decode audio data"), "Unable to decode audio data"],
        [null, "unknown error"], // Older Safari.
    ]) {
        decodeError = error;
        context.openModal();
        element("newVoiceName").value = "Kai";
        const click = context.handleRecordClick();
        devices.prompts.at(-1).grant();
        await click;
        devices.recorders.at(-1).stop();
        await flush();
        assert.deepEqual(dialogs.splice(0), [`Could not process the recording: ${reason}`]);
        assert.equal(element("recordButton").disabled, false);
        assert.equal(element("newVoiceName").value, "Kai");
    }
});
