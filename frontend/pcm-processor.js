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
                try {
                    Promise.prototype.then.call(
                        result,
                        () => {},
                        () => {}
                    );
                } catch {
                    // Non-Promise result or hostile constructor: ignore.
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
            if (e.data === "clear") {
                this.queue = [];
                this.offset = 0;
                return;
            }
            // Anything else would throw in process() on every render
            // quantum, or never be shifted off the queue, so playback
            // would stop for good.
            if (!(e.data instanceof Float32Array) || e.data.length === 0) {
                warnPcmQuietly("pcm-processor: ignoring a message that isn't Float32 PCM:", e.data);
                return;
            }
            this.queue.push(e.data);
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
            const count = Math.min(channelData.length - written, chunk.length - this.offset);
            channelData.set(chunk.subarray(this.offset, this.offset + count), written);
            written += count;
            this.offset += count;
            if (this.offset >= chunk.length) {
                this.queue.shift();
                this.offset = 0;
            }
        }
        // Samples past `written` stay zero, i.e. silence on underrun.
        return true;
    }
}

registerProcessor("pcm-processor", PCMProcessor);
