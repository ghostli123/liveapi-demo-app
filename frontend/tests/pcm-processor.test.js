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

test("warnPcmQuietly passes no-op onFulfilled so resolved revoked Proxies and one-shot .then objects do not re-read .then or leak rejections", async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    const loadProcessorWithWarn = (warnFn) => {
        let cls = null;
        const ctx = loadScript("pcm-processor.js", ["Promise", "Proxy"], {
            Float32Array,
            AudioWorkletProcessor: class {
                constructor() {
                    this.port = {};
                }
            },
            registerProcessor: (_name, c) => {
                cls = c;
            },
            console: { warn: warnFn },
        });
        return { processor: new cls(), ctx };
    };

    const flush = async () => {
        await new Promise((r) => setImmediate(r));
        await new Promise((r) => setTimeout(r, 20));
    };

    try {
        // 1. Host-realm and VM-realm native Promises resolved to post-resolution revoked Proxies.
        for (const realm of ["host", "vm"]) {
            let warnCalls = 0;
            let nextResult = null;
            const { processor, ctx } = loadProcessorWithWarn(() => {
                warnCalls++;
                return nextResult;
            });
            const P = realm === "vm" ? ctx.Promise : Promise;
            const Prx = realm === "vm" ? ctx.Proxy : Proxy;
            const { proxy, revoke } = Prx.revocable({}, {});
            nextResult = P.resolve(proxy);
            revoke();

            processor.port.onmessage({ data: new Float32Array([1, 2]) });
            assert.doesNotThrow(() => processor.port.onmessage({ data: "bad-revoked" }));
            processor.port.onmessage({ data: new Float32Array([3, 4]) });
            await flush();

            assert.equal(warnCalls, 1, `${realm}: console.warn called once`);
            assert.deepEqual(unhandled, [], `${realm}: no unhandledRejection for resolved revoked Proxy`);
            assert.deepEqual(render(processor), [1, 2, 3, 4], `${realm}: surrounding PCM chunks still play`);
        }

        // 2. Host-realm and VM-realm native Promises resolved to one-shot / throwing .then objects.
        for (const realm of ["host", "vm"]) {
            let warnCalls = 0;
            let thenReads = 0;
            let nextResult = null;
            const { processor, ctx } = loadProcessorWithWarn(() => {
                warnCalls++;
                return nextResult;
            });
            const P = realm === "vm" ? ctx.Promise : Promise;
            const oneShot = {};
            Object.defineProperty(oneShot, "then", {
                configurable: true,
                get() {
                    thenReads++;
                    if (thenReads === 1) return undefined;
                    throw new Error(`${realm} second .then read`);
                },
            });
            nextResult = P.resolve(oneShot);
            assert.equal(thenReads, 1, `${realm}: Promise.resolve read .then once`);

            assert.doesNotThrow(() => processor.port.onmessage({ data: "bad-oneshot" }));
            await flush();

            assert.equal(warnCalls, 1, `${realm}: console.warn called once`);
            assert.equal(thenReads, 1, `${realm}: warnPcmQuietly must not re-read .then on fulfilled value`);
            assert.deepEqual(unhandled, [], `${realm}: no unhandledRejection for one-shot .then object`);
        }

        // 3. Rejected host-realm and VM-realm native Promises with null or throwing .then still stay suppressed.
        for (const realm of ["host", "vm"]) {
            for (const mode of ["null-then", "throwing-then"]) {
                let warnCalls = 0;
                let thenReads = 0;
                let nextResult = null;
                const { processor, ctx } = loadProcessorWithWarn(() => {
                    warnCalls++;
                    return nextResult;
                });
                const P = realm === "vm" ? ctx.Promise : Promise;
                const rejected = P.reject(new Error(`${realm} ${mode} reject`));
                if (mode === "null-then") {
                    Object.defineProperty(rejected, "then", { value: null, configurable: true });
                } else {
                    Object.defineProperty(rejected, "then", {
                        configurable: true,
                        get() {
                            thenReads++;
                            throw new Error("throwing .then getter");
                        },
                    });
                }
                nextResult = rejected;

                assert.doesNotThrow(() => processor.port.onmessage({ data: "bad-reject" }));
                await flush();

                assert.equal(warnCalls, 1, `${realm}/${mode}: console.warn called once`);
                assert.equal(thenReads, 0, `${realm}/${mode}: does not read own .then getter`);
                assert.deepEqual(unhandled, [], `${realm}/${mode}: rejected Promise stays suppressed`);
            }
        }

        // 4. Non-Promise object with throwing .then and hostile Symbol.species Promise subclass do not throw.
        {
            let warnCalls = 0;
            let nonPromiseThenReads = 0;
            let nextResult = null;
            const { processor } = loadProcessorWithWarn(() => {
                warnCalls++;
                return nextResult;
            });

            nextResult = {
                get then() {
                    nonPromiseThenReads++;
                    throw new Error("non-promise .then boom");
                },
            };
            assert.doesNotThrow(() => processor.port.onmessage({ data: "bad-nonpromise" }));

            class HostileSpeciesPromise extends Promise {
                static get [Symbol.species]() {
                    throw new Error("hostile species");
                }
            }
            const speciesPromise = HostileSpeciesPromise.resolve("ok");
            nextResult = speciesPromise;
            assert.doesNotThrow(() => processor.port.onmessage({ data: "bad-species" }));
            await flush();

            assert.equal(warnCalls, 2);
            assert.equal(nonPromiseThenReads, 0, "Promise.prototype.then fails brand check before reading .then");
            assert.deepEqual(unhandled, []);
        }
    } finally {
        process.removeListener("unhandledRejection", onUnhandled);
    }
});

test("port.onmessage reads e.data once and isolates null/throwing events, hostile Float32Array subclasses, and detached chunks", () => {
    const warnings = [];
    let cls = null;
    loadScript("pcm-processor.js", [], {
        Float32Array,
        AudioWorkletProcessor: class {
            constructor() {
                this.port = {};
            }
        },
        registerProcessor: (_name, c) => {
            cls = c;
        },
        console: {
            warn: (...args) => warnings.push(String(args[0])),
        },
    });
    const processor = new cls();

    // 1. Stateful e.data getter changing after first read is read only once (no TOCTOU).
    let validReads = 0;
    const valid = new Float32Array([0.25, -0.25]);
    processor.port.onmessage({
        get data() {
            validReads++;
            return validReads === 1 ? valid : { notAFloat32Array: true };
        },
    });
    assert.equal(validReads, 1, "valid Float32Array message reads e.data once");
    assert.equal(processor.queue.length, 1);
    assert.equal(processor.queue[0], valid);

    // 2. "clear" reads e.data once.
    let clearReads = 0;
    processor.port.onmessage({
        get data() {
            clearReads++;
            return clearReads === 1 ? "clear" : new Float32Array([9]);
        },
    });
    assert.equal(clearReads, 1, "clear message reads e.data once");
    assert.equal(processor.queue.length, 0);

    // 3. Invalid message reads e.data once and warns quietly.
    let invalidReads = 0;
    processor.port.onmessage({
        get data() {
            invalidReads++;
            return invalidReads === 1 ? "noise" : new Float32Array([9]);
        },
    });
    assert.equal(invalidReads, 1, "invalid message reads e.data once");
    assert.equal(processor.queue.length, 0);

    // 4. Null/undefined event, throwing e.data getter, throwing Proxy prototype, throwing length getter, and detached Float32Array.
    assert.doesNotThrow(() => processor.port.onmessage(null));
    assert.doesNotThrow(() => processor.port.onmessage(undefined));
    assert.doesNotThrow(() =>
        processor.port.onmessage({
            get data() {
                throw new Error("event.data boom");
            },
        })
    );
    const throwingProtoProxy = new Proxy(
        {},
        {
            getPrototypeOf() {
                throw new Error("proto boom");
            },
        }
    );
    assert.doesNotThrow(() => processor.port.onmessage({ data: throwingProtoProxy }));

    class ThrowingLengthFloat32 extends Float32Array {
        get length() {
            throw new Error("length boom");
        }
    }
    assert.doesNotThrow(() => processor.port.onmessage({ data: new ThrowingLengthFloat32(4) }));

    const detached = new Float32Array([1, 2, 3, 4]);
    detached.buffer.transfer();
    assert.doesNotThrow(() => processor.port.onmessage({ data: detached }));
    assert.equal(processor.queue.length, 0, "all invalid/detached inputs rejected");
    assert.ok(warnings.length >= 6, "invalid inputs logged warnings");

    // Subsequent valid audio still plays normally.
    processor.port.onmessage({ data: new Float32Array([0.5, -0.5]) });
    assert.deepEqual(render(processor, 2), [0.5, -0.5]);
});

test("process() safely skips shrunk ResizableArrayBuffer and detached queued Float32Arrays without negative written or throws", () => {
    const processor = new registered.cls();

    // 1. ResizableArrayBuffer shrunk below this.offset after partial playback (offset === 2 -> length === 0).
    {
        const resizable = new ArrayBuffer(16, { maxByteLength: 32 });
        const chunk1 = new Float32Array(resizable);
        chunk1.set([1, 2, 3, 4]);
        const chunk2 = new Float32Array([5, 6, 7, 8]);
        processor.port.onmessage({ data: chunk1 });
        processor.port.onmessage({ data: chunk2 });
        assert.deepEqual(render(processor, 2), [1, 2]);
        assert.equal(processor.offset, 2);

        resizable.resize(0);
        assert.equal(chunk1.length, 0);
        assert.deepEqual(render(processor, 4), [5, 6, 7, 8]);
        assert.equal(processor.queue.length, 0);
        assert.equal(processor.offset, 0);
    }

    // 2. ResizableArrayBuffer shrunk partially (length 4 -> 3 while offset === 2) plays remaining valid sample then next chunk.
    {
        const resizable = new ArrayBuffer(16, { maxByteLength: 32 });
        const chunk1 = new Float32Array(resizable);
        chunk1.set([10, 20, 30, 40]);
        const chunk2 = new Float32Array([50, 60]);
        processor.port.onmessage({ data: chunk1 });
        processor.port.onmessage({ data: chunk2 });
        assert.deepEqual(render(processor, 2), [10, 20]);

        resizable.resize(12); // 3 float32 samples remain
        assert.equal(chunk1.length, 3);
        assert.deepEqual(render(processor, 4), [30, 50, 60, 0]);
        assert.equal(processor.queue.length, 0);
    }

    // 3. Fixed-length view on a ResizableArrayBuffer shrunk out-of-bounds is skipped cleanly.
    {
        const resizable = new ArrayBuffer(16, { maxByteLength: 32 });
        const fixedChunk = new Float32Array(resizable, 0, 4);
        fixedChunk.set([1, 2, 3, 4]);
        processor.port.onmessage({ data: fixedChunk });
        processor.port.onmessage({ data: new Float32Array([9, 10]) });
        resizable.resize(8); // makes fixedChunk out-of-bounds (length 0)
        assert.equal(fixedChunk.length, 0);
        assert.deepEqual(render(processor, 4), [9, 10, 0, 0]);
    }

    // 4. Queued Float32Array whose buffer is detached both before first read (offset 0) and mid-chunk (offset 2).
    {
        const detAtZero = new Float32Array([1, 2, 3, 4]);
        const detMid = new Float32Array([11, 12, 13, 14]);
        const tail = new Float32Array([21, 22]);
        processor.port.onmessage({ data: detAtZero });
        processor.port.onmessage({ data: detMid });
        processor.port.onmessage({ data: tail });

        detAtZero.buffer.transfer();
        assert.deepEqual(render(processor, 2), [11, 12], "skips detached chunk at offset 0 without calling subarray");
        assert.equal(processor.offset, 2);

        detMid.buffer.transfer();
        assert.deepEqual(render(processor, 4), [21, 22, 0, 0], "skips detached chunk mid-playback and plays tail");
        assert.equal(processor.queue.length, 0);
    }

    // 5. Externally corrupted negative or NaN offset recovers cleanly.
    for (const badOffset of [-3, Number.NaN]) {
        processor.port.onmessage({ data: new Float32Array([3, 4]) });
        processor.offset = badOffset;
        assert.deepEqual(render(processor, 2), [3, 4]);
        assert.equal(processor.queue.length, 0);
        assert.equal(processor.offset, 0);
    }
});

test("warnPcmQuietly() suppresses rejected Symbol.species Promises across realms without re-entering self-species", async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    const settle = () => new Promise((r) => setTimeout(r, 10));

    try {
        for (const realm of ["vm", "host"]) {
            let nextResult = null;
            let warnCalls = 0;
            let cls = null;
            const ctx = loadScript("pcm-processor.js", ["Promise", "Error"], {
                Float32Array,
                AudioWorkletProcessor: class {
                    constructor() {
                        this.port = {};
                    }
                },
                registerProcessor: (_name, c) => {
                    cls = c;
                },
                console: {
                    warn: () => {
                        warnCalls++;
                        return nextResult;
                    },
                },
            });
            const PromiseCtor = realm === "vm" ? ctx.Promise : Promise;
            const ErrorCtor = realm === "vm" ? ctx.Error : Error;
            const processor = new cls();

            // 1a. Species returns a rejected native Promise -> suppressed, 0 unhandledRejection.
            let speciesCalls = 0;
            const pSpecies = PromiseCtor.reject(new ErrorCtor(`orig-pcm-species-${realm}`));
            pSpecies.constructor = {
                [Symbol.species]: class {
                    constructor(exec) {
                        speciesCalls++;
                        exec(
                            () => {},
                            () => {}
                        );
                        return PromiseCtor.reject(new ErrorCtor(`species-pcm-leak-${realm}`));
                    }
                },
            };
            nextResult = pSpecies;
            assert.doesNotThrow(() => processor.port.onmessage({ data: "bad-species-reject" }));
            assert.equal(speciesCalls, 1, `${realm}: species constructor ran once`);

            // 1b. Species returns result itself (chained === result): guarded, does not re-enter species.
            let selfSpeciesCalls = 0;
            const pSelf = PromiseCtor.reject(new ErrorCtor(`orig-pcm-self-${realm}`));
            pSelf.constructor = {
                [Symbol.species]: class {
                    constructor(exec) {
                        selfSpeciesCalls++;
                        exec(
                            () => {},
                            () => {}
                        );
                        return pSelf;
                    }
                },
            };
            nextResult = pSelf;
            assert.doesNotThrow(() => processor.port.onmessage({ data: "bad-self-species" }));
            assert.equal(selfSpeciesCalls, 1, `${realm}: self-species did not re-enter`);

            // 1c. Species returns non-Promise (object or function) or Promise with throwing constructor.
            for (const nonPromise of [{ notAPromise: true }, () => {}]) {
                const pNonPromise = PromiseCtor.reject(new ErrorCtor(`orig-pcm-nonpromise-${realm}`));
                pNonPromise.constructor = {
                    [Symbol.species]: class {
                        constructor(exec) {
                            exec(
                                () => {},
                                () => {}
                            );
                            return nonPromise;
                        }
                    },
                };
                nextResult = pNonPromise;
                assert.doesNotThrow(
                    () => processor.port.onmessage({ data: "bad-nonpromise-species" }),
                    `${realm}: non-Promise (${typeof nonPromise}) species return does not throw`
                );
            }

            const pThrowingChainedCtor = PromiseCtor.reject(new ErrorCtor(`orig-pcm-throwing-chained-${realm}`));
            pThrowingChainedCtor.constructor = {
                [Symbol.species]: class {
                    constructor(exec) {
                        exec(
                            () => {},
                            () => {}
                        );
                        const chained = PromiseCtor.resolve("ok");
                        Object.defineProperty(chained, "constructor", {
                            get() {
                                throw new ErrorCtor("chained constructor boom");
                            },
                        });
                        return chained;
                    }
                },
            };
            nextResult = pThrowingChainedCtor;
            assert.doesNotThrow(
                () => processor.port.onmessage({ data: "bad-throwing-chained" }),
                `${realm}: throwing chained constructor does not throw`
            );

            assert.equal(warnCalls, 5, `${realm}: console.warn ran for all 5 invalid messages`);

            // Processor still plays valid PCM chunks afterward.
            processor.port.onmessage({ data: new Float32Array([0.5, -0.5]) });
            assert.deepEqual(render(processor, 2), [0.5, -0.5]);
        }

        await settle();
        await settle();
        assert.deepEqual(unhandled, [], "no unhandled rejections leaked");
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
});

test("warnPcmQuietly() retries once on one-shot throwing .constructor getters for both result and chained species Promises", async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason && reason.message ? reason.message : String(reason));
    process.on("unhandledRejection", onUnhandled);
    const settle = () => new Promise((r) => setTimeout(r, 15));

    try {
        for (const realm of ["host", "vm"]) {
            let nextResult = null;
            let warnCalls = 0;
            let cls = null;
            const ctx = loadScript("pcm-processor.js", ["warnPcmQuietly", "Promise", "Error"], {
                Float32Array,
                AudioWorkletProcessor: class {
                    constructor() {
                        this.port = {};
                    }
                },
                registerProcessor: (_name, c) => {
                    cls = c;
                },
                console: {
                    warn: () => {
                        warnCalls++;
                        return nextResult;
                    },
                },
            });
            const PromiseCtor = realm === "vm" ? ctx.Promise : Promise;
            const ErrorCtor = realm === "vm" ? ctx.Error : Error;
            const processor = new cls();

            // 1. Direct and onmessage rejected native Promise with one-shot throwing .constructor (failCount = 1).
            for (const via of ["direct", "onmessage"]) {
                let reads = 0;
                const p = PromiseCtor.reject(new ErrorCtor(`pcm-oneshot-${via}-${realm}`));
                Object.defineProperty(p, "then", { configurable: true, value: null });
                Object.defineProperty(p, "constructor", {
                    configurable: true,
                    get() {
                        reads++;
                        if (reads === 1) throw new ErrorCtor("pcm-ctor-boom-1");
                        return PromiseCtor;
                    },
                });
                nextResult = p;
                if (via === "direct") {
                    assert.doesNotThrow(() => ctx.warnPcmQuietly("direct-bad"));
                } else {
                    assert.doesNotThrow(() => processor.port.onmessage({ data: "bad-oneshot" }));
                }
                assert.equal(reads, 2, `${realm}/${via}: retried once on one-shot throwing .constructor`);
            }

            // 2. One-shot throwing .constructor on result returning rejecting Symbol.species whose chained Promise also has one-shot throwing .constructor.
            {
                let outerReads = 0;
                let chainedReads = 0;
                let speciesCalls = 0;
                const pCombined = PromiseCtor.reject(new ErrorCtor(`pcm-combined-outer-${realm}`));
                Object.defineProperty(pCombined, "constructor", {
                    configurable: true,
                    get() {
                        outerReads++;
                        if (outerReads === 1) throw new ErrorCtor("pcm-outer-boom-1");
                        return {
                            [Symbol.species]: class {
                                constructor(exec) {
                                    speciesCalls++;
                                    exec(
                                        () => {},
                                        () => {}
                                    );
                                    const chained = PromiseCtor.reject(new ErrorCtor(`pcm-combined-chained-${realm}`));
                                    Object.defineProperty(chained, "constructor", {
                                        configurable: true,
                                        get() {
                                            chainedReads++;
                                            if (chainedReads === 1) throw new ErrorCtor("pcm-chained-boom-1");
                                            return PromiseCtor;
                                        },
                                    });
                                    return chained;
                                }
                            },
                        };
                    },
                });
                nextResult = pCombined;
                assert.doesNotThrow(() => processor.port.onmessage({ data: "bad-combined" }));
                assert.equal(outerReads, 2, `${realm}/combined: outer retried once`);
                assert.equal(speciesCalls, 1, `${realm}/combined: species called once`);
                assert.equal(chainedReads, 2, `${realm}/combined: chained retried once`);
            }

            // 3. Normal outer .constructor with custom Symbol.species returning rejected chained Promise with one-shot throwing .constructor.
            {
                let chainedReads = 0;
                const pChainedOnly = PromiseCtor.reject(new ErrorCtor(`pcm-chained-only-outer-${realm}`));
                pChainedOnly.constructor = {
                    [Symbol.species]: class {
                        constructor(exec) {
                            exec(
                                () => {},
                                () => {}
                            );
                            const chained = PromiseCtor.reject(new ErrorCtor(`pcm-chained-only-inner-${realm}`));
                            Object.defineProperty(chained, "constructor", {
                                configurable: true,
                                get() {
                                    chainedReads++;
                                    if (chainedReads === 1) throw new ErrorCtor("pcm-chained-only-boom-1");
                                    return PromiseCtor;
                                },
                            });
                            return chained;
                        }
                    },
                };
                nextResult = pChainedOnly;
                assert.doesNotThrow(() => ctx.warnPcmQuietly("chained-only"));
                assert.equal(chainedReads, 2, `${realm}/chained-only: retried once on chained .constructor`);
            }

            // 4. One-shot throwing .constructor returning self-species (chained === result) on read #2 does not re-enter species.
            {
                let outerReads = 0;
                let selfSpeciesCalls = 0;
                const pSelf = PromiseCtor.reject(new ErrorCtor(`pcm-self-oneshot-${realm}`));
                Object.defineProperty(pSelf, "constructor", {
                    configurable: true,
                    get() {
                        outerReads++;
                        if (outerReads === 1) throw new ErrorCtor("pcm-self-boom-1");
                        return {
                            [Symbol.species]: class {
                                constructor(exec) {
                                    selfSpeciesCalls++;
                                    exec(
                                        () => {},
                                        () => {}
                                    );
                                    return pSelf;
                                }
                            },
                        };
                    },
                });
                nextResult = pSelf;
                assert.doesNotThrow(() => ctx.warnPcmQuietly("self-oneshot"));
                assert.equal(outerReads, 2, `${realm}/self-oneshot: read constructor twice`);
                assert.equal(selfSpeciesCalls, 1, `${realm}/self-oneshot: species not re-entered`);
            }

            // 5. Two-shot throwing .constructor (fulfilled), plain object (0 reads), and revoked Proxy do not throw.
            {
                let twoShotReads = 0;
                const pTwoShot = PromiseCtor.resolve("ok");
                Object.defineProperty(pTwoShot, "constructor", {
                    configurable: true,
                    get() {
                        twoShotReads++;
                        throw new ErrorCtor(`pcm-twoshot-${twoShotReads}`);
                    },
                });
                nextResult = pTwoShot;
                assert.doesNotThrow(() => ctx.warnPcmQuietly("two-shot"));
                assert.equal(twoShotReads, 2, `${realm}/two-shot: capped at 2 attempts`);

                let plainReads = 0;
                const plain = {};
                Object.defineProperty(plain, "constructor", {
                    configurable: true,
                    get() {
                        plainReads++;
                        return PromiseCtor;
                    },
                });
                nextResult = plain;
                assert.doesNotThrow(() => ctx.warnPcmQuietly("plain"));
                assert.equal(plainReads, 0, `${realm}/plain: never reads .constructor`);

                const revoked = Proxy.revocable({}, {});
                revoked.revoke();
                nextResult = revoked.proxy;
                assert.doesNotThrow(() => ctx.warnPcmQuietly("revoked"));
            }

            assert.equal(warnCalls, 8, `${realm}: console.warn ran for all 8 cases`);

            // Processor still plays valid PCM chunks afterward.
            processor.port.onmessage({ data: new Float32Array([0.25, -0.25]) });
            assert.deepEqual(render(processor, 2), [0.25, -0.25]);
        }

        await settle();
        await settle();
        assert.deepEqual(unhandled, [], "no unhandled rejections leaked");
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
});

test("process() validates finite integer this.offset once per chunk without coercion throws, valueOf calls, fractional drift, or post-write re-reads", () => {
    // 1. Non-number values (Symbol, BigInt, valueOf/toPrimitive objects, strings, booleans, null, undefined, arrays)
    //    do not throw or invoke coercion hooks and safely start from offset 0.
    let valueOfCalls = 0;
    let toPrimitiveCalls = 0;
    const hostileOffsets = [
        ["Symbol", Symbol("bad")],
        ["BigInt", 1n],
        [
            "valueOf",
            {
                valueOf() {
                    valueOfCalls++;
                    return 1;
                },
            },
        ],
        [
            "Symbol.toPrimitive",
            {
                [Symbol.toPrimitive]() {
                    toPrimitiveCalls++;
                    return 1;
                },
            },
        ],
        ["numeric string", "1"],
        ["float string", "2.5"],
        ["boolean true", true],
        ["null", null],
        ["undefined", undefined],
        ["array", [1]],
    ];
    for (const [label, badOffset] of hostileOffsets) {
        const processor = new registered.cls();
        processor.port.onmessage({ data: new Float32Array([1, 2, 3, 4]) });
        processor.offset = badOffset;
        assert.deepEqual(render(processor, 4), [1, 2, 3, 4], `${label}: plays chunk from 0 without throwing`);
        assert.equal(processor.queue.length, 0, `${label}: consumed chunk`);
        assert.equal(processor.offset, 0, `${label}: reset offset to 0`);
    }
    assert.equal(valueOfCalls, 0, "never invokes valueOf() on this.offset");
    assert.equal(toPrimitiveCalls, 0, "never invokes Symbol.toPrimitive on this.offset");

    // 2. Non-finite and non-positive numeric offsets (+Infinity, -Infinity, -0, -0.5, -3, NaN) recover to 0.
    for (const [label, badNum] of [
        ["+Infinity", Number.POSITIVE_INFINITY],
        ["-Infinity", Number.NEGATIVE_INFINITY],
        ["-0", -0],
        ["-0.5", -0.5],
        ["-3", -3],
        ["NaN", Number.NaN],
    ]) {
        const processor = new registered.cls();
        processor.port.onmessage({ data: new Float32Array([10, 20]) });
        processor.offset = badNum;
        assert.deepEqual(render(processor, 2), [10, 20], `${label}: recovers to 0 and plays audio`);
        assert.equal(processor.queue.length, 0, `${label}: consumed chunk`);
        assert.equal(processor.offset, 0, `${label}: reset offset to 0`);
    }

    // 3. Positive fractional offsets floor to an exact integer so subarray() and count agree (no dropped samples or silence gaps).
    {
        const processor = new registered.cls();
        processor.port.onmessage({ data: new Float32Array([1, 2, 3, 4]) });
        processor.port.onmessage({ data: new Float32Array([5, 6, 7, 8]) });
        processor.offset = 1.5;
        assert.deepEqual(render(processor, 4), [2, 3, 4, 5], "1.5 floors to 1 across chunk boundary");
        assert.equal(processor.queue.length, 1);
        assert.equal(processor.offset, 1, "stored integer offset in second chunk");
        assert.deepEqual(render(processor, 4), [6, 7, 8, 0]);
        assert.equal(processor.queue.length, 0);
        assert.equal(processor.offset, 0);
    }
    {
        const processor = new registered.cls();
        processor.port.onmessage({ data: new Float32Array([1, 2, 3, 4]) });
        processor.offset = 0.5;
        assert.deepEqual(render(processor, 4), [1, 2, 3, 4], "0.5 floors to 0");
        assert.equal(processor.queue.length, 0);
        assert.equal(processor.offset, 0);
    }
    {
        const processor = new registered.cls();
        processor.port.onmessage({ data: new Float32Array([1, 2, 3, 4]) });
        processor.port.onmessage({ data: new Float32Array([5, 6]) });
        processor.offset = 3.9;
        assert.deepEqual(render(processor, 4), [4, 5, 6, 0], "3.9 floors to 3 and advances to next chunk");
        assert.equal(processor.queue.length, 0);
        assert.equal(processor.offset, 0);
    }
    {
        const processor = new registered.cls();
        processor.port.onmessage({ data: new Float32Array([1, 2, 3, 4]) });
        processor.offset = 1.5;
        assert.deepEqual(render(processor, 2), [2, 3], "partial quantum with fractional offset");
        assert.equal(processor.offset, 3, "stores integer nextOffset");
        assert.deepEqual(render(processor, 2), [4, 0]);
        assert.equal(processor.queue.length, 0);
        assert.equal(processor.offset, 0);
    }
    for (const [label, pastEnd] of [
        ["4.5", 4.5],
        ["1e30", 1e30],
        ["Number.MAX_VALUE", Number.MAX_VALUE],
    ]) {
        const processor = new registered.cls();
        processor.port.onmessage({ data: new Float32Array([1, 2, 3, 4]) });
        processor.port.onmessage({ data: new Float32Array([7, 8]) });
        processor.offset = pastEnd;
        assert.deepEqual(render(processor, 2), [7, 8], `${label}: skips past-end chunk cleanly`);
        assert.equal(processor.queue.length, 0);
        assert.equal(processor.offset, 0);
    }

    // 4. Reads this.offset once per chunk iteration and writes once using local nextOffset (no post-write re-read).
    {
        const processor = new registered.cls();
        let stored = 0;
        let reads = 0;
        const writes = [];
        Object.defineProperty(processor, "offset", {
            configurable: true,
            get() {
                reads++;
                return stored;
            },
            set(v) {
                writes.push(v);
                stored = v;
            },
        });
        processor.port.onmessage({ data: new Float32Array([1, 2, 3, 4]) });
        assert.deepEqual(render(processor, 2), [1, 2]);
        assert.equal(reads, 1, "partial chunk reads this.offset once");
        assert.deepEqual(writes, [2], "partial chunk writes nextOffset once");

        reads = 0;
        writes.length = 0;
        assert.deepEqual(render(processor, 2), [3, 4]);
        assert.equal(reads, 1, "completing chunk reads this.offset once (no post-write re-read)");
        assert.deepEqual(writes, [0], "completing chunk writes 0 once (no intermediate write)");
        assert.equal(processor.queue.length, 0);
    }

    // 5. Custom getter returning Symbol on read #2 or silent non-storing setter still shifts completed chunk without throwing.
    {
        const processor = new registered.cls();
        let reads = 0;
        Object.defineProperty(processor, "offset", {
            configurable: true,
            get() {
                reads++;
                return reads === 1 ? 0 : Symbol("second-read");
            },
            set() {
                // Silent non-storing setter
            },
        });
        processor.port.onmessage({ data: new Float32Array([9, 10]) });
        assert.deepEqual(render(processor, 2), [9, 10]);
        assert.equal(reads, 1, "did not perform a second read of this.offset after write");
        assert.equal(processor.queue.length, 0, "shifted completed chunk even with silent setter");
    }

    // 6. Normal valid integer offset control.
    {
        const processor = new registered.cls();
        processor.port.onmessage({ data: new Float32Array([1, 2, 3, 4]) });
        processor.offset = 2;
        assert.deepEqual(render(processor, 2), [3, 4]);
        assert.equal(processor.queue.length, 0);
        assert.equal(processor.offset, 0);
    }
});

test("PCMProcessor bounds queued samples by dropping oldest chunks while preserving bursts within cap", () => {
    const loadWithGlobals = (extraGlobals = {}) => {
        let cls = null;
        const ctx = loadScript("pcm-processor.js", ["globalThis"], {
            Float32Array,
            AudioWorkletProcessor: class {
                constructor() {
                    this.port = {};
                }
            },
            registerProcessor: (_name, c) => {
                cls = c;
            },
            ...extraGlobals,
        });
        return { cls, ctx };
    };

    // 1. Default cap is 120s at 24 kHz fallback (2,880,000 samples) and scales/clamps with global sampleRate.
    {
        const processor = new registered.cls();
        assert.equal(processor.maxQueueSamples, 24000 * 120);

        const { cls: cls48 } = loadWithGlobals({ sampleRate: 48000 });
        assert.equal(new cls48().maxQueueSamples, 48000 * 120);

        const { cls: clsLow } = loadWithGlobals({ sampleRate: 1000 });
        assert.equal(new clsLow().maxQueueSamples, 8000 * 120);

        const { cls: clsHigh } = loadWithGlobals({ sampleRate: 1_000_000 });
        assert.equal(new clsHigh().maxQueueSamples, 192000 * 120);

        // Reads global sampleRate at most once and survives throwing getters.
        let rateReads = 0;
        const { cls: clsGetter, ctx: ctxGetter } = loadWithGlobals();
        Object.defineProperty(ctxGetter.globalThis, "sampleRate", {
            configurable: true,
            get() {
                rateReads++;
                return 32000;
            },
        });
        assert.equal(new clsGetter().maxQueueSamples, 32000 * 120);
        assert.equal(rateReads, 1, "reads global sampleRate once");

        const { cls: clsThrow, ctx: ctxThrow } = loadWithGlobals();
        Object.defineProperty(ctxThrow.globalThis, "sampleRate", {
            configurable: true,
            get() {
                throw new Error("sampleRate boom");
            },
        });
        assert.equal(new clsThrow().maxQueueSamples, 24000 * 120);
    }

    // 2. Drops oldest queued chunks when total queued samples exceed maxQueueSamples and resets offset.
    {
        const processor = new registered.cls({ processorOptions: { maxQueueSamples: 8 } });
        assert.equal(processor.maxQueueSamples, 8);
        processor.port.onmessage({ data: new Float32Array([1, 2, 3, 4]) });
        processor.port.onmessage({ data: new Float32Array([5, 6, 7, 8]) });
        // Partially consume chunk 1 (2 samples remain in chunk 1, 4 in chunk 2 -> 6 remaining).
        assert.deepEqual(render(processor, 2), [1, 2]);
        assert.equal(processor.offset, 2);

        // Adding 4 more samples -> 10 remaining > 8, so chunk 1 is dropped cleanly and offset resets to 0.
        processor.port.onmessage({ data: new Float32Array([9, 10, 11, 12]) });
        assert.equal(processor.queue.length, 2);
        assert.equal(processor.offset, 0);
        assert.deepEqual(render(processor, 8), [5, 6, 7, 8, 9, 10, 11, 12]);
        assert.equal(processor.queue.length, 0);
    }

    // 3. Single chunk exceeding maxQueueSamples drops prior audio and keeps only the newest tail.
    {
        const processor = new registered.cls({ processorOptions: { maxQueueSamples: 4 } });
        processor.port.onmessage({ data: new Float32Array([1, 2]) });
        processor.port.onmessage({ data: new Float32Array([10, 20, 30, 40, 50, 60]) });
        assert.equal(processor.queue.length, 1);
        assert.equal(processor.offset, 0);
        assert.deepEqual(render(processor, 4), [30, 40, 50, 60]);
        assert.equal(processor.queue.length, 0);
    }

    // 4. Draining via process() and "clear" resets tracked sample count so subsequent full-cap bursts are preserved.
    {
        const processor = new registered.cls({ processorOptions: { maxQueueSamples: 6 } });
        processor.port.onmessage({ data: new Float32Array([1, 2, 3]) });
        processor.port.onmessage({ data: new Float32Array([4, 5, 6]) });
        assert.deepEqual(render(processor, 6), [1, 2, 3, 4, 5, 6]);

        processor.port.onmessage({ data: new Float32Array([7, 8, 9]) });
        processor.port.onmessage({ data: new Float32Array([10, 11, 12]) });
        assert.equal(processor.queue.length, 2);
        assert.deepEqual(render(processor, 6), [7, 8, 9, 10, 11, 12]);

        processor.port.onmessage({ data: new Float32Array([13, 14, 15, 16]) });
        processor.port.onmessage({ data: "clear" });
        processor.port.onmessage({ data: new Float32Array([21, 22, 23]) });
        processor.port.onmessage({ data: new Float32Array([24, 25, 26]) });
        assert.equal(processor.queue.length, 2);
        assert.deepEqual(render(processor, 6), [21, 22, 23, 24, 25, 26]);
    }

    // 5. Shrunk ResizableArrayBuffer / detached head does not trigger false drops when actual remaining samples fit.
    {
        const processor = new registered.cls({ processorOptions: { maxQueueSamples: 8 } });
        const resizable = new ArrayBuffer(24, { maxByteLength: 32 }); // 6 float32 samples
        const chunk1 = new Float32Array(resizable);
        chunk1.set([1, 2, 3, 4, 5, 6]);
        processor.port.onmessage({ data: chunk1 });
        resizable.resize(8); // Shrink to 2 samples ([1, 2]).
        processor.port.onmessage({ data: new Float32Array([7, 8, 9, 10, 11, 12]) }); // 2 + 6 === 8 <= 8!
        assert.equal(processor.queue.length, 2, "recounts actual remaining samples and keeps both chunks");
        assert.deepEqual(render(processor, 8), [1, 2, 7, 8, 9, 10, 11, 12]);
    }

    // 6. Faster-than-realtime burst (e.g. 5 seconds at 24 kHz = 120,000 samples) is preserved intact under default cap.
    {
        const processor = new registered.cls();
        const CHUNKS = 250; // 250 * 480 = 120,000 samples = 5.0 seconds
        for (let i = 1; i <= CHUNKS; i++) {
            const c = new Float32Array(480);
            c.fill(i);
            processor.port.onmessage({ data: c });
        }
        assert.equal(processor.queue.length, CHUNKS, "preserves 5 s faster-than-realtime burst");
        assert.deepEqual(render(processor, 4), [1, 1, 1, 1]);
    }

    // 7. Invalid/hostile options fall back to default cap, and throwing .slice() on oversized subclass is isolated.
    {
        for (const badOpts of [
            null,
            undefined,
            { processorOptions: null },
            { processorOptions: { maxQueueSamples: 0 } },
            { processorOptions: { maxQueueSamples: -10 } },
            { processorOptions: { maxQueueSamples: Number.NaN } },
            { processorOptions: { maxQueueSamples: Number.POSITIVE_INFINITY } },
            { processorOptions: { maxQueueSamples: "8" } },
            {
                get processorOptions() {
                    throw new Error("options boom");
                },
            },
        ]) {
            assert.equal(new registered.cls(badOpts).maxQueueSamples, 24000 * 120);
        }

        class ThrowingSliceFloat32 extends Float32Array {
            slice() {
                throw new Error("slice boom");
            }
        }
        const processor = new registered.cls({ processorOptions: { maxQueueSamples: 4 } });
        processor.port.onmessage({ data: new Float32Array([1, 2]) });
        assert.doesNotThrow(() => processor.port.onmessage({ data: new ThrowingSliceFloat32(8) }));
        assert.deepEqual(render(processor, 2), [1, 2], "existing queued audio stays intact after slice throw");
    }
});
