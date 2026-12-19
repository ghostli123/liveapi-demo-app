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

/**
 * @class PCMProcessor
 * @extends AudioWorkletProcessor
 * @description Plays Float32 PCM chunks posted from the main thread, in order.
 * Posting the string "clear" drops everything not yet played, which is how
 * playback stops when the user interrupts the model.
 */
class PCMProcessor extends AudioWorkletProcessor {
    constructor() {
        super();
        /** @type {Float32Array[]} */
        this.queue = [];
        this.offset = 0; // Read position in this.queue[0].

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
                return;
            }
            // Anything else would throw in process() on every render
            // quantum, or never be shifted off the queue, so playback
            // would stop for good.
            let isNonEmptyFloat32 = false;
            try {
                isNonEmptyFloat32 = data instanceof Float32Array && data.length > 0;
            } catch {
                // Leave false if instanceof or length throws.
            }
            if (!isNonEmptyFloat32) {
                warnPcmQuietly("pcm-processor: ignoring a message that isn't Float32 PCM:", data);
                return;
            }
            this.queue.push(/** @type {Float32Array} */ (data));
        };
    }

    /**
     * @param {Float32Array[][]} inputs
     * @param {Float32Array[][]} outputs
     */
    process(inputs, outputs) {
        const channelData = outputs?.[0]?.[0];
        if (!channelData || channelData.length === 0) return true;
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
                continue;
            }
            const count = Math.min(channelData.length - written, chunkLength - offset);
            const nextOffset = offset + count;
            channelData.set(chunk.subarray(offset, nextOffset), written);
            written += count;
            if (nextOffset >= chunkLength) {
                this.queue.shift();
                this.offset = 0;
            } else {
                this.offset = nextOffset;
            }
        }
        // Samples past `written` stay zero, i.e. silence on underrun.
        return true;
    }
}

registerProcessor("pcm-processor", PCMProcessor);
