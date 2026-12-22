// @ts-check
/**
 * Calls `console.warn(...args)` on a best-effort basis without letting a
 * missing, non-object, or throwing `console` / method abort `port.onmessage`.
 * @param {...unknown} args
 */
function warnPcmQuietly(...args) {
    try {
        const consoleObj = console;
        if (!consoleObj || (typeof consoleObj !== "object" && typeof consoleObj !== "function")) {
            return;
        }
        const warn = consoleObj.warn;
        if (typeof warn === "function") {
            const result = /** @type {unknown} */ (warn.apply(consoleObj, args));
            if (result && (typeof result === "object" || typeof result === "function")) {
                for (let attempt = 0; attempt < 2; attempt += 1) {
                    let chained;
                    try {
                        chained = Promise.prototype.then.call(
                            result,
                            () => {},
                            () => {}
                        );
                    } catch {
                        // Retry once in case a one-shot throwing .constructor getter succeeds on read #2.
                        continue;
                    }
                    if (
                        chained &&
                        chained !== result &&
                        (typeof chained === "object" || typeof chained === "function")
                    ) {
                        for (let chainedAttempt = 0; chainedAttempt < 2; chainedAttempt += 1) {
                            try {
                                Promise.prototype.then.call(
                                    chained,
                                    () => {},
                                    () => {}
                                );
                                break;
                            } catch {
                                // Retry once in case a one-shot throwing .constructor getter on the chained species Promise succeeds on read #2.
                            }
                        }
                    }
                    break;
                }
            }
        }
    } catch {
        // Best effort; ignore missing or throwing console.warn.
    }
}

const DEFAULT_PCM_SAMPLE_RATE = 24000;
const MIN_PCM_SAMPLE_RATE = 8000;
const MAX_PCM_SAMPLE_RATE = 192000;
// Ceiling for queued PCM inside the worklet (~11.5 MB at 24 kHz): preserves
// faster-than-realtime model bursts while bounding memory if process() stalls.
const MAX_PCM_QUEUE_SECONDS = 120;

/** @type {WeakMap<PCMProcessor, { maxQueueSamples: number, queuedSamples: number }>} */
const pcmProcessorState = new WeakMap();

/**
 * Resolves the worklet queue ceiling in samples from optional processorOptions
 * or AudioWorkletGlobalScope.sampleRate (defaulting to 24 kHz).
 * @param {unknown} options
 * @returns {number}
 */
function resolveMaxQueueSamples(options) {
    try {
        if (options && typeof options === "object") {
            const processorOptions = /** @type {{ processorOptions?: unknown }} */ (options).processorOptions;
            if (processorOptions && typeof processorOptions === "object") {
                const requested = /** @type {{ maxQueueSamples?: unknown }} */ (processorOptions).maxQueueSamples;
                if (typeof requested === "number" && Number.isFinite(requested) && requested >= 1) {
                    return Math.floor(requested);
                }
            }
        }
    } catch {
        // Ignore hostile options getters and fall back to default cap.
    }
    let rate = DEFAULT_PCM_SAMPLE_RATE;
    try {
        const rawRate = sampleRate;
        if (typeof rawRate === "number" && Number.isFinite(rawRate) && rawRate > 0) {
            rate = Math.min(MAX_PCM_SAMPLE_RATE, Math.max(MIN_PCM_SAMPLE_RATE, rawRate));
        }
    } catch {
        // Ignore missing (ReferenceError) or throwing global sampleRate getters.
    }
    return Math.floor(rate * MAX_PCM_QUEUE_SECONDS);
}

/**
 * Reads a queued chunk's length defensively without throwing on hostile subclasses.
 * @param {Float32Array} chunk
 * @returns {number}
 */
function readChunkLengthQuietly(chunk) {
    try {
        const len = chunk ? chunk.length : 0;
        if (typeof len === "number" && Number.isFinite(len) && len > 0) {
            return Math.floor(len);
        }
    } catch {
        // Treat unreadable chunks as empty.
    }
    return 0;
}

/**
 * Recomputes remaining queued samples and drops oldest chunks from the front
 * until total queued samples fit within `state.maxQueueSamples`.
 * @param {PCMProcessor} processor
 * @param {{ maxQueueSamples: number, queuedSamples: number }} state
 */
function trimQueueToCap(processor, state) {
    const queue = processor.queue;
    if (!Array.isArray(queue) || queue.length === 0) {
        state.queuedSamples = 0;
        return;
    }
    let headOffset = 0;
    try {
        const rawOffset = /** @type {unknown} */ (processor.offset);
        if (typeof rawOffset === "number" && Number.isFinite(rawOffset) && rawOffset > 0) {
            headOffset = Math.floor(rawOffset);
        }
    } catch {
        headOffset = 0;
    }
    let total = 0;
    for (let i = 0; i < queue.length; i += 1) {
        const len = readChunkLengthQuietly(queue[i]);
        total += i === 0 ? Math.max(0, len - headOffset) : len;
    }
    let dropCount = 0;
    while (total > state.maxQueueSamples && dropCount < queue.length - 1) {
        const len = readChunkLengthQuietly(queue[dropCount]);
        const remaining = dropCount === 0 ? Math.max(0, len - headOffset) : len;
        total -= remaining;
        dropCount += 1;
    }
    if (dropCount > 0) {
        queue.splice(0, dropCount);
        try {
            processor.offset = 0;
        } catch {
            // Best effort if offset is non-writable.
        }
    }
    state.queuedSamples = Math.max(0, total);
}

/**
 * @class PCMProcessor
 * @extends AudioWorkletProcessor
 * @description Plays Float32 PCM chunks posted from the main thread, in order.
 * Posting the string "clear" drops everything not yet played, which is how
 * playback stops when the user interrupts the model.
 */
class PCMProcessor extends AudioWorkletProcessor {
    /** @param {unknown} [options] */
    constructor(options) {
        super();
        /** @type {Float32Array[]} */
        this.queue = [];
        this.offset = 0; // Read position in this.queue[0].
        const maxQueueSamples = resolveMaxQueueSamples(options);
        this.maxQueueSamples = maxQueueSamples;
        const state = { maxQueueSamples, queuedSamples: 0 };
        pcmProcessorState.set(this, state);

        this.port.onmessage = (e) => {
            let data;
            try {
                data = e ? e.data : undefined;
            } catch (error) {
                warnPcmQuietly("pcm-processor: ignoring unreadable message:", error);
                return;
            }
            if (data === "clear") {
                this.queue = [];
                this.offset = 0;
                state.queuedSamples = 0;
                return;
            }
            // Anything else would throw in process() on every render
            // quantum, or never be shifted off the queue, so playback
            // would stop for good.
            let dataLength = 0;
            let isNonEmptyFloat32 = false;
            try {
                if (data instanceof Float32Array) {
                    const len = data.length;
                    if (typeof len === "number" && Number.isFinite(len) && len >= 1) {
                        dataLength = Math.floor(len);
                        isNonEmptyFloat32 = true;
                    }
                }
            } catch {
                // Leave false if instanceof or length throws.
            }
            if (!isNonEmptyFloat32) {
                warnPcmQuietly("pcm-processor: ignoring a message that isn't Float32 PCM:", data);
                return;
            }
            const chunk = /** @type {Float32Array} */ (data);
            if (dataLength > state.maxQueueSamples) {
                let tail;
                let tailLength = 0;
                try {
                    tail = chunk.slice(dataLength - state.maxQueueSamples);
                    if (tail instanceof Float32Array) {
                        const rawTailLen = tail.length;
                        if (typeof rawTailLen === "number" && Number.isFinite(rawTailLen) && rawTailLen >= 1) {
                            tailLength = Math.floor(rawTailLen);
                        }
                    }
                } catch {
                    return;
                }
                if (!tail || tailLength === 0 || tailLength > state.maxQueueSamples) {
                    return;
                }
                this.queue = [tail];
                this.offset = 0;
                state.queuedSamples = tailLength;
                return;
            }
            this.queue.push(chunk);
            state.queuedSamples += dataLength;
            if (state.queuedSamples > state.maxQueueSamples) {
                trimQueueToCap(this, state);
            }
        };
    }

    /**
     * @param {Float32Array[][]} inputs
     * @param {Float32Array[][]} outputs
     */
    process(inputs, outputs) {
        const channelData = outputs?.[0]?.[0];
        if (!channelData || channelData.length === 0) return true;
        const state = pcmProcessorState.get(this);
        let written = 0;
        while (written < channelData.length && this.queue.length > 0) {
            const chunk = this.queue[0];
            const chunkLength = chunk.length;
            const rawOffset = /** @type {unknown} */ (this.offset);
            const offset =
                typeof rawOffset === "number" && Number.isFinite(rawOffset) && rawOffset > 0
                    ? Math.floor(rawOffset)
                    : 0;
            if (!(chunkLength > offset)) {
                this.queue.shift();
                this.offset = 0;
                if (state && this.queue.length === 0) {
                    state.queuedSamples = 0;
                }
                continue;
            }
            const count = Math.min(channelData.length - written, chunkLength - offset);
            const nextOffset = offset + count;
            channelData.set(chunk.subarray(offset, nextOffset), written);
            written += count;
            if (state) {
                state.queuedSamples = Math.max(0, state.queuedSamples - count);
            }
            if (nextOffset >= chunkLength) {
                this.queue.shift();
                this.offset = 0;
                if (state && this.queue.length === 0) {
                    state.queuedSamples = 0;
                }
            } else {
                this.offset = nextOffset;
            }
        }
        // Samples past `written` stay zero, i.e. silence on underrun.
        return true;
    }
}

registerProcessor("pcm-processor", PCMProcessor);
