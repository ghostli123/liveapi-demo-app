const test = require("node:test");
const assert = require("node:assert/strict");
const { loadScript } = require("./load-script");

let registered = null;
loadScript("pcm-processor.js", [], {
    // The processor checks `instanceof Float32Array`; use this realm's
    // class so the arrays the tests post pass it, as cloned ones do.
    Float32Array,
    AudioWorkletProcessor: class {
        constructor() {
            this.port = {};
        }
    },
    registerProcessor: (name, cls) => {
        registered = { name, cls };
    },
});

function render(processor, frames = 4) {
    const out = new Float32Array(frames);
    processor.process([], [[out]], {});
    return Array.from(out);
}

test("plays queued chunks in order across render quanta", () => {
    assert.equal(registered.name, "pcm-processor");
    const processor = new registered.cls();
    processor.port.onmessage({ data: new Float32Array([1, 2, 3]) });
    processor.port.onmessage({ data: new Float32Array([4, 5, 6]) });
    assert.deepEqual(render(processor), [1, 2, 3, 4]);
    // Plays what's left, then silence.
    assert.deepEqual(render(processor), [5, 6, 0, 0]);
});

test("clear drops audio that hasn't played", () => {
    const processor = new registered.cls();
    processor.port.onmessage({ data: new Float32Array([1, 2, 3, 4, 5, 6]) });
    assert.deepEqual(render(processor), [1, 2, 3, 4]);
    processor.port.onmessage({ data: "clear" });
    assert.deepEqual(render(processor), [0, 0, 0, 0]);
    processor.port.onmessage({ data: new Float32Array([7]) });
    assert.deepEqual(render(processor), [7, 0, 0, 0]);
});

test("ignores messages that aren't non-empty Float32Arrays", () => {
    const processor = new registered.cls();
    processor.port.onmessage({ data: new Float32Array([1, 2]) });
    for (const data of [{ length: 3 }, "noise", null, undefined, 42, new Int16Array([5, 6]), new Float32Array(0)]) {
        processor.port.onmessage({ data });
    }
    processor.port.onmessage({ data: new Float32Array([3, 4, 5]) });
    // Neither wedged (silence forever) nor threw: the PCM around them plays.
    assert.deepEqual(render(processor), [1, 2, 3, 4]);
    assert.deepEqual(render(processor), [5, 0, 0, 0]);
    assert.equal(processor.queue.length, 0);
});

test("process() ignores missing or empty output channels without dropping queued audio", () => {
    const processor = new registered.cls();
    processor.port.onmessage({ data: new Float32Array([1, 2, 3]) });
    for (const outputs of [undefined, null, [], [[]], [[undefined]], [[new Float32Array(0)]]]) {
        assert.equal(processor.process([], outputs, {}), true);
    }
    assert.deepEqual(render(processor), [1, 2, 3, 0]);
});

test("port.onmessage ignores invalid messages even when console.warn is missing, throwing, or async-rejecting", async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    const loadProcessor = (consoleOverride) => {
        let cls = null;
        const globals = {
            Float32Array,
            AudioWorkletProcessor: class {
                constructor() {
                    this.port = {};
                }
            },
            registerProcessor: (_name, c) => {
                cls = c;
            },
        };
        if (consoleOverride !== undefined) {
            globals.console = consoleOverride;
        }
        const ctx = loadScript("pcm-processor.js", ["globalThis"], globals);
        return { processor: new cls(), ctx };
    };

    try {
        // 1. Throwing console.warn does not break playback of surrounding chunks.
        {
            const warned = [];
            const { processor } = loadProcessor({
                warn(...args) {
                    warned.push(String(args[0]));
                    throw new Error("console.warn boom");
                },
            });
            processor.port.onmessage({ data: new Float32Array([1, 2]) });
            assert.doesNotThrow(() => processor.port.onmessage({ data: "bad" }));
            assert.doesNotThrow(() => processor.port.onmessage({ data: new Float32Array(0) }));
            processor.port.onmessage({ data: new Float32Array([3, 4]) });
            assert.equal(warned.length, 2);
            assert.match(warned[0], /pcm-processor: ignoring/);
            assert.deepEqual(render(processor), [1, 2, 3, 4]);
        }

        // 2. Null, primitive, or missing-warn console does not throw.
        for (const badConsole of [null, 42, {}]) {
            const { processor } = loadProcessor(badConsole);
            assert.doesNotThrow(() => processor.port.onmessage({ data: "bad" }));
            processor.port.onmessage({ data: new Float32Array([5, 6]) });
            assert.deepEqual(render(processor, 2), [5, 6]);
        }

        // 3. Throwing console getter on globalThis does not throw.
        {
            const { processor, ctx } = loadProcessor({});
            Object.defineProperty(ctx.globalThis, "console", {
                configurable: true,
                get() {
                    throw new Error("console getter boom");
                },
            });
            assert.doesNotThrow(() => processor.port.onmessage({ data: "bad" }));
            processor.port.onmessage({ data: new Float32Array([7, 8]) });
            assert.deepEqual(render(processor, 2), [7, 8]);
        }

        // 4. Async-rejecting console.warn does not leak unhandledRejection; single read of console & warn.
        {
            let consoleReads = 0;
            let warnReads = 0;
            const { processor, ctx } = loadProcessor({});
            const consoleObj = {};
            Object.defineProperty(consoleObj, "warn", {
                configurable: true,
                get() {
                    warnReads++;
                    return () => Promise.reject(new Error("async warn boom"));
                },
            });
            Object.defineProperty(ctx.globalThis, "console", {
                configurable: true,
                get() {
                    consoleReads++;
                    return consoleObj;
                },
            });
            assert.doesNotThrow(() => processor.port.onmessage({ data: "bad" }));
            assert.equal(consoleReads, 1, "reads console once");
            assert.equal(warnReads, 1, "reads console.warn once");
            await new Promise((r) => setImmediate(r));
            await new Promise((r) => setImmediate(r));
            assert.deepEqual(unhandled, [], "no unhandled rejections leaked");
        }
    } finally {
        process.removeListener("unhandledRejection", onUnhandled);
    }
});
