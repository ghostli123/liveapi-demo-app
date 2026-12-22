// @ts-check
/* global G3RtcWebRtcManager -- from live-media-manager.js (see index.html) */
/* exported GeminiLiveAPI, randomId */

/**
 * Media-carrying fields checked in priority order on each `modelTurn.parts` entry.
 * `video` defaults to `"VIDEO"` when untyped; `inlineData`/`inline_data` default to `"AUDIO"`.
 */
const PART_MEDIA_FIELDS = [
    { key: "inlineData", fromVideoField: false },
    { key: "inline_data", fromVideoField: false },
    { key: "video", fromVideoField: true },
];

/**
 * One event from a Gemini Live API server message. A single server message can
 * hold several events (e.g. a transcript and the end of the turn), so messages
 * are parsed with GeminiLiveResponseMessage.parseAll().
 */
class GeminiLiveResponseMessage {
    /**
     * @param {string} type - Event type, e.g. "AUDIO" or "END_OF_TURN".
     * @param {*} [data=""] - Event payload.
     * @param {Object} [extra] - Extra fields such as mimeType, answerSdp, finished.
     */
    constructor(type, data = "", extra = {}) {
        this.type = type;
        this.data = data;
        Object.assign(this, extra);
    }

    /**
     * Splits a raw server message into events, in the order the UI should
     * handle them. Accepts both camelCase and snake_case field names.
     * Malformed fields (a null part, a non-string handle) are skipped, so
     * the rest of the message, setupComplete included, still gets through.
     * @param {Object} raw - Parsed JSON message from the WebSocket.
     * @returns {GeminiLiveResponseMessage[]}
     */
    static parseAll(raw) {
        const events = [];
        const add = (type, data, extra) =>
            events.push(new GeminiLiveResponseMessage(type, data, extra));
        /**
         * Reads a property or index without letting throwing getters abort parsing.
         * @param {unknown} obj
         * @param {PropertyKey} key
         * @returns {*}
         */
        const read = (obj, key) => {
            if (obj == null) return undefined;
            try {
                return /** @type {any} */ (obj)[key];
            } catch {
                return undefined;
            }
        };
        const field = (obj, camel, snake) => {
            const value = read(obj, camel);
            return value !== undefined && value !== null ? value : read(obj, snake);
        };
        const str = (value) => (typeof value === "string" ? value : "");
        const trimmedStr = (value) => (typeof value === "string" ? value.trim() : "");
        const nonBlankStr = (value) => (typeof value === "string" && value.trim() ? value : "");
        const isArray = (value) => {
            try {
                return Array.isArray(value);
            } catch {
                return false;
            }
        };
        const list = (value) => (isArray(value) ? value : []);
        const listLength = (items) => {
            const length = read(items, "length");
            return typeof length === "number" && Number.isFinite(length) && length > 0 ? Math.floor(length) : 0;
        };

        const setupComplete = field(raw, "setupComplete", "setup_complete");
        if (setupComplete) {
            const rtc = field(setupComplete, "rtcSetupComplete", "rtc_setup_complete");
            add("SETUP COMPLETE", "", {
                answerSdp: nonBlankStr(read(rtc, "answerSdp")) || nonBlankStr(read(rtc, "answer_sdp")),
                sessionId:
                    trimmedStr(read(setupComplete, "sessionId")) ||
                    trimmedStr(read(setupComplete, "session_id")),
            });
        }

        const toolCall = field(raw, "toolCall", "tool_call");
        const rawFunctionCalls = list(field(toolCall, "functionCalls", "function_calls"));
        const functionCalls = [];
        for (let i = 0, len = listLength(rawFunctionCalls); i < len; i++) {
            const call = read(rawFunctionCalls, i);
            if (call && typeof call === "object" && !isArray(call)) {
                const name = read(call, "name");
                if (typeof name === "string" && name.trim().length > 0) {
                    functionCalls.push(call);
                }
            }
        }
        if (functionCalls.length) {
            add("FUNCTION_CALL", functionCalls);
        }
        const cancellation = field(raw, "toolCallCancellation", "tool_call_cancellation");
        if (cancellation) {
            add("FUNCTION_CALL_CANCELLATION", list(read(cancellation, "ids")));
        }

        if (field(raw, "voiceActivityDetectionSignal", "voice_activity_detection_signal")) {
            add("VAD_SIGNAL");
        }
        // The server's voice activity detection: {type: "ACTIVITY_START" or
        // "ACTIVITY_END", audioOffset: "20.640s"}, also echoed for the client's
        // own activity_start/activity_end when automatic detection is off.
        const voiceActivity = field(raw, "voiceActivity", "voice_activity");
        const activityType = trimmedStr(read(voiceActivity, "type"));
        if (activityType) {
            add("VOICE_ACTIVITY", activityType, {
                audioOffset:
                    trimmedStr(read(voiceActivity, "audioOffset")) ||
                    trimmedStr(read(voiceActivity, "audio_offset")),
            });
        }

        const content = field(raw, "serverContent", "server_content");
        if (content) {
            if (field(content, "generationStarted", "generation_started")) {
                add("GENERATION_STARTED");
            }
            const inputTranscription = field(content, "inputTranscription", "input_transcription");
            if (inputTranscription) {
                add("INPUT_TRANSCRIPTION", str(read(inputTranscription, "text")), {
                    finished: !!read(inputTranscription, "finished"),
                });
            }
            const rawParts = list(read(field(content, "modelTurn", "model_turn"), "parts"));
            for (let i = 0, len = listLength(rawParts); i < len; i++) {
                const part = read(rawParts, i);
                const text = str(read(part, "text"));
                if (text) {
                    add("TEXT", text);
                }
                let inline = null;
                let data = "";
                let fromVideoField = false;
                for (let j = 0; j < PART_MEDIA_FIELDS.length; j++) {
                    const candidate = read(part, PART_MEDIA_FIELDS[j].key);
                    const candidateData = str(read(candidate, "data")).trim();
                    if (candidateData) {
                        inline = candidate;
                        data = candidateData;
                        fromVideoField = PART_MEDIA_FIELDS[j].fromVideoField;
                        break;
                    }
                }
                if (data) {
                    const mimeType =
                        trimmedStr(read(inline, "mimeType")) || trimmedStr(read(inline, "mime_type"));
                    const baseMime = mimeType.split(";", 1)[0].trim().toLowerCase();
                    if (
                        baseMime.startsWith("video/") ||
                        baseMime.startsWith("image/") ||
                        (fromVideoField && !baseMime)
                    ) {
                        add("VIDEO", data, { mimeType });
                    } else if (baseMime.startsWith("audio/") || (!fromVideoField && !baseMime)) {
                        add("AUDIO", data, { mimeType });
                    }
                }
            }
            const outputTranscription = field(content, "outputTranscription", "output_transcription");
            if (outputTranscription) {
                add("OUTPUT_TRANSCRIPTION", str(read(outputTranscription, "text")), {
                    finished: !!read(outputTranscription, "finished"),
                });
            }
            if (read(content, "interrupted")) {
                add("INTERRUPT");
            }
            if (field(content, "turnComplete", "turn_complete")) {
                add("END_OF_TURN");
            }
        }

        const resumption = field(raw, "sessionResumptionUpdate", "session_resumption_update");
        const newHandle =
            trimmedStr(read(resumption, "newHandle")) || trimmedStr(read(resumption, "new_handle"));
        if (newHandle) {
            add("RESUMPTION", newHandle);
        }

        const goAway = field(raw, "goAway", "go_away");
        if (goAway) {
            add(
                "GO_AWAY",
                trimmedStr(read(goAway, "timeLeft")) || trimmedStr(read(goAway, "time_left"))
            );
        }

        const usage = field(raw, "usageMetadata", "usage_metadata");
        if (usage) {
            add("USAGE", usage);
        }
        return events;
    }
}

// How long to wait for setupComplete after the WebSocket opens.
const SETUP_TIMEOUT_MS = 30000;
// How long to wait for the backend to answer a session POST (connect, function
// declarations), so a server that accepts the connection and never answers
// (a wedged process, a dead pooled connection) can't leave "Connecting" forever.
const CONTROL_TIMEOUT_MS = 15000;
// The longest delay setTimeout/setInterval supports (a signed 32-bit millisecond count).
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
// Default interval for periodic WebSocket upload/download bandwidth reporting.
const DEFAULT_BANDWIDTH_INTERVAL_MS = 2000;
// Maximum proto3 int32 value for audio_bitrate_bps / video_bitrate_bps.
const MAX_BITRATE_BPS = 2 ** 31 - 1;
// Most automatic resumes (after close code 1001) allowed per minute.
const AUTO_RESUME_LIMIT = 3;
// Server events that mean a conversation is going on, for the idle timeout.
// Audio, avatar video and usage reports also arrive while nobody is there.
const ACTIVITY_EVENTS = new Set([
    "TEXT",
    "GENERATION_STARTED",
    "END_OF_TURN",
    "INTERRUPT",
    "FUNCTION_CALL",
]);
// Transcription frames only count as activity when they carry text;
// empty/finish-only frames (e.g. { text: "", finished: true }) do not.
const TRANSCRIPTION_EVENTS = new Set([
    "INPUT_TRANSCRIPTION",
    "OUTPUT_TRANSCRIPTION",
]);
// Voice activity values that mean the user is speaking, for the idle timeout
// (even with input transcription off). Unknown values are ignored by the UI too.
const VOICE_ACTIVITY_EVENTS = new Set(["ACTIVITY_START", "ACTIVITY_END"]);
// Local Common BAG / Vertex Bidi gateway endpoints (mirrored in backend/main.py).
const COMMON_BAG_ENVIRONMENTS = new Set([
    "autopush-common",
    "staging-common",
    "autopush-vertex-bidi",
    "autopush-vertex-us-bidi",
]);

/**
 * Formats a duration for messages, e.g. "15 minutes" or "90 seconds".
 * @param {number} ms
 * @returns {string}
 */
function describeDuration(ms) {
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) {
        return "0 seconds";
    }
    const seconds = Math.round(ms / 1000);
    const [count, unit] = seconds > 0 && seconds % 60 === 0 ? [seconds / 60, "minute"] : [seconds, "second"];
    return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

/**
 * Converts a `/api/control` `idle_timeout_s` value into milliseconds, returning
 * `0` (disabled) for missing, non-number, non-positive, non-finite, or
 * overflowing values.
 * @param {*} seconds
 * @returns {number}
 */
function parseIdleTimeoutMs(seconds) {
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
        return 0;
    }
    const ms = seconds * 1000;
    return Number.isFinite(ms) ? ms : 0;
}

/**
 * Normalizes a `postWithRetry()` `attempts` count to a positive safe integer,
 * falling back to `1` for non-number, non-finite, or `< 1` values.
 * @param {unknown} value
 * @returns {number}
 */
function parseRetryAttempts(value) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
        return 1;
    }
    return Math.min(Math.floor(value), Number.MAX_SAFE_INTEGER);
}

/**
 * Computes the retry backoff delay in milliseconds for a 1-based attempt
 * number, clamped to `[0, MAX_TIMEOUT_MS]` so `setTimeout` never overflows.
 * @param {unknown} attempt
 * @returns {number}
 */
function retryBackoffMs(attempt) {
    if (typeof attempt !== "number" || Number.isNaN(attempt) || attempt <= 0) {
        return 0;
    }
    return Math.min(1000 * attempt, MAX_TIMEOUT_MS);
}

/**
 * Normalizes a byte count to a finite non-negative number, returning `0` for
 * `NaN`, non-finite, negative, or non-number values without invoking `valueOf()`.
 * @param {unknown} value
 * @returns {number}
 */
function normalizeApiByteCount(value) {
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Normalizes a bandwidth-polling interval in milliseconds to a finite number
 * in `[1, MAX_TIMEOUT_MS]`, falling back to `DEFAULT_BANDWIDTH_INTERVAL_MS`
 * for non-number, non-finite, or non-positive values.
 * @param {unknown} value
 * @returns {number}
 */
function parseBandwidthIntervalMs(value) {
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
        return DEFAULT_BANDWIDTH_INTERVAL_MS;
    }
    return Math.min(Math.max(1, value), MAX_TIMEOUT_MS);
}

/**
 * Parses an audio/video bitrate in bits per second as a positive proto3
 * `int32` (`1..2147483647`), rounding finite numeric values and returning `0`
 * (not sent) for blank, non-numeric, non-string/non-number, non-positive,
 * non-finite, or overflowing values.
 * @param {unknown} value
 * @returns {number}
 */
function parseBitrateBps(value) {
    let num;
    if (typeof value === "number") {
        num = value;
    } else if (typeof value === "string") {
        const trimmed = value.trim();
        if (!trimmed) return 0;
        num = Number(trimmed);
    } else {
        return 0;
    }
    const bps = Math.round(num);
    return Number.isFinite(bps) && bps > 0 && bps <= MAX_BITRATE_BPS ? bps : 0;
}

/**
 * Normalizes a VAD sensitivity setting (`"low"` or `"high"`), trimming
 * surrounding whitespace and folding case; returns `""` for blank, unknown,
 * or non-string values.
 * @param {unknown} value
 * @returns {"low" | "high" | ""}
 */
function normalizeVadSensitivity(value) {
    if (typeof value !== "string") return "";
    const normalized = value.trim().toLowerCase();
    return normalized === "low" || normalized === "high" ? normalized : "";
}

/**
 * Normalizes a Google Cloud location string, trimming surrounding whitespace
 * and folding case; returns `""` for non-string values.
 * @param {unknown} value
 * @returns {string}
 */
function normalizeLocation(value) {
    return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/**
 * Normalizes an API environment or host alias, trimming surrounding whitespace
 * and folding case; returns `""` for non-string values.
 * @param {unknown} value
 * @returns {string}
 */
function normalizeEnvironment(value) {
    return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/**
 * Trims surrounding whitespace from a string value, returning `""` for blank
 * or non-string values.
 * @param {unknown} value
 * @returns {string}
 */
function normalizeTrimmedString(value) {
    return typeof value === "string" ? value.trim() : "";
}

/**
 * Normalizes an avatar MIME type to its lowercase base type (stripping any
 * `;...` parameters and surrounding whitespace), falling back to `"image/png"`
 * for blank, parameter-only, or non-string values.
 * @param {unknown} value
 * @returns {string}
 */
function normalizeAvatarMimeType(value) {
    if (typeof value !== "string") return "image/png";
    const base = value.split(";", 1)[0].trim().toLowerCase();
    return base || "image/png";
}

/**
 * A random v4 UUID. `crypto.randomUUID` exists only in secure contexts (HTTPS
 * or localhost); over plain http from another machine the page builds one from
 * `crypto.getRandomValues`, which every context has, and falls back to
 * `Math.random()` in minimal realms without Web Crypto.
 * @returns {string}
 */
function randomId() {
    /** @type {Crypto | null} */
    let webCrypto = null;
    try {
        const candidate = globalThis.crypto;
        if (candidate && typeof candidate === "object") webCrypto = candidate;
    } catch {
        webCrypto = null;
    }
    if (webCrypto) {
        try {
            const randomUUID = webCrypto.randomUUID;
            if (typeof randomUUID === "function") {
                const uuid = randomUUID.call(webCrypto);
                if (typeof uuid === "string" && uuid.trim()) return uuid;
            }
        } catch {
            // Fall through to getRandomValues / Math.random.
        }
    }
    const bytes = new Uint8Array(16);
    let filled = false;
    if (webCrypto) {
        try {
            const getRandomValues = webCrypto.getRandomValues;
            if (typeof getRandomValues === "function") {
                const result = /** @type {Uint8Array | null} */ (getRandomValues.call(webCrypto, bytes));
                if (result && result !== bytes) {
                    const resultLength = result.length;
                    if (typeof resultLength === "number" && resultLength >= 16) {
                        for (let i = 0; i < 16; i++) {
                            bytes[i] = result[i];
                        }
                    }
                }
                filled = true;
            }
        } catch {
            filled = false;
        }
    }
    if (!filled) {
        for (let i = 0; i < bytes.length; i++) {
            bytes[i] = Math.floor(Math.random() * 256);
        }
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40; // Version 4
    bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Reads `performance.now()` safely with single bound lookups, returning `NaN`
 * when `performance` or `performance.now` is missing, non-function, throws, or
 * returns a non-number.
 * @returns {number}
 */
function readApiPerformanceNow() {
    try {
        const perf = globalThis.performance;
        const nowFn = perf && perf.now;
        if (typeof nowFn !== "function") return NaN;
        const now = nowFn.call(perf);
        return typeof now === "number" ? now : NaN;
    } catch {
        return NaN;
    }
}

/**
 * Extracts a trimmed error detail from a failed JSON response body, falling
 * back to `statusText`. Handles string `error` values and nested
 * `{ error: { message, status } }` objects, ignoring blank or non-string fields.
 * @param {*} receivedData
 * @param {*} statusText
 * @returns {string}
 */
function httpErrorDetail(receivedData, statusText) {
    if (isNonArrayObject(receivedData)) {
        const err = readErrorProp(receivedData, "error");
        if (typeof err === "string" && err.trim()) {
            return err.trim();
        }
        if (isNonArrayObject(err)) {
            const message = readErrorProp(err, "message");
            if (typeof message === "string" && message.trim()) {
                return message.trim();
            }
            const status = readErrorProp(err, "status");
            if (typeof status === "string" && status.trim()) {
                return status.trim();
            }
        }
    }
    return typeof statusText === "string" ? statusText.trim() : "";
}

/**
 * Formats an HTTP response status for error messages without invoking hostile
 * coercions (`Symbol`, `Object.create(null)`, or throwing/side-effecting
 * `toString()` / `valueOf()`).
 * @param {unknown} status
 * @returns {string}
 */
function formatHttpStatus(status) {
    if (typeof status === "number" && Number.isFinite(status)) {
        return String(status);
    }
    if (typeof status === "string") {
        const trimmed = status.trim();
        if (trimmed) return trimmed;
    }
    return "unknown";
}

/**
 * Safely formats a diagnostic label or element ID without invoking user-defined
 * `toString()` / `valueOf()` coercions or throwing on `Symbol` or
 * `Object.create(null)`.
 * @param {unknown} value
 * @param {string} [fallback="unknown"]
 * @returns {string}
 */
function formatApiLabel(value, fallback = "unknown") {
    if (typeof value === "string") {
        const trimmed = value.trim();
        if (trimmed) return trimmed;
    }
    return fallback;
}

/**
 * Extracts a non-empty human-readable reason from a caught error or rejection
 * value (mirrors `errorReason()` in `script.js`).
 * @param {*} error
 * @returns {string}
 */
function formatErrorReason(error) {
    if (error && typeof error === "object") {
        for (const key of ["message", "name"]) {
            try {
                const value = error[key];
                if (typeof value === "string" && value.trim()) return value.trim();
            } catch {
                // E.g. an error object with a throwing getter.
            }
        }
    }
    if (error !== null && error !== undefined) {
        try {
            const text = String(error).trim();
            if (text && text !== "[object Object]") return text;
        } catch {
            // E.g. Object.create(null) or a throwing toString().
        }
    }
    return "unknown error";
}

/**
 * Safely reads a property from a caught error or object, returning `undefined`
 * on null, primitives, or throwing getters.
 * @param {unknown} error
 * @param {string} key
 * @returns {any}
 */
function readErrorProp(error, key) {
    if (!error || typeof error !== "object") return undefined;
    try {
        return /** @type {Record<string, unknown>} */ (error)[key];
    } catch {
        return undefined;
    }
}

/**
 * Safe `Array.isArray()` check that returns `false` for revoked Proxies.
 * @param {unknown} value
 * @returns {boolean}
 */
function isSafeArray(value) {
    try {
        return Array.isArray(value);
    } catch {
        return false;
    }
}

/**
 * Returns `true` when `value` is a non-null, non-array object (returning
 * `false` for revoked Proxies instead of throwing from `Array.isArray()`).
 * @param {unknown} value
 * @returns {boolean}
 */
function isNonArrayObject(value) {
    if (!value || typeof value !== "object") return false;
    try {
        return !Array.isArray(value);
    } catch {
        return false;
    }
}

/**
 * Copies readable elements from an array (or array-like Proxy) into a plain
 * array, guarding throwing `.length`, `in`, and index getters and skipping
 * holes. Non-finite or non-positive lengths yield `[]`. When `shouldStop` is
 * provided, stops immediately once it returns `true`.
 * @param {any} arr
 * @param {(() => boolean) | undefined} [shouldStop]
 * @returns {any[]}
 */
function safeArrayItems(arr, shouldStop) {
    /** @type {any[]} */
    const items = [];
    const rawLen = readErrorProp(arr, "length");
    if (shouldStop && shouldStop()) return items;
    const len = typeof rawLen === "number" && Number.isFinite(rawLen) && rawLen > 0 ? Math.floor(rawLen) : 0;
    for (let i = 0; i < len; i++) {
        try {
            if (i in arr) {
                if (shouldStop && shouldStop()) return items;
                items.push(arr[i]);
            }
        } catch {
            // Skip unreadable array slot.
        }
        if (shouldStop && shouldStop()) return items;
    }
    return items;
}

/**
 * Safely reads the `aborted` flag from an optional AbortSignal-like object.
 * @param {unknown} signal
 * @returns {boolean}
 */
function isSignalAborted(signal) {
    return Boolean(readErrorProp(signal, "aborted"));
}

/**
 * Returns the abort reason from an optional AbortSignal-like object, falling
 * back to a plain Error when the reason is missing or unreadable.
 * @param {unknown} signal
 * @returns {unknown}
 */
function signalAbortError(signal) {
    const reason = readErrorProp(signal, "reason");
    return reason !== undefined ? reason : new Error("aborted");
}

/**
 * Tracks object errors thrown by `fetchJson()` after `fetch()` resolved, so
 * `postWithRetry()` classifies post-response aborts as `abortedInFlight: true`
 * even when a `TypeError` (such as an aborted body stream or dynamic
 * `signal.reason`) differs from `signal.reason` by `Object.is`.
 * @type {WeakSet<object>}
 */
const postFetchErrors = new WeakSet();

/**
 * Records an error object thrown after `fetch()` resolved.
 * @param {unknown} error
 * @returns {unknown}
 */
function markPostFetchError(error) {
    if (error && (typeof error === "object" || typeof error === "function")) {
        postFetchErrors.add(/** @type {object} */ (error));
    }
    return error;
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
function isPostFetchError(error) {
    return (
        Boolean(error && (typeof error === "object" || typeof error === "function")) &&
        postFetchErrors.has(/** @type {object} */ (error))
    );
}

/**
 * Tracks `AbortSignal` instances (specifically `sendPostRequest()`'s per-call
 * `controller.signal`) where `fetchJson()` aborted before invoking `fetch()`,
 * covering both object and primitive abort reasons without poisoning shared
 * error objects across later calls.
 * @type {WeakSet<object>}
 */
const preFetchAbortedSignals = new WeakSet();

/**
 * @param {unknown} signal
 */
function markPreFetchAbortedSignal(signal) {
    if (signal && (typeof signal === "object" || typeof signal === "function")) {
        preFetchAbortedSignals.add(/** @type {object} */ (signal));
    }
}

/**
 * Tracks object errors thrown by `sendPostRequest()` after the caller's signal
 * aborted (including non-sticky EventTarget `"abort"` dispatches where
 * `signal.aborted` stays `false`), keyed by `(error, signal)` with per-abort
 * metadata (`isAbortReason`, `preFetchAborted`, `abortCount`, `startSeq`) so
 * `postWithRetry()` and `setupFuncDeclarationToService()` preserve both
 * cancellation and `abortedInFlight` classification even across `async`
 * `sendPostRequest` wrapper overrides without leaking across unrelated signals
 * or later non-aborted calls.
 * @type {WeakMap<object, WeakMap<object, { isAbortReason: boolean, preFetchAborted: boolean, abortCount: number, startSeq: number }>>}
 */
const callerAbortedPostErrors = new WeakMap();

/**
 * Tracks per-signal request start sequence, abort count, and per-outcome
 * (in-flight vs pre-fetch) abort counters and latest start sequences observed
 * by `sendPostRequest()`, so `postWithRetry()` and
 * `setupFuncDeclarationToService()` recognize non-sticky EventTarget aborts
 * (including primitive abort reasons and pre-fetch aborts) even across `async`
 * `sendPostRequest` wrapper overrides (`sendState === null`) without attaching
 * an extra `addEventListener("abort", ...)` listener or letting concurrent
 * requests on one shared signal overwrite each other's pre-fetch state.
 * @type {WeakMap<object, { count: number, startSeq: number, inFlightAbortCount: number, lastInFlightStartSeq: number, preFetchAbortCount: number, lastPreFetchStartSeq: number }>}
 */
const signalAbortTrackers = new WeakMap();

/**
 * Tracks per-invocation caller-abort state for Promises returned by
 * `GeminiLiveAPI.prototype.sendPostRequest()`, covering primitive rejection
 * values (e.g. string or `null` abort reasons) that cannot be stored in a
 * `WeakMap`, pre-fetch aborts, and dynamic `signal.reason` getters.
 * @type {WeakMap<object, { callerAborted: boolean, hasAbortReason: boolean, abortReason: unknown, preFetchAborted: boolean, inFlightAborted: boolean, settledWithError: boolean }>}
 */
const sendPostRequestStates = new WeakMap();

/**
 * Tracks per-attempt `sendPostRequest()` state lists keyed by the fresh
 * `options` object created by `postWithRetry()`, so `async` `sendPostRequest`
 * wrapper overrides forwarding `options` preserve exact per-request abort and
 * pre-fetch classification across concurrent requests on a shared signal.
 * Only `options` objects explicitly registered by `postWithRetry()` are tracked
 * and each entry is deleted in `finally`.
 * @type {WeakMap<object, Array<{ callerAborted: boolean, hasAbortReason: boolean, abortReason: unknown, preFetchAborted: boolean, inFlightAborted: boolean, settledWithError: boolean }>>}
 */
const sendPostRequestStatesByOptions = new WeakMap();

/**
 * @param {unknown} signal
 * @returns {{ count: number, startSeq: number, inFlightAbortCount: number, lastInFlightStartSeq: number, preFetchAbortCount: number, lastPreFetchStartSeq: number } | null}
 */
function getSignalAbortTracker(signal) {
    if (!signal || (typeof signal !== "object" && typeof signal !== "function")) {
        return null;
    }
    return signalAbortTrackers.get(/** @type {object} */ (signal)) || null;
}

/**
 * @param {unknown} signal
 * @returns {{ count: number, startSeq: number, inFlightAbortCount: number, lastInFlightStartSeq: number, preFetchAbortCount: number, lastPreFetchStartSeq: number } | null}
 */
function getOrCreateSignalAbortTracker(signal) {
    if (!signal || (typeof signal !== "object" && typeof signal !== "function")) {
        return null;
    }
    const sigObj = /** @type {object} */ (signal);
    let tracker = signalAbortTrackers.get(sigObj);
    if (!tracker) {
        tracker = {
            count: 0,
            startSeq: 0,
            inFlightAbortCount: 0,
            lastInFlightStartSeq: 0,
            preFetchAbortCount: 0,
            lastPreFetchStartSeq: 0,
        };
        signalAbortTrackers.set(sigObj, tracker);
    }
    return tracker;
}

/**
 * @param {unknown} signal
 * @returns {number}
 */
function getSignalAbortCount(signal) {
    return getSignalAbortTracker(signal)?.count || 0;
}

/**
 * @param {unknown} signal
 * @returns {number}
 */
function recordSignalRequestStart(signal) {
    const tracker = getOrCreateSignalAbortTracker(signal);
    if (!tracker) {
        return 0;
    }
    tracker.startSeq += 1;
    return tracker.startSeq;
}

/**
 * @param {unknown} signal
 * @returns {number}
 */
function recordSignalAbortStart(signal) {
    const tracker = getOrCreateSignalAbortTracker(signal);
    if (!tracker) {
        return 0;
    }
    tracker.count += 1;
    return tracker.count;
}

/**
 * @param {unknown} signal
 * @param {boolean} preFetchAborted
 * @param {number} startSeq
 */
function recordSignalAbortOutcome(signal, preFetchAborted, startSeq) {
    const tracker = getOrCreateSignalAbortTracker(signal);
    if (!tracker) {
        return;
    }
    if (preFetchAborted) {
        tracker.preFetchAbortCount += 1;
        if (startSeq > tracker.lastPreFetchStartSeq) {
            tracker.lastPreFetchStartSeq = startSeq;
        }
    } else {
        tracker.inFlightAbortCount += 1;
        if (startSeq > tracker.lastInFlightStartSeq) {
            tracker.lastInFlightStartSeq = startSeq;
        }
    }
}

/**
 * Records an object error thrown because `sendPostRequest()`'s caller signal aborted.
 * @param {unknown} error
 * @param {unknown} signal
 * @param {{ isAbortReason?: boolean, preFetchAborted?: boolean, abortCount?: number, startSeq?: number }} [meta]
 * @returns {unknown}
 */
function markCallerAbortedPostError(error, signal, meta = {}) {
    if (
        error &&
        (typeof error === "object" || typeof error === "function") &&
        signal &&
        (typeof signal === "object" || typeof signal === "function")
    ) {
        let bySignal = callerAbortedPostErrors.get(/** @type {object} */ (error));
        if (!bySignal) {
            bySignal = new WeakMap();
            callerAbortedPostErrors.set(/** @type {object} */ (error), bySignal);
        }
        bySignal.set(/** @type {object} */ (signal), {
            isAbortReason: Boolean(meta.isAbortReason),
            preFetchAborted: Boolean(meta.preFetchAborted),
            abortCount: meta.abortCount || 0,
            startSeq: meta.startSeq || 0,
        });
    }
    return error;
}

/**
 * @param {unknown} error
 * @param {unknown} signal
 * @returns {{ isAbortReason: boolean, preFetchAborted: boolean, abortCount: number, startSeq: number } | null}
 */
function getCallerAbortedPostErrorEntry(error, signal) {
    if (
        !error ||
        (typeof error !== "object" && typeof error !== "function") ||
        !signal ||
        (typeof signal !== "object" && typeof signal !== "function")
    ) {
        return null;
    }
    const bySignal = callerAbortedPostErrors.get(/** @type {object} */ (error));
    return (bySignal && bySignal.get(/** @type {object} */ (signal))) || null;
}

/**
 * @param {unknown} promise
 * @returns {{ callerAborted: boolean, hasAbortReason: boolean, abortReason: unknown, preFetchAborted: boolean, inFlightAborted: boolean, settledWithError: boolean } | null}
 */
function getSendPostRequestState(promise) {
    if (!promise || (typeof promise !== "object" && typeof promise !== "function")) {
        return null;
    }
    return sendPostRequestStates.get(/** @type {object} */ (promise)) || null;
}

/**
 * Attaches a one-shot `"abort"` listener to an optional AbortSignal-like
 * object and returns an idempotent detach function. Ignores non-AbortSignal
 * values (missing or throwing `addEventListener`/`removeEventListener`).
 * @param {unknown} signal
 * @param {() => void} onAbort
 * @returns {() => void}
 */
function listenForAbort(signal, onAbort) {
    const add = readErrorProp(signal, "addEventListener");
    if (typeof add !== "function") {
        return () => {};
    }
    try {
        add.call(signal, "abort", onAbort, { once: true });
    } catch {
        return () => {};
    }
    let removed = false;
    return () => {
        if (removed) return;
        removed = true;
        try {
            const remove = readErrorProp(signal, "removeEventListener");
            if (typeof remove === "function") {
                remove.call(signal, "abort", onAbort);
            }
        } catch {
            // Ignore cleanup errors from custom or non-standard signal objects.
        }
    };
}

/**
 * Checks whether an object currently defines an own data property `fieldName`
 * without invoking any getter.
 * @param {unknown} target
 * @param {string} fieldName
 * @returns {boolean}
 */
function hasOwnApiDataProperty(target, fieldName) {
    if (!target || (typeof target !== "object" && typeof target !== "function")) return false;
    try {
        const desc = Object.getOwnPropertyDescriptor(target, fieldName);
        return Boolean(desc && "value" in desc);
    } catch {
        return false;
    }
}

/**
 * Compares two attempt values using SameValueZero semantics (`NaN` equals
 * `NaN`, `-0` equals `+0`) so a pre-existing `NaN` snapshot does not falsely
 * self-supersede while any change away from it is still detected.
 * @param {unknown} a
 * @param {unknown} b
 * @returns {boolean}
 */
function isSameApiAttempt(a, b) {
    return a === b || (Number.isNaN(a) && Number.isNaN(b));
}

/**
 * Checks without invoking any property getter whether `target[fieldName]`
 * changed away from `expectedValue`. When `hadOwnData` is true, also detects
 * deleting the own property, redefining it to an own accessor (getter or
 * setter-only), or descriptor lookup failures; own setter-only redefinitions
 * are also detected when `expectedValue !== undefined`.
 * @param {unknown} target
 * @param {string} fieldName
 * @param {unknown} expectedValue
 * @param {boolean} hadOwnData
 * @returns {boolean}
 */
function isOwnApiDataFieldChanged(target, fieldName, expectedValue, hadOwnData) {
    try {
        const desc = Object.getOwnPropertyDescriptor(target, fieldName);
        if (desc) {
            if ("value" in desc) {
                return !isSameApiAttempt(desc.value, expectedValue);
            }
            if (hadOwnData) {
                return true;
            }
            if (typeof desc.get !== "function") {
                return expectedValue !== undefined;
            }
            return false;
        }
        return hadOwnData;
    } catch {
        // If an own data property existed at entry, treat descriptor failure as superseded.
        return hadOwnData;
    }
}

/**
 * Captures own data descriptors for `webSocket` and `connectAttempt` at method
 * entry without invoking any getters, returning a predicate that reports
 * whether either own property was swapped, deleted, redefined, newly added as
 * an own data property (when absent at entry), or became unreadable.
 * @param {unknown} target
 * @returns {() => boolean}
 */
function createEntryOwnDataChangeChecker(target) {
    /** @param {"webSocket" | "connectAttempt"} key */
    const readOwnDataDescriptor = (key) => {
        try {
            const desc = Object.getOwnPropertyDescriptor(target, key);
            if (desc && "value" in desc) {
                return { ok: true, hasDesc: true, hasData: true, value: desc.value };
            }
            return { ok: true, hasDesc: Boolean(desc), hasData: false, value: undefined };
        } catch {
            return { ok: false, hasDesc: false, hasData: false, value: undefined };
        }
    };
    const entryWebSocket = readOwnDataDescriptor("webSocket");
    const entryConnectAttempt = readOwnDataDescriptor("connectAttempt");
    return () => {
        if (entryWebSocket.hasData) {
            const cur = readOwnDataDescriptor("webSocket");
            if (!cur.ok || !cur.hasData || cur.value !== entryWebSocket.value) return true;
        } else if (entryWebSocket.ok && !entryWebSocket.hasDesc) {
            const cur = readOwnDataDescriptor("webSocket");
            if (!cur.ok || cur.hasData) return true;
        }
        if (entryConnectAttempt.hasData) {
            const cur = readOwnDataDescriptor("connectAttempt");
            if (!cur.ok || !cur.hasData || !isSameApiAttempt(cur.value, entryConnectAttempt.value)) return true;
        } else if (entryConnectAttempt.ok && !entryConnectAttempt.hasDesc) {
            const cur = readOwnDataDescriptor("connectAttempt");
            if (!cur.ok || cur.hasData) return true;
        }
        return false;
    };
}

/**
 * Captures the own data descriptor for `connectAttempt` at method entry without
 * invoking any getter, returning a predicate that reports whether it was
 * swapped, deleted, redefined, newly added as an own data property (when absent
 * at entry), or became unreadable.
 * @param {unknown} target
 * @returns {() => boolean}
 */
function createEntryOwnConnectAttemptChangeChecker(target) {
    const readOwnDataDescriptor = () => {
        try {
            const desc = Object.getOwnPropertyDescriptor(target, "connectAttempt");
            if (desc && "value" in desc) {
                return { ok: true, hasDesc: true, hasData: true, value: desc.value };
            }
            return { ok: true, hasDesc: Boolean(desc), hasData: false, value: undefined };
        } catch {
            return { ok: false, hasDesc: false, hasData: false, value: undefined };
        }
    };
    const entryConnectAttempt = readOwnDataDescriptor();
    return () => {
        if (entryConnectAttempt.hasData) {
            const cur = readOwnDataDescriptor();
            if (!cur.ok || !cur.hasData || !isSameApiAttempt(cur.value, entryConnectAttempt.value)) {
                return true;
            }
        } else if (entryConnectAttempt.ok && !entryConnectAttempt.hasDesc) {
            const cur = readOwnDataDescriptor();
            if (!cur.ok || cur.hasData) return true;
        }
        return false;
    };
}

/**
 * Suppresses unhandled rejections on a native Promise without reading
 * own or prototype `.then`/`.catch` getters on the value, retrying once on
 * catch when a one-shot throwing `.constructor` getter succeeds on read #2
 * (and likewise for any chained species Promise). When `onAfterThen` is
 * provided, invokes it after each `Promise.prototype.then` call so callers can
 * observe state changes caused by `.constructor` / `[Symbol.species]` before
 * any subsequent suppression call can bounce state back. Returns `true` when
 * handled as a native Promise.
 * @param {unknown} value
 * @param {(() => unknown) | null} [onAfterThen=null]
 * @returns {boolean}
 */
function suppressApiNativePromiseRejection(value, onAfterThen = null) {
    if (!value || (typeof value !== "object" && typeof value !== "function")) return false;
    const observeAfterThen = typeof onAfterThen === "function" ? onAfterThen : null;
    const notifyAfterThen = () => {
        if (!observeAfterThen) return;
        try {
            observeAfterThen();
        } catch {
            // Best effort; ignore throwing post-then observer during suppression.
        }
    };
    for (let attempt = 0; attempt < 2; attempt += 1) {
        let chained;
        try {
            chained = Promise.prototype.then.call(
                value,
                () => {},
                () => {}
            );
        } catch {
            notifyAfterThen();
            // Retry once in case a one-shot throwing .constructor getter succeeds on read #2.
            continue;
        }
        notifyAfterThen();
        if (chained && chained !== value && (typeof chained === "object" || typeof chained === "function")) {
            for (let chainedAttempt = 0; chainedAttempt < 2; chainedAttempt += 1) {
                try {
                    Promise.prototype.then.call(
                        chained,
                        () => {},
                        () => {}
                    );
                    notifyAfterThen();
                    break;
                } catch {
                    notifyAfterThen();
                    // Retry once in case a one-shot throwing .constructor getter on the chained species Promise succeeds on read #2.
                }
            }
        }
        return true;
    }
    return false;
}

/**
 * Attaches handlers directly to a native Promise via `Promise.prototype.then`
 * without reading `.then`, observing ownership via optional `onAfterAttach`
 * before suppressing any rejected chained Promise and retrying once on catch
 * when a one-shot throwing `.constructor` getter succeeds on read #2. Returns
 * `true` when the handlers were attached.
 * @param {unknown} target
 * @param {(value: unknown) => unknown} onFulfilled
 * @param {(error: unknown) => unknown} onRejected
 * @param {{ onError?: (error: unknown) => void, shouldRetry?: () => boolean, onAfterAttach?: () => unknown } | null} [options=null]
 * @returns {boolean}
 */
function attachApiNativePromiseHandlers(target, onFulfilled, onRejected, options = null) {
    if (!target || (typeof target !== "object" && typeof target !== "function")) return false;
    const opts = options && (typeof options === "object" || typeof options === "function") ? options : null;
    const shouldRetry = opts && typeof opts.shouldRetry === "function" ? opts.shouldRetry : null;
    const onAfterAttach = opts && typeof opts.onAfterAttach === "function" ? opts.onAfterAttach : null;
    const onError = opts && typeof opts.onError === "function" ? opts.onError : null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
        if (attempt > 0 && shouldRetry) {
            try {
                if (!shouldRetry()) return false;
            } catch {
                return false;
            }
        }
        let chained;
        try {
            chained = Promise.prototype.then.call(target, onFulfilled, onRejected);
        } catch (error) {
            if (onError) {
                try {
                    onError(error);
                } catch {
                    // Best effort; ignore throwing error observer.
                }
            }
            if (onAfterAttach && (attempt === 1 || !shouldRetry)) {
                try {
                    onAfterAttach();
                } catch {
                    // Best effort; observe ownership changes from throwing constructors.
                }
            }
            // Retry once in case a one-shot throwing .constructor getter succeeds on read #2.
            continue;
        }
        if (onAfterAttach) {
            try {
                onAfterAttach();
            } catch {
                // Best effort; still suppress any chained rejection below.
            }
        }
        if (chained !== target) {
            suppressApiNativePromiseRejection(chained, onAfterAttach);
        }
        return true;
    }
    return false;
}

/**
 * Returns `true` when `then` is the native `Promise.prototype.then` from a
 * `Promise.prototype` on `target`'s prototype chain without invoking getters.
 * @param {unknown} target
 * @param {unknown} then
 * @returns {boolean}
 */
function isCrossRealmNativeApiPromiseThen(target, then) {
    if (typeof then !== "function") return false;
    try {
        if (!/^function\s+then\s*\(\s*\)\s*\{\s*\[native code\]\s*\}$/.test(Function.prototype.toString.call(then))) {
            return false;
        }
        let proto = Object.getPrototypeOf(target);
        for (let depth = 0; proto && depth < 16; depth += 1) {
            const desc = Object.getOwnPropertyDescriptor(proto, "then");
            if (desc) {
                if (!("value" in desc) || desc.value !== then) {
                    return false;
                }
                const tagDesc = Object.getOwnPropertyDescriptor(proto, Symbol.toStringTag);
                if (!tagDesc || !("value" in tagDesc) || tagDesc.value !== "Promise") {
                    return false;
                }
                const baseProto = Object.getPrototypeOf(proto);
                return Boolean(baseProto && Object.getPrototypeOf(baseProto) === null);
            }
            proto = Object.getPrototypeOf(proto);
        }
    } catch {
        // Ignore hostile prototypes or revoked Proxies.
    }
    return false;
}

/**
 * Awaits a value only while the caller still owns the operation, without
 * reading `.then` after supersession or leaking native Promise rejections
 * when `.then` is missing, throwing, or superseded. Resolves to `{ value }`
 * so plain objects and revoked Proxies are never passed back through
 * `Promise.resolve()` (which would re-read `.then` a second time).
 * When `options.fallbackNativePromise` is true and a native Promise's own
 * `.then` is not callable, awaits its real settlement via
 * `Promise.prototype.then` instead of resolving to `{ value: undefined }`.
 * When `options.settleSupersededNativePromise` is true and the value is
 * already superseded, still settles a native Promise via
 * `Promise.prototype.then` (without reading `.then`) so pre-response network
 * rejections are preserved while custom thenables skip `.then`.
 * @param {unknown} value
 * @param {() => boolean} isOwned
 * @param {{fallbackNativePromise?: boolean, settleSupersededNativePromise?: boolean}} [options]
 * @returns {Promise<{value: unknown, superseded?: boolean}>}
 */
function awaitOwnedApiValue(value, isOwned, options) {
    if (!value || (typeof value !== "object" && typeof value !== "function")) {
        let owned;
        try {
            owned = Boolean(isOwned());
        } catch (ownershipError) {
            return Promise.reject(ownershipError);
        }
        return Promise.resolve(owned ? { value } : { value, superseded: true });
    }
    /** @type {WeakSet<object>} */
    const supersededWrappers = new WeakSet();
    /** @type {Set<unknown>} */
    const ownershipErrors = new Set();
    let supersededObserved = false;
    const checkOwned = () => {
        if (supersededObserved) return false;
        const owned = Boolean(isOwned());
        if (!owned) {
            supersededObserved = true;
        }
        return owned;
    };
    /**
     * Awaits a native Promise directly via `Promise.prototype.then` without
     * reading own or prototype `.then` getters. Returns `null` for non-Promise
     * objects or hostile constructors.
     * @param {unknown} target
     * @param {(() => boolean) | null} [shouldRetry=null]
     * @param {boolean} [markSuperseded=false]
     * @param {(() => unknown) | null} [onAfterAttach=null]
     * @returns {{promise: Promise<{value: unknown, superseded?: boolean}>, markSuperseded: () => void, ignore: () => void} | null}
     */
    const awaitNativePromise = (target, shouldRetry = null, markSuperseded = false, onAfterAttach = null) => {
        /** @type {((res: {value: unknown, superseded?: boolean}) => void) | undefined} */
        let resolveNative;
        /** @type {((err: unknown) => void) | undefined} */
        let rejectNative;
        let effectiveMarkSuperseded = markSuperseded;
        let ignoreLateSettlement = false;
        const nativePromise = new Promise((resolve, reject) => {
            resolveNative = resolve;
            rejectNative = reject;
        });
        const attachOptions =
            shouldRetry || onAfterAttach
                ? {
                      ...(shouldRetry ? { shouldRetry } : null),
                      ...(onAfterAttach ? { onAfterAttach } : null),
                  }
                : null;
        if (
            attachApiNativePromiseHandlers(
                target,
                (resolved) => {
                    if (ignoreLateSettlement) return;
                    if (resolveNative) {
                        const wrapped = effectiveMarkSuperseded
                            ? { value: resolved, superseded: true }
                            : { value: resolved };
                        if (effectiveMarkSuperseded) {
                            supersededWrappers.add(wrapped);
                        }
                        resolveNative(wrapped);
                    }
                },
                (err) => {
                    if (ignoreLateSettlement) return;
                    if (rejectNative) rejectNative(err);
                },
                attachOptions
            )
        ) {
            return {
                promise: nativePromise,
                markSuperseded() {
                    effectiveMarkSuperseded = true;
                },
                ignore() {
                    ignoreLateSettlement = true;
                },
            };
        }
        return null;
    };
    const createCleanupOwnershipObserver = () => {
        let failed = false;
        /** @type {unknown} */
        let error;
        let superseded = false;
        const observe = () => {
            if (failed || superseded) return;
            try {
                if (!checkOwned()) {
                    superseded = true;
                }
            } catch (ownershipError) {
                ownershipErrors.add(ownershipError);
                failed = true;
                error = ownershipError;
            }
        };
        return {
            observe,
            hasFailed: () => failed,
            getError: () => error,
            isSuperseded: () => superseded || supersededObserved,
        };
    };
    const observeSupersededQuietly = () => {
        if (supersededObserved) return;
        try {
            checkOwned();
        } catch {
            // Defer throwing ownership errors to settlement.
        }
    };
    /**
     * @param {unknown} current
     * @returns {Promise<{value: unknown, superseded?: boolean}>}
     */
    const settleSupersededAfterCleanup = (current) => {
        if (options && options.settleSupersededNativePromise) {
            const attachedNative = awaitNativePromise(current, null, true);
            if (attachedNative) {
                return attachedNative.promise;
            }
        }
        const supersededResult = { value: undefined, superseded: true };
        supersededWrappers.add(supersededResult);
        return Promise.resolve(supersededResult);
    };
    /**
     * @param {unknown} current
     * @returns {Promise<{value: unknown, superseded?: boolean}>}
     */
    const settleSuperseded = (current) => {
        if (options && options.settleSupersededNativePromise) {
            const attachedNative = awaitNativePromise(current, null, true);
            if (attachedNative) {
                return attachedNative.promise;
            }
        }
        suppressApiNativePromiseRejection(current);
        const supersededResult = { value: undefined, superseded: true };
        supersededWrappers.add(supersededResult);
        return Promise.resolve(supersededResult);
    };
    /**
     * @param {unknown} current
     * @param {Set<unknown> | null} seen
     * @returns {Promise<{value: unknown, superseded?: boolean}>}
     */
    const awaitValue = (current, seen) => {
        if (!current || (typeof current !== "object" && typeof current !== "function")) {
            return Promise.resolve({ value: current });
        }
        let owned;
        try {
            owned = checkOwned();
        } catch (error) {
            ownershipErrors.add(error);
            suppressApiNativePromiseRejection(current);
            return Promise.reject(error);
        }
        if (!owned) {
            return settleSuperseded(current);
        }
        let then;
        try {
            then = /** @type {{then?: unknown}} */ (current).then;
        } catch (error) {
            let stillOwned;
            try {
                stillOwned = checkOwned();
            } catch (ownershipError) {
                ownershipErrors.add(ownershipError);
                suppressApiNativePromiseRejection(current);
                return Promise.reject(ownershipError);
            }
            if (!stillOwned) {
                return settleSuperseded(current);
            }
            const cleanupState = createCleanupOwnershipObserver();
            suppressApiNativePromiseRejection(current, cleanupState.observe);
            if (cleanupState.hasFailed()) {
                return Promise.reject(cleanupState.getError());
            }
            if (cleanupState.isSuperseded()) {
                return settleSupersededAfterCleanup(current);
            }
            return Promise.reject(error);
        }
        try {
            owned = checkOwned();
        } catch (error) {
            ownershipErrors.add(error);
            suppressApiNativePromiseRejection(current);
            return Promise.reject(error);
        }
        if (!owned) {
            return settleSuperseded(current);
        }
        if (typeof then !== "function") {
            if (options && options.fallbackNativePromise) {
                let ownershipFailed = false;
                /** @type {unknown} */
                let ownershipError;
                let supersededDuringAttach = false;
                const checkRetryOwned = () => {
                    if (ownershipFailed || supersededDuringAttach) return false;
                    try {
                        const stillOwned = checkOwned();
                        if (!stillOwned) {
                            supersededDuringAttach = true;
                        }
                        return stillOwned;
                    } catch (error) {
                        ownershipErrors.add(error);
                        ownershipFailed = true;
                        ownershipError = error;
                        return false;
                    }
                };
                const attachedNative = awaitNativePromise(current, checkRetryOwned, false, checkRetryOwned);
                if (attachedNative) {
                    if (ownershipFailed) {
                        attachedNative.ignore();
                        return Promise.reject(ownershipError);
                    }
                    if (supersededDuringAttach) {
                        if (options && options.settleSupersededNativePromise) {
                            attachedNative.markSuperseded();
                            return attachedNative.promise;
                        }
                        attachedNative.ignore();
                        const supersededResult = { value: undefined, superseded: true };
                        supersededWrappers.add(supersededResult);
                        return Promise.resolve(supersededResult);
                    }
                    return attachedNative.promise;
                }
                if (ownershipFailed) {
                    suppressApiNativePromiseRejection(current);
                    return Promise.reject(ownershipError);
                }
                if (supersededDuringAttach) {
                    return settleSuperseded(current);
                }
                let stillOwned;
                try {
                    stillOwned = checkOwned();
                } catch (error) {
                    ownershipErrors.add(error);
                    suppressApiNativePromiseRejection(current);
                    return Promise.reject(error);
                }
                if (!stillOwned) {
                    return settleSuperseded(current);
                }
            }
            const cleanupState = createCleanupOwnershipObserver();
            const isNativePromise = suppressApiNativePromiseRejection(current, cleanupState.observe);
            if (cleanupState.hasFailed()) {
                return Promise.reject(cleanupState.getError());
            }
            if (cleanupState.isSuperseded()) {
                return settleSupersededAfterCleanup(current);
            }
            if (isNativePromise) {
                const supersededResult = { value: undefined, superseded: true };
                supersededWrappers.add(supersededResult);
                return Promise.resolve(supersededResult);
            }
            return Promise.resolve({ value: current });
        }
        const isNativeThen = then === Promise.prototype.then || isCrossRealmNativeApiPromiseThen(current, then);
        if (isNativeThen) {
            let ownershipFailed = false;
            /** @type {unknown} */
            let ownershipError;
            let supersededDuringAttach = false;
            let ignoreLateSettlement = false;
            let markSuperseded = false;
            /** @type {unknown} */
            let attachError;
            let hasAttachError = false;
            const checkRetryOwned = () => {
                if (ownershipFailed || supersededDuringAttach) return false;
                try {
                    const stillOwned = checkOwned();
                    if (!stillOwned) {
                        supersededDuringAttach = true;
                    }
                    return stillOwned;
                } catch (error) {
                    ownershipErrors.add(error);
                    ownershipFailed = true;
                    ownershipError = error;
                    return false;
                }
            };
            /** @type {((res: {value: unknown, superseded?: boolean}) => void) | undefined} */
            let resolveNative;
            /** @type {((err: unknown) => void) | undefined} */
            let rejectNative;
            const nativePromise = new Promise((resolve, reject) => {
                resolveNative = resolve;
                rejectNative = reject;
            });
            if (
                attachApiNativePromiseHandlers(
                    current,
                    (resolved) => {
                        if (ignoreLateSettlement) return;
                        if (resolveNative) {
                            const wrapped = markSuperseded
                                ? { value: resolved, superseded: true }
                                : { value: resolved };
                            if (markSuperseded) {
                                supersededWrappers.add(wrapped);
                            }
                            resolveNative(wrapped);
                        }
                    },
                    (err) => {
                        if (ignoreLateSettlement) return;
                        if (rejectNative) rejectNative(err);
                    },
                    {
                        shouldRetry: checkRetryOwned,
                        onAfterAttach: checkRetryOwned,
                        onError: (error) => {
                            hasAttachError = true;
                            attachError = error;
                        },
                    }
                )
            ) {
                if (ownershipFailed) {
                    ignoreLateSettlement = true;
                    return Promise.reject(ownershipError);
                }
                if (supersededDuringAttach) {
                    if (options && options.settleSupersededNativePromise) {
                        markSuperseded = true;
                        return nativePromise;
                    }
                    ignoreLateSettlement = true;
                    const supersededResult = { value: undefined, superseded: true };
                    supersededWrappers.add(supersededResult);
                    return Promise.resolve(supersededResult);
                }
                return nativePromise;
            }
            if (ownershipFailed) {
                suppressApiNativePromiseRejection(current);
                return Promise.reject(ownershipError);
            }
            if (supersededDuringAttach) {
                return settleSuperseded(current);
            }
            let stillOwned;
            try {
                stillOwned = checkOwned();
            } catch (error) {
                ownershipErrors.add(error);
                suppressApiNativePromiseRejection(current);
                return Promise.reject(error);
            }
            if (!stillOwned) {
                return settleSuperseded(current);
            }
            const cleanupState = createCleanupOwnershipObserver();
            suppressApiNativePromiseRejection(current, cleanupState.observe);
            if (cleanupState.hasFailed()) {
                return Promise.reject(cleanupState.getError());
            }
            if (cleanupState.isSuperseded()) {
                return settleSupersededAfterCleanup(current);
            }
            return Promise.reject(hasAttachError ? attachError : new TypeError("Failed to attach Promise handlers"));
        }
        return new Promise((resolve, reject) => {
            let settled = false;
            let outerSettled = false;
            let inThenCall = true;
            /** @type {{kind: "primitive", resolved: unknown} | {kind: "superseded"} | {kind: "reject", error: unknown, isOwnershipError: boolean} | null} */
            let deferredSyncOutcome = null;
            /** @param {unknown} error */
            const rejectNow = (error) => {
                if (outerSettled) return;
                outerSettled = true;
                reject(error);
            };
            const resolveSupersededNow = () => {
                if (outerSettled) return;
                outerSettled = true;
                const supersededResult = { value: undefined, superseded: true };
                supersededWrappers.add(supersededResult);
                resolve(supersededResult);
            };
            /**
             * @param {unknown} target
             * @param {boolean} [alreadyCleanedNative=false]
             */
            const resolveSupersededTarget = (target, alreadyCleanedNative = false) => {
                const superseded = alreadyCleanedNative ? settleSupersededAfterCleanup(target) : settleSuperseded(target);
                const chainedSuperseded = Promise.prototype.then.call(
                    superseded,
                    (wrapped) => {
                        if (outerSettled) return;
                        outerSettled = true;
                        resolve(wrapped);
                    },
                    (supErr) => {
                        rejectNow(supErr);
                    }
                );
                if (chainedSuperseded !== superseded) {
                    suppressApiNativePromiseRejection(chainedSuperseded);
                }
            };
            /** @param {unknown} resolved */
            const finish = (resolved) => {
                if (settled) return;
                settled = true;
                if (outerSettled) {
                    suppressApiNativePromiseRejection(resolved);
                    return;
                }
                if (resolved && (typeof resolved === "object" || typeof resolved === "function")) {
                    if (resolved === current || (seen && seen.has(resolved))) {
                        let stillOwned;
                        try {
                            stillOwned = checkOwned();
                        } catch (ownershipError) {
                            ownershipErrors.add(ownershipError);
                            if (inThenCall) {
                                deferredSyncOutcome = {
                                    kind: "reject",
                                    error: ownershipError,
                                    isOwnershipError: true,
                                };
                            } else {
                                rejectNow(ownershipError);
                            }
                            return;
                        }
                        if (!stillOwned) {
                            if (inThenCall) {
                                deferredSyncOutcome = { kind: "superseded" };
                            } else if (options && options.settleSupersededNativePromise) {
                                resolveSupersededTarget(current);
                            } else {
                                resolveSupersededNow();
                            }
                            return;
                        }
                        const cycleError = new TypeError("Chaining cycle detected for thenable");
                        if (inThenCall) {
                            deferredSyncOutcome = { kind: "reject", error: cycleError, isOwnershipError: false };
                        } else {
                            rejectNow(cycleError);
                        }
                        return;
                    }
                    const nextSeen = seen ? new Set(seen) : new Set([current]);
                    nextSeen.add(resolved);
                    try {
                        const nested = awaitValue(resolved, nextSeen);
                        const chainedNested = Promise.prototype.then.call(
                            nested,
                            (wrapped) => {
                                if (outerSettled) return;
                                const wasSuperseded = Boolean(
                                    wrapped && typeof wrapped === "object" && supersededWrappers.has(wrapped)
                                );
                                if (!wasSuperseded && supersededObserved) {
                                    resolveSupersededNow();
                                    return;
                                }
                                outerSettled = true;
                                resolve(wrapped);
                            },
                            (error) => {
                                if (outerSettled) return;
                                if (
                                    supersededObserved &&
                                    !ownershipErrors.has(error) &&
                                    !(options && options.settleSupersededNativePromise)
                                ) {
                                    resolveSupersededNow();
                                    return;
                                }
                                rejectNow(error);
                            }
                        );
                        if (chainedNested !== nested) {
                            suppressApiNativePromiseRejection(chainedNested);
                        }
                    } catch (error) {
                        suppressApiNativePromiseRejection(resolved);
                        rejectNow(error);
                    }
                    return;
                }
                let stillOwned;
                try {
                    stillOwned = checkOwned();
                } catch (ownershipError) {
                    ownershipErrors.add(ownershipError);
                    if (inThenCall) {
                        deferredSyncOutcome = { kind: "reject", error: ownershipError, isOwnershipError: true };
                    } else {
                        rejectNow(ownershipError);
                    }
                    return;
                }
                if (!stillOwned) {
                    if (inThenCall) {
                        deferredSyncOutcome = { kind: "superseded" };
                    } else if (options && options.settleSupersededNativePromise) {
                        resolveSupersededTarget(current);
                    } else {
                        resolveSupersededNow();
                    }
                    return;
                }
                if (inThenCall) {
                    deferredSyncOutcome = { kind: "primitive", resolved };
                    return;
                }
                outerSettled = true;
                resolve({ value: resolved });
            };
            /** @param {unknown} error */
            const fail = (error) => {
                if (settled) return;
                settled = true;
                if (outerSettled) return;
                let stillOwned;
                try {
                    stillOwned = checkOwned();
                } catch (ownershipError) {
                    ownershipErrors.add(ownershipError);
                    if (inThenCall) {
                        deferredSyncOutcome = { kind: "reject", error: ownershipError, isOwnershipError: true };
                    } else {
                        rejectNow(ownershipError);
                    }
                    return;
                }
                if (!stillOwned) {
                    if (inThenCall) {
                        deferredSyncOutcome = { kind: "superseded" };
                    } else if (options && options.settleSupersededNativePromise) {
                        resolveSupersededTarget(current);
                    } else {
                        resolveSupersededNow();
                    }
                    return;
                }
                if (inThenCall) {
                    deferredSyncOutcome = { kind: "reject", error, isOwnershipError: false };
                    return;
                }
                rejectNow(error);
            };
            const getDeferredSyncOutcome = () => deferredSyncOutcome;
            const isDeferredOwnershipError = () =>
                Boolean(
                    deferredSyncOutcome &&
                        deferredSyncOutcome.kind === "reject" &&
                        deferredSyncOutcome.isOwnershipError
                );
            /**
             * Flushes any synchronous `finish(primitive)` / `fail()` outcome
             * captured during `then.call()` after post-`then.call()` ownership
             * and suppression have been observed. Returns `true` when `current`
             * was already handled by `resolveSupersededTarget()`.
             * @param {boolean} [alreadyCleanedNative=false]
             * @returns {boolean}
             */
            const flushDeferredSyncOutcome = (alreadyCleanedNative = false) => {
                const outcome = deferredSyncOutcome;
                deferredSyncOutcome = null;
                if (!outcome) return false;
                if (outcome.kind === "reject" && outcome.isOwnershipError) {
                    rejectNow(outcome.error);
                    return false;
                }
                if (outcome.kind === "superseded" || supersededObserved) {
                    if (options && options.settleSupersededNativePromise) {
                        resolveSupersededTarget(current, alreadyCleanedNative);
                        return true;
                    }
                    resolveSupersededNow();
                    return false;
                }
                if (outcome.kind === "reject") {
                    rejectNow(outcome.error);
                    return false;
                }
                outerSettled = true;
                resolve({ value: outcome.resolved });
                return false;
            };
            let chained;
            try {
                chained = then.call(current, finish, fail);
            } catch (error) {
                inThenCall = false;
                if (!settled) {
                    let stillOwned;
                    try {
                        stillOwned = checkOwned();
                    } catch (ownershipError) {
                        ownershipErrors.add(ownershipError);
                        settled = true;
                        suppressApiNativePromiseRejection(current);
                        rejectNow(ownershipError);
                        return;
                    }
                    if (!stillOwned) {
                        settled = true;
                        resolveSupersededTarget(current);
                        return;
                    }
                    settled = true;
                    const cleanupState = createCleanupOwnershipObserver();
                    suppressApiNativePromiseRejection(current, cleanupState.observe);
                    if (cleanupState.hasFailed()) {
                        rejectNow(cleanupState.getError());
                        return;
                    }
                    if (cleanupState.isSuperseded()) {
                        resolveSupersededTarget(current, true);
                        return;
                    }
                    rejectNow(error);
                    return;
                }
                if (!isDeferredOwnershipError()) {
                    try {
                        checkOwned();
                    } catch (ownershipError) {
                        ownershipErrors.add(ownershipError);
                        deferredSyncOutcome = null;
                        suppressApiNativePromiseRejection(current);
                        rejectNow(ownershipError);
                        return;
                    }
                }
                if (isDeferredOwnershipError()) {
                    flushDeferredSyncOutcome(false);
                    suppressApiNativePromiseRejection(current);
                    return;
                }
                const pendingOutcome = getDeferredSyncOutcome();
                if (pendingOutcome) {
                    if (
                        options &&
                        options.settleSupersededNativePromise &&
                        (pendingOutcome.kind === "superseded" || supersededObserved)
                    ) {
                        if (!flushDeferredSyncOutcome(false)) {
                            suppressApiNativePromiseRejection(current);
                        }
                        return;
                    }
                    const cleanupState = createCleanupOwnershipObserver();
                    suppressApiNativePromiseRejection(current, cleanupState.observe);
                    if (cleanupState.hasFailed()) {
                        deferredSyncOutcome = null;
                        rejectNow(cleanupState.getError());
                        return;
                    }
                    flushDeferredSyncOutcome(true);
                    return;
                }
                suppressApiNativePromiseRejection(current, observeSupersededQuietly);
                return;
            }
            inThenCall = false;
            if (!isDeferredOwnershipError()) {
                try {
                    checkOwned();
                } catch (ownershipError) {
                    ownershipErrors.add(ownershipError);
                    deferredSyncOutcome = null;
                    rejectNow(ownershipError);
                    suppressApiNativePromiseRejection(current);
                    if (chained !== current) {
                        suppressApiNativePromiseRejection(chained);
                    }
                    return;
                }
            }
            if (isDeferredOwnershipError()) {
                flushDeferredSyncOutcome(false);
                suppressApiNativePromiseRejection(current);
                if (chained !== current) {
                    suppressApiNativePromiseRejection(chained);
                }
                return;
            }
            const pendingOutcome = getDeferredSyncOutcome();
            if (pendingOutcome) {
                if (
                    options &&
                    options.settleSupersededNativePromise &&
                    (pendingOutcome.kind === "superseded" || supersededObserved)
                ) {
                    if (chained !== current) {
                        suppressApiNativePromiseRejection(chained);
                    }
                    if (!flushDeferredSyncOutcome(false)) {
                        suppressApiNativePromiseRejection(current);
                    }
                    return;
                }
                const cleanupState = createCleanupOwnershipObserver();
                suppressApiNativePromiseRejection(current, cleanupState.observe);
                if (chained !== current) {
                    suppressApiNativePromiseRejection(chained, cleanupState.observe);
                }
                if (cleanupState.hasFailed()) {
                    deferredSyncOutcome = null;
                    rejectNow(cleanupState.getError());
                    return;
                }
                flushDeferredSyncOutcome(true);
                return;
            }
            suppressApiNativePromiseRejection(current, observeSupersededQuietly);
            if (chained !== current) {
                suppressApiNativePromiseRejection(chained, observeSupersededQuietly);
            }
        });
    };
    return awaitValue(value, null);
}

/**
 * Invokes `fn` and routes both synchronous throws and async thenable rejections
 * to `onError` at most once. Returns `false` if `onError` already ran
 * synchronously (e.g. a synchronous throw or synchronous thenable rejection),
 * `true` otherwise. When `shouldAttachThen` is supplied and returns `false`
 * after `fn()` returns (or before an async rejection settles), skips reading
 * `result.then` (suppressing native Promise rejections) and suppresses stale
 * rejection errors.
 * @param {() => unknown} fn
 * @param {(error: unknown) => void} onError
 * @param {(() => boolean) | null} [shouldAttachThen]
 * @returns {boolean}
 */
function runWithErrorHandler(fn, onError, shouldAttachThen = null) {
    let handled = false;
    /** @param {unknown} error */
    const handleOnce = (error) => {
        if (handled) return;
        handled = true;
        if (typeof onError !== "function") return;
        try {
            suppressApiNativePromiseRejection(onError(error));
        } catch {
            // Best effort; ignore throwing onError handlers.
        }
    };
    let superseded = false;
    const isOwned = () => {
        if (superseded) return false;
        if (typeof shouldAttachThen !== "function") return true;
        try {
            if (!shouldAttachThen()) {
                superseded = true;
                return false;
            }
            return true;
        } catch {
            superseded = true;
            return false;
        }
    };
    let result;
    try {
        result = fn();
    } catch (error) {
        handleOnce(error);
        return false;
    }
    if (result && (typeof result === "object" || typeof result === "function")) {
        if (!isOwned()) {
            suppressApiNativePromiseRejection(result);
            return !handled;
        }
        try {
            const then = /** @type {{then?: unknown}} */ (result).then;
            if (!isOwned()) {
                suppressApiNativePromiseRejection(result);
                return !handled;
            }
            /** @param {unknown} error */
            const handleRejection = (error) => {
                if (!isOwned()) return;
                handleOnce(error);
            };
            const isNativeThen =
                typeof then === "function" &&
                (then === Promise.prototype.then || isCrossRealmNativeApiPromiseThen(result, then));
            if (isNativeThen) {
                /** @type {unknown} */
                let attachError;
                let hasAttachError = false;
                if (
                    !attachApiNativePromiseHandlers(result, () => {}, handleRejection, {
                        shouldRetry: isOwned,
                        onAfterAttach: isOwned,
                        onError: (error) => {
                            hasAttachError = true;
                            attachError = error;
                        },
                    })
                ) {
                    const stillOwned = isOwned();
                    suppressApiNativePromiseRejection(result, isOwned);
                    if (!stillOwned || !isOwned()) return !handled;
                    handleOnce(hasAttachError ? attachError : new TypeError("Failed to attach Promise handlers"));
                    return false;
                }
            } else if (typeof then === "function") {
                const chained = then.call(result, () => {}, handleRejection);
                isOwned();
                suppressApiNativePromiseRejection(result, isOwned);
                if (chained !== result) {
                    suppressApiNativePromiseRejection(chained, isOwned);
                }
            } else if (
                !attachApiNativePromiseHandlers(result, () => {}, handleRejection, {
                    shouldRetry: isOwned,
                    onAfterAttach: isOwned,
                })
            ) {
                // Non-Promise value or hostile constructor: fall back to no-op suppression.
                isOwned();
                suppressApiNativePromiseRejection(result, isOwned);
            }
        } catch (error) {
            const stillOwned = isOwned();
            suppressApiNativePromiseRejection(result, isOwned);
            if (!stillOwned || !isOwned()) return !handled;
            handleOnce(error);
            return false;
        }
    }
    return !handled;
}

/**
 * Calls `console[method](...args)` on a best-effort basis without letting a
 * missing, non-object, or throwing `console` / method abort callers or teardown.
 * Passes `onAfterThen` to `suppressApiNativePromiseRejection()` so callers can
 * observe state changes caused by `.constructor` / `[Symbol.species]` before
 * chained suppression can bounce state back.
 * @param {"log" | "warn" | "error"} method
 * @param {(() => unknown) | null} onAfterThen
 * @param {...unknown} args
 */
function callApiConsoleQuietlyWithObserver(method, onAfterThen, ...args) {
    try {
        const consoleObj = console;
        if (!consoleObj || (typeof consoleObj !== "object" && typeof consoleObj !== "function")) {
            return;
        }
        const fn = consoleObj[method];
        if (typeof fn === "function") {
            suppressApiNativePromiseRejection(fn.apply(consoleObj, args), onAfterThen);
        }
    } catch {
        // Best effort; ignore missing or throwing console methods.
    }
}

/**
 * Calls `console[method](...args)` on a best-effort basis without letting a
 * missing, non-object, or throwing `console` / method abort callers or teardown.
 * @param {"log" | "warn" | "error"} method
 * @param {...unknown} args
 */
function callApiConsoleQuietly(method, ...args) {
    callApiConsoleQuietlyWithObserver(method, null, ...args);
}

/** @param {...unknown} args */
function logApiQuietly(...args) {
    callApiConsoleQuietly("log", ...args);
}

/** @param {...unknown} args */
function warnApiQuietly(...args) {
    callApiConsoleQuietly("warn", ...args);
}

/** @param {...unknown} args */
function errorApiQuietly(...args) {
    callApiConsoleQuietly("error", ...args);
}

/**
 * Reads and calls a user-provided callback property on `receiver`, ignoring
 * non-function overrides and catching throwing getters, synchronous throws, or
 * rejected promises so callback failures cannot break cleanup or emit unhandled
 * rejections. When `canInvoke` is supplied, checks it before reading the
 * property and re-checks it after the read (and on getter throws) so a
 * superseded lifecycle never reads or logs a stale callback error.
 * @param {object} receiver
 * @param {string} propertyName
 * @param {(() => boolean) | null} canInvoke
 * @param {...*} args
 */
function invokeApiCallbackIf(receiver, propertyName, canInvoke, ...args) {
    if (typeof canInvoke === "function" && !canInvoke()) {
        return;
    }
    let invoked = false;
    runWithErrorHandler(
        () => {
            const callback = /** @type {Record<string, unknown>} */ (receiver)[propertyName];
            if (typeof canInvoke === "function" && !canInvoke()) {
                return undefined;
            }
            if (typeof callback === "function") {
                invoked = true;
                return callback.apply(receiver, args);
            }
            return undefined;
        },
        (error) => {
            if (!invoked && typeof canInvoke === "function" && !canInvoke()) {
                return;
            }
            errorApiQuietly(`Error in ${formatApiLabel(propertyName)} callback:`, error);
        },
        canInvoke
    );
}

/**
 * Aborts an AbortController-like object without letting a throwing getter or
 * `abort()` implementation escape preparation or teardown.
 * @param {unknown} controller
 * @param {(() => boolean) | null} [isStillOwned=null]
 */
function abortControllerSafely(controller, isStillOwned = null) {
    if (!controller || typeof controller !== "object") return;
    markAbortedPrepareController(controller);
    try {
        const abort = /** @type {{abort?: unknown}} */ (controller).abort;
        if (typeof abort === "function") {
            abort.call(controller);
        }
    } catch (error) {
        let logError = true;
        if (typeof isStillOwned === "function") {
            try {
                logError = Boolean(isStillOwned());
            } catch {
                logError = true;
            }
        }
        if (logError) {
            warnApiQuietly("Error aborting prepare controller:", error);
        }
    }
}

/**
 * Clears `target[key]` to `null` when its current value equals `expectedValue`
 * or cannot be read (throwing getter), while preserving readable replacement
 * values and skipping the read/write when `shouldClearAfterRead()` is already
 * false on entry or flips false during the read. Returns `true` when the slot
 * no longer holds `expectedValue` (either replaced, superseded, or cleared
 * without throwing) and `false` if clearing threw.
 * @param {object} target
 * @param {string} key
 * @param {*} expectedValue
 * @param {(() => boolean) | null} [shouldClearAfterRead=null]
 * @returns {boolean}
 */
function clearOwnedApiField(target, key, expectedValue, shouldClearAfterRead = null) {
    if (typeof shouldClearAfterRead === "function" && !shouldClearAfterRead()) return true;
    let shouldClear = true;
    try {
        shouldClear = /** @type {Record<string, unknown>} */ (target)[key] === expectedValue;
    } catch {
        // Getter threw after an assignment attempt; clear the backing field best-effort.
    }
    if (!shouldClear || (typeof shouldClearAfterRead === "function" && !shouldClearAfterRead())) return true;
    try {
        /** @type {Record<string, unknown>} */ (target)[key] = null;
        return true;
    } catch {
        // Best effort; never mask results or errors.
        return false;
    }
}

/** @type {typeof TextEncoder | null} */
let cachedTextEncoderCtor = null;
/** @type {TextEncoder | null} */
let cachedTextEncoder = null;

/**
 * Measures the UTF-8 byte length of a string using `TextEncoder` when
 * available, falling back to `Blob` and finally UTF-16 code unit length when
 * neither global is usable (e.g. non-DOM realms).
 * @param {string} value
 * @returns {number}
 */
function stringByteSize(value) {
    try {
        const TextEncoderCtor = TextEncoder;
        if (typeof TextEncoderCtor === "function") {
            if (cachedTextEncoderCtor !== TextEncoderCtor || !cachedTextEncoder) {
                cachedTextEncoder = new TextEncoderCtor();
                cachedTextEncoderCtor = TextEncoderCtor;
            }
            const byteLength = cachedTextEncoder.encode(value)?.byteLength;
            if (typeof byteLength === "number" && Number.isFinite(byteLength) && byteLength >= 0) {
                return byteLength;
            }
        }
    } catch {
        cachedTextEncoder = null;
        cachedTextEncoderCtor = null;
    }
    try {
        const BlobCtor = Blob;
        if (typeof BlobCtor === "function") {
            const size = new BlobCtor([value]).size;
            if (typeof size === "number" && Number.isFinite(size) && size >= 0) {
                return size;
            }
        }
    } catch {
        // Fall through when Blob is unavailable or not a working constructor.
    }
    return value.length;
}

/**
 * Counts `_closeWebRtcManager()` calls per instance (works on frozen instances)
 * so fallback error teardown closes WebRTC when an overridden fallback threw
 * before doing so, without double-closing when it already did.
 * @type {WeakMap<object, number>}
 */
const webRtcCloseCounts = new WeakMap();

/**
 * @param {unknown} instance
 * @returns {number}
 */
function getWebRtcCloseCount(instance) {
    if (!instance || (typeof instance !== "object" && typeof instance !== "function")) {
        return 0;
    }
    return webRtcCloseCounts.get(instance) || 0;
}

/**
 * @param {unknown} instance
 */
function recordWebRtcClose(instance) {
    if (!instance || (typeof instance !== "object" && typeof instance !== "function")) {
        return;
    }
    webRtcCloseCounts.set(instance, (webRtcCloseCounts.get(instance) || 0) + 1);
}

/**
 * Counts `resume()` invocations per instance that have either started a new
 * attempt or torn down and reported a pre-prepare failure (works on frozen
 * instances, unreadable `connectAttempt` getters, and non-object errors) so
 * `webSocket.onclose`'s `onReconnectNeeded` error handler does not
 * double-report when `onReconnectNeeded` returns `api.resume()`.
 * @type {WeakMap<object, number>}
 */
const resumeHandledCounts = new WeakMap();

/**
 * @param {unknown} instance
 * @returns {number}
 */
function getResumeHandledCount(instance) {
    if (!instance || (typeof instance !== "object" && typeof instance !== "function")) {
        return 0;
    }
    return resumeHandledCounts.get(instance) || 0;
}

/**
 * @param {unknown} instance
 */
function recordResumeHandled(instance) {
    if (!instance || (typeof instance !== "object" && typeof instance !== "function")) {
        return;
    }
    resumeHandledCounts.set(instance, (resumeHandledCounts.get(instance) || 0) + 1);
}

/**
 * Invokes the prototype fallback of a teardown or bandwidth helper directly,
 * without re-invoking an instance override that already threw.
 * @param {GeminiLiveAPI} instance
 * @param {"clearSetupTimer" | "stopUpdateBandwidthUsage" | "clearIdleTimer" | "_closeWebRtcManager" | "cancelPrepare" | "_setBandwidthText" | "_teardownSession" | "_teardownSessionQuietly" | "disconnect" | "abandonSession" | "_reportError" | "_reportIdleTimeout"} methodName
 * @param {unknown[]} args
 * @returns {boolean} Whether the prototype fallback ran without throwing and did not return false.
 */
function runGeminiTeardownFallback(instance, methodName, ...args) {
    const fallback = /** @type {any} */ (GeminiLiveAPI.prototype)[methodName];
    if (typeof fallback !== "function") {
        return false;
    }
    try {
        return fallback.apply(instance, args) !== false;
    } catch {
        // Best effort; never let a teardown failure abort remaining cleanup.
        return false;
    }
}

/**
 * Clears a timeout handle best-effort without letting a throwing `clearTimeout`
 * mask an error or abort rollback.
 * @param {ReturnType<typeof setTimeout> | null | undefined} timer
 */
function clearTimeoutQuietly(timer) {
    if (timer === null || timer === undefined) return;
    try {
        clearTimeout(timer);
    } catch {
        // Best effort; never mask errors or abort rollback.
    }
}

/**
 * Clears an interval handle best-effort without letting a throwing
 * `clearInterval` mask an error or abort rollback.
 * @param {ReturnType<typeof setInterval> | null | undefined} interval
 */
function clearIntervalQuietly(interval) {
    if (interval === null || interval === undefined) return;
    try {
        clearInterval(interval);
    } catch {
        // Best effort; never mask errors or abort rollback.
    }
}

/**
 * @param {WeakMap<object, number>} map
 * @param {unknown} instance
 * @returns {number}
 */
function getApiCounter(map, instance) {
    if (!instance || (typeof instance !== "object" && typeof instance !== "function")) {
        return 0;
    }
    return map.get(instance) || 0;
}

/**
 * @param {WeakMap<object, number>} map
 * @param {unknown} instance
 * @returns {number}
 */
function bumpApiCounter(map, instance) {
    if (!instance || (typeof instance !== "object" && typeof instance !== "function")) {
        return 0;
    }
    const next = (map.get(instance) || 0) + 1;
    map.set(instance, next);
    return next;
}

/**
 * Counts session teardown / disconnect runs per instance so active setup and
 * timer-arming calls detect re-entrant teardown even on frozen instances.
 * @type {WeakMap<object, number>}
 */
const sessionTeardownCounts = new WeakMap();

/**
 * Counts `setupWebSocketToService()` and WebSocket-superseding transitions per
 * instance so an outer setup call rolls back instead of clobbering a newer one.
 * @type {WeakMap<object, number>}
 */
const setupWsAttemptCounts = new WeakMap();

/**
 * Counts `clearSetupTimer()` runs per instance.
 * @type {WeakMap<object, number>}
 */
const setupTimerClearCounts = new WeakMap();

/**
 * Counts `setupTimer` arming attempts per instance.
 * @type {WeakMap<object, number>}
 */
const setupTimerArmCounts = new WeakMap();

/**
 * Counts `clearIdleTimer()` runs per instance.
 * @type {WeakMap<object, number>}
 */
const idleTimerClearCounts = new WeakMap();

/**
 * Counts `startIdleTimer()` invocations per instance.
 * @type {WeakMap<object, number>}
 */
const idleTimerStartCounts = new WeakMap();

/**
 * Counts `idleTimer` arming attempts per instance.
 * @type {WeakMap<object, number>}
 */
const idleTimerArmCounts = new WeakMap();

/**
 * Counts `noteActivity()` invocations per instance so a re-entrant `noteActivity()`
 * or teardown inside `performance.now()` is not overwritten by an outer call.
 * @type {WeakMap<object, number>}
 */
const activityNoteCounts = new WeakMap();

/**
 * Counts `takeAutoResume()` invocations per instance so a re-entrant
 * `takeAutoResume()` or session reset inside `autoResumeTimes` / `performance.now()`
 * is not overwritten by an outer call.
 * @type {WeakMap<object, number>}
 */
const autoResumeAttemptCounts = new WeakMap();

/**
 * Counts `stopUpdateBandwidthUsage()` runs per instance.
 * @type {WeakMap<object, number>}
 */
const bandwidthStopCounts = new WeakMap();

/**
 * Counts `updateBandwidthUsage()` arming attempts per instance.
 * @type {WeakMap<object, number>}
 */
const bandwidthArmCounts = new WeakMap();

/**
 * Counts `bandwidthText` updates via `GeminiLiveAPI.prototype._setBandwidthText()`
 * per instance so `runGeminiTeardownMethodIf()` does not duplicate a DOM write
 * when a `_setBandwidthText` override delegates to the prototype and then throws.
 * @type {WeakMap<object, number>}
 */
const bandwidthTextCounts = new WeakMap();

/**
 * Counts `GeminiLiveAPI.prototype.abandonSession()` runs per instance so
 * `runGeminiTeardownMethodIf()` does not send a duplicate disconnect POST when
 * an `abandonSession` override delegates to the prototype and then throws.
 * @type {WeakMap<object, number>}
 */
const abandonSessionCounts = new WeakMap();

/**
 * Counts `GeminiLiveAPI.prototype._reportError()` runs per instance so
 * `runGeminiTeardownMethodIf()` does not double-report when a `_reportError`
 * override delegates to the prototype and then throws.
 * @type {WeakMap<object, number>}
 */
const reportErrorCounts = new WeakMap();

/**
 * Counts `GeminiLiveAPI.prototype._reportIdleTimeout()` runs per instance so
 * `runGeminiTeardownMethodIf()` does not double-report when a
 * `_reportIdleTimeout` override delegates to the prototype and then throws.
 * @type {WeakMap<object, number>}
 */
const reportIdleTimeoutCounts = new WeakMap();

/**
 * Monotonic generation counter and active per-ID / per-element ownership maps
 * for `_setBandwidthText()`, so a stale outer DOM lookup never overwrites a
 * newer re-entrant write to the same ID or element.
 */
let bandwidthTextUpdateCounter = 0;
/** @type {Map<string, number>} */
const activeBandwidthTextById = new Map();
/** @type {WeakMap<object, number>} */
const bandwidthTextGenerationByElement = new WeakMap();

/**
 * Counts `cancelPrepare()` runs per instance so active `prepare()` and
 * `resume()` calls detect re-entrant cancellation even on frozen instances.
 * @type {WeakMap<object, number>}
 */
const cancelPrepareCounts = new WeakMap();

/**
 * Counts `prepare()` invocations per instance so an outer `prepare()` detects
 * a nested `prepare()` replacement across re-entrant callbacks.
 * @type {WeakMap<object, number>}
 */
const prepareAttemptCounts = new WeakMap();

/**
 * Counts successful `GeminiLiveAPI.prototype.prepare()` completions per
 * instance so `connect()` and `resume()` know when a custom `prepare` override
 * threw after the backend session record was already created.
 * @type {WeakMap<object, number>}
 */
const prepareSuccessCounts = new WeakMap();

/**
 * Counts `connect()` and `resume()` invocations per instance so an outer
 * pre-prepare or post-prepare step detects a nested session start even when
 * `connectAttempt` is frozen or unreadable.
 * @type {WeakMap<object, number>}
 */
const sessionStartCounts = new WeakMap();

/**
 * Counts `connectAttempt` claim/bump transitions per instance so recovery from
 * deleted, non-numeric, non-finite, or precision-saturated `connectAttempt`
 * values stays monotonic and re-entrant transitions inside custom getters are
 * never overwritten by a stale outer write.
 * @type {WeakMap<object, number>}
 */
const connectAttemptCounts = new WeakMap();

/**
 * Computes the next finite monotonic `connectAttempt` number, recovering from
 * deleted, non-numeric, non-finite, or precision-saturated (`raw + 1 === raw`)
 * values via the private monotonic counter `count`.
 * @param {unknown} raw
 * @param {number} count
 * @returns {number}
 */
function nextApiAttemptValue(raw, count) {
    const base = typeof raw === "number" && Number.isFinite(raw) && raw + 1 !== raw ? raw : count - 1;
    return base + 1;
}

/**
 * Advances `target.connectAttempt` to a finite monotonic number, skipping the
 * write if a re-entrant transition or `shouldWrite()` superseded this claim
 * while reading `target.connectAttempt`.
 * @param {GeminiLiveAPI} target
 * @param {(() => boolean) | null} [shouldWrite]
 * @returns {number}
 */
function claimApiConnectAttempt(target, shouldWrite) {
    "use strict";
    const count = bumpApiCounter(connectAttemptCounts, target);
    const raw = target.connectAttempt;
    const next = nextApiAttemptValue(raw, count || 1);
    if (
        (count !== 0 && getApiCounter(connectAttemptCounts, target) !== count) ||
        (typeof shouldWrite === "function" && !shouldWrite())
    ) {
        return next;
    }
    target.connectAttempt = next;
    return next;
}

/**
 * Counts active `webSocket.onclose` runs per instance so `connect()` and
 * `resume()` do not arm `idleTimer` after a synchronous close inside
 * `openPreparedWebSocket()`.
 * @type {WeakMap<object, number>}
 */
const wsCloseCounts = new WeakMap();

/**
 * Counts throws rethrown from `openPreparedWebSocket()` or
 * `_startIdleTimerForSession()` after the call was already superseded, so
 * `resume()` can settle cleanly without swallowing genuine open/timer errors.
 * @type {WeakMap<object, number>}
 */
const supersededErrorCounts = new WeakMap();

/**
 * Counts throws rethrown from `prepare()`, `openPreparedWebSocket()`, or
 * `_startIdleTimerForSession()` after the prototype catch already abandoned,
 * tore down, and reported the failure, so `connect()` and `resume()` handle
 * pre-entry or custom-override throws without double-reporting prototype ones.
 * @type {WeakMap<object, number>}
 */
const handledSessionErrorCounts = new WeakMap();

/**
 * Counts `disconnect()` runs per instance so error/teardown pairs that call
 * `_teardownSessionQuietly()` detect a re-entrant `disconnect()` even on
 * frozen instances.
 * @type {WeakMap<object, number>}
 */
const disconnectCounts = new WeakMap();

/**
 * Counts nested (re-entrant) `disconnect()` or `_teardownSession()` runs per
 * instance so error/idle-timeout teardown pairs detect re-entrant teardown
 * without false positives from sequential prototype fallbacks.
 * @type {WeakMap<object, number>}
 */
const reentrantTeardownCounts = new WeakMap();

/**
 * Tracks active `disconnect()` nesting depth per instance.
 * @type {WeakMap<object, number>}
 */
const disconnectDepths = new WeakMap();

/**
 * Tracks active `_teardownSession()` nesting depth per instance.
 * @type {WeakMap<object, number>}
 */
const teardownDepths = new WeakMap();

/**
 * Enters a teardown nesting depth counter for `instance`, recording a
 * re-entrant teardown if already active.
 * @param {WeakMap<object, number>} depthMap
 * @param {unknown} instance
 * @returns {number}
 */
function enterApiDepth(depthMap, instance) {
    if (!instance || (typeof instance !== "object" && typeof instance !== "function")) {
        return 0;
    }
    const prev = depthMap.get(instance) || 0;
    if (prev > 0) {
        bumpApiCounter(reentrantTeardownCounts, instance);
    }
    depthMap.set(instance, prev + 1);
    return prev;
}

/**
 * Restores a teardown nesting depth counter for `instance`.
 * @param {WeakMap<object, number>} depthMap
 * @param {unknown} instance
 * @param {number} prev
 */
function exitApiDepth(depthMap, instance, prev) {
    if (!instance || (typeof instance !== "object" && typeof instance !== "function")) {
        return;
    }
    if (prev === 0) {
        depthMap.delete(instance);
    } else {
        depthMap.set(instance, prev);
    }
}

/**
 * Captures WeakMap lifecycle counters before an error/idle teardown call so
 * trailing error/idle-timeout reporting can bail if teardown re-entrantly
 * started a replacement session or triggered a nested disconnect/teardown.
 * @param {unknown} instance
 */
function snapshotTeardownLifecycle(instance) {
    return {
        start: getApiCounter(sessionStartCounts, instance),
        prepare: getApiCounter(prepareAttemptCounts, instance),
        setupWs: getApiCounter(setupWsAttemptCounts, instance),
        wsClose: getApiCounter(wsCloseCounts, instance),
        cancel: getApiCounter(cancelPrepareCounts, instance),
        disconnect: getApiCounter(disconnectCounts, instance),
        reentrantTeardown: getApiCounter(reentrantTeardownCounts, instance),
        idleStart: getApiCounter(idleTimerStartCounts, instance),
    };
}

/**
 * @param {unknown} instance
 * @param {ReturnType<typeof snapshotTeardownLifecycle>} snap
 * @param {{ allowDisconnect?: boolean, checkIdleStart?: boolean }} [options]
 * @returns {boolean}
 */
function isSupersededAfterTeardown(
    instance,
    snap,
    { allowDisconnect = false, checkIdleStart = false } = {}
) {
    if (
        getApiCounter(sessionStartCounts, instance) !== snap.start ||
        getApiCounter(prepareAttemptCounts, instance) !== snap.prepare ||
        getApiCounter(setupWsAttemptCounts, instance) !== snap.setupWs ||
        getApiCounter(wsCloseCounts, instance) !== snap.wsClose ||
        getApiCounter(reentrantTeardownCounts, instance) !== snap.reentrantTeardown
    ) {
        return true;
    }
    if (
        !allowDisconnect &&
        (getApiCounter(disconnectCounts, instance) !== snap.disconnect ||
            getApiCounter(cancelPrepareCounts, instance) !== snap.cancel)
    ) {
        return true;
    }
    if (checkIdleStart && getApiCounter(idleTimerStartCounts, instance) !== snap.idleStart) {
        return true;
    }
    return false;
}

/**
 * Captures session lifecycle WeakMap counters and entry own-data
 * `webSocket`/`connectAttempt` descriptors before reading session/config
 * getters so setup config builders, lifecycle helpers, and outbound send
 * methods can bail and skip trailing property reads if a getter re-entrantly
 * disconnects, tears down, closes, abandons, prepares/cancels, starts/resumes,
 * or swaps `webSocket`/`connectAttempt`.
 * @param {unknown} instance
 * @returns {() => boolean}
 */
function createSetupConfigSupersededChecker(instance) {
    const teardownBefore = getApiCounter(sessionTeardownCounts, instance);
    const disconnectBefore = getApiCounter(disconnectCounts, instance);
    const startBefore = getApiCounter(sessionStartCounts, instance);
    const setupWsBefore = getApiCounter(setupWsAttemptCounts, instance);
    const wsCloseBefore = getApiCounter(wsCloseCounts, instance);
    const prepareBefore = getApiCounter(prepareAttemptCounts, instance);
    const cancelBefore = getApiCounter(cancelPrepareCounts, instance);
    const abandonBefore = getApiCounter(abandonSessionCounts, instance);
    const isEntryOwnDataChanged = createEntryOwnDataChangeChecker(instance);
    let superseded = false;
    return () => {
        if (superseded) return true;
        if (
            getApiCounter(sessionTeardownCounts, instance) !== teardownBefore ||
            getApiCounter(disconnectCounts, instance) !== disconnectBefore ||
            getApiCounter(sessionStartCounts, instance) !== startBefore ||
            getApiCounter(setupWsAttemptCounts, instance) !== setupWsBefore ||
            getApiCounter(wsCloseCounts, instance) !== wsCloseBefore ||
            getApiCounter(prepareAttemptCounts, instance) !== prepareBefore ||
            getApiCounter(cancelPrepareCounts, instance) !== cancelBefore ||
            getApiCounter(abandonSessionCounts, instance) !== abandonBefore ||
            isEntryOwnDataChanged()
        ) {
            superseded = true;
            return true;
        }
        return false;
    };
}

/**
 * Tracks active `setupWebSocketToService()` invocations so rollback knows
 * whether teardown already closed the socket or cancelled `setupTimer`.
 * @type {Array<{ api: unknown, webSocket: unknown, closed: boolean, cancelledTimers: Set<unknown> }>}
 */
const activeSetupWsRecords = [];

/**
 * Tracks active `openPreparedWebSocket()` invocations so catch/post-open checks
 * know whether a nested `setupWebSocketToService()`, `abandonSession()`, or
 * teardown already superseded or handled the session.
 * @type {Array<{ api: unknown, sessionId: unknown, invokingOwnSetup: boolean, ownSetupWsGen: number | null, openedWebSockets: Set<unknown>, abandoned: boolean, teardownHandledWs: boolean }>}
 */
const activeOpenWsRecords = [];

/**
 * Tracks active `_startIdleTimerForSession()` invocations so catch checks know
 * whether a nested `startIdleTimer()` or session teardown superseded the call.
 * @type {Array<{ api: unknown, sessionId: unknown, invokingOwnStart: boolean, ownIdleStartGen: number | null, abandoned: boolean }>}
 */
const activeStartIdleRecords = [];

/**
 * Tracks `resume()` pre-prepare old WebSocket handles so re-entrant teardown
 * that already closed the old socket is not double-closed on early abort.
 * @type {Array<{ api: unknown, webSocket: unknown, closed: boolean }>}
 */
const activeResumeOldWsRecords = [];

/**
 * Tracks active `prepare()` invocations so rollback knows whether
 * `cancelPrepare()` or a replacement `prepare()` already aborted a controller.
 * @type {Array<{ api: unknown, abortedControllers: Set<unknown> }>}
 */
const activePrepareRecords = [];

/**
 * Tracks active `startIdleTimer()` arming calls so rollback knows whether
 * `clearIdleTimer()` already cancelled the timer handle.
 * @type {Array<{ api: unknown, cancelledTimers: Set<unknown> }>}
 */
const activeIdleTimerArms = [];

/**
 * Tracks active `updateBandwidthUsage()` arming calls so rollback knows
 * whether `stopUpdateBandwidthUsage()` already cancelled the interval handle.
 * @type {Array<{ api: unknown, cancelledIntervals: Set<unknown> }>}
 */
const activeBandwidthArms = [];

/**
 * Tracks active `connect()` and `resume()` sessions by `(api, sessionId)` so
 * abandoning an older session (e.g. after a re-entrant `connect()` started in
 * `console.error`) never suppresses abandonment of a distinct replacement session.
 * @type {Array<{ api: unknown, sessionId: unknown, abandoned: boolean }>}
 */
const activeSessionAbandonRecords = [];

/**
 * Tracks synchronous `postWithRetry()` -> `sendPostRequest()` invocations so
 * `async` wrappers that clone `options` synchronously still link their
 * `sendPostRequest()` state to the originating retry attempt without
 * capturing nested re-entrant `sendPostRequest()` calls.
 * @type {Array<{ api: unknown, signal: unknown, states: Array<{ callerAborted: boolean, hasAbortReason: boolean, abortReason: unknown, preFetchAborted: boolean, inFlightAborted: boolean, settledWithError: boolean }> } | null>}
 */
const activePostSendCalls = [];

/**
 * @template T
 * @param {T[]} list
 * @param {T} record
 */
function removeActiveRecord(list, record) {
    const idx = list.lastIndexOf(record);
    if (idx !== -1) {
        list.splice(idx, 1);
    }
}

/**
 * @param {Array<{ api: unknown, cancelledTimers: Set<unknown> }>} list
 * @param {unknown} api
 * @param {unknown} timer
 */
function markCancelledApiTimer(list, api, timer) {
    for (let i = list.length - 1; i >= 0; i--) {
        if (list[i].api === api) {
            list[i].cancelledTimers.add(timer);
        }
    }
}

/**
 * @param {unknown} api
 * @param {unknown} interval
 */
function markCancelledApiInterval(api, interval) {
    for (let i = activeBandwidthArms.length - 1; i >= 0; i--) {
        if (activeBandwidthArms[i].api === api) {
            activeBandwidthArms[i].cancelledIntervals.add(interval);
        }
    }
}

/**
 * @param {unknown} api
 * @param {unknown} webSocket
 */
function markClosedSetupWebSocket(api, webSocket) {
    if (!webSocket) return;
    for (let i = activeSetupWsRecords.length - 1; i >= 0; i--) {
        if (activeSetupWsRecords[i].api === api && activeSetupWsRecords[i].webSocket === webSocket) {
            activeSetupWsRecords[i].closed = true;
        }
    }
    for (let i = activeResumeOldWsRecords.length - 1; i >= 0; i--) {
        if (
            activeResumeOldWsRecords[i].api === api &&
            activeResumeOldWsRecords[i].webSocket === webSocket
        ) {
            activeResumeOldWsRecords[i].closed = true;
        }
    }
}

/**
 * @param {unknown} api
 * @param {unknown} sessionId
 */
function markAbandonedSession(api, sessionId) {
    for (let i = activeOpenWsRecords.length - 1; i >= 0; i--) {
        if (activeOpenWsRecords[i].api === api && activeOpenWsRecords[i].sessionId === sessionId) {
            activeOpenWsRecords[i].abandoned = true;
        }
    }
    for (let i = activeStartIdleRecords.length - 1; i >= 0; i--) {
        if (
            activeStartIdleRecords[i].api === api &&
            activeStartIdleRecords[i].sessionId === sessionId
        ) {
            activeStartIdleRecords[i].abandoned = true;
        }
    }
    for (let i = activeSessionAbandonRecords.length - 1; i >= 0; i--) {
        if (
            activeSessionAbandonRecords[i].api === api &&
            activeSessionAbandonRecords[i].sessionId === sessionId
        ) {
            activeSessionAbandonRecords[i].abandoned = true;
        }
    }
}

/**
 * @param {unknown} api
 * @param {number} setupWsGen
 * @param {unknown} sessionId
 * @param {unknown} webSocket
 */
function recordOpenedWebSocket(api, setupWsGen, sessionId, webSocket) {
    if (!webSocket) return;
    for (let i = activeOpenWsRecords.length - 1; i >= 0; i--) {
        const record = activeOpenWsRecords[i];
        if (
            record.api === api &&
            (record.ownSetupWsGen === setupWsGen ||
                (sessionId !== undefined && sessionId !== null && record.sessionId === sessionId))
        ) {
            record.openedWebSockets.add(webSocket);
        }
    }
}

/**
 * @param {unknown} api
 * @param {unknown} webSocket
 */
function markOpenWsHandledByTeardown(api, webSocket) {
    if (!webSocket) return;
    for (let i = activeOpenWsRecords.length - 1; i >= 0; i--) {
        if (
            activeOpenWsRecords[i].api === api &&
            activeOpenWsRecords[i].openedWebSockets.has(webSocket)
        ) {
            activeOpenWsRecords[i].teardownHandledWs = true;
        }
    }
}

/**
 * @param {unknown} api
 * @param {number} setupWsGen
 */
function claimActiveOpenWsGen(api, setupWsGen) {
    for (let i = activeOpenWsRecords.length - 1; i >= 0; i--) {
        if (activeOpenWsRecords[i].api === api) {
            if (activeOpenWsRecords[i].invokingOwnSetup && activeOpenWsRecords[i].ownSetupWsGen === null) {
                activeOpenWsRecords[i].ownSetupWsGen = setupWsGen;
            }
            return;
        }
    }
}

/**
 * @param {unknown} api
 * @param {number} idleStartGen
 */
function claimActiveStartIdleGen(api, idleStartGen) {
    for (let i = activeStartIdleRecords.length - 1; i >= 0; i--) {
        if (activeStartIdleRecords[i].api === api) {
            if (activeStartIdleRecords[i].invokingOwnStart && activeStartIdleRecords[i].ownIdleStartGen === null) {
                activeStartIdleRecords[i].ownIdleStartGen = idleStartGen;
            }
            return;
        }
    }
}

/**
 * @param {unknown} controller
 */
function markAbortedPrepareController(controller) {
    for (let i = activePrepareRecords.length - 1; i >= 0; i--) {
        activePrepareRecords[i].abortedControllers.add(controller);
    }
}

/** @type {Partial<Record<string, WeakMap<object, number>>>} */
const GEMINI_TEARDOWN_COUNTER_MAPS = {
    clearSetupTimer: setupTimerClearCounts,
    clearIdleTimer: idleTimerClearCounts,
    stopUpdateBandwidthUsage: bandwidthStopCounts,
    cancelPrepare: cancelPrepareCounts,
    _closeWebRtcManager: webRtcCloseCounts,
    _teardownSession: sessionTeardownCounts,
    _teardownSessionQuietly: sessionTeardownCounts,
    disconnect: sessionTeardownCounts,
    abandonSession: abandonSessionCounts,
    _reportError: reportErrorCounts,
    _reportIdleTimeout: reportIdleTimeoutCounts,
    _setBandwidthText: bandwidthTextCounts,
};

/** @type {Partial<Record<string, WeakMap<object, number>>>} */
const GEMINI_TEARDOWN_DELEGATION_COUNTER_MAPS = {
    clearSetupTimer: setupTimerClearCounts,
    clearIdleTimer: idleTimerClearCounts,
    stopUpdateBandwidthUsage: bandwidthStopCounts,
    cancelPrepare: cancelPrepareCounts,
    _closeWebRtcManager: webRtcCloseCounts,
    _teardownSession: sessionTeardownCounts,
    _teardownSessionQuietly: sessionTeardownCounts,
    disconnect: disconnectCounts,
    abandonSession: abandonSessionCounts,
    _reportError: reportErrorCounts,
    _reportIdleTimeout: reportIdleTimeoutCounts,
    _setBandwidthText: bandwidthTextCounts,
};

/** @type {WeakMap<WeakMap<object, number>, WeakMap<object, number>>} */
const GEMINI_SYNTHETIC_BY_COUNTER_MAP = new WeakMap();

/**
 * Returns the synthetic-bump WeakMap paired with a teardown counter WeakMap so
 * `runGeminiTeardownMethodIf()` distinguishes real prototype delegation from
 * synthetic counter bumps for non-delegating overrides.
 * @param {WeakMap<object, number> | undefined} counterMap
 * @returns {WeakMap<object, number> | null}
 */
function getSyntheticApiCounterMap(counterMap) {
    if (!counterMap) return null;
    let syntheticMap = GEMINI_SYNTHETIC_BY_COUNTER_MAP.get(counterMap);
    if (!syntheticMap) {
        syntheticMap = new WeakMap();
        GEMINI_SYNTHETIC_BY_COUNTER_MAP.set(counterMap, syntheticMap);
    }
    return syntheticMap;
}

/**
 * Returns the count of non-synthetic bumps on a teardown counter WeakMap so
 * `runGeminiTeardownMethodIf()` `shouldRun` predicates still fall back to the
 * prototype implementation after an inner synthetic counter bump while
 * skipping fallback when a real prototype call ran.
 * @param {WeakMap<object, number>} counterMap
 * @param {unknown} instance
 * @returns {number}
 */
function getRealApiCounter(counterMap, instance) {
    const syntheticMap = GEMINI_SYNTHETIC_BY_COUNTER_MAP.get(counterMap);
    return (
        getApiCounter(counterMap, instance) -
        (syntheticMap ? getApiCounter(syntheticMap, instance) : 0)
    );
}

/**
 * Invokes a teardown or bandwidth helper on `instance` while `shouldRun()`
 * remains true, falling back to the prototype implementation if the property
 * has a throwing getter, is not a function, or throws, unless `shouldRun()`
 * flipped false or the override already delegated to the prototype during the
 * lookup or call. When `shouldRun` is provided, also treats a nested raw
 * self-counter bump (including a synthetic one) during a non-throwing lookup
 * or non-delegating return as supersession while keeping `catch` fallback on
 * real prototype counts.
 * @param {GeminiLiveAPI} instance
 * @param {"clearSetupTimer" | "stopUpdateBandwidthUsage" | "clearIdleTimer" | "_closeWebRtcManager" | "cancelPrepare" | "_setBandwidthText" | "_teardownSession" | "_teardownSessionQuietly" | "disconnect" | "abandonSession" | "_reportError" | "_reportIdleTimeout"} methodName
 * @param {(() => boolean) | { shouldRun?: (() => boolean) | null, onSuperseded?: (() => void) | null } | null} shouldRunOrOptions
 * @param {unknown[]} args
 * @returns {boolean} Whether the helper or its prototype fallback ran without throwing and did not return false.
 */
function runGeminiTeardownMethodIf(instance, methodName, shouldRunOrOptions, ...args) {
    const shouldRun =
        typeof shouldRunOrOptions === "function"
            ? shouldRunOrOptions
            : shouldRunOrOptions && typeof shouldRunOrOptions.shouldRun === "function"
              ? shouldRunOrOptions.shouldRun
              : null;
    const onSuperseded =
        shouldRunOrOptions &&
        typeof shouldRunOrOptions === "object" &&
        typeof shouldRunOrOptions.onSuperseded === "function"
            ? shouldRunOrOptions.onSuperseded
            : null;
    if (shouldRun && !shouldRun()) {
        if (onSuperseded) onSuperseded();
        return false;
    }
    const fallback = /** @type {any} */ (GeminiLiveAPI.prototype)[methodName];
    const counterMap = GEMINI_TEARDOWN_COUNTER_MAPS[methodName];
    const syntheticCounterMap = getSyntheticApiCounterMap(counterMap);
    const beforeCount = counterMap ? getApiCounter(counterMap, instance) : 0;
    const beforeDisconnectCount =
        methodName === "disconnect" ? getApiCounter(disconnectCounts, instance) : 0;
    const syntheticDisconnectMap =
        methodName === "disconnect" ? getSyntheticApiCounterMap(disconnectCounts) : null;
    const delegationCounterMap = GEMINI_TEARDOWN_DELEGATION_COUNTER_MAPS[methodName];
    const delegationSyntheticMap = getSyntheticApiCounterMap(delegationCounterMap);
    const beforeDelegationCount =
        delegationCounterMap === counterMap
            ? beforeCount
            : delegationCounterMap === disconnectCounts
              ? beforeDisconnectCount
              : delegationCounterMap
                ? getApiCounter(delegationCounterMap, instance)
                : 0;
    const beforeDelegationSyntheticCount = delegationSyntheticMap
        ? getApiCounter(delegationSyntheticMap, instance)
        : 0;
    const delegatedToPrototype = () =>
        Boolean(delegationCounterMap) &&
        getApiCounter(/** @type {WeakMap<object, number>} */ (delegationCounterMap), instance) -
            beforeDelegationCount >
            (delegationSyntheticMap
                ? getApiCounter(delegationSyntheticMap, instance) - beforeDelegationSyntheticCount
                : 0);
    const selfCounterChanged = () =>
        (Boolean(counterMap) &&
            getApiCounter(/** @type {WeakMap<object, number>} */ (counterMap), instance) !==
                beforeCount) ||
        (methodName === "disconnect" &&
            getApiCounter(disconnectCounts, instance) !== beforeDisconnectCount);
    /** @type {unknown} */
    let called = null;
    try {
        const method = /** @type {any} */ (instance)[methodName];
        if (delegatedToPrototype() || (shouldRun && (selfCounterChanged() || !shouldRun()))) {
            if (onSuperseded) onSuperseded();
            return false;
        }
        if (typeof method !== "function") {
            throw new TypeError(`${methodName} is not a function`);
        }
        called = method;
        const ok = method.apply(instance, args) !== false;
        if (delegatedToPrototype()) {
            return ok;
        }
        if (shouldRun && (selfCounterChanged() || !shouldRun())) {
            if (onSuperseded) onSuperseded();
            return false;
        }
        if (counterMap && getApiCounter(counterMap, instance) === beforeCount) {
            bumpApiCounter(counterMap, instance);
            if (syntheticCounterMap) {
                bumpApiCounter(syntheticCounterMap, instance);
            }
        }
        if (
            methodName === "disconnect" &&
            getApiCounter(disconnectCounts, instance) === beforeDisconnectCount
        ) {
            bumpApiCounter(disconnectCounts, instance);
            if (syntheticDisconnectMap) {
                bumpApiCounter(syntheticDisconnectMap, instance);
            }
        }
        if (methodName === "abandonSession") {
            markAbandonedSession(instance, args[0]);
        }
        return ok;
    } catch {
        if ((shouldRun && !shouldRun()) || delegatedToPrototype()) {
            if (onSuperseded && (called === null || !delegatedToPrototype())) {
                onSuperseded();
            }
            return false;
        }
        if (called !== fallback) {
            return runGeminiTeardownFallback(instance, methodName, ...args);
        }
        return false;
    }
}

/**
 * Invokes a teardown or bandwidth helper on `instance`, falling back to the
 * prototype implementation if the property has a throwing getter, is not a
 * function, or throws, so remaining teardown, bandwidth updates, and error
 * reporting still run.
 * @param {GeminiLiveAPI} instance
 * @param {"clearSetupTimer" | "stopUpdateBandwidthUsage" | "clearIdleTimer" | "_closeWebRtcManager" | "cancelPrepare" | "_setBandwidthText" | "_teardownSession" | "_teardownSessionQuietly" | "disconnect" | "abandonSession" | "_reportError" | "_reportIdleTimeout"} methodName
 * @param {unknown[]} args
 * @returns {boolean} Whether the helper or its prototype fallback ran without throwing and did not return false.
 */
function runGeminiTeardownMethod(instance, methodName, ...args) {
    return runGeminiTeardownMethodIf(instance, methodName, null, ...args);
}

/**
 * Runs `_teardownSessionQuietly(teardownOptions)` and, unless a replacement
 * session or nested teardown superseded the session, `_reportError(message)`,
 * guarding both prototype fallbacks with WeakMap lifecycle ownership checks.
 * @param {GeminiLiveAPI} instance
 * @param {string | (() => string)} getErrorMessage
 * @param {{abandonConnecting?: boolean, closeWebRtc?: boolean, markClosed?: boolean} | undefined} [teardownOptions]
 * @param {{allowDisconnect?: boolean, checkIdleStart?: boolean} | undefined} [supersededOptions]
 * @returns {boolean} Whether teardown, message formatting, and `_reportError` ran without being superseded.
 */
function runGeminiErrorTeardownAndReport(
    instance,
    getErrorMessage,
    teardownOptions = undefined,
    supersededOptions = undefined
) {
    const teardownSnap = snapshotTeardownLifecycle(instance);
    const teardownBefore = getRealApiCounter(sessionTeardownCounts, instance);
    const shouldTeardown = () =>
        !isSupersededAfterTeardown(instance, teardownSnap, supersededOptions) &&
        getRealApiCounter(sessionTeardownCounts, instance) === teardownBefore;
    if (teardownOptions === undefined) {
        runGeminiTeardownMethodIf(instance, "_teardownSessionQuietly", shouldTeardown);
    } else {
        runGeminiTeardownMethodIf(
            instance,
            "_teardownSessionQuietly",
            shouldTeardown,
            teardownOptions
        );
    }
    if (isSupersededAfterTeardown(instance, teardownSnap, supersededOptions)) return false;
    const errorMessage = typeof getErrorMessage === "function" ? getErrorMessage() : getErrorMessage;
    if (isSupersededAfterTeardown(instance, teardownSnap, supersededOptions)) return false;
    const teardownAfter = getApiCounter(sessionTeardownCounts, instance);
    const reportBefore = getApiCounter(reportErrorCounts, instance);
    const syntheticReportMap = getSyntheticApiCounterMap(reportErrorCounts);
    const syntheticReportBefore = syntheticReportMap ? getApiCounter(syntheticReportMap, instance) : 0;
    const reported = runGeminiTeardownMethodIf(
        instance,
        "_reportError",
        () =>
            !isSupersededAfterTeardown(instance, teardownSnap, supersededOptions) &&
            getApiCounter(sessionTeardownCounts, instance) === teardownAfter,
        errorMessage
    );
    const delegatedProtoReport =
        getApiCounter(reportErrorCounts, instance) - reportBefore >
        (syntheticReportMap ? getApiCounter(syntheticReportMap, instance) - syntheticReportBefore : 0);
    return reported || delegatedProtoReport;
}

/**
 * Main Client API class for interacting with Gemini Live Realtime connections.
 * Manages WebSocket connections, HTTP backend control requests, tool declarations,
 * and real-time bandwidth statistics.
 */
class GeminiLiveAPI {
    /**
     * @param {string} proxyUrl - WebSocket Proxy service URL.
     * @param {string} controlUrl - Backend control service HTTP URL (for session initialization).
     * @param {string} frUrl - Function registry / declaration HTTP URL.
     */
    constructor(proxyUrl, controlUrl, frUrl) {
        // Services and Endpoints
        this.proxyUrl = proxyUrl;
        this.controlUrl = controlUrl;
        this.frUrl = frUrl;
        this.endPoint = "";
        this.environment = "prod";
        this.setApiHost(this.environment);

        // Session and Context State
        this.sessionId = randomId();
        this.projectId = null;
        this.model = null;
        this.location = null;

        // Features & Configuration
        this.responseModalities = ["VIDEO"];
        this.systemInstructions = "";
        this.enableInputTranscript = false;
        this.enableOutputTranscript = false;
        this.enableSessionResumption = false;
        this.resumptionHandle = "";
        this.enableProactiveVideo = false;

        // Voice and Audio/Video Settings
        this.voiceName = "";
        this.voiceLocale = "";
        this.customVoiceSample = "";
        this.audioBitrate = 0;
        this.videoBitrate = 0;

        // VAD (Voice Activity Detection) Settings
        this.disableDetection = false;
        this.disableInterruption = false;
        this.startSensitivity = "";
        this.endSensitivity = "";

        // S2ST (Speech to Speech Translation) Settings
        this.enableS2ST = false;
        this.s2stTargetLanguage = "";

        // Function Calling / Tools Settings
        this.functionCallDefinition = null;
        this.toolBehavior = "BLOCKING";
        this.fcScheduling = "WHEN_IDLE";

        // Avatar Customization Settings
        // Without an image (setCustomizedAvatar()) sessions use the stock
        // "Piper" avatar. Custom images need a project on the
        // EnableCustomAvatar allowlist, which the default project isn't.
        this.customizedAvatarData = "";
        this.customizedAvatarMimeType = "image/png";

        // Callbacks (Publicly overridable)
        this.onReceiveResponse = (message) => {
            logApiQuietly("Default message received callback", message);
        };
        this.onConnectionStarted = () => {
            logApiQuietly("Default onConnectionStarted");
        };
        this.onErrorMessage = (message) => {
            alert(message);
        };

        // Internal State
        this.webSocket = null;
        this.transportMode = "webrtc";
        /** @type {G3RtcWebRtcManager | null} */
        let webRtcManager = null;
        try {
            const WebRtcManagerCtor = G3RtcWebRtcManager;
            if (typeof WebRtcManagerCtor === "function") {
                webRtcManager = new WebRtcManagerCtor();
            }
        } catch {
            // G3RtcWebRtcManager is unavailable, threw on lookup, or could not be constructed.
        }
        this.webRtcManager = webRtcManager;
        if (webRtcManager) {
            webRtcManager.onConnectionFailed = () => {
                let webRtcManagerLost = false;
                const isOwnWebRtcManager = () => {
                    if (webRtcManagerLost) return false;
                    let transportOk = false;
                    try {
                        const modeDesc = Object.getOwnPropertyDescriptor(this, "transportMode");
                        if (modeDesc && "value" in modeDesc) {
                            transportOk = modeDesc.value === "webrtc";
                        } else if (modeDesc) {
                            transportOk = readErrorProp(this, "transportMode") === "webrtc";
                        }
                    } catch {
                        transportOk = false;
                    }
                    if (!transportOk) {
                        webRtcManagerLost = true;
                        return false;
                    }
                    try {
                        const desc = Object.getOwnPropertyDescriptor(this, "webRtcManager");
                        if (desc && "value" in desc) {
                            if (desc.value === webRtcManager) {
                                return true;
                            }
                            webRtcManagerLost = true;
                            return false;
                        }
                        if (!desc) {
                            webRtcManagerLost = true;
                            return false;
                        }
                    } catch {
                        webRtcManagerLost = true;
                        return false;
                    }
                    if (readErrorProp(this, "webRtcManager") === webRtcManager) {
                        return true;
                    }
                    webRtcManagerLost = true;
                    return false;
                };
                const teardownSnap = snapshotTeardownLifecycle(this);
                if (!isOwnWebRtcManager() || isSupersededAfterTeardown(this, teardownSnap)) {
                    return;
                }
                const teardownBefore = getRealApiCounter(sessionTeardownCounts, this);
                const disconnectBefore = getRealApiCounter(disconnectCounts, this);
                runGeminiTeardownMethodIf(
                    this,
                    "disconnect",
                    () =>
                        isOwnWebRtcManager() &&
                        !isSupersededAfterTeardown(this, teardownSnap, { allowDisconnect: true }) &&
                        getRealApiCounter(sessionTeardownCounts, this) === teardownBefore &&
                        getRealApiCounter(disconnectCounts, this) === disconnectBefore
                );
                if (
                    !isOwnWebRtcManager() ||
                    isSupersededAfterTeardown(this, teardownSnap, { allowDisconnect: true })
                ) {
                    return;
                }
                const teardownAfter = getApiCounter(sessionTeardownCounts, this);
                const disconnectAfter = getApiCounter(disconnectCounts, this);
                const cancelAfter = getApiCounter(cancelPrepareCounts, this);
                runGeminiTeardownMethodIf(
                    this,
                    "_reportError",
                    () =>
                        isOwnWebRtcManager() &&
                        !isSupersededAfterTeardown(this, teardownSnap, { allowDisconnect: true }) &&
                        getApiCounter(sessionTeardownCounts, this) === teardownAfter &&
                        getApiCounter(disconnectCounts, this) === disconnectAfter &&
                        getApiCounter(cancelPrepareCounts, this) === cancelAfter,
                    "The WebRTC connection failed. UDP may be blocked on this network; " +
                        "try the WebSocket transport."
                );
            };
        }

        // Real-time bandwidth usage statistics
        this.intervalMs = DEFAULT_BANDWIDTH_INTERVAL_MS; // Update interval in milliseconds (2 seconds)
        this.bytesIn = 0; // Total bytes received (download)
        this.bytesOut = 0; // Total bytes sent (upload)
        this.intervalId = null; // Timer ID for interval updates
        this.history = []; // Array to store bandwidth history for display
        this.googleSearchEnabled = false; // Enable/disable Google Search tool
        this.isSetupComplete = false; // Whether the server confirmed the setup message
        this.latestResumptionHandle = ""; // Last handle the server sent this session
        this.connectAttempt = 0; // Bumped to cancel a connect in progress
        this.prepareController = /** @type {AbortController | null} */ (null);
        this.cancelResumeClose = /** @type {(() => void) | null} */ (null);
        this.autoResumeTimes = []; // When automatic resumes happened
        this.setupTimer = null;
        // From the server's --idle_timeout_s; 0 means sessions never time out.
        this.idleTimeoutMs = 0;
        /** @type {number | null} performance.now() of the last noteActivity(), or null before any activity. */
        this.lastActivityAt = null;
        this.idleTimer = null;
        // Called when a session times out for lack of activity; the handler
        // ends the session, as for onErrorMessage.
        this.onIdleTimeout = (message) => {
            const teardownSnap = snapshotTeardownLifecycle(this);
            const teardownBefore = getApiCounter(sessionTeardownCounts, this);
            const idleClearBefore = getApiCounter(idleTimerClearCounts, this);
            runGeminiTeardownMethodIf(
                this,
                "_reportError",
                () =>
                    !isSupersededAfterTeardown(this, teardownSnap, { checkIdleStart: true }) &&
                    getApiCounter(sessionTeardownCounts, this) === teardownBefore &&
                    getApiCounter(idleTimerClearCounts, this) === idleClearBefore,
                message
            );
        };
        // Called when the server restarts and the session can be resumed.
        this.onReconnectNeeded = () => {};
        // Called after falling back from WebRTC to WebSocket media.
        this.onTransportFallback = () => {};
        logApiQuietly("Created Gemini Live API object: ", this);
    }

    /**
     * Sets the location/region.
     * @param {string} location - Google Cloud location (e.g., 'us-central1').
     */
    setLocation(location) {
        this.location = normalizeLocation(location);
    }

    /**
     * Sets the target Google Cloud Project ID.
     * @param {string} projectId - Google Cloud Project ID.
     */
    setProjectId(projectId) {
        this.projectId = normalizeTrimmedString(projectId);
    }

    /**
     * Sets the Gemini Live model name.
     * @param {string} model - Gemini Live model ID.
     */
    setModel(model) {
        this.model = normalizeTrimmedString(model);
    }

    /**
     * Sets the transport mode ('webrtc' or 'websocket').
     * @param {string} mode - Transport mode ('webrtc' or 'websocket').
     */
    setTransportMode(mode) {
        this.transportMode =
            normalizeTrimmedString(mode).toLowerCase() === "websocket"
                ? "websocket"
                : "webrtc";
    }

    /**
     * Configures the API hostname based on the execution environment.
     * @param {string} environment - Target environment ('prod', 'staging', 'autopush', 'autopush-common', 'staging-common').
     * @returns {string} The resolved endpoint host or environment alias.
     */
    setApiHost(environment) {
        const normalizedEnv = normalizeEnvironment(environment);
        this.environment = normalizedEnv;
        let resolvedEndPoint;
        switch (normalizedEnv) {
            case "autopush-common":
            case "staging-common":
            case "autopush-vertex-bidi":
            case "autopush-vertex-us-bidi":
                resolvedEndPoint = normalizedEnv;
                break;
            case "autopush-us-rep":
            case "autopush-aiplatform.us.rep.sandbox.googleapis.com":
                resolvedEndPoint =
                    "autopush-aiplatform.us.rep.sandbox.googleapis.com";
                break;
            case "staging-us-rep":
            case "staging-aiplatform.us.rep.sandbox.googleapis.com":
                resolvedEndPoint =
                    "staging-aiplatform.us.rep.sandbox.googleapis.com";
                break;
            case "prod-us-rep":
            case "aiplatform.us.rep.googleapis.com":
                resolvedEndPoint = "aiplatform.us.rep.googleapis.com";
                break;
            case "autopush":
                resolvedEndPoint = "autopush-aiplatform.sandbox.googleapis.com";
                break;
            case "staging":
                resolvedEndPoint = "staging-aiplatform.sandbox.googleapis.com";
                break;
            case "prod":
            default:
                if (normalizedEnv !== "prod") {
                    errorApiQuietly(
                        `Unknown environment: ${normalizedEnv}. Using production API host.`
                    );
                }
                resolvedEndPoint = "aiplatform.googleapis.com";
                break;
        }
        this.endPoint = resolvedEndPoint;
        return resolvedEndPoint;
    }

    /**
     * Enables or disables live transcription of user input and model output.
     * @param {boolean} input - Whether to enable input transcripts.
     * @param {boolean} output - Whether to enable output transcripts.
     */
    setTranscript(input, output) {
        const enableInput = Boolean(input);
        const enableOutput = Boolean(output);
        this.enableInputTranscript = enableInput;
        this.enableOutputTranscript = enableOutput;
        logApiQuietly(
            "input transcript: ",
            enableInput,
            "output transcript: ",
            enableOutput
        );
    }

    /**
     * Sets the preferred TTS voice name and locale.
     * @param {string} name - TTS voice name (e.g., 'Aoede').
     * @param {string} locale - Voice language/locale code (e.g., 'en-US').
     */
    setVoice(name, locale) {
        this.voiceName = normalizeTrimmedString(name);
        this.voiceLocale = normalizeTrimmedString(locale);
    }

    /**
     * Sets the function call / tool definition schema for the session.
     * @param {Object} fcDefinition - Function calling definitions.
     */
    setFunctionCall(fcDefinition) {
        this.functionCallDefinition = fcDefinition;
    }

    /**
     * Normalizes an uploaded tools file to a list of Gemini function
     * declarations. Accepts that list itself, a single declaration, Gemini
     * tool wrappers ({functionDeclarations: [...]} or
     * {function_declarations: [...]}, optionally under "tools" or in a list),
     * or an OpenAI-style tool list ({type: "function", function: {...}},
     * optionally under "tools").
     * @param {*} json - The parsed file.
     * @returns {Object[]}
     */
    static toFunctionDeclarations(json) {
        let list;
        if (isSafeArray(json)) {
            list = safeArrayItems(json);
        } else {
            const tools = readErrorProp(json, "tools");
            list = isSafeArray(tools) ? safeArrayItems(tools) : [json];
        }
        const unwrap = (entry) => {
            if (!isNonArrayObject(entry)) {
                return entry;
            }
            if (readErrorProp(entry, "type") !== "function") {
                return entry;
            }
            const fn = readErrorProp(entry, "function");
            return isNonArrayObject(fn) ? fn : entry;
        };
        return list.flatMap((entry) => {
            if (!isNonArrayObject(entry)) {
                return [entry];
            }
            const rawCamel = readErrorProp(entry, "functionDeclarations");
            const camel = isSafeArray(rawCamel) ? safeArrayItems(rawCamel) : null;
            const rawSnake = readErrorProp(entry, "function_declarations");
            const snake = isSafeArray(rawSnake) ? safeArrayItems(rawSnake) : null;
            if (camel || snake) {
                return [...(camel || []), ...(snake || [])].map(unwrap);
            }
            return [unwrap(entry)];
        });
    }

    /**
     * Sets a custom voice sample audio payload for replicated voice synthesis.
     * @param {string} base64Wav - Base64 encoded WAV audio sample.
     */
    setCustomVoice(base64Wav) {
        this.customVoiceSample = normalizeTrimmedString(base64Wav);
    }

    /**
     * Configures session resumption parameters.
     * @param {boolean} enable - Whether session resumption is enabled.
     * @param {string} handle - Resumption handle string from a prior session.
     */
    setResumption(enable, handle) {
        this.enableSessionResumption = Boolean(enable);
        this.resumptionHandle = typeof handle === "string" ? handle.trim() : "";
    }

    /**
     * Configures audio and video bitrates for the connection. The setup
     * fields are 32-bit integers, so a typed value is rounded; anything that
     * isn't a positive finite number within proto3 int32 range becomes 0 (not sent).
     * @param {number | string} audioBitrate - Audio bitrate in bits per second.
     * @param {number | string} videoBitrate - Video bitrate in bits per second.
     */
    setBitrates(audioBitrate, videoBitrate) {
        this.audioBitrate = parseBitrateBps(audioBitrate);
        this.videoBitrate = parseBitrateBps(videoBitrate);
    }

    /**
     * Sets Voice Activity Detection (VAD) configuration options.
     * @param {boolean} disableInterruption - Whether to disable interruption handling.
     * @param {boolean} disableDetection - Whether to completely disable VAD.
     * @param {string} startSen - Speech start sensitivity ('low', 'high', or empty).
     * @param {string} endSen - Speech end sensitivity ('low', 'high', or empty).
     */
    setVad(disableInterruption, disableDetection, startSen = "", endSen = "") {
        this.disableInterruption = Boolean(disableInterruption);
        this.disableDetection = Boolean(disableDetection);
        this.startSensitivity = normalizeVadSensitivity(startSen);
        this.endSensitivity = normalizeVadSensitivity(endSen);
    }

    /**
     * Enables or disables proactive video generation.
     * @param {boolean} enable - Whether to enable proactive video.
     */
    setProactiveVideo(enable) {
        this.enableProactiveVideo = Boolean(enable);
    }

    /**
     * Configures Speech-to-Speech Translation (S2ST).
     * @param {boolean} enable - Whether S2ST is enabled.
     * @param {string} language - Target translation language code.
     */
    setS2ST(enable, language) {
        const enabled = Boolean(enable);
        const targetLanguage = normalizeTrimmedString(language);
        this.enableS2ST = enabled;
        this.s2stTargetLanguage = targetLanguage;
        logApiQuietly(
            `Setting S2ST to: ${enabled}, Target Language: ${targetLanguage}`
        );
    }

    /**
     * Sets customized avatar image and MIME type.
     * @param {string} imageData - Base64 encoded image data.
     * @param {string} [mimeType="image/png"] - Image MIME type.
     */
    setCustomizedAvatar(imageData, mimeType = "image/png") {
        this.customizedAvatarData = normalizeTrimmedString(imageData);
        this.customizedAvatarMimeType = normalizeAvatarMimeType(mimeType);
    }

    /**
     * Initiates the overall connection process: loads custom avatar,
     * initializes backend service, posts tool declarations, and establishes WebSocket.
     */
    /**
     * Performs all asynchronous HTTP and media initialization steps required before
     * establishing the WebSocket connection.
     * @param {number} [attempt]
     * @returns {Promise<boolean>} Whether the session is ready for its
     *     WebSocket; false if disconnect() abandoned the attempt meanwhile.
     */
    async prepare(attempt = undefined) {
        // An attempt that disconnect() abandoned must neither report errors
        // (which would end the next attempt's session) nor touch its state.
        let targetAttempt = attempt;
        let hasAttempt = attempt !== undefined;
        let connectAttemptHadOwnData = hasAttempt ? hasOwnApiDataProperty(this, "connectAttempt") : false;
        let supersededByConnectAttempt = false;
        const cancelBefore = getApiCounter(cancelPrepareCounts, this);
        const teardownBefore = getApiCounter(sessionTeardownCounts, this);
        const disconnectBefore = getApiCounter(disconnectCounts, this);
        const startBefore = getApiCounter(sessionStartCounts, this);
        const setupWsBefore = getApiCounter(setupWsAttemptCounts, this);
        const prepareToken = bumpApiCounter(prepareAttemptCounts, this);
        const prepareRecord = { api: this, abortedControllers: new Set() };
        activePrepareRecords.push(prepareRecord);
        const readConnectAttempt = () => {
            try {
                return { ok: true, value: this.connectAttempt };
            } catch {
                return { ok: false, value: undefined };
            }
        };
        const isCancelledByCounter = () =>
            getApiCounter(cancelPrepareCounts, this) !== cancelBefore ||
            getApiCounter(sessionTeardownCounts, this) !== teardownBefore ||
            getApiCounter(disconnectCounts, this) !== disconnectBefore ||
            getApiCounter(sessionStartCounts, this) !== startBefore ||
            getApiCounter(setupWsAttemptCounts, this) !== setupWsBefore ||
            getApiCounter(prepareAttemptCounts, this) !== prepareToken;
        const isDataConnectAttemptChanged = () => {
            if (supersededByConnectAttempt) return true;
            if (
                hasAttempt &&
                isOwnApiDataFieldChanged(this, "connectAttempt", targetAttempt, connectAttemptHadOwnData)
            ) {
                supersededByConnectAttempt = true;
            }
            return supersededByConnectAttempt;
        };
        const isPrepareAwaitSuperseded = () => isCancelledByCounter() || isDataConnectAttemptChanged();
        const isCurrent = () => {
            if (!hasAttempt || isPrepareAwaitSuperseded()) return false;
            const current = readConnectAttempt();
            if (isPrepareAwaitSuperseded()) return false;
            if (!current.ok) return false;
            if (!isSameApiAttempt(current.value, targetAttempt)) {
                supersededByConnectAttempt = true;
                return false;
            }
            return true;
        };
        const isSuperseded = () => {
            if (isPrepareAwaitSuperseded()) return true;
            if (!hasAttempt) return false;
            const current = readConnectAttempt();
            if (isPrepareAwaitSuperseded()) return true;
            if (current.ok && !isSameApiAttempt(current.value, targetAttempt)) {
                supersededByConnectAttempt = true;
                return true;
            }
            return false;
        };
        const isInitCurrent = () => hasAttempt && !isSuperseded();
        /** @type {AbortController | null} */
        let controller = null;
        /** @type {AbortSignal | null} */
        let signal = null;
        let prepareControllerAttempted = false;
        /** @type {string} */
        let sessionId = "";
        let created = false;
        const abortNextController = () => {
            if (controller === null || prepareRecord.abortedControllers.has(controller)) {
                return;
            }
            if (signal !== null && readErrorProp(signal, "aborted") === true) {
                prepareRecord.abortedControllers.add(controller);
                return;
            }
            abortControllerSafely(controller, () => !isSuperseded());
        };
        /**
         * @param {unknown} previousController
         * @returns {boolean} Whether `abortControllerSafely()` was invoked.
         */
        const abortPreviousIfNotAborted = (previousController) => {
            if (
                !previousController ||
                typeof previousController !== "object" ||
                prepareRecord.abortedControllers.has(previousController)
            ) {
                return false;
            }
            abortControllerSafely(previousController, () => !isSuperseded());
            return true;
        };
        try {
            if (!hasAttempt) {
                targetAttempt = this.connectAttempt;
                if (isCancelledByCounter()) {
                    return false;
                }
                hasAttempt = true;
                connectAttemptHadOwnData = hasOwnApiDataProperty(this, "connectAttempt");
            }
            const nextController = new AbortController();
            controller = nextController;
            signal = nextController.signal;
            if (isPrepareAwaitSuperseded()) {
                abortNextController();
                return false;
            }
            sessionId = this.sessionId;
            if (isPrepareAwaitSuperseded()) {
                abortNextController();
                return false;
            }
            const currentAttempt = hasAttempt ? readConnectAttempt() : { ok: false, value: undefined };
            if (isPrepareAwaitSuperseded()) {
                abortNextController();
                return false;
            }
            if (currentAttempt.ok && !isSameApiAttempt(currentAttempt.value, targetAttempt)) {
                supersededByConnectAttempt = true;
                abortNextController();
                return false;
            }
            if (currentAttempt.ok && isSameApiAttempt(currentAttempt.value, targetAttempt)) {
                const previousController = readErrorProp(this, "prepareController");
                if (isPrepareAwaitSuperseded()) {
                    abortNextController();
                    return false;
                }
                try {
                    prepareControllerAttempted = true;
                    this.prepareController = nextController;
                } catch (error) {
                    isDataConnectAttemptChanged();
                    abortPreviousIfNotAborted(previousController);
                    abortNextController();
                    throw error;
                }
                isDataConnectAttemptChanged();
                const abortedPrevious = abortPreviousIfNotAborted(previousController);
                if (isPrepareAwaitSuperseded() || (abortedPrevious && isSuperseded())) {
                    abortNextController();
                    return false;
                }
            } else {
                abortNextController();
            }
            callApiConsoleQuietlyWithObserver(
                "log",
                isPrepareAwaitSuperseded,
                "prepare(): Initializing backend service..."
            );
            if (isPrepareAwaitSuperseded()) {
                abortNextController();
                return false;
            }
            const initBackendService = this.initBackendService;
            if (isPrepareAwaitSuperseded()) {
                abortNextController();
                return false;
            }
            if (typeof initBackendService !== "function") {
                throw new TypeError("initBackendService is not a function");
            }
            const initPromise = initBackendService.call(this, sessionId, isInitCurrent, signal);
            const initResult = await awaitOwnedApiValue(initPromise, () => !isPrepareAwaitSuperseded(), {
                fallbackNativePromise: true,
                settleSupersededNativePromise: true,
            });
            created = true;
            if (initResult.superseded) {
                supersededByConnectAttempt = true;
            }
            if (initResult.superseded || !isCurrent()) {
                abortNextController();
                runGeminiTeardownMethod(this, "abandonSession", sessionId);
                return false;
            }
            const control = initResult.value;
            const controlObj = isNonArrayObject(control) ? control : null;
            const projectId = normalizeTrimmedString(readErrorProp(controlObj, "project_id"));
            if (isPrepareAwaitSuperseded()) {
                abortNextController();
                runGeminiTeardownMethod(this, "abandonSession", sessionId);
                return false;
            }
            if (projectId) {
                const setProjectId = this.setProjectId;
                if (isPrepareAwaitSuperseded()) {
                    abortNextController();
                    runGeminiTeardownMethod(this, "abandonSession", sessionId);
                    return false;
                }
                if (typeof setProjectId !== "function") {
                    throw new TypeError("setProjectId is not a function");
                }
                setProjectId.call(this, projectId);
                if (isPrepareAwaitSuperseded()) {
                    abortNextController();
                    runGeminiTeardownMethod(this, "abandonSession", sessionId);
                    return false;
                }
            }
            const idleTimeoutMs = parseIdleTimeoutMs(readErrorProp(controlObj, "idle_timeout_s"));
            if (isPrepareAwaitSuperseded()) {
                abortNextController();
                runGeminiTeardownMethod(this, "abandonSession", sessionId);
                return false;
            }
            this.idleTimeoutMs = idleTimeoutMs;
            if (isPrepareAwaitSuperseded()) {
                abortNextController();
                runGeminiTeardownMethod(this, "abandonSession", sessionId);
                return false;
            }

            callApiConsoleQuietlyWithObserver(
                "log",
                isPrepareAwaitSuperseded,
                "prepare(): Setting up function declarations..."
            );
            if (isPrepareAwaitSuperseded()) {
                abortNextController();
                runGeminiTeardownMethod(this, "abandonSession", sessionId);
                return false;
            }
            const setupFuncDeclarationToService = this.setupFuncDeclarationToService;
            if (isPrepareAwaitSuperseded()) {
                abortNextController();
                runGeminiTeardownMethod(this, "abandonSession", sessionId);
                return false;
            }
            if (typeof setupFuncDeclarationToService !== "function") {
                throw new TypeError("setupFuncDeclarationToService is not a function");
            }
            const setupFcPromise = setupFuncDeclarationToService.call(this, sessionId, signal);
            const setupFcResult = await awaitOwnedApiValue(setupFcPromise, () => !isPrepareAwaitSuperseded(), {
                fallbackNativePromise: true,
            });
            if (setupFcResult.superseded) {
                supersededByConnectAttempt = true;
                abortNextController();
                runGeminiTeardownMethod(this, "abandonSession", sessionId);
                return false;
            }
        } catch (error) {
            isDataConnectAttemptChanged();
            if (created) {
                runGeminiTeardownMethod(this, "abandonSession", sessionId);
            }
            if (isSuperseded()) {
                abortNextController();
                return false;
            }
            if (
                !runGeminiErrorTeardownAndReport(
                    this,
                    () => formatErrorReason(error),
                    { abandonConnecting: false }
                )
            ) {
                abortNextController();
                return false;
            }
            bumpApiCounter(handledSessionErrorCounts, this);
            throw error;
        } finally {
            removeActiveRecord(activePrepareRecords, prepareRecord);
            if (prepareControllerAttempted && controller !== null) {
                const prepareCountBeforeFinally = getApiCounter(prepareAttemptCounts, this);
                if (prepareCountBeforeFinally === prepareToken) {
                    clearOwnedApiField(this, "prepareController", controller, () => {
                        isDataConnectAttemptChanged();
                        return getApiCounter(prepareAttemptCounts, this) === prepareToken;
                    });
                } else if (
                    readErrorProp(this, "prepareController") === controller &&
                    getApiCounter(prepareAttemptCounts, this) === prepareCountBeforeFinally
                ) {
                    isDataConnectAttemptChanged();
                    try {
                        this.prepareController = null;
                    } catch {
                        // Best effort; never mask results or errors.
                    }
                }
            }
        }
        if (!isCurrent()) {
            abortNextController();
            runGeminiTeardownMethod(this, "abandonSession", sessionId);
            return false;
        }
        bumpApiCounter(prepareSuccessCounts, this);
        return true;
    }

    /**
     * Tells the backend that a session it set up will never open its
     * WebSocket, so the session doesn't count against the server's session
     * limit until it expires.
     * @param {string} sessionId
     */
    abandonSession(sessionId) {
        const abandonGen = bumpApiCounter(abandonSessionCounts, this);
        const disconnectBefore = getApiCounter(disconnectCounts, this);
        const teardownBefore = getApiCounter(sessionTeardownCounts, this);
        const prepareBefore = getApiCounter(prepareAttemptCounts, this);
        const startBefore = getApiCounter(sessionStartCounts, this);
        const setupWsBefore = getApiCounter(setupWsAttemptCounts, this);
        let superseded = false;
        const isSuperseded = () => {
            if (superseded) return true;
            if (
                getApiCounter(abandonSessionCounts, this) !== abandonGen ||
                getApiCounter(disconnectCounts, this) !== disconnectBefore ||
                getApiCounter(sessionTeardownCounts, this) !== teardownBefore ||
                getApiCounter(prepareAttemptCounts, this) !== prepareBefore ||
                getApiCounter(sessionStartCounts, this) !== startBefore ||
                getApiCounter(setupWsAttemptCounts, this) !== setupWsBefore
            ) {
                superseded = true;
                return true;
            }
            return false;
        };
        markAbandonedSession(this, sessionId);
        /** @param {unknown} error */
        const warnReleaseFailure = (error) => {
            if (isSuperseded()) return;
            warnApiQuietly("Could not release session:", sessionId, error);
        };
        try {
            const controlUrl = this.controlUrl;
            if (isSuperseded()) return;
            const sendPostRequest = this.sendPostRequest;
            if (isSuperseded() || typeof sendPostRequest !== "function") return;
            const request = sendPostRequest.call(
                this,
                controlUrl,
                { command: "disconnect", session_id: sessionId },
                { timeoutMs: CONTROL_TIMEOUT_MS }
            );
            if (request && (typeof request === "object" || typeof request === "function")) {
                const suppressNative = () => {
                    suppressApiNativePromiseRejection(request);
                };
                if (isSuperseded()) {
                    suppressNative();
                    return;
                }
                let attachedRejectionHandler = false;
                try {
                    const then = request.then;
                    if (isSuperseded()) {
                        suppressNative();
                        return;
                    }
                    const isNativeThen =
                        typeof then === "function" &&
                        (then === Promise.prototype.then || isCrossRealmNativeApiPromiseThen(request, then));
                    if (isNativeThen) {
                        /** @type {unknown} */
                        let attachError;
                        let hasAttachError = false;
                        if (
                            attachApiNativePromiseHandlers(
                                request,
                                () => {},
                                (error) => {
                                    warnReleaseFailure(error);
                                },
                                {
                                    shouldRetry: () => !isSuperseded(),
                                    onAfterAttach: () => {
                                        isSuperseded();
                                    },
                                    onError: (error) => {
                                        hasAttachError = true;
                                        attachError = error;
                                    },
                                }
                            )
                        ) {
                            attachedRejectionHandler = true;
                        } else {
                            if (isSuperseded()) {
                                suppressNative();
                                return;
                            }
                            throw hasAttachError ? attachError : new TypeError("Failed to attach Promise handlers");
                        }
                    } else if (typeof then === "function") {
                        const chained = then.call(
                            request,
                            () => {},
                            (error) => {
                                warnReleaseFailure(error);
                            }
                        );
                        attachedRejectionHandler = true;
                        const observeSuperseded = () => {
                            isSuperseded();
                        };
                        observeSuperseded();
                        suppressApiNativePromiseRejection(request, observeSuperseded);
                        if (chained !== request) {
                            suppressApiNativePromiseRejection(chained, observeSuperseded);
                        }
                    } else if (
                        !attachApiNativePromiseHandlers(
                            request,
                            () => {},
                            (error) => {
                                warnReleaseFailure(error);
                            },
                            {
                                shouldRetry: () => !isSuperseded(),
                                onAfterAttach: () => {
                                    isSuperseded();
                                },
                            }
                        )
                    ) {
                        // Non-Promise value or hostile constructor: fall back to no-op suppression.
                        isSuperseded();
                        suppressNative();
                    }
                } catch (error) {
                    if (!attachedRejectionHandler) {
                        suppressNative();
                    }
                    throw error;
                }
            }
        } catch (error) {
            warnReleaseFailure(error);
        }
    }

    /** Aborts any in-flight prepare() POST or retry backoff. */
    cancelPrepare() {
        const cancelGen = bumpApiCounter(cancelPrepareCounts, this);
        const prepareBefore = getApiCounter(prepareAttemptCounts, this);
        const startBefore = getApiCounter(sessionStartCounts, this);
        const setupWsBefore = getApiCounter(setupWsAttemptCounts, this);
        const isSuperseded = () =>
            getApiCounter(cancelPrepareCounts, this) !== cancelGen ||
            getApiCounter(prepareAttemptCounts, this) !== prepareBefore ||
            getApiCounter(sessionStartCounts, this) !== startBefore ||
            getApiCounter(setupWsAttemptCounts, this) !== setupWsBefore;
        /** @type {unknown} */
        let controller = null;
        const readController = readErrorProp(this, "prepareController");
        if (!isSuperseded()) {
            controller = readController;
        }
        if (!isSuperseded()) {
            try {
                this.prepareController = null;
            } catch {
                // Best effort; still abort any captured controller and cancel resume close.
            }
        }
        abortControllerSafely(controller, () => !isSuperseded());
        if (isSuperseded()) return;
        /** @type {unknown} */
        let cancelClose = null;
        const readCancelClose = readErrorProp(this, "cancelResumeClose");
        if (!isSuperseded()) {
            cancelClose = readCancelClose;
        }
        if (!isSuperseded()) {
            try {
                this.cancelResumeClose = null;
            } catch {
                // Best effort; still run any captured resume-close canceller.
            }
        }
        if (typeof cancelClose === "function") {
            try {
                cancelClose();
            } catch (error) {
                if (!isSuperseded()) {
                    warnApiQuietly("Error cancelling resume close:", error);
                }
            }
        }
    }

    /**
     * Detaches event handlers and closes a WebSocket without letting hostile
     * setters or a throwing `close()` escape cleanup.
     * @param {any} webSocket
     */
    static _closeWebSocketQuietly(webSocket) {
        if (!webSocket) return;
        for (const prop of /** @type {const} */ (["onopen", "onclose", "onerror", "onmessage"])) {
            try {
                webSocket[prop] = null;
            } catch {
                // Best-effort detachment of a half-initialized or hostile socket.
            }
        }
        try {
            const close = webSocket.close;
            if (typeof close === "function") {
                close.call(webSocket, 1000);
            }
        } catch {
            // Best-effort cleanup of a half-initialized or broken socket.
        }
    }

    /**
     * Best-effort close of `this.webRtcManager`, isolating missing or throwing
     * `close()` implementations so teardown, resume, fallback, and close paths
     * still finish cleaning up the WebSocket and timers.
     * @param {{keepLocalMedia?: boolean, markClosed?: boolean}} [options]
     */
    _closeWebRtcManager(options) {
        recordWebRtcClose(this);
        const closeGen = getWebRtcCloseCount(this);
        const startBefore = getApiCounter(sessionStartCounts, this);
        const setupWsBefore = getApiCounter(setupWsAttemptCounts, this);
        const teardownBefore = getApiCounter(sessionTeardownCounts, this);
        const disconnectBefore = getApiCounter(disconnectCounts, this);
        const isSuperseded = () =>
            getWebRtcCloseCount(this) !== closeGen ||
            getApiCounter(sessionStartCounts, this) !== startBefore ||
            getApiCounter(setupWsAttemptCounts, this) !== setupWsBefore ||
            getApiCounter(sessionTeardownCounts, this) !== teardownBefore ||
            getApiCounter(disconnectCounts, this) !== disconnectBefore;
        try {
            const manager = this.webRtcManager;
            if (!manager || isSuperseded()) return;
            const close = manager.close;
            if (typeof close !== "function" || isSuperseded()) return;
            if (options === undefined) {
                close.call(manager);
            } else {
                close.call(manager, options);
            }
        } catch (error) {
            if (!isSuperseded()) {
                errorApiQuietly("Error closing WebRTC manager:", error);
            }
        }
    }

    /**
     * Tears down local session resources (timers, bandwidth meter, WebRTC, and
     * WebSocket) so standalone callers whose `onErrorMessage` does not call
     * `disconnect()` cannot leak them.
     * @param {{abandonConnecting?: boolean, closeWebRtc?: boolean, markClosed?: boolean} | null} [options]
     */
    _teardownSession(options = {}) {
        const prevDepth = enterApiDepth(teardownDepths, this);
        bumpApiCounter(sessionTeardownCounts, this);
        const startBefore = getApiCounter(sessionStartCounts, this);
        const prepareBefore = getApiCounter(prepareAttemptCounts, this);
        const setupWsBefore = getApiCounter(setupWsAttemptCounts, this);
        const setupTimerArmBefore = getApiCounter(setupTimerArmCounts, this);
        const bandwidthArmBefore = getApiCounter(bandwidthArmCounts, this);
        const idleTimerStartBefore = getApiCounter(idleTimerStartCounts, this);
        const idleTimerArmBefore = getApiCounter(idleTimerArmCounts, this);
        const activityBefore = getApiCounter(activityNoteCounts, this);
        const isReplaced = () =>
            getApiCounter(sessionStartCounts, this) !== startBefore ||
            getApiCounter(prepareAttemptCounts, this) !== prepareBefore ||
            getApiCounter(setupWsAttemptCounts, this) !== setupWsBefore;
        const shouldContinue = () => !isReplaced();
        const shouldClearSetupTimer = () =>
            !isReplaced() && getApiCounter(setupTimerArmCounts, this) === setupTimerArmBefore;
        const shouldStopBandwidth = () =>
            !isReplaced() && getApiCounter(bandwidthArmCounts, this) === bandwidthArmBefore;
        const shouldClearIdleTimer = () =>
            !isReplaced() &&
            getApiCounter(idleTimerStartCounts, this) === idleTimerStartBefore &&
            getApiCounter(idleTimerArmCounts, this) === idleTimerArmBefore;
        try {
            const abandonConnectingOpt = readErrorProp(options, "abandonConnecting");
            if (isReplaced()) return;
            const abandonConnecting =
                abandonConnectingOpt === undefined ? true : Boolean(abandonConnectingOpt);
            const closeWebRtcOpt = readErrorProp(options, "closeWebRtc");
            if (isReplaced()) return;
            const closeWebRtc = closeWebRtcOpt === undefined ? true : Boolean(closeWebRtcOpt);
            const markClosedOpt = readErrorProp(options, "markClosed");
            if (isReplaced()) return;
            const markClosed =
                markClosedOpt === undefined
                    ? readErrorProp(this, "transportMode") === "webrtc"
                    : Boolean(markClosedOpt);
            if (isReplaced()) return;
            runGeminiTeardownMethodIf(this, "clearSetupTimer", shouldClearSetupTimer);
            if (isReplaced()) return;
            runGeminiTeardownMethodIf(this, "stopUpdateBandwidthUsage", shouldStopBandwidth);
            if (isReplaced()) return;
            runGeminiTeardownMethodIf(this, "clearIdleTimer", shouldClearIdleTimer);
            if (isReplaced()) return;
            if (
                getApiCounter(activityNoteCounts, this) === activityBefore &&
                getApiCounter(idleTimerStartCounts, this) === idleTimerStartBefore
            ) {
                try {
                    this.lastActivityAt = null;
                } catch {
                    // Best effort on frozen/hostile instances.
                }
            }
            if (isReplaced()) return;
            if (closeWebRtc) {
                runGeminiTeardownMethodIf(this, "_closeWebRtcManager", shouldContinue, {
                    markClosed,
                });
                if (isReplaced()) return;
            }
            const webSocket = readErrorProp(this, "webSocket");
            if (isReplaced()) return;
            try {
                this.webSocket = null;
            } catch {
                // Best effort; still detach and close webSocket below.
            }
            if (!isReplaced()) {
                try {
                    this.isSetupComplete = false;
                } catch {
                    // Best effort on frozen/hostile instances.
                }
            }
            if (webSocket) {
                markOpenWsHandledByTeardown(this, webSocket);
                for (const prop of /** @type {const} */ (["onopen", "onclose", "onerror", "onmessage"])) {
                    try {
                        webSocket[prop] = null;
                    } catch {
                        // Best-effort detachment of a half-initialized or hostile socket.
                    }
                }
                // Also reached from the setup timeout. A handshake that never
                // finished may never have reached the server, whose record would
                // then hold a --max_sessions slot until it expires. (this.webSocket
                // always belongs to this.sessionId; resume() clears it first.)
                if (abandonConnecting && !isReplaced()) {
                    let isConnecting = false;
                    try {
                        const wsCtor = WebSocket;
                        if (wsCtor) {
                            isConnecting = webSocket.readyState === wsCtor.CONNECTING;
                        }
                    } catch {
                        // Best-effort check when readyState or WebSocket throws.
                    }
                    if (isConnecting && !isReplaced()) {
                        const sessionId = readErrorProp(this, "sessionId");
                        if (!isReplaced() && sessionId !== undefined) {
                            runGeminiTeardownMethodIf(
                                this,
                                "abandonSession",
                                shouldContinue,
                                sessionId
                            );
                        }
                    }
                }
                markClosedSetupWebSocket(this, webSocket);
                try {
                    const close = webSocket.close;
                    if (typeof close === "function") {
                        close.call(webSocket, 1000);
                    }
                } catch {
                    // Best-effort cleanup of a half-initialized or broken socket.
                }
            }
        } finally {
            exitApiDepth(teardownDepths, this, prevDepth);
        }
    }

    /**
     * Best-effort session teardown for error paths so a throwing
     * `_teardownSession` override or getter cannot mask the original error,
     * escape out of timer/socket callbacks, or skip `_reportError()`. Falls
     * back to `GeminiLiveAPI.prototype._teardownSession` on throw unless a
     * replacement session was started re-entrantly.
     * @param {{abandonConnecting?: boolean, closeWebRtc?: boolean, markClosed?: boolean} | null} [options]
     * @returns {boolean} Whether teardown completed without throwing.
     */
    _teardownSessionQuietly(options = undefined) {
        const startBefore = getApiCounter(sessionStartCounts, this);
        const prepareBefore = getApiCounter(prepareAttemptCounts, this);
        const setupWsBefore = getApiCounter(setupWsAttemptCounts, this);
        const teardownBefore = getApiCounter(sessionTeardownCounts, this);
        const realTeardownBefore = getRealApiCounter(sessionTeardownCounts, this);
        const isReplaced = () =>
            getApiCounter(sessionStartCounts, this) !== startBefore ||
            getApiCounter(prepareAttemptCounts, this) !== prepareBefore ||
            getApiCounter(setupWsAttemptCounts, this) !== setupWsBefore;
        const fallback = GeminiLiveAPI.prototype._teardownSession;
        /** @type {unknown} */
        let called = null;
        try {
            const method = this._teardownSession;
            if (isReplaced() || getApiCounter(sessionTeardownCounts, this) !== teardownBefore) {
                return false;
            }
            if (typeof method !== "function") {
                throw new TypeError("_teardownSession is not a function");
            }
            called = method;
            if (options === undefined) {
                method.call(this);
            } else {
                method.call(this, options);
            }
            return true;
        } catch {
            if (
                isReplaced() ||
                getRealApiCounter(sessionTeardownCounts, this) !== realTeardownBefore ||
                called === fallback ||
                typeof fallback !== "function"
            ) {
                return false;
            }
            try {
                if (options === undefined) {
                    fallback.call(this);
                } else {
                    fallback.call(this, options);
                }
                return true;
            } catch {
                return false;
            }
        }
    }

    /**
     * Reports an error message through `this.onErrorMessage` without letting a
     * throwing getter, non-function override, synchronous throw, or rejected
     * promise escape.
     * @param {string} message
     */
    _reportError(message) {
        bumpApiCounter(reportErrorCounts, this);
        const startBefore = getApiCounter(sessionStartCounts, this);
        const teardownBefore = getApiCounter(sessionTeardownCounts, this);
        const disconnectBefore = getApiCounter(disconnectCounts, this);
        const cancelBefore = getApiCounter(cancelPrepareCounts, this);
        const prepareBefore = getApiCounter(prepareAttemptCounts, this);
        const setupWsBefore = getApiCounter(setupWsAttemptCounts, this);
        const wsCloseBefore = getApiCounter(wsCloseCounts, this);
        const isSuperseded = () =>
            getApiCounter(sessionStartCounts, this) !== startBefore ||
            getApiCounter(sessionTeardownCounts, this) !== teardownBefore ||
            getApiCounter(disconnectCounts, this) !== disconnectBefore ||
            getApiCounter(cancelPrepareCounts, this) !== cancelBefore ||
            getApiCounter(prepareAttemptCounts, this) !== prepareBefore ||
            getApiCounter(setupWsAttemptCounts, this) !== setupWsBefore ||
            getApiCounter(wsCloseCounts, this) !== wsCloseBefore;
        invokeApiCallbackIf(this, "onErrorMessage", () => !isSuperseded(), message);
    }

    /**
     * Reports an idle timeout through `this.onIdleTimeout` without letting a
     * throwing getter, non-function override, synchronous throw, or rejected
     * promise escape.
     * @param {string} message
     */
    _reportIdleTimeout(message) {
        bumpApiCounter(reportIdleTimeoutCounts, this);
        const startBefore = getApiCounter(sessionStartCounts, this);
        const teardownBefore = getApiCounter(sessionTeardownCounts, this);
        const disconnectBefore = getApiCounter(disconnectCounts, this);
        const cancelBefore = getApiCounter(cancelPrepareCounts, this);
        const prepareBefore = getApiCounter(prepareAttemptCounts, this);
        const setupWsBefore = getApiCounter(setupWsAttemptCounts, this);
        const wsCloseBefore = getApiCounter(wsCloseCounts, this);
        const idleStartBefore = getApiCounter(idleTimerStartCounts, this);
        const idleClearBefore = getApiCounter(idleTimerClearCounts, this);
        const isSuperseded = () =>
            getApiCounter(sessionStartCounts, this) !== startBefore ||
            getApiCounter(sessionTeardownCounts, this) !== teardownBefore ||
            getApiCounter(disconnectCounts, this) !== disconnectBefore ||
            getApiCounter(cancelPrepareCounts, this) !== cancelBefore ||
            getApiCounter(prepareAttemptCounts, this) !== prepareBefore ||
            getApiCounter(setupWsAttemptCounts, this) !== setupWsBefore ||
            getApiCounter(wsCloseCounts, this) !== wsCloseBefore ||
            getApiCounter(idleTimerStartCounts, this) !== idleStartBefore ||
            getApiCounter(idleTimerClearCounts, this) !== idleClearBefore;
        invokeApiCallbackIf(this, "onIdleTimeout", () => !isSuperseded(), message);
    }

    /**
     * Opens the WebSocket for an already-prepared session. If creating or
     * wiring the socket throws synchronously, abandons the backend session
     * record, clears any partial connection state, and reports the error
     * before rethrowing.
     * @param {string} sessionId
     */
    openPreparedWebSocket(sessionId) {
        const teardownBefore = getApiCounter(sessionTeardownCounts, this);
        const disconnectBefore = getApiCounter(disconnectCounts, this);
        const cancelBefore = getApiCounter(cancelPrepareCounts, this);
        const prepareBefore = getApiCounter(prepareAttemptCounts, this);
        const setupWsBefore = getApiCounter(setupWsAttemptCounts, this);
        const wsCloseBefore = getApiCounter(wsCloseCounts, this);
        const startBefore = getApiCounter(sessionStartCounts, this);
        /** @type {{ api: unknown, sessionId: unknown, invokingOwnSetup: boolean, ownSetupWsGen: number | null, openedWebSockets: Set<unknown>, abandoned: boolean, teardownHandledWs: boolean }} */
        const openRecord = {
            api: this,
            sessionId,
            invokingOwnSetup: false,
            ownSetupWsGen: null,
            openedWebSockets: new Set(),
            abandoned: false,
            teardownHandledWs: false,
        };
        activeOpenWsRecords.push(openRecord);
        const getExpectedSetupWsCount = () =>
            openRecord.ownSetupWsGen !== null ? openRecord.ownSetupWsGen : setupWsBefore;
        const isSuperseded = () =>
            getApiCounter(sessionStartCounts, this) !== startBefore ||
            getApiCounter(sessionTeardownCounts, this) !== teardownBefore ||
            getApiCounter(disconnectCounts, this) !== disconnectBefore ||
            getApiCounter(cancelPrepareCounts, this) !== cancelBefore ||
            getApiCounter(prepareAttemptCounts, this) !== prepareBefore ||
            getApiCounter(wsCloseCounts, this) !== wsCloseBefore ||
            getApiCounter(setupWsAttemptCounts, this) !== getExpectedSetupWsCount();
        const shouldAbandonSupersededSession = () => {
            if (openRecord.abandoned || openRecord.teardownHandledWs) return false;
            if (getApiCounter(wsCloseCounts, this) !== wsCloseBefore) return false;
            // Don't abandon if a replacement setupWebSocketToService() took over the same sessionId.
            const wsSetupChanged =
                getApiCounter(setupWsAttemptCounts, this) !== getExpectedSetupWsCount();
            if (wsSetupChanged) {
                const currentSessionId = readErrorProp(this, "sessionId");
                if (
                    openRecord.abandoned ||
                    openRecord.teardownHandledWs ||
                    getApiCounter(wsCloseCounts, this) !== wsCloseBefore ||
                    currentSessionId === sessionId
                ) {
                    return false;
                }
            }
            return true;
        };
        try {
            const setupWebSocket = this.setupWebSocketToService;
            if (isSuperseded()) {
                if (shouldAbandonSupersededSession()) {
                    runGeminiTeardownMethod(this, "abandonSession", sessionId);
                }
                return;
            }
            if (typeof setupWebSocket !== "function") {
                throw new TypeError("setupWebSocketToService is not a function");
            }
            openRecord.invokingOwnSetup = true;
            setupWebSocket.call(this);
            if (
                isSuperseded() &&
                shouldAbandonSupersededSession() &&
                (getApiCounter(sessionStartCounts, this) !== startBefore ||
                    getApiCounter(sessionTeardownCounts, this) !== teardownBefore ||
                    getApiCounter(disconnectCounts, this) !== disconnectBefore ||
                    getApiCounter(cancelPrepareCounts, this) !== cancelBefore ||
                    getApiCounter(prepareAttemptCounts, this) !== prepareBefore)
            ) {
                runGeminiTeardownMethod(this, "abandonSession", sessionId);
            }
        } catch (error) {
            if (isSuperseded()) {
                if (shouldAbandonSupersededSession()) {
                    runGeminiTeardownMethod(this, "abandonSession", sessionId);
                }
                bumpApiCounter(supersededErrorCounts, this);
                throw error;
            }
            if (!openRecord.abandoned) {
                runGeminiTeardownMethod(this, "abandonSession", sessionId);
                if (isSuperseded()) {
                    bumpApiCounter(supersededErrorCounts, this);
                    throw error;
                }
            }
            if (
                !runGeminiErrorTeardownAndReport(
                    this,
                    () => `Could not open the WebSocket connection: ${formatErrorReason(error)}`,
                    { abandonConnecting: false }
                )
            ) {
                bumpApiCounter(supersededErrorCounts, this);
            } else {
                bumpApiCounter(handledSessionErrorCounts, this);
            }
            throw error;
        } finally {
            removeActiveRecord(activeOpenWsRecords, openRecord);
        }
    }

    /**
     * Arms the idle timer for an already-opened session. If arming fails,
     * abandons the backend session record, clears the connection state, and
     * reports the error before rethrowing (matching openPreparedWebSocket()).
     * @param {string} sessionId
     * @param {{keepActivity?: boolean} | null} [options]
     */
    _startIdleTimerForSession(sessionId, options = undefined) {
        const teardownBefore = getApiCounter(sessionTeardownCounts, this);
        const disconnectBefore = getApiCounter(disconnectCounts, this);
        const cancelBefore = getApiCounter(cancelPrepareCounts, this);
        const prepareBefore = getApiCounter(prepareAttemptCounts, this);
        const setupWsBefore = getApiCounter(setupWsAttemptCounts, this);
        const wsCloseBefore = getApiCounter(wsCloseCounts, this);
        const startBefore = getApiCounter(sessionStartCounts, this);
        const idleStartBefore = getApiCounter(idleTimerStartCounts, this);
        const idleClearBefore = getApiCounter(idleTimerClearCounts, this);
        /** @type {{ api: unknown, sessionId: unknown, invokingOwnStart: boolean, ownIdleStartGen: number | null, abandoned: boolean }} */
        const startRecord = {
            api: this,
            sessionId,
            invokingOwnStart: false,
            ownIdleStartGen: null,
            abandoned: false,
        };
        activeStartIdleRecords.push(startRecord);
        const isSuperseded = () => {
            const expectedIdleStart =
                startRecord.ownIdleStartGen !== null
                    ? startRecord.ownIdleStartGen
                    : idleStartBefore;
            return (
                getApiCounter(sessionStartCounts, this) !== startBefore ||
                getApiCounter(sessionTeardownCounts, this) !== teardownBefore ||
                getApiCounter(disconnectCounts, this) !== disconnectBefore ||
                getApiCounter(cancelPrepareCounts, this) !== cancelBefore ||
                getApiCounter(prepareAttemptCounts, this) !== prepareBefore ||
                getApiCounter(setupWsAttemptCounts, this) !== setupWsBefore ||
                getApiCounter(wsCloseCounts, this) !== wsCloseBefore ||
                getApiCounter(idleTimerStartCounts, this) !== expectedIdleStart ||
                (!startRecord.invokingOwnStart &&
                    getApiCounter(idleTimerClearCounts, this) !== idleClearBefore)
            );
        };
        try {
            const startIdleTimer = this.startIdleTimer;
            if (isSuperseded()) return;
            if (typeof startIdleTimer !== "function") {
                throw new TypeError("startIdleTimer is not a function");
            }
            startRecord.invokingOwnStart = true;
            if (options === undefined) {
                startIdleTimer.call(this);
            } else {
                startIdleTimer.call(this, options);
            }
        } catch (error) {
            if (isSuperseded()) {
                bumpApiCounter(supersededErrorCounts, this);
                throw error;
            }
            if (!startRecord.abandoned) {
                runGeminiTeardownMethod(this, "abandonSession", sessionId);
                if (isSuperseded()) {
                    bumpApiCounter(supersededErrorCounts, this);
                    throw error;
                }
            }
            if (
                !runGeminiErrorTeardownAndReport(
                    this,
                    () => `Could not start the session idle timer: ${formatErrorReason(error)}`,
                    { abandonConnecting: false },
                    { checkIdleStart: true }
                )
            ) {
                bumpApiCounter(supersededErrorCounts, this);
            } else {
                bumpApiCounter(handledSessionErrorCounts, this);
            }
            throw error;
        } finally {
            removeActiveRecord(activeStartIdleRecords, startRecord);
        }
    }

    /**
     * Initiates the overall connection process: prepares the session and establishes the WebSocket.
     */
    async connect() {
        const startGen = bumpApiCounter(sessionStartCounts, this);
        const teardownAtEntry = getApiCounter(sessionTeardownCounts, this);
        const realTeardownAtEntry = getRealApiCounter(sessionTeardownCounts, this);
        const disconnectAtEntry = getApiCounter(disconnectCounts, this);
        const cancelAtEntry = getApiCounter(cancelPrepareCounts, this);
        const realCancelAtEntry = getRealApiCounter(cancelPrepareCounts, this);
        const setupWsAtEntry = getApiCounter(setupWsAttemptCounts, this);
        const prepareAtEntry = getApiCounter(prepareAttemptCounts, this);
        let sessionId;
        let attempt;
        let cancelledPrepare = false;
        let toreDownPrevious = false;
        let cancelAfterOwn = cancelAtEntry;
        let teardownAfterOwn = teardownAtEntry;
        const isPrePrepareSuperseded = () => {
            if (
                getApiCounter(sessionStartCounts, this) !== startGen ||
                getApiCounter(disconnectCounts, this) !== disconnectAtEntry ||
                getApiCounter(setupWsAttemptCounts, this) !== setupWsAtEntry ||
                getApiCounter(prepareAttemptCounts, this) !== prepareAtEntry
            ) {
                return true;
            }
            if (toreDownPrevious) {
                return (
                    getApiCounter(sessionTeardownCounts, this) !== teardownAfterOwn ||
                    getApiCounter(cancelPrepareCounts, this) !== cancelAfterOwn
                );
            }
            if (cancelledPrepare) {
                return (
                    getApiCounter(cancelPrepareCounts, this) !== cancelAfterOwn ||
                    getApiCounter(sessionTeardownCounts, this) > teardownAtEntry + 1
                );
            }
            return (
                getApiCounter(sessionTeardownCounts, this) !== teardownAtEntry ||
                getApiCounter(cancelPrepareCounts, this) > cancelAtEntry + 1
            );
        };
        try {
            // Tear down any previous session first so direct callers that invoke
            // connect() without disconnect() cannot orphan a socket or timers.
            // Keep the "negotiating" WebRTC state set for this new attempt;
            // disconnect() or a connection failure will mark it "closed".
            const cancelPrepareFn = this.cancelPrepare;
            if (
                isPrePrepareSuperseded() ||
                getApiCounter(cancelPrepareCounts, this) !== cancelAtEntry
            ) {
                return;
            }
            if (typeof cancelPrepareFn !== "function") {
                throw new TypeError("cancelPrepare is not a function");
            }
            cancelPrepareFn.call(this);
            cancelledPrepare = true;
            cancelAfterOwn = getApiCounter(cancelPrepareCounts, this);
            if (
                getApiCounter(sessionStartCounts, this) !== startGen ||
                getApiCounter(disconnectCounts, this) !== disconnectAtEntry ||
                getApiCounter(sessionTeardownCounts, this) !== teardownAtEntry ||
                getApiCounter(setupWsAttemptCounts, this) !== setupWsAtEntry ||
                getApiCounter(prepareAttemptCounts, this) !== prepareAtEntry ||
                cancelAfterOwn > cancelAtEntry + 1
            ) {
                return;
            }
            const teardownSessionFn = this._teardownSession;
            if (
                isPrePrepareSuperseded() ||
                getApiCounter(sessionTeardownCounts, this) !== teardownAtEntry
            ) {
                return;
            }
            if (typeof teardownSessionFn !== "function") {
                throw new TypeError("_teardownSession is not a function");
            }
            teardownSessionFn.call(this, { markClosed: false });
            toreDownPrevious = true;
            teardownAfterOwn = getApiCounter(sessionTeardownCounts, this);
            if (isPrePrepareSuperseded() || teardownAfterOwn > teardownAtEntry + 1) {
                return;
            }
            // A fresh ID per connection, so cleanup of the previous connection on
            // the backend can't remove this one.
            sessionId = randomId();
            if (isPrePrepareSuperseded()) return;
            this.sessionId = sessionId;
            if (isPrePrepareSuperseded()) return;
            this.latestResumptionHandle = "";
            if (isPrePrepareSuperseded()) return;
            attempt = claimApiConnectAttempt(this, () => !isPrePrepareSuperseded());
            if (isPrePrepareSuperseded()) return;
            this.autoResumeTimes = [];
            if (isPrePrepareSuperseded()) return;
        } catch (error) {
            if (isPrePrepareSuperseded()) {
                return;
            }
            const cancelBeforeLog = getApiCounter(cancelPrepareCounts, this);
            const teardownBeforeLog = getApiCounter(sessionTeardownCounts, this);
            errorApiQuietly("connect(): Connection sequence failed.", error);
            if (
                isPrePrepareSuperseded() ||
                getApiCounter(cancelPrepareCounts, this) !== cancelBeforeLog ||
                getApiCounter(sessionTeardownCounts, this) !== teardownBeforeLog
            ) {
                return;
            }
            if (!cancelledPrepare) {
                const cancelSnap = snapshotTeardownLifecycle(this);
                if (getRealApiCounter(cancelPrepareCounts, this) === realCancelAtEntry) {
                    runGeminiTeardownFallback(this, "cancelPrepare");
                }
                if (
                    isSupersededAfterTeardown(this, cancelSnap, { allowDisconnect: true }) ||
                    getApiCounter(disconnectCounts, this) !== cancelSnap.disconnect ||
                    getApiCounter(sessionTeardownCounts, this) !== teardownAfterOwn ||
                    getApiCounter(cancelPrepareCounts, this) > cancelSnap.cancel + 1
                ) {
                    return;
                }
            }
            const teardownSnap = snapshotTeardownLifecycle(this);
            const realTeardownBefore = getRealApiCounter(sessionTeardownCounts, this);
            const realWebRtcCloseBefore = getRealApiCounter(webRtcCloseCounts, this);
            const alreadyDelegatedTeardown =
                cancelledPrepare && !toreDownPrevious && realTeardownBefore !== realTeardownAtEntry;
            const torndown = alreadyDelegatedTeardown
                ? true
                : cancelledPrepare && !toreDownPrevious
                  ? runGeminiTeardownFallback(this, "_teardownSession", { abandonConnecting: true })
                  : runGeminiTeardownMethodIf(
                        this,
                        "_teardownSessionQuietly",
                        () =>
                            !isSupersededAfterTeardown(this, teardownSnap) &&
                            getRealApiCounter(sessionTeardownCounts, this) === realTeardownBefore,
                        {
                            abandonConnecting: !toreDownPrevious,
                        }
                    );
            if (isSupersededAfterTeardown(this, teardownSnap)) {
                return;
            }
            if (!torndown && getRealApiCounter(webRtcCloseCounts, this) === realWebRtcCloseBefore) {
                const rtcSnap = snapshotTeardownLifecycle(this);
                const rtcTeardownBefore = getApiCounter(sessionTeardownCounts, this);
                const rtcCloseBefore = getWebRtcCloseCount(this);
                const rtcRealCloseBefore = getRealApiCounter(webRtcCloseCounts, this);
                const markClosed = readErrorProp(this, "transportMode") === "webrtc";
                if (
                    isSupersededAfterTeardown(this, rtcSnap) ||
                    getApiCounter(sessionTeardownCounts, this) !== rtcTeardownBefore ||
                    getWebRtcCloseCount(this) !== rtcCloseBefore
                ) {
                    return;
                }
                runGeminiTeardownMethodIf(
                    this,
                    "_closeWebRtcManager",
                    () =>
                        !isSupersededAfterTeardown(this, rtcSnap) &&
                        getApiCounter(sessionTeardownCounts, this) === rtcTeardownBefore &&
                        getRealApiCounter(webRtcCloseCounts, this) === rtcRealCloseBefore,
                    { markClosed }
                );
                if (
                    isSupersededAfterTeardown(this, rtcSnap) ||
                    getApiCounter(sessionTeardownCounts, this) !== rtcTeardownBefore
                ) {
                    return;
                }
            }
            const reportSnap = snapshotTeardownLifecycle(this);
            const reportTeardownBefore = getApiCounter(sessionTeardownCounts, this);
            const errorMessage = `Could not start the connection: ${formatErrorReason(error)}`;
            if (
                isSupersededAfterTeardown(this, reportSnap) ||
                getApiCounter(sessionTeardownCounts, this) !== reportTeardownBefore
            ) {
                return;
            }
            runGeminiTeardownMethodIf(
                this,
                "_reportError",
                () =>
                    !isSupersededAfterTeardown(this, reportSnap) &&
                    getApiCounter(sessionTeardownCounts, this) === reportTeardownBefore,
                errorMessage
            );
            return;
        }
        const sessionAbandonRecord = { api: this, sessionId, abandoned: false };
        activeSessionAbandonRecords.push(sessionAbandonRecord);
        try {
            const wsCloseBeforePrepare = getApiCounter(wsCloseCounts, this);
            const prepareSuccessBefore = getApiCounter(prepareSuccessCounts, this);
            const handledBeforePrepare = getApiCounter(handledSessionErrorCounts, this);
            const supersededBeforePrepare = getApiCounter(supersededErrorCounts, this);
            const isPrepareSuperseded = (allowOwnPrepare = false) =>
                getApiCounter(sessionStartCounts, this) !== startGen ||
                getApiCounter(disconnectCounts, this) !== disconnectAtEntry ||
                getApiCounter(sessionTeardownCounts, this) !== teardownAfterOwn ||
                getApiCounter(cancelPrepareCounts, this) !== cancelAfterOwn ||
                getApiCounter(setupWsAttemptCounts, this) !== setupWsAtEntry ||
                getApiCounter(wsCloseCounts, this) !== wsCloseBeforePrepare ||
                (allowOwnPrepare
                    ? getApiCounter(prepareAttemptCounts, this) > prepareAtEntry + 1
                    : getApiCounter(prepareAttemptCounts, this) !== prepareAtEntry);
            /** @param {boolean} requireProtoSuccess */
            const shouldAbandonAfterPrepare = (requireProtoSuccess) => {
                if (
                    (requireProtoSuccess &&
                        getApiCounter(prepareSuccessCounts, this) === prepareSuccessBefore) ||
                    sessionAbandonRecord.abandoned
                ) {
                    return false;
                }
                if (getApiCounter(setupWsAttemptCounts, this) !== setupWsAtEntry) {
                    const currentSessionId = readErrorProp(this, "sessionId");
                    if (sessionAbandonRecord.abandoned || currentSessionId === sessionId) {
                        return false;
                    }
                }
                return true;
            };
            let invokingPrepare = false;
            let ready;
            let prepareSuperseded = false;
            try {
                const prepareFn = this.prepare;
                if (isPrepareSuperseded(false)) {
                    return;
                }
                if (typeof prepareFn !== "function") {
                    throw new TypeError("prepare is not a function");
                }
                invokingPrepare = true;
                const preparePromise = prepareFn.call(this, attempt);
                const prepareResult = await awaitOwnedApiValue(preparePromise, () => !isPrepareSuperseded(true), {
                    fallbackNativePromise: true,
                    settleSupersededNativePromise: true,
                });
                ready = prepareResult.value;
                prepareSuperseded = Boolean(prepareResult.superseded);
            } catch (error) {
                if (getApiCounter(supersededErrorCounts, this) !== supersededBeforePrepare) {
                    return;
                }
                if (getApiCounter(handledSessionErrorCounts, this) !== handledBeforePrepare) {
                    if (
                        getApiCounter(sessionStartCounts, this) === startGen &&
                        getApiCounter(prepareAttemptCounts, this) === prepareAtEntry + 1 &&
                        getApiCounter(setupWsAttemptCounts, this) === setupWsAtEntry
                    ) {
                        errorApiQuietly("connect(): Connection sequence failed.", error);
                    }
                    return;
                }
                if (isPrepareSuperseded(invokingPrepare)) {
                    if (shouldAbandonAfterPrepare(true)) {
                        runGeminiTeardownMethod(this, "abandonSession", sessionId);
                    }
                    return;
                }
                const prepareBeforeLog = getApiCounter(prepareAttemptCounts, this);
                errorApiQuietly("connect(): Connection sequence failed.", error);
                if (shouldAbandonAfterPrepare(true)) {
                    runGeminiTeardownMethod(this, "abandonSession", sessionId);
                }
                if (
                    isPrepareSuperseded(invokingPrepare) ||
                    getApiCounter(prepareAttemptCounts, this) !== prepareBeforeLog
                ) {
                    return;
                }
                runGeminiErrorTeardownAndReport(
                    this,
                    () => `Could not start the connection: ${formatErrorReason(error)}`,
                    { abandonConnecting: false }
                );
                return;
            }
            const isSupersededAfterPrepare = () => {
                if (isPrepareSuperseded(true)) {
                    return true;
                }
                const currentAttemptAfterPrepare = readErrorProp(this, "connectAttempt");
                return (
                    isPrepareSuperseded(true) ||
                    (currentAttemptAfterPrepare !== undefined && currentAttemptAfterPrepare !== attempt)
                );
            };
            if (prepareSuperseded && ready === undefined) {
                const requireProtoSuccess =
                    !isSupersededAfterPrepare() ||
                    getApiCounter(prepareAttemptCounts, this) !== prepareAtEntry;
                if (shouldAbandonAfterPrepare(requireProtoSuccess)) {
                    runGeminiTeardownMethod(this, "abandonSession", sessionId);
                }
                return;
            }
            if (!ready) {
                if (shouldAbandonAfterPrepare(true)) {
                    runGeminiTeardownMethod(this, "abandonSession", sessionId);
                }
                return; // Cancelled by disconnect().
            }
            if (prepareSuperseded || isSupersededAfterPrepare()) {
                if (shouldAbandonAfterPrepare(false)) {
                    runGeminiTeardownMethod(this, "abandonSession", sessionId);
                }
                return;
            }
            const teardownBeforeOpen = getApiCounter(sessionTeardownCounts, this);
            const cancelBeforeOpen = getApiCounter(cancelPrepareCounts, this);
            const prepareBeforeOpen = getApiCounter(prepareAttemptCounts, this);
            const setupWsBeforeOpen = getApiCounter(setupWsAttemptCounts, this);
            const wsCloseBeforeOpen = getApiCounter(wsCloseCounts, this);
            const handledBeforeOpen = getApiCounter(handledSessionErrorCounts, this);
            const supersededBeforeOpen = getApiCounter(supersededErrorCounts, this);
            const isOpenCounterSuperseded = (allowOwnSetupWs = false) =>
                getApiCounter(sessionStartCounts, this) !== startGen ||
                getApiCounter(disconnectCounts, this) !== disconnectAtEntry ||
                getApiCounter(sessionTeardownCounts, this) !== teardownBeforeOpen ||
                getApiCounter(cancelPrepareCounts, this) !== cancelBeforeOpen ||
                getApiCounter(prepareAttemptCounts, this) !== prepareBeforeOpen ||
                getApiCounter(wsCloseCounts, this) !== wsCloseBeforeOpen ||
                (allowOwnSetupWs
                    ? getApiCounter(setupWsAttemptCounts, this) > setupWsBeforeOpen + 1
                    : getApiCounter(setupWsAttemptCounts, this) !== setupWsBeforeOpen);
            const isOpenSuperseded = (allowOwnSetupWs = false) => {
                if (isOpenCounterSuperseded(allowOwnSetupWs)) {
                    return true;
                }
                const currentAttemptVal = readErrorProp(this, "connectAttempt");
                return (
                    isOpenCounterSuperseded(allowOwnSetupWs) ||
                    (currentAttemptVal !== undefined && currentAttemptVal !== attempt)
                );
            };
            const shouldAbandonOnOpenSuperseded = () => {
                if (
                    sessionAbandonRecord.abandoned ||
                    getApiCounter(wsCloseCounts, this) !== wsCloseBeforeOpen
                ) {
                    return false;
                }
                if (getApiCounter(setupWsAttemptCounts, this) !== setupWsBeforeOpen) {
                    const currentSessionId = readErrorProp(this, "sessionId");
                    if (
                        sessionAbandonRecord.abandoned ||
                        getApiCounter(wsCloseCounts, this) !== wsCloseBeforeOpen ||
                        currentSessionId === sessionId
                    ) {
                        return false;
                    }
                }
                return true;
            };
            logApiQuietly("connect(): Preparation successful. Starting WebSocket connection...");
            if (isOpenSuperseded(false)) {
                if (shouldAbandonOnOpenSuperseded()) {
                    runGeminiTeardownMethod(this, "abandonSession", sessionId);
                }
                return;
            }
            let invokingOpen = false;
            try {
                const openPreparedWebSocket = this.openPreparedWebSocket;
                if (isOpenSuperseded(false)) {
                    if (shouldAbandonOnOpenSuperseded()) {
                        runGeminiTeardownMethod(this, "abandonSession", sessionId);
                    }
                    return;
                }
                if (typeof openPreparedWebSocket !== "function") {
                    throw new TypeError("openPreparedWebSocket is not a function");
                }
                invokingOpen = true;
                openPreparedWebSocket.call(this, sessionId);
            } catch (error) {
                if (getApiCounter(supersededErrorCounts, this) !== supersededBeforeOpen) {
                    return;
                }
                if (getApiCounter(handledSessionErrorCounts, this) !== handledBeforeOpen) {
                    if (
                        getApiCounter(sessionStartCounts, this) === startGen &&
                        getApiCounter(prepareAttemptCounts, this) === prepareBeforeOpen &&
                        getApiCounter(setupWsAttemptCounts, this) <= setupWsBeforeOpen + 1
                    ) {
                        errorApiQuietly("connect(): Connection sequence failed.", error);
                    }
                    return;
                }
                if (isOpenSuperseded(invokingOpen)) {
                    if (shouldAbandonOnOpenSuperseded()) {
                        runGeminiTeardownMethod(this, "abandonSession", sessionId);
                    }
                    return;
                }
                const setupWsBeforeLog = getApiCounter(setupWsAttemptCounts, this);
                errorApiQuietly("connect(): Connection sequence failed.", error);
                if (
                    getApiCounter(setupWsAttemptCounts, this) !== setupWsBeforeLog ||
                    isOpenSuperseded(invokingOpen) ||
                    getApiCounter(setupWsAttemptCounts, this) !== setupWsBeforeLog
                ) {
                    if (shouldAbandonOnOpenSuperseded()) {
                        runGeminiTeardownMethod(this, "abandonSession", sessionId);
                    }
                    return;
                }
                if (!sessionAbandonRecord.abandoned) {
                    runGeminiTeardownMethod(this, "abandonSession", sessionId);
                    if (
                        getApiCounter(setupWsAttemptCounts, this) !== setupWsBeforeLog ||
                        isOpenSuperseded(invokingOpen) ||
                        getApiCounter(setupWsAttemptCounts, this) !== setupWsBeforeLog
                    ) {
                        return;
                    }
                }
                runGeminiErrorTeardownAndReport(
                    this,
                    () => `Could not open the WebSocket connection: ${formatErrorReason(error)}`,
                    { abandonConnecting: false }
                );
                return;
            }
            if (isOpenSuperseded(true)) {
                return;
            }
            const teardownBeforeIdle = getApiCounter(sessionTeardownCounts, this);
            const cancelBeforeIdle = getApiCounter(cancelPrepareCounts, this);
            const prepareBeforeIdle = getApiCounter(prepareAttemptCounts, this);
            const setupWsBeforeIdle = getApiCounter(setupWsAttemptCounts, this);
            const wsCloseBeforeIdle = getApiCounter(wsCloseCounts, this);
            const idleStartBeforeIdle = getApiCounter(idleTimerStartCounts, this);
            const idleClearBeforeIdle = getApiCounter(idleTimerClearCounts, this);
            const handledBeforeIdle = getApiCounter(handledSessionErrorCounts, this);
            const supersededBeforeIdle = getApiCounter(supersededErrorCounts, this);
            const isIdleCounterSuperseded = (allowOwnIdleStart = false) =>
                getApiCounter(sessionStartCounts, this) !== startGen ||
                getApiCounter(disconnectCounts, this) !== disconnectAtEntry ||
                getApiCounter(sessionTeardownCounts, this) !== teardownBeforeIdle ||
                getApiCounter(cancelPrepareCounts, this) !== cancelBeforeIdle ||
                getApiCounter(prepareAttemptCounts, this) !== prepareBeforeIdle ||
                getApiCounter(setupWsAttemptCounts, this) !== setupWsBeforeIdle ||
                getApiCounter(wsCloseCounts, this) !== wsCloseBeforeIdle ||
                (allowOwnIdleStart
                    ? getApiCounter(idleTimerStartCounts, this) > idleStartBeforeIdle + 1
                    : getApiCounter(idleTimerStartCounts, this) !== idleStartBeforeIdle) ||
                (!allowOwnIdleStart &&
                    getApiCounter(idleTimerClearCounts, this) !== idleClearBeforeIdle);
            const isIdleSuperseded = (allowOwnIdleStart = false) => {
                if (isIdleCounterSuperseded(allowOwnIdleStart)) {
                    return true;
                }
                const currentAttemptVal = readErrorProp(this, "connectAttempt");
                return (
                    isIdleCounterSuperseded(allowOwnIdleStart) ||
                    (currentAttemptVal !== undefined && currentAttemptVal !== attempt)
                );
            };
            let invokingIdle = false;
            try {
                const startIdleTimerForSession = this._startIdleTimerForSession;
                if (isIdleSuperseded(false)) {
                    return;
                }
                if (typeof startIdleTimerForSession !== "function") {
                    throw new TypeError("_startIdleTimerForSession is not a function");
                }
                invokingIdle = true;
                startIdleTimerForSession.call(this, sessionId);
            } catch (error) {
                if (getApiCounter(supersededErrorCounts, this) !== supersededBeforeIdle) {
                    return;
                }
                if (getApiCounter(handledSessionErrorCounts, this) !== handledBeforeIdle) {
                    if (
                        getApiCounter(sessionStartCounts, this) === startGen &&
                        getApiCounter(prepareAttemptCounts, this) === prepareBeforeIdle &&
                        getApiCounter(setupWsAttemptCounts, this) === setupWsBeforeIdle &&
                        getApiCounter(idleTimerStartCounts, this) <= idleStartBeforeIdle + 1
                    ) {
                        errorApiQuietly("connect(): Connection sequence failed.", error);
                    }
                    return;
                }
                if (isIdleSuperseded(invokingIdle)) {
                    return;
                }
                const idleStartBeforeLog = getApiCounter(idleTimerStartCounts, this);
                const idleClearBeforeLog = getApiCounter(idleTimerClearCounts, this);
                errorApiQuietly("connect(): Connection sequence failed.", error);
                if (
                    getApiCounter(idleTimerStartCounts, this) !== idleStartBeforeLog ||
                    getApiCounter(idleTimerClearCounts, this) !== idleClearBeforeLog ||
                    isIdleSuperseded(invokingIdle) ||
                    getApiCounter(idleTimerStartCounts, this) !== idleStartBeforeLog ||
                    getApiCounter(idleTimerClearCounts, this) !== idleClearBeforeLog
                ) {
                    return;
                }
                if (!sessionAbandonRecord.abandoned) {
                    runGeminiTeardownMethod(this, "abandonSession", sessionId);
                    if (
                        getApiCounter(idleTimerStartCounts, this) !== idleStartBeforeLog ||
                        getApiCounter(idleTimerClearCounts, this) !== idleClearBeforeLog ||
                        isIdleSuperseded(invokingIdle) ||
                        getApiCounter(idleTimerStartCounts, this) !== idleStartBeforeLog ||
                        getApiCounter(idleTimerClearCounts, this) !== idleClearBeforeLog
                    ) {
                        return;
                    }
                }
                runGeminiErrorTeardownAndReport(
                    this,
                    () => `Could not start the session idle timer: ${formatErrorReason(error)}`,
                    { abandonConnecting: false },
                    { checkIdleStart: true }
                );
            }
        } finally {
            removeActiveRecord(activeSessionAbandonRecords, sessionAbandonRecord);
        }
    }

    /**
     * Whether the current session can be resumed: resumption is on and the
     * server has sent this session a handle.
     * @returns {boolean}
     */
    canResume() {
        const isSuperseded = createSetupConfigSupersededChecker(this);
        const enabled = readErrorProp(this, "enableSessionResumption");
        if (isSuperseded() || !enabled) return false;
        const handle = readErrorProp(this, "latestResumptionHandle");
        if (isSuperseded()) return false;
        return typeof handle === "string" && handle.trim().length > 0;
    }

    /**
     * Rate-limits automatic resumes to AUTO_RESUME_LIMIT a minute, so a server
     * that keeps closing connections can't cause a reconnect loop.
     * @returns {boolean} Whether another automatic resume is allowed now.
     */
    takeAutoResume() {
        const attemptGen = bumpApiCounter(autoResumeAttemptCounts, this);
        const isSessionSuperseded = createSetupConfigSupersededChecker(this);
        const isSuperseded = () =>
            getApiCounter(autoResumeAttemptCounts, this) !== attemptGen ||
            isSessionSuperseded();
        const now = readApiPerformanceNow();
        if (!Number.isFinite(now) || isSuperseded()) {
            // Cannot measure the sliding window (or superseded); fail closed against reconnect loops.
            return false;
        }
        const rawTimes = readErrorProp(this, "autoResumeTimes");
        if (isSuperseded()) return false;
        const times = isSafeArray(rawTimes) ? safeArrayItems(rawTimes, isSuperseded) : [];
        if (isSuperseded()) return false;
        const recent = times.filter(
            (t) => typeof t === "number" && Number.isFinite(t) && now - t < 60000
        );
        if (recent.length >= AUTO_RESUME_LIMIT) {
            try {
                this.autoResumeTimes = recent;
            } catch {
                // Best effort; still enforce the rate limit.
            }
            return false;
        }
        recent.push(now);
        try {
            this.autoResumeTimes = recent;
        } catch {
            // Cannot record the resume timestamp; refuse auto-resume to avoid a reconnect loop.
            return false;
        }
        return !isSuperseded();
    }

    /**
     * Decides what to do about a GoAway. Resuming counts against the same
     * limit as resumes after a server restart, so a server that sends GoAway
     * right after every setup can't cause a reconnect loop.
     * @returns {"resume"|"unavailable"|"limited"} "resume" if the caller
     *     should resume now, "unavailable" if the session has no handle or
     *     resumption is off, "limited" if too many resumes happened recently.
     */
    goAwayAction() {
        const isSuperseded = createSetupConfigSupersededChecker(this);
        const autoResumeBefore = getApiCounter(autoResumeAttemptCounts, this);
        const canResume = this.canResume;
        if (isSuperseded()) return "unavailable";
        if (typeof canResume !== "function") {
            throw new TypeError("canResume is not a function");
        }
        if (!canResume.call(this) || isSuperseded()) return "unavailable";
        if (getApiCounter(autoResumeAttemptCounts, this) !== autoResumeBefore) {
            return "unavailable";
        }
        const takeAutoResume = this.takeAutoResume;
        if (
            isSuperseded() ||
            getApiCounter(autoResumeAttemptCounts, this) !== autoResumeBefore
        ) {
            return "unavailable";
        }
        if (typeof takeAutoResume !== "function") {
            throw new TypeError("takeAutoResume is not a function");
        }
        const allowed = takeAutoResume.call(this);
        if (isSuperseded()) return "unavailable";
        return allowed ? "resume" : "limited";
    }

    /**
     * Replaces the current connection with one that resumes the session from
     * `handle`, e.g. after a GoAway. The old connection is closed quietly.
     * @param {string} handle - Session resumption handle.
     * @returns {Promise<void>} Rejects if the new session could not be prepared or opened.
     */
    async resume(handle) {
        const startGen = bumpApiCounter(sessionStartCounts, this);
        const teardownAtEntry = getApiCounter(sessionTeardownCounts, this);
        const disconnectAtEntry = getApiCounter(disconnectCounts, this);
        const cancelAtEntry = getApiCounter(cancelPrepareCounts, this);
        const prepareAtEntry = getApiCounter(prepareAttemptCounts, this);
        const setupWsAtEntry = getApiCounter(setupWsAttemptCounts, this);
        const isEntrySuperseded = () =>
            getApiCounter(sessionStartCounts, this) !== startGen ||
            getApiCounter(sessionTeardownCounts, this) !== teardownAtEntry ||
            getApiCounter(disconnectCounts, this) !== disconnectAtEntry ||
            getApiCounter(cancelPrepareCounts, this) !== cancelAtEntry ||
            getApiCounter(prepareAttemptCounts, this) !== prepareAtEntry ||
            getApiCounter(setupWsAttemptCounts, this) !== setupWsAtEntry;
        const oldSessionId = readErrorProp(this, "sessionId");
        if (isEntrySuperseded()) {
            recordResumeHandled(this);
            return;
        }
        const oldWebSocket = readErrorProp(this, "webSocket");
        if (isEntrySuperseded()) {
            recordResumeHandled(this);
            return;
        }
        let clearedSetupTimer = false;
        let stoppedBandwidth = false;
        let cancelledPrepare = false;
        /** @type {"" | "clearSetupTimer" | "stopUpdateBandwidthUsage" | "_closeWebRtcManager" | "cancelPrepare"} */
        let failedTeardownStep = "";
        let abandonedOldSession = false;
        const abandonOldIfConnecting = () => {
            if (!oldWebSocket || abandonedOldSession) return;
            abandonedOldSession = true;
            let oldConnecting = false;
            try {
                const wsCtor = WebSocket;
                if (wsCtor) {
                    oldConnecting = oldWebSocket.readyState === wsCtor.CONNECTING;
                }
            } catch {
                // Best-effort check when readyState or WebSocket throws.
            }
            if (oldConnecting && oldSessionId !== undefined) {
                // Like _teardownSession(): a handshake that never finished may not
                // have reached the backend, so release its pending record now.
                runGeminiTeardownMethod(this, "abandonSession", oldSessionId);
            }
        };
        // A new session ID keeps the backend from mixing up the two connections.
        /** @type {string} */
        let sessionId;
        /** @type {number} */
        let attempt;
        const oldWsRecord = oldWebSocket
            ? { api: this, webSocket: oldWebSocket, closed: false }
            : null;
        if (oldWsRecord) {
            activeResumeOldWsRecords.push(oldWsRecord);
        }
        const resumeSetupWsGen = bumpApiCounter(setupWsAttemptCounts, this);
        let clearSetupBeforeTry = getRealApiCounter(setupTimerClearCounts, this);
        let stopBwBeforeTry = getRealApiCounter(bandwidthStopCounts, this);
        let cancelBeforeOwn = cancelAtEntry;
        let realCancelBeforeOwn = getRealApiCounter(cancelPrepareCounts, this);
        let cancelAfterOwn = cancelAtEntry;
        const isPrePrepareSuperseded = () => {
            if (
                getApiCounter(sessionStartCounts, this) !== startGen ||
                getApiCounter(sessionTeardownCounts, this) !== teardownAtEntry ||
                getApiCounter(disconnectCounts, this) !== disconnectAtEntry ||
                getApiCounter(prepareAttemptCounts, this) !== prepareAtEntry ||
                getApiCounter(setupWsAttemptCounts, this) !== resumeSetupWsGen
            ) {
                return true;
            }
            if (cancelledPrepare) {
                return getApiCounter(cancelPrepareCounts, this) !== cancelAfterOwn;
            }
            if (failedTeardownStep === "cancelPrepare") {
                return getApiCounter(cancelPrepareCounts, this) > cancelBeforeOwn + 1;
            }
            return getApiCounter(cancelPrepareCounts, this) !== cancelAtEntry;
        };
        const cleanupSupersededOldWebSocket = () => {
            if (oldWebSocket && oldWsRecord && !oldWsRecord.closed) {
                abandonOldIfConnecting();
                markClosedSetupWebSocket(this, oldWebSocket);
                GeminiLiveAPI._closeWebSocketQuietly(oldWebSocket);
                oldWsRecord.closed = true;
            }
            recordResumeHandled(this);
        };
        try {
            sessionId = randomId();
            if (isPrePrepareSuperseded()) {
                cleanupSupersededOldWebSocket();
                return;
            }
            this.webSocket = null;
            if (isPrePrepareSuperseded()) {
                cleanupSupersededOldWebSocket();
                return;
            }
            this.isSetupComplete = false;
            if (isPrePrepareSuperseded()) {
                cleanupSupersededOldWebSocket();
                return;
            }
            clearSetupBeforeTry = getRealApiCounter(setupTimerClearCounts, this);
            failedTeardownStep = "clearSetupTimer";
            const clearSetupTimerFn = this.clearSetupTimer;
            if (isPrePrepareSuperseded()) {
                cleanupSupersededOldWebSocket();
                return;
            }
            if (typeof clearSetupTimerFn !== "function") {
                throw new TypeError("clearSetupTimer is not a function");
            }
            clearSetupTimerFn.call(this);
            clearedSetupTimer = true;
            failedTeardownStep = "";
            if (isPrePrepareSuperseded()) {
                cleanupSupersededOldWebSocket();
                return;
            }
            stopBwBeforeTry = getRealApiCounter(bandwidthStopCounts, this);
            failedTeardownStep = "stopUpdateBandwidthUsage";
            const stopUpdateBandwidthUsageFn = this.stopUpdateBandwidthUsage;
            if (isPrePrepareSuperseded()) {
                cleanupSupersededOldWebSocket();
                return;
            }
            if (typeof stopUpdateBandwidthUsageFn !== "function") {
                throw new TypeError("stopUpdateBandwidthUsage is not a function");
            }
            stopUpdateBandwidthUsageFn.call(this);
            stoppedBandwidth = true;
            failedTeardownStep = "";
            if (isPrePrepareSuperseded()) {
                cleanupSupersededOldWebSocket();
                return;
            }
            // Drop the old peer connection now (while keeping local mic/camera
            // for renegotiation) so its stats polling and ICE failure can't
            // overwrite metrics or abort the resume while prepare() runs.
            const markClosed = readErrorProp(this, "transportMode") === "webrtc";
            if (isPrePrepareSuperseded()) {
                cleanupSupersededOldWebSocket();
                return;
            }
            failedTeardownStep = "_closeWebRtcManager";
            const closeWebRtcManagerFn = this._closeWebRtcManager;
            if (isPrePrepareSuperseded()) {
                cleanupSupersededOldWebSocket();
                return;
            }
            if (typeof closeWebRtcManagerFn !== "function") {
                throw new TypeError("_closeWebRtcManager is not a function");
            }
            closeWebRtcManagerFn.call(this, {
                keepLocalMedia: true,
                markClosed,
            });
            failedTeardownStep = "";
            if (isPrePrepareSuperseded()) {
                cleanupSupersededOldWebSocket();
                return;
            }
            const setResumptionFn = this.setResumption;
            if (isPrePrepareSuperseded()) {
                cleanupSupersededOldWebSocket();
                return;
            }
            if (typeof setResumptionFn !== "function") {
                throw new TypeError("setResumption is not a function");
            }
            setResumptionFn.call(this, true, handle);
            if (isPrePrepareSuperseded()) {
                cleanupSupersededOldWebSocket();
                return;
            }
            this.sessionId = sessionId;
            if (isPrePrepareSuperseded()) {
                cleanupSupersededOldWebSocket();
                return;
            }
            failedTeardownStep = "cancelPrepare";
            cancelBeforeOwn = getApiCounter(cancelPrepareCounts, this);
            realCancelBeforeOwn = getRealApiCounter(cancelPrepareCounts, this);
            const cancelPrepareFn = this.cancelPrepare;
            if (
                isPrePrepareSuperseded() ||
                getApiCounter(cancelPrepareCounts, this) !== cancelBeforeOwn
            ) {
                cleanupSupersededOldWebSocket();
                return;
            }
            if (typeof cancelPrepareFn !== "function") {
                throw new TypeError("cancelPrepare is not a function");
            }
            cancelPrepareFn.call(this);
            cancelledPrepare = true;
            cancelAfterOwn = getApiCounter(cancelPrepareCounts, this);
            failedTeardownStep = "";
            if (cancelAfterOwn > cancelBeforeOwn + 1 || isPrePrepareSuperseded()) {
                cleanupSupersededOldWebSocket();
                return;
            }
            attempt = claimApiConnectAttempt(this, () => !isPrePrepareSuperseded());
            if (isPrePrepareSuperseded()) {
                cleanupSupersededOldWebSocket();
                return;
            }
            recordResumeHandled(this);
        } catch (error) {
            if (isPrePrepareSuperseded()) {
                cleanupSupersededOldWebSocket();
                return;
            }
            try {
                this.isSetupComplete = false;
            } catch {
                // Best effort on frozen/hostile instances.
            }
            if (isPrePrepareSuperseded()) {
                cleanupSupersededOldWebSocket();
                return;
            }
            /**
             * @param {"clearSetupTimer" | "stopUpdateBandwidthUsage" | "_closeWebRtcManager" | "cancelPrepare"} methodName
             * @param {() => boolean} shouldRun
             * @param {unknown[]} args
             */
            const finishTeardownStep = (methodName, shouldRun, ...args) => {
                if (failedTeardownStep === methodName) {
                    if (shouldRun()) {
                        runGeminiTeardownFallback(this, methodName, ...args);
                    }
                } else {
                    runGeminiTeardownMethodIf(this, methodName, shouldRun, ...args);
                }
            };
            if (!clearedSetupTimer) {
                const clearSetupBefore =
                    failedTeardownStep === "clearSetupTimer"
                        ? clearSetupBeforeTry
                        : getRealApiCounter(setupTimerClearCounts, this);
                const armSetupBefore = getApiCounter(setupTimerArmCounts, this);
                finishTeardownStep(
                    "clearSetupTimer",
                    () =>
                        !isPrePrepareSuperseded() &&
                        getRealApiCounter(setupTimerClearCounts, this) === clearSetupBefore &&
                        getApiCounter(setupTimerArmCounts, this) === armSetupBefore
                );
                if (isPrePrepareSuperseded()) {
                    cleanupSupersededOldWebSocket();
                    return;
                }
            }
            if (!stoppedBandwidth) {
                const stopBwBefore =
                    failedTeardownStep === "stopUpdateBandwidthUsage"
                        ? stopBwBeforeTry
                        : getRealApiCounter(bandwidthStopCounts, this);
                const armBwBefore = getApiCounter(bandwidthArmCounts, this);
                finishTeardownStep(
                    "stopUpdateBandwidthUsage",
                    () =>
                        !isPrePrepareSuperseded() &&
                        getRealApiCounter(bandwidthStopCounts, this) === stopBwBefore &&
                        getApiCounter(bandwidthArmCounts, this) === armBwBefore
                );
                if (isPrePrepareSuperseded()) {
                    cleanupSupersededOldWebSocket();
                    return;
                }
            }
            // The resume aborted before prepare(), so release local mic/camera
            // media too (even if try already closed with keepLocalMedia: true).
            const markClosed = readErrorProp(this, "transportMode") === "webrtc";
            if (isPrePrepareSuperseded()) {
                cleanupSupersededOldWebSocket();
                return;
            }
            const webRtcCloseBefore = getRealApiCounter(webRtcCloseCounts, this);
            finishTeardownStep(
                "_closeWebRtcManager",
                () =>
                    !isPrePrepareSuperseded() &&
                    getRealApiCounter(webRtcCloseCounts, this) === webRtcCloseBefore,
                { markClosed }
            );
            if (isPrePrepareSuperseded()) {
                cleanupSupersededOldWebSocket();
                return;
            }
            if (!cancelledPrepare) {
                const cancelBeforeCatch = getApiCounter(cancelPrepareCounts, this);
                const realCancelTarget =
                    failedTeardownStep === "cancelPrepare"
                        ? realCancelBeforeOwn
                        : getRealApiCounter(cancelPrepareCounts, this);
                finishTeardownStep(
                    "cancelPrepare",
                    () =>
                        !isPrePrepareSuperseded() &&
                        getRealApiCounter(cancelPrepareCounts, this) === realCancelTarget
                );
                cancelledPrepare = true;
                cancelAfterOwn = getApiCounter(cancelPrepareCounts, this);
                if (cancelAfterOwn > cancelBeforeCatch + 1 || isPrePrepareSuperseded()) {
                    cleanupSupersededOldWebSocket();
                    return;
                }
            }
            const clearIdleBefore = getRealApiCounter(idleTimerClearCounts, this);
            const startIdleBefore = getApiCounter(idleTimerStartCounts, this);
            const armIdleBefore = getApiCounter(idleTimerArmCounts, this);
            runGeminiTeardownMethodIf(
                this,
                "clearIdleTimer",
                () =>
                    !isPrePrepareSuperseded() &&
                    getRealApiCounter(idleTimerClearCounts, this) === clearIdleBefore &&
                    getApiCounter(idleTimerStartCounts, this) === startIdleBefore &&
                    getApiCounter(idleTimerArmCounts, this) === armIdleBefore
            );
            if (
                isPrePrepareSuperseded() ||
                getApiCounter(idleTimerStartCounts, this) !== startIdleBefore ||
                getApiCounter(idleTimerArmCounts, this) !== armIdleBefore
            ) {
                cleanupSupersededOldWebSocket();
                return;
            }
            try {
                this.lastActivityAt = null;
            } catch {
                // Best effort on frozen/hostile instances.
            }
            if (isPrePrepareSuperseded()) {
                cleanupSupersededOldWebSocket();
                return;
            }
            abandonOldIfConnecting();
            if (isPrePrepareSuperseded()) {
                cleanupSupersededOldWebSocket();
                return;
            }
            if (oldWebSocket && (!oldWsRecord || !oldWsRecord.closed)) {
                markClosedSetupWebSocket(this, oldWebSocket);
                GeminiLiveAPI._closeWebSocketQuietly(oldWebSocket);
                if (oldWsRecord) {
                    oldWsRecord.closed = true;
                }
            }
            recordResumeHandled(this);
            if (isPrePrepareSuperseded()) {
                return;
            }
            const reportStartIdleBefore = getApiCounter(idleTimerStartCounts, this);
            const reportArmIdleBefore = getApiCounter(idleTimerArmCounts, this);
            const resumeErrorMessage = `Could not resume the session: ${formatErrorReason(error)}`;
            if (
                isPrePrepareSuperseded() ||
                getApiCounter(idleTimerStartCounts, this) !== reportStartIdleBefore ||
                getApiCounter(idleTimerArmCounts, this) !== reportArmIdleBefore
            ) {
                return;
            }
            runGeminiTeardownMethodIf(
                this,
                "_reportError",
                () =>
                    !isPrePrepareSuperseded() &&
                    getApiCounter(idleTimerStartCounts, this) === reportStartIdleBefore &&
                    getApiCounter(idleTimerArmCounts, this) === reportArmIdleBefore,
                resumeErrorMessage
            );
            throw error;
        } finally {
            if (oldWsRecord) {
                removeActiveRecord(activeResumeOldWsRecords, oldWsRecord);
            }
        }
        const cancelBeforeClose = getApiCounter(cancelPrepareCounts, this);
        const teardownBeforeClose = getApiCounter(sessionTeardownCounts, this);
        const setupWsBeforeClose = getApiCounter(setupWsAttemptCounts, this);
        const isResumeCancelled = () => {
            if (
                getApiCounter(sessionStartCounts, this) !== startGen ||
                getApiCounter(cancelPrepareCounts, this) !== cancelBeforeClose ||
                getApiCounter(sessionTeardownCounts, this) !== teardownBeforeClose ||
                getApiCounter(setupWsAttemptCounts, this) !== setupWsBeforeClose
            ) {
                return true;
            }
            const currentAttempt = readErrorProp(this, "connectAttempt");
            return (
                getApiCounter(sessionStartCounts, this) !== startGen ||
                getApiCounter(cancelPrepareCounts, this) !== cancelBeforeClose ||
                getApiCounter(sessionTeardownCounts, this) !== teardownBeforeClose ||
                getApiCounter(setupWsAttemptCounts, this) !== setupWsBeforeClose ||
                (currentAttempt !== undefined && currentAttempt !== attempt)
            );
        };
        abandonOldIfConnecting();
        let finishClose = () => {};
        let closeSettled = !oldWebSocket;
        let cancelResumeCloseAttempted = false;
        let assigningCancelResumeClose = false;
        const clearOwnedCancelResumeClose = () => {
            if (!cancelResumeCloseAttempted || assigningCancelResumeClose) return;
            const setupWsBeforeClear = getApiCounter(setupWsAttemptCounts, this);
            const startBeforeClear = getApiCounter(sessionStartCounts, this);
            if (setupWsBeforeClear === setupWsBeforeClose && startBeforeClear === startGen) {
                if (
                    clearOwnedApiField(
                        this,
                        "cancelResumeClose",
                        finishClose,
                        () =>
                            getApiCounter(setupWsAttemptCounts, this) === setupWsBeforeClose &&
                            getApiCounter(sessionStartCounts, this) === startGen
                    )
                ) {
                    cancelResumeCloseAttempted = false;
                }
                return;
            }
            if (
                readErrorProp(this, "cancelResumeClose") === finishClose &&
                getApiCounter(setupWsAttemptCounts, this) === setupWsBeforeClear &&
                getApiCounter(sessionStartCounts, this) === startBeforeClear
            ) {
                try {
                    this.cancelResumeClose = null;
                    cancelResumeCloseAttempted = false;
                } catch {
                    // Best effort; never mask results or errors.
                }
            } else {
                cancelResumeCloseAttempted = false;
            }
        };
        const closed = oldWebSocket
            ? /** @type {Promise<void>} */ (new Promise((resolve) => {
                finishClose = resolve;
                const done = () => {
                    closeSettled = true;
                    clearOwnedCancelResumeClose();
                    resolve();
                };
                let closeListenerBound = false;
                for (const [prop, handler] of /** @type {const} */ ([
                    ["onopen", null],
                    ["onmessage", null],
                    ["onclose", done],
                    ["onerror", done],
                ])) {
                    try {
                        oldWebSocket[prop] = handler;
                        if (prop === "onclose") {
                            closeListenerBound = true;
                        }
                    } catch {
                        // Best-effort detachment/binding on a hostile or broken socket.
                    }
                }
                let isClosed = false;
                try {
                    const wsCtor = WebSocket;
                    if (wsCtor) {
                        isClosed = oldWebSocket.readyState === wsCtor.CLOSED;
                    }
                } catch {
                    // Fall through to best-effort close below.
                }
                if (isClosed) {
                    markClosedSetupWebSocket(this, oldWebSocket);
                    done();
                } else {
                    markClosedSetupWebSocket(this, oldWebSocket);
                    try {
                        const close = oldWebSocket.close;
                        if (typeof close === "function") {
                            close.call(oldWebSocket, 1000);
                        } else {
                            done();
                        }
                    } catch {
                        done();
                    }
                    if (!closeListenerBound) {
                        done();
                    }
                }
            }))
            : Promise.resolve();
        if (isResumeCancelled()) {
            finishClose();
            return;
        }
        if (!closeSettled) {
            assigningCancelResumeClose = true;
            try {
                cancelResumeCloseAttempted = true;
                this.cancelResumeClose = finishClose;
            } catch {
                // Best effort; resume still awaits close and prepare.
            } finally {
                assigningCancelResumeClose = false;
            }
            if (isResumeCancelled()) {
                clearOwnedCancelResumeClose();
                finishClose();
                return;
            }
            if (closeSettled) {
                clearOwnedCancelResumeClose();
            }
        }
        // Close the old connection while the backend prepares the new session.
        // If disconnect() or a new connect/resume runs while the old socket is
        // still closing, cancelPrepare() wakes `closed` so `abandonSession` runs
        // immediately rather than waiting on a stalled close handshake.
        const sessionAbandonRecord = { api: this, sessionId, abandoned: false };
        activeSessionAbandonRecords.push(sessionAbandonRecord);
        try {
            const wsCloseBeforePrepare = getApiCounter(wsCloseCounts, this);
            const prepareSuccessBefore = getApiCounter(prepareSuccessCounts, this);
            const handledBeforePrepare = getApiCounter(handledSessionErrorCounts, this);
            const supersededBeforePrepare = getApiCounter(supersededErrorCounts, this);
            const isResumePrepareSuperseded = (allowOwnPrepare = false) => {
                const isExtraCounterSuperseded = () =>
                    getApiCounter(disconnectCounts, this) !== disconnectAtEntry ||
                    getApiCounter(wsCloseCounts, this) !== wsCloseBeforePrepare ||
                    (allowOwnPrepare
                        ? getApiCounter(prepareAttemptCounts, this) > prepareAtEntry + 1
                        : getApiCounter(prepareAttemptCounts, this) !== prepareAtEntry);
                return (
                    isExtraCounterSuperseded() ||
                    isResumeCancelled() ||
                    isExtraCounterSuperseded()
                );
            };
            /** @param {boolean} requireProtoSuccess */
            const shouldAbandonAfterPrepare = (requireProtoSuccess) => {
                if (
                    (requireProtoSuccess &&
                        getApiCounter(prepareSuccessCounts, this) === prepareSuccessBefore) ||
                    sessionAbandonRecord.abandoned
                ) {
                    return false;
                }
                if (getApiCounter(setupWsAttemptCounts, this) !== setupWsBeforeClose) {
                    const currentSessionId = readErrorProp(this, "sessionId");
                    if (sessionAbandonRecord.abandoned || currentSessionId === sessionId) {
                        return false;
                    }
                }
                return true;
            };
            let invokingPrepare = false;
            let ready;
            let prepareSuperseded = false;
            try {
                const prepareFn = this.prepare;
                if (isResumePrepareSuperseded(false)) {
                    finishClose();
                    return;
                }
                if (typeof prepareFn !== "function") {
                    throw new TypeError("prepare is not a function");
                }
                invokingPrepare = true;
                const preparePromise = prepareFn.call(this, attempt);
                const ownedPrepare = awaitOwnedApiValue(
                    preparePromise,
                    () => {
                        if (isResumePrepareSuperseded(true)) {
                            finishClose();
                            return false;
                        }
                        return true;
                    },
                    {
                        fallbackNativePromise: true,
                        settleSupersededNativePromise: true,
                    }
                );
                const [, prepareResult] = await Promise.all([closed, ownedPrepare]);
                ready = prepareResult.value;
                prepareSuperseded = Boolean(prepareResult.superseded);
            } catch (error) {
                finishClose();
                if (getApiCounter(supersededErrorCounts, this) !== supersededBeforePrepare) {
                    return;
                }
                if (getApiCounter(handledSessionErrorCounts, this) !== handledBeforePrepare) {
                    throw error;
                }
                if (isResumePrepareSuperseded(invokingPrepare)) {
                    if (shouldAbandonAfterPrepare(true)) {
                        runGeminiTeardownMethod(this, "abandonSession", sessionId);
                    }
                    return;
                }
                if (shouldAbandonAfterPrepare(true)) {
                    const prepareBeforeAbandon = getApiCounter(prepareAttemptCounts, this);
                    runGeminiTeardownMethod(this, "abandonSession", sessionId);
                    if (
                        isResumePrepareSuperseded(invokingPrepare) ||
                        getApiCounter(prepareAttemptCounts, this) !== prepareBeforeAbandon
                    ) {
                        return;
                    }
                }
                if (
                    !runGeminiErrorTeardownAndReport(
                        this,
                        () => `Could not resume the session: ${formatErrorReason(error)}`,
                        { abandonConnecting: false }
                    )
                ) {
                    return;
                }
                throw error;
            } finally {
                clearOwnedCancelResumeClose();
            }
            if (prepareSuperseded && ready === undefined) {
                const requireProtoSuccess =
                    !isResumePrepareSuperseded(true) ||
                    getApiCounter(prepareAttemptCounts, this) !== prepareAtEntry;
                if (shouldAbandonAfterPrepare(requireProtoSuccess)) {
                    runGeminiTeardownMethod(this, "abandonSession", sessionId);
                }
                return;
            }
            if (!ready) {
                if (shouldAbandonAfterPrepare(true)) {
                    runGeminiTeardownMethod(this, "abandonSession", sessionId);
                }
                return; // Cancelled by disconnect().
            }
            if (prepareSuperseded || isResumePrepareSuperseded(true)) {
                // Cancelled while the old connection was still closing.
                if (shouldAbandonAfterPrepare(false)) {
                    runGeminiTeardownMethod(this, "abandonSession", sessionId);
                }
                return;
            }
            const teardownBeforeOpen = getApiCounter(sessionTeardownCounts, this);
            const cancelBeforeOpen = getApiCounter(cancelPrepareCounts, this);
            const prepareBeforeOpen = getApiCounter(prepareAttemptCounts, this);
            const setupWsBeforeOpen = getApiCounter(setupWsAttemptCounts, this);
            const wsCloseBeforeOpen = getApiCounter(wsCloseCounts, this);
            const supersededThrowsBeforeOpen = getApiCounter(supersededErrorCounts, this);
            const handledBeforeOpen = getApiCounter(handledSessionErrorCounts, this);
            const isOpenCounterSuperseded = (allowOwnSetupWs = false) =>
                getApiCounter(sessionStartCounts, this) !== startGen ||
                getApiCounter(disconnectCounts, this) !== disconnectAtEntry ||
                getApiCounter(sessionTeardownCounts, this) !== teardownBeforeOpen ||
                getApiCounter(cancelPrepareCounts, this) !== cancelBeforeOpen ||
                getApiCounter(prepareAttemptCounts, this) !== prepareBeforeOpen ||
                getApiCounter(wsCloseCounts, this) !== wsCloseBeforeOpen ||
                (allowOwnSetupWs
                    ? getApiCounter(setupWsAttemptCounts, this) > setupWsBeforeOpen + 1
                    : getApiCounter(setupWsAttemptCounts, this) !== setupWsBeforeOpen);
            const isOpenSuperseded = (allowOwnSetupWs = false) => {
                if (isOpenCounterSuperseded(allowOwnSetupWs)) {
                    return true;
                }
                const currentAttemptVal = readErrorProp(this, "connectAttempt");
                return (
                    isOpenCounterSuperseded(allowOwnSetupWs) ||
                    (currentAttemptVal !== undefined && currentAttemptVal !== attempt)
                );
            };
            const shouldAbandonOnOpenSuperseded = () => {
                if (
                    sessionAbandonRecord.abandoned ||
                    getApiCounter(wsCloseCounts, this) !== wsCloseBeforeOpen
                ) {
                    return false;
                }
                if (getApiCounter(setupWsAttemptCounts, this) !== setupWsBeforeOpen) {
                    const currentSessionId = readErrorProp(this, "sessionId");
                    if (
                        sessionAbandonRecord.abandoned ||
                        getApiCounter(wsCloseCounts, this) !== wsCloseBeforeOpen ||
                        currentSessionId === sessionId
                    ) {
                        return false;
                    }
                }
                return true;
            };
            let invokingOpen = false;
            try {
                const openPreparedWebSocket = this.openPreparedWebSocket;
                if (isOpenSuperseded(false)) {
                    if (shouldAbandonOnOpenSuperseded()) {
                        runGeminiTeardownMethod(this, "abandonSession", sessionId);
                    }
                    return;
                }
                if (typeof openPreparedWebSocket !== "function") {
                    throw new TypeError("openPreparedWebSocket is not a function");
                }
                invokingOpen = true;
                openPreparedWebSocket.call(this, sessionId);
            } catch (error) {
                if (getApiCounter(supersededErrorCounts, this) !== supersededThrowsBeforeOpen) {
                    return;
                }
                if (getApiCounter(handledSessionErrorCounts, this) !== handledBeforeOpen) {
                    throw error;
                }
                if (isOpenSuperseded(invokingOpen)) {
                    if (shouldAbandonOnOpenSuperseded()) {
                        runGeminiTeardownMethod(this, "abandonSession", sessionId);
                    }
                    return;
                }
                if (!sessionAbandonRecord.abandoned) {
                    const setupWsBeforeAbandon = getApiCounter(setupWsAttemptCounts, this);
                    runGeminiTeardownMethod(this, "abandonSession", sessionId);
                    if (
                        getApiCounter(setupWsAttemptCounts, this) !== setupWsBeforeAbandon ||
                        isOpenSuperseded(invokingOpen) ||
                        getApiCounter(setupWsAttemptCounts, this) !== setupWsBeforeAbandon
                    ) {
                        return;
                    }
                }
                if (
                    !runGeminiErrorTeardownAndReport(
                        this,
                        () => `Could not open the WebSocket connection: ${formatErrorReason(error)}`,
                        { abandonConnecting: false }
                    )
                ) {
                    return;
                }
                throw error;
            }
            if (isOpenSuperseded(true)) {
                return;
            }
            const teardownBeforeIdle = getApiCounter(sessionTeardownCounts, this);
            const cancelBeforeIdle = getApiCounter(cancelPrepareCounts, this);
            const prepareBeforeIdle = getApiCounter(prepareAttemptCounts, this);
            const setupWsBeforeIdle = getApiCounter(setupWsAttemptCounts, this);
            const wsCloseBeforeIdle = getApiCounter(wsCloseCounts, this);
            const idleStartBeforeIdle = getApiCounter(idleTimerStartCounts, this);
            const idleClearBeforeIdle = getApiCounter(idleTimerClearCounts, this);
            const supersededThrowsBeforeIdle = getApiCounter(supersededErrorCounts, this);
            const handledBeforeIdle = getApiCounter(handledSessionErrorCounts, this);
            const isIdleCounterSuperseded = (allowOwnIdleStart = false) =>
                getApiCounter(sessionStartCounts, this) !== startGen ||
                getApiCounter(disconnectCounts, this) !== disconnectAtEntry ||
                getApiCounter(sessionTeardownCounts, this) !== teardownBeforeIdle ||
                getApiCounter(cancelPrepareCounts, this) !== cancelBeforeIdle ||
                getApiCounter(prepareAttemptCounts, this) !== prepareBeforeIdle ||
                getApiCounter(setupWsAttemptCounts, this) !== setupWsBeforeIdle ||
                getApiCounter(wsCloseCounts, this) !== wsCloseBeforeIdle ||
                (allowOwnIdleStart
                    ? getApiCounter(idleTimerStartCounts, this) > idleStartBeforeIdle + 1
                    : getApiCounter(idleTimerStartCounts, this) !== idleStartBeforeIdle) ||
                (!allowOwnIdleStart &&
                    getApiCounter(idleTimerClearCounts, this) !== idleClearBeforeIdle);
            const isIdleSuperseded = (allowOwnIdleStart = false) => {
                if (isIdleCounterSuperseded(allowOwnIdleStart)) {
                    return true;
                }
                const currentAttemptVal = readErrorProp(this, "connectAttempt");
                return (
                    isIdleCounterSuperseded(allowOwnIdleStart) ||
                    (currentAttemptVal !== undefined && currentAttemptVal !== attempt)
                );
            };
            let invokingIdle = false;
            try {
                const startIdleTimerForSession = this._startIdleTimerForSession;
                if (isIdleSuperseded(false)) {
                    return;
                }
                if (typeof startIdleTimerForSession !== "function") {
                    throw new TypeError("_startIdleTimerForSession is not a function");
                }
                // The same conversation goes on, so its last activity still counts;
                // re-arm because the server's idle_timeout_s may have changed.
                invokingIdle = true;
                startIdleTimerForSession.call(this, sessionId, { keepActivity: true });
            } catch (error) {
                if (getApiCounter(supersededErrorCounts, this) !== supersededThrowsBeforeIdle) {
                    return;
                }
                if (getApiCounter(handledSessionErrorCounts, this) !== handledBeforeIdle) {
                    throw error;
                }
                if (isIdleSuperseded(invokingIdle)) {
                    return;
                }
                if (!sessionAbandonRecord.abandoned) {
                    const idleStartBeforeAbandon = getApiCounter(idleTimerStartCounts, this);
                    const idleClearBeforeAbandon = getApiCounter(idleTimerClearCounts, this);
                    runGeminiTeardownMethod(this, "abandonSession", sessionId);
                    if (
                        getApiCounter(idleTimerStartCounts, this) !== idleStartBeforeAbandon ||
                        getApiCounter(idleTimerClearCounts, this) !== idleClearBeforeAbandon ||
                        isIdleSuperseded(invokingIdle) ||
                        getApiCounter(idleTimerStartCounts, this) !== idleStartBeforeAbandon ||
                        getApiCounter(idleTimerClearCounts, this) !== idleClearBeforeAbandon
                    ) {
                        return;
                    }
                }
                if (
                    !runGeminiErrorTeardownAndReport(
                        this,
                        () => `Could not start the session idle timer: ${formatErrorReason(error)}`,
                        { abandonConnecting: false },
                        { checkIdleStart: true }
                    )
                ) {
                    return;
                }
                throw error;
            }
        } finally {
            removeActiveRecord(activeSessionAbandonRecords, sessionAbandonRecord);
        }
    }

    /**
     * Creates the backend's record for a session.
     * @param {string} [sessionId]
     * @param {() => boolean} [isCurrent] - Stops retrying once false.
     * @param {AbortSignal} [signal] - Aborts an in-flight request or backoff.
     * @returns {Promise<Object>} The server's reply: project_id, idle_timeout_s.
     */
    async initBackendService(sessionId = undefined, isCurrent = () => true, signal = undefined) {
        const startBefore = getApiCounter(sessionStartCounts, this);
        const teardownBefore = getApiCounter(sessionTeardownCounts, this);
        const disconnectBefore = getApiCounter(disconnectCounts, this);
        const cancelBefore = getApiCounter(cancelPrepareCounts, this);
        const prepareBefore = getApiCounter(prepareAttemptCounts, this);
        const setupWsBefore = getApiCounter(setupWsAttemptCounts, this);
        const wsCloseBefore = getApiCounter(wsCloseCounts, this);
        const checkCurrent = typeof isCurrent === "function" ? isCurrent : () => true;
        const isLifecycleSuperseded = () =>
            getApiCounter(sessionStartCounts, this) !== startBefore ||
            getApiCounter(sessionTeardownCounts, this) !== teardownBefore ||
            getApiCounter(disconnectCounts, this) !== disconnectBefore ||
            getApiCounter(cancelPrepareCounts, this) !== cancelBefore ||
            getApiCounter(prepareAttemptCounts, this) !== prepareBefore ||
            getApiCounter(setupWsAttemptCounts, this) !== setupWsBefore ||
            getApiCounter(wsCloseCounts, this) !== wsCloseBefore;
        const isCallerCurrent = () => {
            try {
                return Boolean(checkCurrent());
            } catch {
                // Treat throwing isCurrent as superseded.
                return false;
            }
        };
        const isSuperseded = () =>
            isLifecycleSuperseded() ||
            isSignalAborted(signal) ||
            !isCallerCurrent() ||
            isSignalAborted(signal) ||
            isLifecycleSuperseded();
        const throwCancelled = () => {
            const cancelledError = Object.assign(new Error("cancelled"), {
                cancelled: true,
                timeouts: 0,
            });
            throw Object.assign(
                new Error(`Could not start the session: ${formatErrorReason(cancelledError)}`, {
                    cause: cancelledError,
                }),
                { cancelled: true }
            );
        };
        if (isSuperseded()) throwCancelled();
        const effectiveSessionId = sessionId === undefined ? this.sessionId : sessionId;
        if (sessionId === undefined && isSuperseded()) throwCancelled();
        const rawEndPoint = this.endPoint;
        if (isSuperseded()) throwCancelled();
        let endpoint = normalizeEnvironment(rawEndPoint);
        if (!endpoint) {
            const env = this.environment;
            if (isSuperseded()) throwCancelled();
            const setApiHostFn = this.setApiHost;
            if (isSuperseded()) throwCancelled();
            const resolved = setApiHostFn.call(this, env);
            if (isSuperseded()) throwCancelled();
            endpoint =
                typeof resolved === "string" && resolved
                    ? resolved
                    : normalizeEnvironment(this.endPoint);
            if (isSuperseded()) throwCancelled();
        } else if (endpoint !== rawEndPoint) {
            this.endPoint = endpoint;
            if (isSuperseded()) throwCancelled();
        }
        const rawModel = this.model;
        if (isSuperseded()) throwCancelled();
        let location;
        if (normalizeTrimmedString(rawModel) === "gemini-3.5-live-early-exp") {
            location = "us-central1";
            this.location = location;
            if (isSuperseded()) throwCancelled();
            let remappedEnvironment = "";
            if (
                endpoint === "staging-aiplatform.us.rep.sandbox.googleapis.com" ||
                endpoint === "staging-common"
            ) {
                remappedEnvironment = "staging";
            } else if (
                endpoint === "autopush-aiplatform.us.rep.sandbox.googleapis.com" ||
                endpoint === "autopush-common" ||
                endpoint === "autopush-vertex-bidi" ||
                endpoint === "autopush-vertex-us-bidi"
            ) {
                remappedEnvironment = "autopush";
            } else if (endpoint === "aiplatform.us.rep.googleapis.com") {
                remappedEnvironment = "prod";
            }
            if (remappedEnvironment) {
                const setApiHostFn = this.setApiHost;
                if (isSuperseded()) throwCancelled();
                const resolved = setApiHostFn.call(this, remappedEnvironment);
                if (isSuperseded()) throwCancelled();
                endpoint =
                    typeof resolved === "string" && resolved
                        ? resolved
                        : normalizeEnvironment(this.endPoint);
                if (isSuperseded()) throwCancelled();
            }
        } else {
            const rawLocation = this.location;
            if (isSuperseded()) throwCancelled();
            location = normalizeLocation(rawLocation);
        }
        const postRequestBody = {
            command: "connect",
            session_id: effectiveSessionId,
            endpoint,
            location,
        };
        let abortedDuringPost = false;
        let supersededDuringPost = false;
        try {
            const controlUrl = this.controlUrl;
            if (isSuperseded()) {
                throw Object.assign(new Error("cancelled"), { cancelled: true, timeouts: 0 });
            }
            const postWithRetryFn = this.postWithRetry;
            if (isSuperseded()) {
                throw Object.assign(new Error("cancelled"), { cancelled: true, timeouts: 0 });
            }
            const postPromise = postWithRetryFn.call(this, controlUrl, postRequestBody, {
                isCurrent: () => !isLifecycleSuperseded() && isCallerCurrent() && !isLifecycleSuperseded(),
                signal,
            });
            const ownedResult = await awaitOwnedApiValue(
                postPromise,
                () => {
                    if (isSignalAborted(signal)) {
                        abortedDuringPost = true;
                        return false;
                    }
                    if (isLifecycleSuperseded()) {
                        supersededDuringPost = true;
                        return false;
                    }
                    const current = isCallerCurrent();
                    if (isSignalAborted(signal)) {
                        abortedDuringPost = true;
                        return false;
                    }
                    if (!current || isLifecycleSuperseded()) {
                        supersededDuringPost = true;
                        return false;
                    }
                    return true;
                },
                {
                    fallbackNativePromise: true,
                    settleSupersededNativePromise: true,
                }
            );
            if (abortedDuringPost || isSignalAborted(signal)) {
                throw Object.assign(new Error("cancelled"), {
                    cancelled: true,
                    abortedInFlight: true,
                    timeouts: 0,
                });
            }
            if (ownedResult.superseded || supersededDuringPost || isLifecycleSuperseded()) {
                throw Object.assign(new Error("cancelled"), {
                    cancelled: true,
                    abortedInFlight: true,
                    timeouts: 0,
                });
            }
            const stillCurrent = isCallerCurrent();
            if (isSignalAborted(signal)) {
                throw Object.assign(new Error("cancelled"), {
                    cancelled: true,
                    abortedInFlight: true,
                    timeouts: 0,
                });
            }
            if (!stillCurrent || isLifecycleSuperseded()) {
                throw Object.assign(new Error("cancelled"), {
                    cancelled: true,
                    abortedInFlight: true,
                    timeouts: 0,
                });
            }
            return /** @type {Object} */ (ownedResult.value);
        } catch (error) {
            let cancelled =
                abortedDuringPost ||
                supersededDuringPost ||
                isSignalAborted(signal) ||
                isLifecycleSuperseded();
            const errorCancelled = Boolean(readErrorProp(error, "cancelled"));
            if (errorCancelled) {
                cancelled = true;
            }
            const rawTimeouts = readErrorProp(error, "timeouts");
            const hasTimeouts =
                typeof rawTimeouts === "number" && Number.isFinite(rawTimeouts) && rawTimeouts > 0;
            if (hasTimeouts || readErrorProp(error, "abortedInFlight")) {
                // The server may still create the record for an attempt we
                // gave up on, even if a later one failed another way. Run
                // before logging so a replacement connect() started inside
                // console.error() snapshots abandonSessionCounts after this.
                runGeminiTeardownMethod(this, "abandonSession", effectiveSessionId);
            }
            if (!cancelled && (isSignalAborted(signal) || isLifecycleSuperseded())) {
                cancelled = true;
            }
            if (!cancelled) {
                if (!isCallerCurrent() || isSignalAborted(signal) || isLifecycleSuperseded()) {
                    cancelled = true;
                } else {
                    errorApiQuietly("Error in initBackendService:", error);
                }
            }
            const wrapped = new Error(`Could not start the session: ${formatErrorReason(error)}`, { cause: error });
            if (
                !cancelled &&
                (isSignalAborted(signal) ||
                    isLifecycleSuperseded() ||
                    !isCallerCurrent() ||
                    isSignalAborted(signal) ||
                    isLifecycleSuperseded())
            ) {
                cancelled = true;
            }
            if (cancelled) {
                Object.assign(wrapped, { cancelled: true });
            }
            throw wrapped;
        }
    }

    /**
     * Posts tool / function declarations to the function registry service.
     * @param {string} [sessionId]
     * @param {AbortSignal} [signal] - Aborts the in-flight request.
     * @returns {Promise<void>}
     */
    async setupFuncDeclarationToService(sessionId = undefined, signal = undefined) {
        const startBefore = getApiCounter(sessionStartCounts, this);
        const teardownBefore = getApiCounter(sessionTeardownCounts, this);
        const disconnectBefore = getApiCounter(disconnectCounts, this);
        const cancelBefore = getApiCounter(cancelPrepareCounts, this);
        const prepareBefore = getApiCounter(prepareAttemptCounts, this);
        const setupWsBefore = getApiCounter(setupWsAttemptCounts, this);
        const wsCloseBefore = getApiCounter(wsCloseCounts, this);
        const isLifecycleSuperseded = () =>
            getApiCounter(sessionStartCounts, this) !== startBefore ||
            getApiCounter(sessionTeardownCounts, this) !== teardownBefore ||
            getApiCounter(disconnectCounts, this) !== disconnectBefore ||
            getApiCounter(cancelPrepareCounts, this) !== cancelBefore ||
            getApiCounter(prepareAttemptCounts, this) !== prepareBefore ||
            getApiCounter(setupWsAttemptCounts, this) !== setupWsBefore ||
            getApiCounter(wsCloseCounts, this) !== wsCloseBefore;
        const isSuperseded = () => isLifecycleSuperseded() || isSignalAborted(signal);
        const throwCancelled = () => {
            const cancelledError = Object.assign(new Error("cancelled"), { cancelled: true });
            throw Object.assign(
                new Error(`Could not set up function declarations: ${formatErrorReason(cancelledError)}`, {
                    cause: cancelledError,
                }),
                { cancelled: true }
            );
        };
        if (isSuperseded()) throwCancelled();
        const effectiveSessionId = sessionId === undefined ? this.sessionId : sessionId;
        if (sessionId === undefined && isSuperseded()) throwCancelled();
        const getDeclarations = this._functionDeclarations;
        if (isSuperseded()) throwCancelled();
        const declarations = getDeclarations.call(this);
        if (isSuperseded()) throwCancelled();
        const declarationsLength = declarations ? declarations.length : 0;
        if (isSuperseded()) throwCancelled();
        if (!declarationsLength) {
            return;
        }
        const funcDeclarationMessage = {
            objective: "fc_definition",
            session_id: effectiveSessionId,
            functionDefinition: declarations,
        };
        let abortedDuringSend = false;
        let supersededDuringSend = false;
        /** @type {ReturnType<typeof getSendPostRequestState>} */
        let sendState = null;
        const signalAbortBefore = getSignalAbortCount(signal);
        const hasSignalAbortedInSend = () => getSignalAbortCount(signal) !== signalAbortBefore;
        try {
            const frUrl = this.frUrl;
            if (isSuperseded()) {
                throw Object.assign(new Error("cancelled"), { cancelled: true });
            }
            const sendPost = this.sendPostRequest;
            if (isSuperseded()) {
                throw Object.assign(new Error("cancelled"), { cancelled: true });
            }
            const sendPromise = sendPost.call(this, frUrl, funcDeclarationMessage, {
                signal,
                timeoutMs: CONTROL_TIMEOUT_MS,
            });
            sendState = getSendPostRequestState(sendPromise);
            const ownedResult = await awaitOwnedApiValue(
                sendPromise,
                () => {
                    if (
                        isSignalAborted(signal) ||
                        Boolean(sendState?.callerAborted) ||
                        hasSignalAbortedInSend()
                    ) {
                        abortedDuringSend = true;
                        return false;
                    }
                    if (isLifecycleSuperseded()) {
                        supersededDuringSend = true;
                        return false;
                    }
                    return true;
                },
                {
                    fallbackNativePromise: true,
                    settleSupersededNativePromise: true,
                }
            );
            if (
                ownedResult.superseded ||
                abortedDuringSend ||
                supersededDuringSend ||
                Boolean(sendState?.callerAborted) ||
                hasSignalAbortedInSend() ||
                isSuperseded()
            ) {
                throw Object.assign(new Error("cancelled"), { cancelled: true });
            }
        } catch (error) {
            const abortEntry = getCallerAbortedPostErrorEntry(error, signal);
            let cancelled =
                abortedDuringSend ||
                supersededDuringSend ||
                Boolean(sendState?.callerAborted) ||
                hasSignalAbortedInSend() ||
                Boolean(abortEntry && (abortEntry.abortCount > signalAbortBefore || isSignalAborted(signal))) ||
                isSignalAborted(signal) ||
                isLifecycleSuperseded();
            const errorCancelled = Boolean(readErrorProp(error, "cancelled"));
            if (errorCancelled) {
                cancelled = true;
            }
            if (!cancelled && (isSignalAborted(signal) || isLifecycleSuperseded())) {
                cancelled = true;
            }
            if (!cancelled) {
                errorApiQuietly("Error in setupFuncDeclarationToService:", error);
            }
            const wrapped = new Error(`Could not set up function declarations: ${formatErrorReason(error)}`, {
                cause: error,
            });
            if (!cancelled && (isSignalAborted(signal) || isLifecycleSuperseded())) {
                cancelled = true;
            }
            if (cancelled) {
                Object.assign(wrapped, { cancelled: true });
            }
            throw wrapped;
        }
    }

    /** Stops any pending setup timeout. */
    clearSetupTimer() {
        const clearGen = bumpApiCounter(setupTimerClearCounts, this);
        const armBefore = getApiCounter(setupTimerArmCounts, this);
        const setupWsBefore = getApiCounter(setupWsAttemptCounts, this);
        const startBefore = getApiCounter(sessionStartCounts, this);
        const isSuperseded = () =>
            getApiCounter(setupTimerClearCounts, this) !== clearGen ||
            getApiCounter(setupTimerArmCounts, this) !== armBefore ||
            getApiCounter(setupWsAttemptCounts, this) !== setupWsBefore ||
            getApiCounter(sessionStartCounts, this) !== startBefore;
        /** @type {unknown} */
        let timer = null;
        const readTimer = readErrorProp(this, "setupTimer");
        if (!isSuperseded()) {
            timer = readTimer;
        }
        if (!isSuperseded()) {
            try {
                this.setupTimer = null;
            } catch {
                // Best effort; still clear any captured timer below.
            }
        }
        if (timer !== null && timer !== undefined) {
            markCancelledApiTimer(activeSetupWsRecords, this, timer);
            clearTimeoutQuietly(timer);
        }
    }

    /** Stops the idle-inactivity timer, if one is armed. */
    clearIdleTimer() {
        const clearGen = bumpApiCounter(idleTimerClearCounts, this);
        const startIdleBefore = getApiCounter(idleTimerStartCounts, this);
        const armBefore = getApiCounter(idleTimerArmCounts, this);
        const sessionStartBefore = getApiCounter(sessionStartCounts, this);
        const isSuperseded = () =>
            getApiCounter(idleTimerClearCounts, this) !== clearGen ||
            getApiCounter(idleTimerStartCounts, this) !== startIdleBefore ||
            getApiCounter(idleTimerArmCounts, this) !== armBefore ||
            getApiCounter(sessionStartCounts, this) !== sessionStartBefore;
        /** @type {unknown} */
        let timer = null;
        const readTimer = readErrorProp(this, "idleTimer");
        if (!isSuperseded()) {
            timer = readTimer;
        }
        if (!isSuperseded()) {
            try {
                this.idleTimer = null;
            } catch {
                // Best effort; still clear any captured timer below.
            }
        }
        if (timer !== null && timer !== undefined) {
            markCancelledApiTimer(activeIdleTimerArms, this, timer);
            clearTimeoutQuietly(timer);
        }
    }

    /**
     * Closes the connection at the user's request. Unlike a close initiated by
     * the server, this doesn't report an error.
     */
    disconnect() {
        const prevDepth = enterApiDepth(disconnectDepths, this);
        bumpApiCounter(disconnectCounts, this);
        const teardownGen = bumpApiCounter(sessionTeardownCounts, this);
        const startBefore = getApiCounter(sessionStartCounts, this);
        const prepareBefore = getApiCounter(prepareAttemptCounts, this);
        const setupWsBefore = getApiCounter(setupWsAttemptCounts, this);
        const isReplaced = () =>
            getApiCounter(sessionStartCounts, this) !== startBefore ||
            getApiCounter(prepareAttemptCounts, this) !== prepareBefore ||
            getApiCounter(setupWsAttemptCounts, this) !== setupWsBefore;
        const shouldContinue = () => !isReplaced();
        try {
            try {
                claimApiConnectAttempt(this, shouldContinue); // Abandons a connect() or resume() in progress.
            } catch {
                // Best effort on frozen/hostile instances; still cancel prepare and tear down.
            }
            if (getApiCounter(sessionTeardownCounts, this) !== teardownGen) {
                bumpApiCounter(reentrantTeardownCounts, this);
            }
            if (isReplaced()) return;
            const teardownBeforeCancel = getApiCounter(sessionTeardownCounts, this);
            runGeminiTeardownMethodIf(this, "cancelPrepare", shouldContinue);
            if (getApiCounter(sessionTeardownCounts, this) !== teardownBeforeCancel) {
                bumpApiCounter(reentrantTeardownCounts, this);
            }
            if (isReplaced()) return;
            runGeminiTeardownMethodIf(this, "_teardownSessionQuietly", shouldContinue);
        } finally {
            exitApiDepth(disconnectDepths, this, prevDepth);
        }
    }

    /**
     * Records that the user or the conversation did something, which
     * postpones the idle timeout.
     */
    noteActivity() {
        const noteGen = bumpApiCounter(activityNoteCounts, this);
        const isSessionSuperseded = createSetupConfigSupersededChecker(this);
        const idleClearBefore = getApiCounter(idleTimerClearCounts, this);
        const idleStartBefore = getApiCounter(idleTimerStartCounts, this);
        const now = readApiPerformanceNow();
        if (
            getApiCounter(activityNoteCounts, this) !== noteGen ||
            isSessionSuperseded() ||
            getApiCounter(idleTimerClearCounts, this) !== idleClearBefore ||
            getApiCounter(idleTimerStartCounts, this) !== idleStartBefore
        ) {
            return;
        }
        this.lastActivityAt = Number.isFinite(now) ? now : null;
    }

    /**
     * Best-effort wrapper around noteActivity() for incoming-event and
     * post-transmit paths where a throwing lastActivityAt/noteActivity accessor
     * or frozen instance must not drop delivered events or turn a sent frame
     * into a failure.
     */
    _noteActivityQuietly() {
        const isSessionSuperseded = createSetupConfigSupersededChecker(this);
        const idleClearBefore = getApiCounter(idleTimerClearCounts, this);
        const idleStartBefore = getApiCounter(idleTimerStartCounts, this);
        try {
            const noteActivity = this.noteActivity;
            if (
                isSessionSuperseded() ||
                getApiCounter(idleTimerClearCounts, this) !== idleClearBefore ||
                getApiCounter(idleTimerStartCounts, this) !== idleStartBefore
            ) {
                return;
            }
            if (typeof noteActivity === "function") {
                noteActivity.call(this);
            }
        } catch {
            // Best-effort idle-timer activity tracking.
        }
    }

    /**
     * Ends the session (through onIdleTimeout) once noteActivity() hasn't
     * been called for idleTimeoutMs, so an abandoned tab doesn't hold a
     * server session and its upstream connection indefinitely.
     * @param {{keepActivity?: boolean} | null} [options] - keepActivity counts from
     *     the last noteActivity() (a resume) instead of from now (a connect).
     */
    startIdleTimer(options = {}) {
        const startGen = bumpApiCounter(idleTimerStartCounts, this);
        claimActiveStartIdleGen(this, startGen);
        const teardownBefore = getApiCounter(sessionTeardownCounts, this);
        const disconnectBefore = getApiCounter(disconnectCounts, this);
        const isEntryLifecycleSuperseded = createSetupConfigSupersededChecker(this);
        const clearBeforeOptions = getApiCounter(idleTimerClearCounts, this);
        const realClearBeforeOptions = getRealApiCounter(idleTimerClearCounts, this);
        let entrySuperseded = false;
        const canContinueAfterClear = () => {
            if (entrySuperseded) return false;
            if (
                isEntryLifecycleSuperseded() ||
                getApiCounter(idleTimerStartCounts, this) !== startGen
            ) {
                entrySuperseded = true;
                return false;
            }
            return true;
        };
        const canRunClearIdleTimer = () =>
            canContinueAfterClear() &&
            getRealApiCounter(idleTimerClearCounts, this) === realClearBeforeOptions;
        const keepActivity = Boolean(readErrorProp(options, "keepActivity"));
        if (
            !canContinueAfterClear() ||
            getApiCounter(idleTimerClearCounts, this) !== clearBeforeOptions
        ) {
            return;
        }
        let entryClearSuperseded = false;
        runGeminiTeardownMethodIf(this, "clearIdleTimer", {
            shouldRun: canRunClearIdleTimer,
            onSuperseded: () => {
                entryClearSuperseded = true;
            },
        });
        const clearCountBefore = getApiCounter(idleTimerClearCounts, this);
        if (
            entryClearSuperseded ||
            !canContinueAfterClear() ||
            clearCountBefore > clearBeforeOptions + 1
        ) {
            return;
        }
        let superseded = false;
        const isSuperseded = () => {
            if (superseded) return true;
            if (
                getApiCounter(sessionTeardownCounts, this) !== teardownBefore ||
                getApiCounter(disconnectCounts, this) !== disconnectBefore ||
                getApiCounter(idleTimerStartCounts, this) !== startGen ||
                getApiCounter(idleTimerClearCounts, this) !== clearCountBefore
            ) {
                superseded = true;
                return true;
            }
            return false;
        };
        const isSyncSuperseded = () => isSuperseded() || isEntryLifecycleSuperseded();

        // Even with the timeout off, so a resume that turns it on has a start.
        // Also seed lastActivityAt when keepActivity is requested on a fresh
        // or ended instance with no activity timestamp yet (e.g. direct resume()).
        const lastActivityAt = keepActivity ? this.lastActivityAt : null;
        if (isSyncSuperseded()) return;
        const hasActivity = typeof lastActivityAt === "number" && Number.isFinite(lastActivityAt);
        if (!hasActivity) {
            const activityNoteBefore = getApiCounter(activityNoteCounts, this);
            const noteActivity = this.noteActivity;
            if (isSyncSuperseded()) return;
            if (getApiCounter(activityNoteCounts, this) === activityNoteBefore) {
                if (typeof noteActivity !== "function") {
                    throw new TypeError("noteActivity is not a function");
                }
                noteActivity.call(this);
                if (isSyncSuperseded()) return;
            }
        }
        const idleTimeoutMs = this.idleTimeoutMs;
        if (isSyncSuperseded()) return;
        if (typeof idleTimeoutMs !== "number" || !Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) {
            return;
        }
        // Browsers run a timeout longer than 2^31-1 ms (~24.8 days) at once,
        // so a longer --idle_timeout_s would make check() spin; it re-arms.
        /** @type {ReturnType<typeof setTimeout> | null} */
        let armedTimer = null;
        let hasArmedTimer = false;
        let armedSeq = 0;
        /**
         * @param {ReturnType<typeof setTimeout> | null} expectedTimer
         * @param {number} expectedArmSeq
         */
        const clearOwnedIdleTimer = (expectedTimer, expectedArmSeq) => {
            const armBeforeClear = getApiCounter(idleTimerArmCounts, this);
            const startBeforeClear = getApiCounter(idleTimerStartCounts, this);
            if (armBeforeClear === expectedArmSeq && startBeforeClear === startGen) {
                clearOwnedApiField(
                    this,
                    "idleTimer",
                    expectedTimer,
                    () =>
                        getApiCounter(idleTimerArmCounts, this) === expectedArmSeq &&
                        getApiCounter(idleTimerStartCounts, this) === startGen
                );
            } else if (
                readErrorProp(this, "idleTimer") === expectedTimer &&
                getApiCounter(idleTimerArmCounts, this) === armBeforeClear &&
                getApiCounter(idleTimerStartCounts, this) === startBeforeClear
            ) {
                try {
                    this.idleTimer = null;
                } catch {
                    // Best effort; never mask results or errors.
                }
            }
        };
        /**
         * @param {number} ms
         * @param {((seq: number) => void)=} onArmSeq
         * @param {(() => boolean)=} isArmSuperseded
         */
        const arm = (ms, onArmSeq, isArmSuperseded = isSuperseded) => {
            hasArmedTimer = false;
            if (isArmSuperseded()) return;
            const armSeq = bumpApiCounter(idleTimerArmCounts, this);
            if (onArmSeq) {
                onArmSeq(armSeq);
            }
            const armSuperseded = () =>
                isArmSuperseded() || getApiCounter(idleTimerArmCounts, this) !== armSeq;
            /** @type {{ api: unknown, cancelledTimers: Set<unknown> }} */
            const armRecord = { api: this, cancelledTimers: new Set() };
            activeIdleTimerArms.push(armRecord);
            try {
                let timerFired = false;
                let timerDisarmed = false;
                let armSettled = false;
                /** @type {ReturnType<typeof setTimeout>} */
                let timer;
                try {
                    timer = setTimeout(() => {
                        if (timerDisarmed) return;
                        if (!armSettled && armSuperseded()) return;
                        timerFired = true;
                        check(armSeq);
                    }, Math.min(Math.max(0, ms), MAX_TIMEOUT_MS));
                    armSettled = true;
                } catch (error) {
                    armSettled = true;
                    timerDisarmed = true;
                    throw error;
                }
                if (timerFired) {
                    timerDisarmed = true;
                    return;
                }
                if (armSuperseded()) {
                    timerDisarmed = true;
                    if (
                        timer !== null &&
                        timer !== undefined &&
                        !armRecord.cancelledTimers.has(timer)
                    ) {
                        clearTimeoutQuietly(timer);
                        armRecord.cancelledTimers.add(timer);
                    }
                    return;
                }
                try {
                    this.idleTimer = timer;
                } catch (error) {
                    timerDisarmed = true;
                    clearOwnedIdleTimer(timer, armSeq);
                    if (
                        !timerFired &&
                        timer !== null &&
                        timer !== undefined &&
                        !armRecord.cancelledTimers.has(timer)
                    ) {
                        clearTimeoutQuietly(timer);
                        armRecord.cancelledTimers.add(timer);
                    }
                    throw error;
                }
                if (timerFired) {
                    timerDisarmed = true;
                    clearOwnedIdleTimer(timer, armSeq);
                    return;
                }
                if (armSuperseded()) {
                    timerDisarmed = true;
                    clearOwnedIdleTimer(timer, armSeq);
                    if (
                        timer !== null &&
                        timer !== undefined &&
                        !armRecord.cancelledTimers.has(timer)
                    ) {
                        clearTimeoutQuietly(timer);
                        armRecord.cancelledTimers.add(timer);
                    }
                    return;
                }
                armedTimer = timer;
                hasArmedTimer = true;
                armedSeq = armSeq;
            } finally {
                removeActiveRecord(activeIdleTimerArms, armRecord);
            }
        };
        /**
         * @param {"_reportError" | "_reportIdleTimeout"} reportMethod
         * @param {string | (() => string)} getMessage
         */
        const stopSessionAndReport = (reportMethod, getMessage) => {
            const teardownSnap = snapshotTeardownLifecycle(this);
            const idleArmBefore = getApiCounter(idleTimerArmCounts, this);
            const teardownAtStop = getRealApiCounter(sessionTeardownCounts, this);
            const disconnectAtStop = getRealApiCounter(disconnectCounts, this);
            const isStopSuperseded = () =>
                isSupersededAfterTeardown(this, teardownSnap, {
                    allowDisconnect: true,
                    checkIdleStart: true,
                }) || getApiCounter(idleTimerArmCounts, this) !== idleArmBefore;
            runGeminiTeardownMethodIf(
                this,
                "disconnect",
                () =>
                    !isStopSuperseded() &&
                    getRealApiCounter(sessionTeardownCounts, this) === teardownAtStop &&
                    getRealApiCounter(disconnectCounts, this) === disconnectAtStop
            );
            if (isStopSuperseded()) return;
            const isPostStopLifecycleSuperseded = createSetupConfigSupersededChecker(this);
            const idleClearAfterStop = getApiCounter(idleTimerClearCounts, this);
            const isReportSuperseded = () =>
                isStopSuperseded() ||
                isPostStopLifecycleSuperseded() ||
                getApiCounter(idleTimerClearCounts, this) !== idleClearAfterStop;
            const message = typeof getMessage === "function" ? getMessage() : getMessage;
            if (isReportSuperseded()) return;
            runGeminiTeardownMethodIf(
                this,
                reportMethod,
                () => !isReportSuperseded(),
                message
            );
        };
        /** @param {number} expectedArmSeq */
        const check = (expectedArmSeq) => {
            let checkArmSeq = expectedArmSeq;
            if (isSuperseded() || getApiCounter(idleTimerArmCounts, this) !== checkArmSeq) {
                return;
            }
            const isCheckLifecycleSuperseded = createSetupConfigSupersededChecker(this);
            const isCheckSuperseded = () =>
                isSuperseded() ||
                isCheckLifecycleSuperseded() ||
                getApiCounter(idleTimerArmCounts, this) !== checkArmSeq;
            const isCheckReArmSuperseded = () => isSuperseded() || isCheckLifecycleSuperseded();
            if (hasArmedTimer && armedSeq === checkArmSeq) {
                clearOwnedIdleTimer(armedTimer, checkArmSeq);
                if (isCheckSuperseded()) {
                    return;
                }
            }
            /** @type {number} */
            let currentIdleTimeoutMs;
            try {
                // A resume's prepare() may have turned the timeout off.
                currentIdleTimeoutMs = this.idleTimeoutMs;
                if (isCheckSuperseded()) {
                    return;
                }
                if (
                    typeof currentIdleTimeoutMs !== "number" ||
                    !Number.isFinite(currentIdleTimeoutMs) ||
                    currentIdleTimeoutMs <= 0
                ) {
                    return;
                }
                const currentLastActivityAt = this.lastActivityAt;
                if (isCheckSuperseded()) {
                    return;
                }
                const now = readApiPerformanceNow();
                if (isCheckSuperseded()) {
                    return;
                }
                if (!Number.isFinite(now)) {
                    arm(
                        currentIdleTimeoutMs,
                        (nextSeq) => {
                            checkArmSeq = nextSeq;
                        },
                        isCheckReArmSuperseded
                    );
                    return;
                }
                const last =
                    typeof currentLastActivityAt === "number" && Number.isFinite(currentLastActivityAt)
                        ? currentLastActivityAt
                        : now;
                const left = last + currentIdleTimeoutMs - now;
                if (left > 0) {
                    arm(
                        left,
                        (nextSeq) => {
                            checkArmSeq = nextSeq;
                        },
                        isCheckReArmSuperseded
                    );
                    return;
                }
            } catch (error) {
                if (isCheckSuperseded()) {
                    return;
                }
                errorApiQuietly("Idle timer check failed:", error);
                if (isCheckSuperseded()) {
                    return;
                }
                stopSessionAndReport(
                    "_reportError",
                    () => `Session idle timer failed: ${formatErrorReason(error)}`
                );
                return;
            }
            const message = `Disconnected after ${describeDuration(currentIdleTimeoutMs)} without activity.`;
            // Tear down before notifying so standalone callers that don't call
            // disconnect() in onIdleTimeout still release the socket, timers,
            // WebRTC peer connection, and any in-flight resume().
            stopSessionAndReport("_reportIdleTimeout", message);
        };
        const now = hasActivity ? readApiPerformanceNow() : NaN;
        if (isSyncSuperseded()) return;
        const left =
            hasActivity && Number.isFinite(now)
                ? /** @type {number} */ (lastActivityAt) + idleTimeoutMs - now
                : idleTimeoutMs;
        arm(left, undefined, isSyncSuperseded);
    }

    /**
     * Sends a structured JSON message over the WebSocket connection.
     * @param {Object} message - Message object to serialize and send.
     * @returns {boolean} Whether the message was sent.
     */
    sendMessage(message) {
        const isLifecycleSuperseded = createSetupConfigSupersededChecker(this);
        /** @type {PropertyDescriptor | null} */
        let webSocketDescBefore = null;
        try {
            webSocketDescBefore = Object.getOwnPropertyDescriptor(this, "webSocket") || null;
        } catch {
            webSocketDescBefore = null;
        }
        let webSocket;
        let webSocketRead = false;
        let isOpen = false;
        let superseded = false;
        const isSuperseded = () => {
            if (superseded) return true;
            if (isLifecycleSuperseded()) {
                superseded = true;
                return true;
            }
            if (!webSocketRead) return false;
            try {
                const desc = Object.getOwnPropertyDescriptor(this, "webSocket");
                if (desc && "value" in desc) {
                    if (desc.value !== webSocket || isLifecycleSuperseded()) {
                        superseded = true;
                        return true;
                    }
                    return false;
                }
                if (desc && typeof desc.get !== "function") {
                    if (
                        !webSocketDescBefore ||
                        "value" in webSocketDescBefore ||
                        typeof webSocketDescBefore.get === "function" ||
                        isLifecycleSuperseded()
                    ) {
                        superseded = true;
                        return true;
                    }
                    return false;
                }
                if (
                    desc &&
                    webSocketDescBefore &&
                    typeof desc.get === "function" &&
                    desc.get === webSocketDescBefore.get
                ) {
                    if (isLifecycleSuperseded()) {
                        superseded = true;
                        return true;
                    }
                    return false;
                }
            } catch {
                superseded = true;
                return true;
            }
            if (readErrorProp(this, "webSocket") !== webSocket || isLifecycleSuperseded()) {
                superseded = true;
                return true;
            }
            return false;
        };
        try {
            webSocket = this.webSocket;
            webSocketRead = true;
            if (isSuperseded()) return false;
            const wsCtor = WebSocket;
            if (isSuperseded()) return false;
            if (webSocket && typeof webSocket === "object" && wsCtor) {
                const openState = wsCtor.OPEN;
                if (isSuperseded()) return false;
                isOpen = typeof openState === "number" && webSocket.readyState === openState;
            }
        } catch (error) {
            if (!isSuperseded()) {
                errorApiQuietly("sendMessage(): Failed to check WebSocket state:", error);
            }
            return false;
        }
        if (isSuperseded()) return false;
        if (!webSocket || !isOpen) {
            warnApiQuietly("sendMessage(): WebSocket is not open. Cannot send message:", message);
            return false;
        }
        let payload;
        try {
            payload = JSON.stringify(message);
        } catch (error) {
            if (!isSuperseded()) {
                errorApiQuietly("sendMessage(): Failed to serialize message:", error);
            }
            return false;
        }
        if (isSuperseded()) return false;
        if (typeof payload !== "string") {
            warnApiQuietly("sendMessage(): Message is not JSON-serializable:", message);
            return false;
        }
        try {
            const send = webSocket.send;
            if (isSuperseded()) return false;
            if (typeof send !== "function") {
                warnApiQuietly("sendMessage(): WebSocket.send is not a function.");
                return false;
            }
            send.call(webSocket, payload);
            return true;
        } catch (error) {
            if (!isSuperseded()) {
                errorApiQuietly("sendMessage(): Failed to send message:", error);
            }
            return false;
        }
    }

    /**
     * Handler for incoming WebSocket message events.
     * @param {MessageEvent | null | undefined} messageEvent - The WebSocket message event.
     */
    onReceiveMessage(messageEvent) {
        if (!messageEvent || typeof messageEvent !== "object") {
            warnApiQuietly("Received invalid WebSocket message event, ignoring:", messageEvent);
            return;
        }
        const isLifecycleSuperseded = createSetupConfigSupersededChecker(this);
        const bandwidthStopBefore = getApiCounter(bandwidthStopCounts, this);
        const bandwidthArmBefore = getApiCounter(bandwidthArmCounts, this);
        const isBandwidthSuperseded = () =>
            isLifecycleSuperseded() ||
            getApiCounter(bandwidthStopCounts, this) !== bandwidthStopBefore ||
            getApiCounter(bandwidthArmCounts, this) !== bandwidthArmBefore;
        let data;
        try {
            data = messageEvent.data;
        } catch (error) {
            if (!isLifecycleSuperseded()) {
                warnApiQuietly("Received unreadable WebSocket message event, ignoring:", error);
            }
            return;
        }
        if (isLifecycleSuperseded()) return;
        try {
            const calculateByteSize = this.calculateByteSize;
            if (!isBandwidthSuperseded() && typeof calculateByteSize === "function") {
                const byteSize = normalizeApiByteCount(calculateByteSize.call(this, data));
                if (!isBandwidthSuperseded()) {
                    const prevBytesIn = normalizeApiByteCount(this.bytesIn);
                    if (!isBandwidthSuperseded()) {
                        const nextBytesIn = prevBytesIn + byteSize;
                        this.bytesIn = Number.isFinite(nextBytesIn) ? nextBytesIn : Number.MAX_VALUE;
                    }
                }
            }
        } catch {
            // Best-effort bandwidth accounting; still process the received frame.
        }
        if (isLifecycleSuperseded()) return;

        if (typeof data !== "string") {
            warnApiQuietly("Received binary message, ignoring: ", data);
            return;
        }

        let events;
        try {
            events = GeminiLiveResponseMessage.parseAll(JSON.parse(data));
        } catch (error) {
            if (!isLifecycleSuperseded()) {
                errorApiQuietly("Failed to parse incoming WebSocket message as JSON:", error);
            }
            return;
        }
        /** @param {"webSocket" | "connectAttempt"} key */
        const readCurrentProp = (key) => {
            try {
                return { ok: true, value: this[key] };
            } catch {
                return { ok: false, value: undefined };
            }
        };
        if (isLifecycleSuperseded()) return;
        const initialWebSocket = readCurrentProp("webSocket");
        if (isLifecycleSuperseded() || !initialWebSocket.ok) return;
        const initialConnectAttempt = readCurrentProp("connectAttempt");
        if (isLifecycleSuperseded() || !initialConnectAttempt.ok) return;
        const webSocket = initialWebSocket.value;
        const connectAttempt = initialConnectAttempt.value;
        let currentLost = false;
        const isCurrent = () => {
            if (currentLost) return false;
            if (isLifecycleSuperseded()) {
                currentLost = true;
                return false;
            }
            const currentWebSocket = readCurrentProp("webSocket");
            if (isLifecycleSuperseded() || !currentWebSocket.ok || currentWebSocket.value !== webSocket) {
                currentLost = true;
                return false;
            }
            const currentAttempt = readCurrentProp("connectAttempt");
            if (
                isLifecycleSuperseded() ||
                !currentAttempt.ok ||
                !isSameApiAttempt(currentAttempt.value, connectAttempt)
            ) {
                currentLost = true;
                return false;
            }
            return true;
        };
        if (!events || (typeof events !== "object" && typeof events !== "function")) {
            warnApiQuietly("Parsed WebSocket message did not return an iterable event list, ignoring:", events);
            return;
        }
        /** @type {Iterator<any>} */
        let iterator;
        try {
            const iteratorMethod = /** @type {any} */ (events)[Symbol.iterator];
            if (!isCurrent()) return;
            if (typeof iteratorMethod !== "function") {
                warnApiQuietly("Parsed WebSocket message did not return an iterable event list, ignoring:", events);
                return;
            }
            iterator = iteratorMethod.call(events);
        } catch (error) {
            if (isCurrent()) {
                errorApiQuietly("Failed to iterate parsed WebSocket events:", error);
            }
            return;
        }
        if (!iterator || (typeof iterator !== "object" && typeof iterator !== "function")) {
            if (isCurrent()) {
                warnApiQuietly("Parsed WebSocket message returned an invalid iterator, ignoring:", iterator);
            }
            return;
        }
        while (true) {
            if (!isCurrent()) return;
            /** @type {any} */
            let step;
            try {
                const nextFn = iterator.next;
                if (!isCurrent()) return;
                if (typeof nextFn !== "function") {
                    warnApiQuietly("Parsed WebSocket message iterator is missing next(), ignoring:", iterator);
                    return;
                }
                step = nextFn.call(iterator);
            } catch (error) {
                if (isCurrent()) {
                    errorApiQuietly("Failed to read next parsed WebSocket event:", error);
                }
                return;
            }
            if (!isCurrent()) return;
            if (!step || (typeof step !== "object" && typeof step !== "function")) {
                warnApiQuietly("Parsed WebSocket message iterator returned an invalid step, ignoring:", step);
                return;
            }
            let done;
            try {
                done = Boolean(step.done);
            } catch (error) {
                if (isCurrent()) {
                    errorApiQuietly("Failed to read parsed WebSocket event iterator completion:", error);
                }
                return;
            }
            if (!isCurrent()) return;
            if (done) break;
            /** @type {any} */
            let message;
            try {
                message = step.value;
            } catch (error) {
                if (!isCurrent()) return;
                callApiConsoleQuietlyWithObserver(
                    "warn",
                    isCurrent,
                    "Failed to read parsed WebSocket event value, ignoring:",
                    error
                );
                continue;
            }
            if (!isCurrent()) return;
            if (!message || (typeof message !== "object" && typeof message !== "function")) {
                callApiConsoleQuietlyWithObserver(
                    "warn",
                    isCurrent,
                    "Ignoring malformed parsed WebSocket event:",
                    message
                );
                continue;
            }
            let messageType;
            try {
                messageType = message.type;
            } catch (error) {
                if (!isCurrent()) return;
                callApiConsoleQuietlyWithObserver(
                    "warn",
                    isCurrent,
                    "Failed to read parsed WebSocket event type, ignoring:",
                    error
                );
                continue;
            }
            if (!isCurrent()) return;
            const messageTypeLabel = formatApiLabel(messageType);
            /** @type {any} */
            let answerSdp;
            if (messageType === "SETUP COMPLETE") {
                const clearSetupBefore = getRealApiCounter(setupTimerClearCounts, this);
                const armSetupBefore = getApiCounter(setupTimerArmCounts, this);
                runGeminiTeardownMethodIf(
                    this,
                    "clearSetupTimer",
                    () =>
                        !currentLost &&
                        !isLifecycleSuperseded() &&
                        getRealApiCounter(setupTimerClearCounts, this) === clearSetupBefore &&
                        getApiCounter(setupTimerArmCounts, this) === armSetupBefore
                );
                if (!isCurrent()) return;
                try {
                    this.isSetupComplete = true;
                } catch (error) {
                    if (!isCurrent()) return;
                    callApiConsoleQuietlyWithObserver(
                        "error",
                        isCurrent,
                        "Error recording setup completion:",
                        error
                    );
                    if (!isCurrent()) return;
                    runGeminiErrorTeardownAndReport(
                        this,
                        () => `Could not start the session: ${formatErrorReason(error)}`
                    );
                    return;
                }
                if (!isCurrent()) return;
                try {
                    answerSdp = /** @type {any} */ (message).answerSdp;
                } catch (error) {
                    if (!isCurrent()) return;
                    callApiConsoleQuietlyWithObserver(
                        "error",
                        isCurrent,
                        "[WebRTC] Failed to read answerSdp:",
                        error
                    );
                    if (!isCurrent()) return;
                    runGeminiErrorTeardownAndReport(
                        this,
                        () => `WebRTC answer negotiation failed: ${formatErrorReason(error)}`
                    );
                    return;
                }
                if (!isCurrent()) return;
                if (!answerSdp) {
                    // Like onConnectionStarted below: a throw or rejection here
                    // would skip it and leave the UI "connecting" with the timer cleared.
                    const closeCountBefore = getWebRtcCloseCount(this);
                    const ok = runWithErrorHandler(
                        () => {
                            if (this.transportMode !== "webrtc" || !isCurrent()) {
                                return undefined;
                            }
                            const fallback = this.fallBackToWebSocketMedia;
                            if (!isCurrent()) return undefined;
                            if (typeof fallback !== "function") {
                                throw new TypeError("fallBackToWebSocketMedia is not a function");
                            }
                            return fallback.call(this);
                        },
                        (error) => {
                            if (!isCurrent()) return;
                            callApiConsoleQuietlyWithObserver(
                                "error",
                                isCurrent,
                                "Error switching media to the WebSocket:",
                                error
                            );
                            if (!isCurrent()) return;
                            // Skip closing again if fallBackToWebSocketMedia() already closed WebRTC.
                            const closedWebRtc = getWebRtcCloseCount(this) !== closeCountBefore;
                            runGeminiErrorTeardownAndReport(
                                this,
                                () => `Could not switch media to the WebSocket: ${formatErrorReason(error)}`,
                                { closeWebRtc: !closedWebRtc }
                            );
                        },
                        isCurrent
                    );
                    if (!ok || !isCurrent()) return; // The session has ended; drop the rest.
                }
            } else if (messageType === "RESUMPTION") {
                let handle;
                let hasHandle = false;
                try {
                    handle = message.data;
                    hasHandle = true;
                } catch {
                    // Best-effort handle storage; still deliver the event to onReceiveResponse.
                }
                if (!isCurrent()) return;
                if (hasHandle) {
                    try {
                        this.latestResumptionHandle = handle;
                    } catch {
                        // Best-effort handle storage; still deliver the event to onReceiveResponse.
                    }
                    if (!isCurrent()) return;
                }
            } else {
                let isActivity = ACTIVITY_EVENTS.has(messageType);
                if (!isActivity && (TRANSCRIPTION_EVENTS.has(messageType) || messageType === "VOICE_ACTIVITY")) {
                    try {
                        const messageData = message.data;
                        if (!isCurrent()) return;
                        isActivity =
                            messageType === "VOICE_ACTIVITY"
                                ? VOICE_ACTIVITY_EVENTS.has(messageData)
                                : Boolean(messageData);
                    } catch {
                        // Best-effort idle-timer activity tracking; still deliver the event.
                        if (!isCurrent()) return;
                    }
                }
                if (isActivity) {
                    const idleClearBefore = getApiCounter(idleTimerClearCounts, this);
                    const idleStartBefore = getApiCounter(idleTimerStartCounts, this);
                    const activityNoteBefore = getApiCounter(activityNoteCounts, this);
                    /** @type {unknown} */
                    let noteActivityQuietly;
                    try {
                        noteActivityQuietly = this._noteActivityQuietly;
                    } catch {
                        noteActivityQuietly = null;
                    }
                    if (!isCurrent()) return;
                    if (
                        typeof noteActivityQuietly === "function" &&
                        getApiCounter(idleTimerClearCounts, this) === idleClearBefore &&
                        getApiCounter(idleTimerStartCounts, this) === idleStartBefore &&
                        getApiCounter(activityNoteCounts, this) === activityNoteBefore
                    ) {
                        try {
                            noteActivityQuietly.call(this);
                        } catch {
                            // Best-effort idle-timer activity tracking.
                        }
                        if (!isCurrent()) return;
                    }
                }
            }
            if (messageType === "SETUP COMPLETE" && answerSdp) {
                let isWebRtcManagerStillOwned = isCurrent;
                const ok = runWithErrorHandler(
                    () => {
                        if (this.transportMode !== "webrtc" || !isCurrent()) return undefined;
                        /** @type {PropertyDescriptor | null} */
                        let webRtcManagerDescBefore = null;
                        try {
                            webRtcManagerDescBefore =
                                Object.getOwnPropertyDescriptor(this, "webRtcManager") || null;
                        } catch {
                            webRtcManagerDescBefore = null;
                        }
                        const webRtcManager = this.webRtcManager;
                        if (!webRtcManager || !isCurrent()) return undefined;
                        let webRtcManagerLost = false;
                        isWebRtcManagerStillOwned = () => {
                            if (webRtcManagerLost) return false;
                            if (!isCurrent()) {
                                webRtcManagerLost = true;
                                return false;
                            }
                            try {
                                const desc = Object.getOwnPropertyDescriptor(this, "webRtcManager");
                                if (desc && "value" in desc) {
                                    if (desc.value === webRtcManager && isCurrent()) {
                                        return true;
                                    }
                                    webRtcManagerLost = true;
                                    return false;
                                }
                                if (webRtcManagerDescBefore && "value" in webRtcManagerDescBefore) {
                                    webRtcManagerLost = true;
                                    return false;
                                }
                                if (
                                    desc &&
                                    webRtcManagerDescBefore &&
                                    typeof desc.get === "function" &&
                                    desc.get === webRtcManagerDescBefore.get
                                ) {
                                    if (isCurrent()) return true;
                                    webRtcManagerLost = true;
                                    return false;
                                }
                            } catch {
                                webRtcManagerLost = true;
                                return false;
                            }
                            if (readErrorProp(this, "webRtcManager") === webRtcManager && isCurrent()) {
                                return true;
                            }
                            webRtcManagerLost = true;
                            return false;
                        };
                        const completeSession = webRtcManager.completeSession;
                        if (!isWebRtcManagerStillOwned()) return undefined;
                        if (typeof completeSession !== "function") {
                            throw new TypeError("completeSession is not a function");
                        }
                        callApiConsoleQuietlyWithObserver(
                            "log",
                            isWebRtcManagerStillOwned,
                            "[WebRTC] Received answerSdp in setupComplete, completing WebRTC session..."
                        );
                        if (!isWebRtcManagerStillOwned()) return undefined;
                        return completeSession.call(webRtcManager, answerSdp);
                    },
                    (err) => {
                        if (!isWebRtcManagerStillOwned()) return;
                        callApiConsoleQuietlyWithObserver(
                            "error",
                            isWebRtcManagerStillOwned,
                            "[WebRTC] Failed to complete session with answerSdp:",
                            err
                        );
                        if (!isWebRtcManagerStillOwned()) return;
                        runGeminiErrorTeardownAndReport(
                            this,
                            () => `WebRTC answer negotiation failed: ${formatErrorReason(err)}`
                        );
                    },
                    () => isWebRtcManagerStillOwned()
                );
                if (!ok || !isWebRtcManagerStillOwned()) return;
            }
            runWithErrorHandler(
                () => {
                    const onReceiveResponse = this.onReceiveResponse;
                    if (!isCurrent()) return undefined;
                    if (typeof onReceiveResponse === "function") {
                        return onReceiveResponse.call(this, message);
                    }
                    return undefined;
                },
                (error) => {
                    if (!isCurrent()) return;
                    callApiConsoleQuietlyWithObserver(
                        "error",
                        isCurrent,
                        `Error handling ${messageTypeLabel} event:`,
                        error
                    );
                },
                isCurrent
            );
            if (!isCurrent()) return;
            if (messageType === "SETUP COMPLETE") {
                // Only now does the server accept input. This runs even if
                // the handler above failed, or the UI would stay "connecting".
                const ok = runWithErrorHandler(
                    () => {
                        const onConnectionStarted = this.onConnectionStarted;
                        if (!isCurrent()) return undefined;
                        if (typeof onConnectionStarted === "function") {
                            return onConnectionStarted.call(this);
                        }
                        return undefined;
                    },
                    (error) => {
                        if (!isCurrent()) return;
                        callApiConsoleQuietlyWithObserver(
                            "error",
                            isCurrent,
                            "Error starting the connection:",
                            error
                        );
                        if (!isCurrent()) return;
                        runGeminiErrorTeardownAndReport(
                            this,
                            () => `Could not start the session: ${formatErrorReason(error)}`
                        );
                    },
                    isCurrent
                );
                if (!ok || !isCurrent()) return; // The session has ended; drop the rest.
            }
        }
    }

    /**
     * Switches media to the WebSocket when the server ignored the WebRTC offer
     * (setupComplete without an SDP answer). It then streams audio and video
     * over the WebSocket, which would otherwise be dropped.
     * @returns {unknown}
     */
    fallBackToWebSocketMedia() {
        const closeCountBefore = getRealApiCounter(webRtcCloseCounts, this);
        const isFallbackSuperseded = createSetupConfigSupersededChecker(this);
        const shouldCloseWebRtc = () =>
            !isFallbackSuperseded() &&
            getRealApiCounter(webRtcCloseCounts, this) === closeCountBefore;
        callApiConsoleQuietlyWithObserver(
            "warn",
            isFallbackSuperseded,
            "[WebRTC] setupComplete has no SDP answer; using WebSocket media."
        );
        if (isFallbackSuperseded()) return undefined;
        try {
            this.transportMode = "websocket";
        } catch (error) {
            runGeminiTeardownMethodIf(this, "_closeWebRtcManager", shouldCloseWebRtc);
            throw error;
        }
        if (isFallbackSuperseded()) return undefined;
        runGeminiTeardownMethodIf(this, "_closeWebRtcManager", shouldCloseWebRtc);
        if (isFallbackSuperseded()) return undefined;
        try {
            const updateBandwidthUsage = this.updateBandwidthUsage;
            if (isFallbackSuperseded()) return undefined;
            if (typeof updateBandwidthUsage === "function") {
                updateBandwidthUsage.call(this);
            }
        } catch (error) {
            if (!isFallbackSuperseded()) {
                callApiConsoleQuietlyWithObserver(
                    "warn",
                    isFallbackSuperseded,
                    "Could not start bandwidth usage updates:",
                    error
                );
            }
        }
        if (isFallbackSuperseded()) return undefined;
        const onTransportFallback = this.onTransportFallback;
        if (isFallbackSuperseded()) return undefined;
        if (typeof onTransportFallback === "function") {
            return onTransportFallback.call(this);
        }
        return undefined;
    }

    /**
     * Describes why the server closed the connection, for showing to the user.
     * @param {{ code?: unknown, reason?: unknown } | null | undefined} event
     * @returns {string}
     */
    static describeClose(event) {
        if (!event || typeof event !== "object") {
            return "The session was closed by the server.";
        }
        const code = readErrorProp(event, "code");
        const rawReason = readErrorProp(event, "reason");
        const reason = typeof rawReason === "string" ? rawReason.trim() : "";
        if (code === 1000 && !reason) {
            return "The session was closed by the server.";
        }
        if (code === 1006) {
            return "Lost the connection to the server.";
        }
        if (code === 1009 && !reason) {
            // The backend's limit; the voice sample and avatar image count toward it.
            return "Connection closed (code 1009): a message was larger than the server accepts (64 MB).";
        }
        if (typeof code !== "number" || !Number.isFinite(code)) {
            return reason
                ? `The session was closed by the server: ${reason}`
                : "The session was closed by the server.";
        }
        return `Connection closed (code ${code})${reason ? `: ${reason}` : "."}`;
    }

    /**
     * Establishes the WebSocket connection to the proxy service and binds event handlers.
     */
    setupWebSocketToService() {
        const setupWsGen = bumpApiCounter(setupWsAttemptCounts, this);
        claimActiveOpenWsGen(this, setupWsGen);
        const teardownBefore = getApiCounter(sessionTeardownCounts, this);
        const disconnectBefore = getApiCounter(disconnectCounts, this);
        const wsCloseBefore = getApiCounter(wsCloseCounts, this);
        const startBefore = getApiCounter(sessionStartCounts, this);
        const prepareBefore = getApiCounter(prepareAttemptCounts, this);
        const cancelBefore = getApiCounter(cancelPrepareCounts, this);
        const abandonBefore = getApiCounter(abandonSessionCounts, this);
        const rawClearSetupBeforeEntry = getApiCounter(setupTimerClearCounts, this);
        const clearSetupBeforeEntry = getRealApiCounter(setupTimerClearCounts, this);
        const armSetupBeforeEntry = getApiCounter(setupTimerArmCounts, this);
        const isCounterSuperseded = () =>
            getApiCounter(sessionTeardownCounts, this) !== teardownBefore ||
            getApiCounter(disconnectCounts, this) !== disconnectBefore ||
            getApiCounter(setupWsAttemptCounts, this) !== setupWsGen ||
            getApiCounter(wsCloseCounts, this) !== wsCloseBefore ||
            getApiCounter(sessionStartCounts, this) !== startBefore ||
            getApiCounter(prepareAttemptCounts, this) !== prepareBefore ||
            getApiCounter(cancelPrepareCounts, this) !== cancelBefore ||
            getApiCounter(abandonSessionCounts, this) !== abandonBefore;
        /** @param {"connectAttempt" | "webSocket"} key */
        const readOwnPropDesc = (key) => {
            try {
                const desc = Object.getOwnPropertyDescriptor(this, key);
                if (desc && "value" in desc) {
                    return { ok: true, hasDesc: true, hasData: true, hasGet: false, value: desc.value };
                }
                return {
                    ok: true,
                    hasDesc: Boolean(desc),
                    hasData: false,
                    hasGet: Boolean(desc && typeof desc.get === "function"),
                    value: undefined,
                };
            } catch {
                return { ok: false, hasDesc: false, hasData: false, hasGet: false, value: undefined };
            }
        };
        const entryConnectAttempt = readOwnPropDesc("connectAttempt");
        const isConnectAttemptDescriptorSuperseded = () => {
            if (entryConnectAttempt.hasData) {
                const cur = readOwnPropDesc("connectAttempt");
                if (!cur.ok) return true;
                if (cur.hasData) {
                    return !isSameApiAttempt(cur.value, entryConnectAttempt.value);
                }
                if (!cur.hasDesc || !cur.hasGet) {
                    return true;
                }
                return false;
            }
            if (entryConnectAttempt.ok && !entryConnectAttempt.hasDesc) {
                const cur = readOwnPropDesc("connectAttempt");
                if (!cur.ok || cur.hasData) return true;
            }
            return false;
        };
        const entryWebSocket = readOwnPropDesc("webSocket");
        let webSocketInstalled = false;
        /** @type {WebSocket | null} */
        let installedWebSocket = null;
        let installedWebSocketHadData = false;
        let syncSetupSuperseded = false;
        const isOwnWebSocketDescriptorSuperseded = () => {
            if (!webSocketInstalled) {
                if (entryWebSocket.hasData) {
                    const cur = readOwnPropDesc("webSocket");
                    if (!cur.ok || !cur.hasData || cur.value !== entryWebSocket.value) {
                        return true;
                    }
                } else if (entryWebSocket.ok && !entryWebSocket.hasDesc) {
                    const cur = readOwnPropDesc("webSocket");
                    if (!cur.ok || cur.hasData) return true;
                }
                return false;
            }
            const cur = readOwnPropDesc("webSocket");
            if (!cur.ok) return true;
            if (cur.hasData) {
                return cur.value !== installedWebSocket;
            }
            if (!cur.hasDesc) {
                return installedWebSocketHadData;
            }
            if (!cur.hasGet) {
                return true;
            }
            return false;
        };
        const isSetupSuperseded = () => {
            if (syncSetupSuperseded) return true;
            if (
                isCounterSuperseded() ||
                isConnectAttemptDescriptorSuperseded() ||
                isOwnWebSocketDescriptorSuperseded()
            ) {
                syncSetupSuperseded = true;
                return true;
            }
            return false;
        };

        const proxyUrl = this.proxyUrl;
        if (isSetupSuperseded()) return;
        callApiConsoleQuietlyWithObserver("log", isSetupSuperseded, "connecting: ", proxyUrl);
        if (isSetupSuperseded()) return;

        const sessionId = this.sessionId;
        if (isSetupSuperseded()) return;
        const connectAttempt = this.connectAttempt;
        if (isSetupSuperseded()) return;
        const wsUrl = new URL(proxyUrl);
        wsUrl.searchParams.append("session_id", sessionId);
        const webSocket = new WebSocket(wsUrl);
        if (isSetupSuperseded()) {
            GeminiLiveAPI._closeWebSocketQuietly(webSocket);
            return;
        }
        /** @type {{ api: unknown, webSocket: unknown, closed: boolean, cancelledTimers: Set<unknown> }} */
        const setupRecord = { api: this, webSocket, closed: false, cancelledTimers: new Set() };
        activeSetupWsRecords.push(setupRecord);
        /** @type {ReturnType<typeof setTimeout> | null} */
        let setupTimer = null;
        let setupTimerArmGen = 0;
        let webSocketAttempted = false;
        let setupTimerAttempted = false;
        let setupTimerFired = false;
        let setupTimerDisarmed = false;
        /** @param {ReturnType<typeof setTimeout> | null} expectedTimer */
        const clearOwnedSetupTimer = (expectedTimer) => {
            const armBeforeClear = getApiCounter(setupTimerArmCounts, this);
            const wsBeforeClear = getApiCounter(setupWsAttemptCounts, this);
            if (armBeforeClear === setupTimerArmGen && wsBeforeClear === setupWsGen) {
                clearOwnedApiField(
                    this,
                    "setupTimer",
                    expectedTimer,
                    () =>
                        getApiCounter(setupTimerArmCounts, this) === setupTimerArmGen &&
                        getApiCounter(setupWsAttemptCounts, this) === setupWsGen
                );
            } else if (
                readErrorProp(this, "setupTimer") === expectedTimer &&
                getApiCounter(setupTimerArmCounts, this) === armBeforeClear &&
                getApiCounter(setupWsAttemptCounts, this) === wsBeforeClear
            ) {
                try {
                    this.setupTimer = null;
                } catch {
                    // Best effort; never mask results or errors.
                }
            }
        };
        const rollbackSetupTimer = () => {
            setupTimerDisarmed = true;
            if (setupTimer !== null && setupTimer !== undefined) {
                if (setupTimerAttempted) {
                    clearOwnedSetupTimer(setupTimer);
                }
                if (!setupTimerFired && !setupRecord.cancelledTimers.has(setupTimer)) {
                    clearTimeoutQuietly(setupTimer);
                    setupRecord.cancelledTimers.add(setupTimer);
                }
                setupTimer = null;
                setupTimerAttempted = false;
            }
        };
        const rollbackWebSocket = () => {
            if (webSocketAttempted) {
                const wsBeforeClear = getApiCounter(setupWsAttemptCounts, this);
                if (wsBeforeClear === setupWsGen) {
                    clearOwnedApiField(
                        this,
                        "webSocket",
                        webSocket,
                        () => getApiCounter(setupWsAttemptCounts, this) === setupWsGen
                    );
                } else if (
                    readErrorProp(this, "webSocket") === webSocket &&
                    getApiCounter(setupWsAttemptCounts, this) === wsBeforeClear
                ) {
                    try {
                        this.webSocket = null;
                    } catch {
                        // Best effort; never mask results or errors.
                    }
                }
            }
            if (!setupRecord.closed) {
                GeminiLiveAPI._closeWebSocketQuietly(webSocket);
                setupRecord.closed = true;
            }
        };
        try {
            recordOpenedWebSocket(this, setupWsGen, sessionId, webSocket);
            webSocketAttempted = true;
            this.webSocket = webSocket;
            installedWebSocket = webSocket;
            const postAssignWebSocket = readOwnPropDesc("webSocket");
            installedWebSocketHadData = postAssignWebSocket.ok && postAssignWebSocket.hasData;
            webSocketInstalled = true;
            if (isSetupSuperseded()) {
                rollbackWebSocket();
                return;
            }
            const createWebSocketOwnedChecker = () => {
                let superseded = false;
                const isSupersededHere = () => {
                    if (superseded) return true;
                    if (
                        syncSetupSuperseded ||
                        isCounterSuperseded() ||
                        isConnectAttemptDescriptorSuperseded() ||
                        isOwnWebSocketDescriptorSuperseded()
                    ) {
                        superseded = true;
                        return true;
                    }
                    return false;
                };
                return () => {
                    if (isSupersededHere()) return false;
                    try {
                        const desc = Object.getOwnPropertyDescriptor(this, "webSocket");
                        if (desc && "value" in desc) {
                            if (desc.value !== webSocket || isSupersededHere()) {
                                superseded = true;
                                return false;
                            }
                            return true;
                        }
                        if (desc && typeof desc.get !== "function") {
                            superseded = true;
                            return false;
                        }
                        if (this.webSocket !== webSocket) {
                            superseded = true;
                            return false;
                        }
                    } catch {
                        superseded = true;
                        return false;
                    }
                    if (isSupersededHere()) {
                        return false;
                    }
                    return true;
                };
            };
            let opened = false;
            this.isSetupComplete = false;
            if (isSetupSuperseded()) {
                rollbackWebSocket();
                return;
            }
            let entryClearSuperseded = false;
            runGeminiTeardownMethodIf(this, "clearSetupTimer", {
                shouldRun: () =>
                    !isSetupSuperseded() &&
                    getRealApiCounter(setupTimerClearCounts, this) === clearSetupBeforeEntry &&
                    getApiCounter(setupTimerArmCounts, this) === armSetupBeforeEntry,
                onSuperseded: () => {
                    entryClearSuperseded = true;
                },
            });
            if (isSetupSuperseded()) {
                rollbackWebSocket();
                return;
            }
            const clearSetupBefore = getApiCounter(setupTimerClearCounts, this);
            const shouldArmSetupTimer =
                !entryClearSuperseded &&
                clearSetupBefore <= rawClearSetupBeforeEntry + 1 &&
                getApiCounter(setupTimerArmCounts, this) === armSetupBeforeEntry;
            if (shouldArmSetupTimer) {
                setupTimerArmGen = bumpApiCounter(setupTimerArmCounts, this);
                const isSetupTimerSuperseded = () =>
                    setupTimerDisarmed ||
                    isSetupSuperseded() ||
                    getApiCounter(setupTimerClearCounts, this) !== clearSetupBefore ||
                    getApiCounter(setupTimerArmCounts, this) !== setupTimerArmGen;
                setupTimerFired = false;
                setupTimerDisarmed = false;
                const armedSetupTimer = setTimeout(() => {
                    if (setupTimerDisarmed) return;
                    setupTimerFired = true;
                    const isTickWebSocketOwned = createWebSocketOwnedChecker();
                    let tickSuperseded = false;
                    const isTickSuperseded = () => {
                        if (tickSuperseded) return true;
                        if (
                            setupTimerDisarmed ||
                            syncSetupSuperseded ||
                            isCounterSuperseded() ||
                            isConnectAttemptDescriptorSuperseded() ||
                            isOwnWebSocketDescriptorSuperseded() ||
                            getApiCounter(setupTimerClearCounts, this) !== clearSetupBefore ||
                            getApiCounter(setupTimerArmCounts, this) !== setupTimerArmGen
                        ) {
                            tickSuperseded = true;
                            return true;
                        }
                        return false;
                    };
                    if (isTickSuperseded()) return;
                    if (setupTimerAttempted) {
                        clearOwnedSetupTimer(setupTimer);
                        if (isTickSuperseded()) return;
                    }
                    if (!isTickWebSocketOwned() || isTickSuperseded()) return;
                    const setupDone = readErrorProp(this, "isSetupComplete");
                    if (isTickSuperseded() || setupDone) return;
                    runGeminiErrorTeardownAndReport(
                        this,
                        "Timed out waiting for the server to set up the session."
                    );
                }, SETUP_TIMEOUT_MS);
                if (!setupTimerFired) {
                    setupTimer = armedSetupTimer;
                } else {
                    setupTimerDisarmed = true;
                }
                if (isSetupSuperseded()) {
                    rollbackSetupTimer();
                    rollbackWebSocket();
                    return;
                }
                if (!setupTimerFired) {
                    if (isSetupTimerSuperseded()) {
                        rollbackSetupTimer();
                    } else {
                        setupTimerAttempted = true;
                        this.setupTimer = setupTimer;
                        if (isSetupSuperseded()) {
                            rollbackSetupTimer();
                            rollbackWebSocket();
                            return;
                        }
                        if (setupTimerFired || isSetupTimerSuperseded()) {
                            rollbackSetupTimer();
                        }
                    }
                }
            }

            webSocket.onclose = (event) => {
                const isCloseWebSocketOwned = createWebSocketOwnedChecker();
                if (!isCloseWebSocketOwned()) {
                    return; // Superseded by disconnect() or resume().
                }
                const code = readErrorProp(event, "code");
                if (!isCloseWebSocketOwned()) {
                    return; // Superseded while reading close code.
                }
                const reason = readErrorProp(event, "reason");
                if (!isCloseWebSocketOwned()) {
                    return; // Superseded while reading close reason.
                }
                callApiConsoleQuietlyWithObserver(
                    "log",
                    isCloseWebSocketOwned,
                    "websocket closed: ",
                    code,
                    reason
                );
                if (!isCloseWebSocketOwned()) {
                    return; // Superseded by disconnect() or resume().
                }
                const closeWsGen = bumpApiCounter(wsCloseCounts, this);
                const closeSetupWsGen = bumpApiCounter(setupWsAttemptCounts, this);
                const closeTeardownBefore = getApiCounter(sessionTeardownCounts, this);
                const closeDisconnectBefore = getApiCounter(disconnectCounts, this);
                const closeStartBefore = getApiCounter(sessionStartCounts, this);
                const closePrepareBefore = getApiCounter(prepareAttemptCounts, this);
                const closeCancelBefore = getApiCounter(cancelPrepareCounts, this);
                let closeAbandonBefore = getApiCounter(abandonSessionCounts, this);
                let closeSuperseded = false;
                const isCloseOwnWebSocketReplaced = () => {
                    const cur = readOwnPropDesc("webSocket");
                    if (!cur.ok) return true;
                    return cur.hasData && cur.value != null && cur.value !== webSocket;
                };
                const isCloseSuperseded = () => {
                    if (closeSuperseded) return true;
                    if (
                        getApiCounter(wsCloseCounts, this) !== closeWsGen ||
                        getApiCounter(setupWsAttemptCounts, this) !== closeSetupWsGen ||
                        getApiCounter(sessionTeardownCounts, this) !== closeTeardownBefore ||
                        getApiCounter(disconnectCounts, this) !== closeDisconnectBefore ||
                        getApiCounter(sessionStartCounts, this) !== closeStartBefore ||
                        getApiCounter(prepareAttemptCounts, this) !== closePrepareBefore ||
                        getApiCounter(cancelPrepareCounts, this) !== closeCancelBefore ||
                        getApiCounter(abandonSessionCounts, this) !== closeAbandonBefore ||
                        isConnectAttemptDescriptorSuperseded() ||
                        isCloseOwnWebSocketReplaced()
                    ) {
                        closeSuperseded = true;
                        return true;
                    }
                    return false;
                };
                markClosedSetupWebSocket(this, webSocket);
                const wasSetUp = Boolean(readErrorProp(this, "isSetupComplete"));
                if (isCloseSuperseded()) return;
                try {
                    this.webSocket = null;
                } catch {
                    // Best effort on frozen/hostile instances; still tear down and report.
                }
                if (isCloseSuperseded()) return;
                try {
                    this.isSetupComplete = false;
                } catch {
                    // Best effort on frozen/hostile instances.
                }
                if (isCloseSuperseded()) return;
                const closeClearSetupBefore = getRealApiCounter(setupTimerClearCounts, this);
                const closeArmSetupBefore = getApiCounter(setupTimerArmCounts, this);
                runGeminiTeardownMethodIf(
                    this,
                    "clearSetupTimer",
                    () =>
                        !isCloseSuperseded() &&
                        getRealApiCounter(setupTimerClearCounts, this) === closeClearSetupBefore &&
                        getApiCounter(setupTimerArmCounts, this) === closeArmSetupBefore
                );
                if (isCloseSuperseded()) return;
                const closeStopBwBefore = getRealApiCounter(bandwidthStopCounts, this);
                const closeArmBwBefore = getApiCounter(bandwidthArmCounts, this);
                runGeminiTeardownMethodIf(
                    this,
                    "stopUpdateBandwidthUsage",
                    () =>
                        !isCloseSuperseded() &&
                        getRealApiCounter(bandwidthStopCounts, this) === closeStopBwBefore &&
                        getApiCounter(bandwidthArmCounts, this) === closeArmBwBefore
                );
                if (isCloseSuperseded()) return;
                if (!opened) {
                    // The handshake failed (e.g. a proxy that drops upgrades), so
                    // the server may still hold the record waiting for it.
                    let abandonSuperseded = false;
                    const abandonBeforeOwn = closeAbandonBefore;
                    runGeminiTeardownMethodIf(
                        this,
                        "abandonSession",
                        {
                            shouldRun: () => !isCloseSuperseded(),
                            onSuperseded: () => {
                                abandonSuperseded = true;
                            },
                        },
                        sessionId
                    );
                    const abandonAfterOwn = getApiCounter(abandonSessionCounts, this);
                    if (abandonSuperseded || abandonAfterOwn > abandonBeforeOwn + 1) {
                        closeSuperseded = true;
                        return;
                    }
                    closeAbandonBefore = abandonAfterOwn;
                    if (isCloseSuperseded()) return;
                }
                // 1001 means the server is going away (e.g. the backend restarts
                // for a deploy); resume the session on a new connection if this
                // one worked and we aren't already resuming in a loop.
                let resumable = false;
                if (code === 1001 && wasSetUp) {
                    try {
                        const autoResumeBefore = getApiCounter(autoResumeAttemptCounts, this);
                        const canResume = this.canResume;
                        if (isCloseSuperseded()) return;
                        if (typeof canResume === "function" && canResume.call(this)) {
                            if (isCloseSuperseded()) return;
                            if (getApiCounter(autoResumeAttemptCounts, this) === autoResumeBefore) {
                                const takeAutoResume = this.takeAutoResume;
                                if (isCloseSuperseded()) return;
                                if (
                                    typeof takeAutoResume === "function" &&
                                    getApiCounter(autoResumeAttemptCounts, this) === autoResumeBefore
                                ) {
                                    resumable = Boolean(takeAutoResume.call(this));
                                }
                            }
                        }
                    } catch {
                        resumable = false;
                    }
                    if (isCloseSuperseded()) return;
                }
                if (!resumable) {
                    const closeClearIdleBefore = getRealApiCounter(idleTimerClearCounts, this);
                    const closeStartIdleBefore = getApiCounter(idleTimerStartCounts, this);
                    const closeArmIdleBefore = getApiCounter(idleTimerArmCounts, this);
                    runGeminiTeardownMethodIf(
                        this,
                        "clearIdleTimer",
                        () =>
                            !isCloseSuperseded() &&
                            getRealApiCounter(idleTimerClearCounts, this) === closeClearIdleBefore &&
                            getApiCounter(idleTimerStartCounts, this) === closeStartIdleBefore &&
                            getApiCounter(idleTimerArmCounts, this) === closeArmIdleBefore
                    );
                    if (isCloseSuperseded()) return;
                    try {
                        this.lastActivityAt = null;
                    } catch {
                        // Best effort on frozen/hostile instances.
                    }
                    if (isCloseSuperseded()) return;
                }
                const isWebRtc = readErrorProp(this, "transportMode") === "webrtc";
                if (isCloseSuperseded()) return;
                const closeWebRtcBefore = getRealApiCounter(webRtcCloseCounts, this);
                runGeminiTeardownMethodIf(
                    this,
                    "_closeWebRtcManager",
                    () =>
                        !isCloseSuperseded() &&
                        getRealApiCounter(webRtcCloseCounts, this) === closeWebRtcBefore,
                    {
                        keepLocalMedia: resumable,
                        markClosed: isWebRtc,
                    }
                );
                if (isCloseSuperseded()) return;
                if (resumable) {
                    const resumeHandledBefore = getResumeHandledCount(this);
                    let reconnectErrorSuperseded = false;
                    const isReconnectErrorCounterSuperseded = () => {
                        if (reconnectErrorSuperseded) return true;
                        if (
                            isCloseSuperseded() ||
                            getResumeHandledCount(this) !== resumeHandledBefore
                        ) {
                            reconnectErrorSuperseded = true;
                            return true;
                        }
                        return false;
                    };
                    const isReconnectErrorSuperseded = () => {
                        if (isReconnectErrorCounterSuperseded()) {
                            return true;
                        }
                        const currentAttempt = readErrorProp(this, "connectAttempt");
                        if (isReconnectErrorCounterSuperseded()) {
                            return true;
                        }
                        const currentWs = readErrorProp(this, "webSocket");
                        if (isReconnectErrorCounterSuperseded()) {
                            return true;
                        }
                        if (
                            (currentAttempt !== undefined && !isSameApiAttempt(currentAttempt, connectAttempt)) ||
                            (currentWs != null && currentWs !== webSocket)
                        ) {
                            reconnectErrorSuperseded = true;
                            return true;
                        }
                        return false;
                    };
                    runWithErrorHandler(
                        () => {
                            const onReconnectNeeded = this.onReconnectNeeded;
                            if (isReconnectErrorSuperseded()) return undefined;
                            if (typeof onReconnectNeeded === "function") {
                                return onReconnectNeeded.call(this);
                            }
                            return undefined;
                        },
                        (error) => {
                            if (isReconnectErrorSuperseded()) {
                                return;
                            }
                            errorApiQuietly("Error resuming the session:", error);
                            if (isReconnectErrorSuperseded()) {
                                return;
                            }
                            const errClearIdleBefore = getRealApiCounter(idleTimerClearCounts, this);
                            const errStartIdleBefore = getApiCounter(idleTimerStartCounts, this);
                            const errArmIdleBefore = getApiCounter(idleTimerArmCounts, this);
                            runGeminiTeardownMethodIf(
                                this,
                                "clearIdleTimer",
                                () =>
                                    !isReconnectErrorCounterSuperseded() &&
                                    getRealApiCounter(idleTimerClearCounts, this) ===
                                        errClearIdleBefore &&
                                    getApiCounter(idleTimerStartCounts, this) ===
                                        errStartIdleBefore &&
                                    getApiCounter(idleTimerArmCounts, this) === errArmIdleBefore
                            );
                            if (isReconnectErrorSuperseded()) return;
                            try {
                                this.lastActivityAt = null;
                            } catch {
                                // Best effort on frozen/hostile instances.
                            }
                            if (isReconnectErrorSuperseded()) return;
                            const errWebRtcCloseBefore = getRealApiCounter(webRtcCloseCounts, this);
                            runGeminiTeardownMethodIf(
                                this,
                                "_closeWebRtcManager",
                                () =>
                                    !isReconnectErrorCounterSuperseded() &&
                                    getRealApiCounter(webRtcCloseCounts, this) ===
                                        errWebRtcCloseBefore,
                                {
                                    markClosed: isWebRtc,
                                }
                            );
                            if (isReconnectErrorSuperseded()) return;
                            const resumeErrorMessage = `Could not resume the session: ${formatErrorReason(error)}`;
                            if (isReconnectErrorSuperseded()) return;
                            runGeminiTeardownMethodIf(
                                this,
                                "_reportError",
                                () => !isReconnectErrorCounterSuperseded(),
                                resumeErrorMessage
                            );
                        },
                        () => !isReconnectErrorSuperseded()
                    );
                    return;
                }
                runGeminiTeardownMethodIf(
                    this,
                    "_reportError",
                    () => !isCloseSuperseded(),
                    GeminiLiveAPI.describeClose({ code, reason })
                );
            };

            // An error is always followed by a close event, which reports it.
            webSocket.onerror = (event) => {
                const isErrorWebSocketOwned = createWebSocketOwnedChecker();
                if (!isErrorWebSocketOwned()) {
                    return; // Superseded by disconnect() or resume().
                }
                warnApiQuietly("websocket error: ", event);
            };

            webSocket.onopen = async () => {
                const isOpenOwned = createWebSocketOwnedChecker();
                if (!isOpenOwned()) {
                    return; // Superseded by disconnect() or resume().
                }
                opened = true;
                callApiConsoleQuietlyWithObserver("log", isOpenOwned, "websocket open");
                if (!isOpenOwned()) {
                    return; // Superseded by disconnect() or resume().
                }
                try {
                    // onConnectionStarted() runs when the server confirms setup.
                    const sendInitialSetupMessages = this.sendInitialSetupMessages;
                    if (!isOpenOwned()) {
                        return;
                    }
                    if (typeof sendInitialSetupMessages !== "function") {
                        throw new TypeError("sendInitialSetupMessages is not a function");
                    }
                    const setupPromise = sendInitialSetupMessages.call(this, webSocket);
                    const setupResult = await awaitOwnedApiValue(setupPromise, isOpenOwned, {
                        fallbackNativePromise: true,
                    });
                    if (setupResult.superseded) {
                        return;
                    }
                } catch (err) {
                    if (!isOpenOwned()) {
                        return; // Cancelled meanwhile.
                    }
                    callApiConsoleQuietlyWithObserver(
                        "error",
                        isOpenOwned,
                        "Failed during initial setup:",
                        err
                    );
                    if (!isOpenOwned()) {
                        return; // Cancelled meanwhile.
                    }
                    runGeminiErrorTeardownAndReport(
                        this,
                        () => `Setup failed: ${formatErrorReason(err)}`
                    );
                }
            };

            webSocket.onmessage = (event) => {
                const isMessageWebSocketOwned = createWebSocketOwnedChecker();
                invokeApiCallbackIf(
                    this,
                    "onReceiveMessage",
                    isMessageWebSocketOwned,
                    event
                );
            };

            // Override send to track outbound bandwidth
            const originalSend = webSocket.send.bind(webSocket);
            webSocket.send = (data) => {
                const bandwidthStopBefore = getApiCounter(bandwidthStopCounts, this);
                const bandwidthArmBefore = getApiCounter(bandwidthArmCounts, this);
                const isSendWebSocketOwned = createWebSocketOwnedChecker();
                let sendSuperseded = false;
                const isSendBandwidthSuperseded = () => {
                    if (sendSuperseded) return true;
                    if (
                        syncSetupSuperseded ||
                        isCounterSuperseded() ||
                        isConnectAttemptDescriptorSuperseded() ||
                        isOwnWebSocketDescriptorSuperseded() ||
                        getApiCounter(bandwidthStopCounts, this) !== bandwidthStopBefore ||
                        getApiCounter(bandwidthArmCounts, this) !== bandwidthArmBefore
                    ) {
                        sendSuperseded = true;
                        return true;
                    }
                    return false;
                };
                const isSendBandwidthOwned = () => {
                    if (isSendBandwidthSuperseded()) return false;
                    if (!isSendWebSocketOwned() || isSendBandwidthSuperseded()) {
                        sendSuperseded = true;
                        return false;
                    }
                    return true;
                };
                originalSend(data);
                try {
                    if (!isSendBandwidthOwned()) {
                        return;
                    }
                    const calculateByteSize = this.calculateByteSize;
                    if (!isSendBandwidthOwned() || typeof calculateByteSize !== "function") {
                        return;
                    }
                    const byteSize = normalizeApiByteCount(calculateByteSize.call(this, data));
                    if (!isSendBandwidthOwned()) return;
                    const prevBytesOut = normalizeApiByteCount(this.bytesOut);
                    if (!isSendBandwidthOwned()) return;
                    const nextBytesOut = prevBytesOut + byteSize;
                    this.bytesOut = Number.isFinite(nextBytesOut) ? nextBytesOut : Number.MAX_VALUE;
                } catch {
                    // Best-effort bandwidth accounting; the frame was already transmitted.
                }
            };

            if (isSetupSuperseded()) {
                rollbackSetupTimer();
                rollbackWebSocket();
                return;
            }

            // Start periodic bandwidth updates for WebSocket mode
            const transportMode = readErrorProp(this, "transportMode");
            if (isSetupSuperseded()) {
                rollbackSetupTimer();
                rollbackWebSocket();
                return;
            }
            if (transportMode !== "webrtc") {
                try {
                    const updateBandwidthUsage = this.updateBandwidthUsage;
                    if (isSetupSuperseded()) {
                        rollbackSetupTimer();
                        rollbackWebSocket();
                        return;
                    }
                    if (typeof updateBandwidthUsage === "function") {
                        updateBandwidthUsage.call(this);
                    }
                } catch (error) {
                    if (!isSetupSuperseded()) {
                        warnApiQuietly("Could not start bandwidth usage updates:", error);
                    }
                }
                if (isSetupSuperseded()) {
                    rollbackSetupTimer();
                    rollbackWebSocket();
                    return;
                }
            }
        } catch (error) {
            rollbackSetupTimer();
            rollbackWebSocket();
            throw error;
        } finally {
            removeActiveRecord(activeSetupWsRecords, setupRecord);
        }
    }

    /**
     * Updates a bandwidth readout element if the DOM is available.
     * @param {string} id
     * @param {string} text
     */
    _setBandwidthText(id, text) {
        bumpApiCounter(bandwidthTextCounts, this);
        const stopBefore = getApiCounter(bandwidthStopCounts, this);
        const armBefore = getApiCounter(bandwidthArmCounts, this);
        const setupWsBefore = getApiCounter(setupWsAttemptCounts, this);
        const startBefore = getApiCounter(sessionStartCounts, this);
        const teardownBefore = getApiCounter(sessionTeardownCounts, this);
        const gen = ++bandwidthTextUpdateCounter;
        activeBandwidthTextById.set(id, gen);
        const isSuperseded = () =>
            activeBandwidthTextById.get(id) !== gen ||
            getApiCounter(bandwidthStopCounts, this) !== stopBefore ||
            getApiCounter(bandwidthArmCounts, this) !== armBefore ||
            getApiCounter(setupWsAttemptCounts, this) !== setupWsBefore ||
            getApiCounter(sessionStartCounts, this) !== startBefore ||
            getApiCounter(sessionTeardownCounts, this) !== teardownBefore;
        /** @type {object | null} */
        let trackedElement = null;
        try {
            const doc = globalThis.document;
            if (!doc || isSuperseded()) return;
            const getById = doc.getElementById;
            if (typeof getById !== "function" || isSuperseded()) return;
            const element = getById.call(doc, id);
            if (!element || isSuperseded()) return;
            if (typeof element === "object" || typeof element === "function") {
                if ((bandwidthTextGenerationByElement.get(element) || 0) > gen) {
                    return;
                }
                bandwidthTextGenerationByElement.set(element, gen);
                trackedElement = element;
            }
            element.textContent = text;
        } catch (error) {
            if (
                isSuperseded() ||
                (trackedElement !== null &&
                    bandwidthTextGenerationByElement.get(trackedElement) !== gen)
            ) {
                return;
            }
            warnApiQuietly(`Could not update #${formatApiLabel(id)}:`, error);
        } finally {
            if (activeBandwidthTextById.get(id) === gen) {
                activeBandwidthTextById.delete(id);
            }
        }
    }

    /**
     * Starts periodic calculation and DOM reporting of upload/download bandwidth usage.
     */
    updateBandwidthUsage() {
        const isLifecycleSuperseded = createSetupConfigSupersededChecker(this);
        const stopBefore = getApiCounter(bandwidthStopCounts, this);
        const armBefore = getApiCounter(bandwidthArmCounts, this);
        const isEntrySuperseded = () =>
            isLifecycleSuperseded() ||
            getApiCounter(bandwidthStopCounts, this) !== stopBefore ||
            getApiCounter(bandwidthArmCounts, this) !== armBefore;
        const interval = readErrorProp(this, "intervalId");
        if (interval !== null && interval !== undefined) return;
        if (isEntrySuperseded()) return;

        const armSeq = bumpApiCounter(bandwidthArmCounts, this);
        const isSuperseded = () =>
            isLifecycleSuperseded() ||
            getApiCounter(bandwidthStopCounts, this) !== stopBefore ||
            getApiCounter(bandwidthArmCounts, this) !== armSeq;
        let intervalDisarmed = false;
        const isIntervalSuperseded = () => intervalDisarmed || isSuperseded();

        const intervalMs = parseBandwidthIntervalMs(readErrorProp(this, "intervalMs"));
        if (isSuperseded()) return;
        const timeSec = intervalMs / 1000;
        /** @type {{ api: unknown, cancelledIntervals: Set<unknown> }} */
        const armRecord = { api: this, cancelledIntervals: new Set() };
        activeBandwidthArms.push(armRecord);
        /** @type {ReturnType<typeof setInterval>} */
        let intervalId;
        try {
            try {
                intervalId = setInterval(() => {
                    if (isIntervalSuperseded()) return;
                    const rawBytesOut = readErrorProp(this, "bytesOut");
                    if (isIntervalSuperseded()) return;
                    const rawBytesIn = readErrorProp(this, "bytesIn");
                    if (isIntervalSuperseded()) return;
                    const bytesOut =
                        typeof rawBytesOut === "number" && Number.isFinite(rawBytesOut) && rawBytesOut >= 0
                            ? rawBytesOut
                            : 0;
                    const bytesIn =
                        typeof rawBytesIn === "number" && Number.isFinite(rawBytesIn) && rawBytesIn >= 0
                            ? rawBytesIn
                            : 0;

                    // Convert to Kilobytes per second (KB/s)
                    const rawUploadSpeed = (bytesOut / 1024) / timeSec;
                    const uploadSpeed = Number.isFinite(rawUploadSpeed) ? rawUploadSpeed : Number.MAX_VALUE;
                    const rawDownloadSpeed = (bytesIn / 1024) / timeSec;
                    const downloadSpeed = Number.isFinite(rawDownloadSpeed) ? rawDownloadSpeed : Number.MAX_VALUE;
                    const rawTotalSpeed = uploadSpeed + downloadSpeed;
                    const totalSpeed = Number.isFinite(rawTotalSpeed) ? rawTotalSpeed : Number.MAX_VALUE;

                    const stats = {
                        uploadKbps: uploadSpeed,
                        downloadKbps: downloadSpeed,
                        totalKbps: totalSpeed,
                    };

                    const rawHistory = readErrorProp(this, "history");
                    if (isIntervalSuperseded()) return;
                    const historyIsArray = isSafeArray(rawHistory);
                    if (isIntervalSuperseded()) return;
                    let historyUpdated = false;
                    let historyLengthInvalid = false;
                    let pushed = false;
                    if (historyIsArray) {
                        try {
                            const pushHistory = rawHistory.push;
                            if (isIntervalSuperseded()) return;
                            if (typeof pushHistory !== "function") {
                                throw new TypeError("history.push is not a function");
                            }
                            pushHistory.call(rawHistory, stats);
                            pushed = true;
                            if (isIntervalSuperseded()) return;
                            const historyLength = rawHistory.length;
                            if (isIntervalSuperseded()) return;
                            if (
                                typeof historyLength !== "number" ||
                                !Number.isFinite(historyLength) ||
                                historyLength < 0
                            ) {
                                historyLengthInvalid = true;
                                throw new TypeError("history.length is not a finite non-negative number");
                            }
                            if (historyLength > 60) {
                                const shiftHistory = rawHistory.shift;
                                if (isIntervalSuperseded()) return;
                                if (typeof shiftHistory !== "function") {
                                    throw new TypeError("history.shift is not a function");
                                }
                                shiftHistory.call(rawHistory); // Keep last minute of history
                            }
                            historyUpdated = true;
                        } catch {
                            // Frozen array or Proxy with throwing/invalid push/shift/length; replace below.
                        }
                    }
                    if (isIntervalSuperseded()) return;
                    if (!historyUpdated) {
                        const nextHistory =
                            historyIsArray && !historyLengthInvalid
                                ? safeArrayItems(rawHistory, isIntervalSuperseded)
                                : [];
                        if (isIntervalSuperseded()) return;
                        if (!pushed || nextHistory[nextHistory.length - 1] !== stats) {
                            nextHistory.push(stats);
                        }
                        if (nextHistory.length > 60) {
                            nextHistory.splice(0, nextHistory.length - 60);
                        }
                        try {
                            this.history = nextHistory;
                        } catch {
                            // Non-writable or throwing history setter; continue updating DOM and resetting counters.
                        }
                        if (isIntervalSuperseded()) {
                            if (
                                getApiCounter(bandwidthArmCounts, this) === armSeq &&
                                readErrorProp(this, "history") === nextHistory &&
                                getApiCounter(bandwidthArmCounts, this) === armSeq
                            ) {
                                try {
                                    this.history = [];
                                } catch {
                                    // Best effort on frozen/hostile instances.
                                }
                            }
                            return;
                        }
                    }

                    runGeminiTeardownMethodIf(
                        this,
                        "_setBandwidthText",
                        () => !isIntervalSuperseded(),
                        "upload-speed",
                        uploadSpeed.toFixed(2)
                    );
                    if (isIntervalSuperseded()) return;
                    runGeminiTeardownMethodIf(
                        this,
                        "_setBandwidthText",
                        () => !isIntervalSuperseded(),
                        "download-speed",
                        downloadSpeed.toFixed(2)
                    );
                    if (isIntervalSuperseded()) return;

                    // Reset counters for the next interval
                    try {
                        this.bytesIn = 0;
                    } catch {
                        // Non-writable or throwing setter; continue resetting bytesOut.
                    }
                    if (isIntervalSuperseded()) return;
                    try {
                        this.bytesOut = 0;
                    } catch {
                        // Non-writable or throwing setter.
                    }
                }, intervalMs);
            } catch (error) {
                intervalDisarmed = true;
                if (!isSuperseded()) {
                    warnApiQuietly("Could not start bandwidth usage updates:", error);
                }
                return;
            }
            if (isSuperseded()) {
                intervalDisarmed = true;
                if (
                    intervalId !== null &&
                    intervalId !== undefined &&
                    !armRecord.cancelledIntervals.has(intervalId)
                ) {
                    clearIntervalQuietly(intervalId);
                    armRecord.cancelledIntervals.add(intervalId);
                }
                return;
            }
            const clearOwnedIntervalId = () => {
                const armBeforeClear = getApiCounter(bandwidthArmCounts, this);
                if (armBeforeClear === armSeq) {
                    clearOwnedApiField(
                        this,
                        "intervalId",
                        intervalId,
                        () => getApiCounter(bandwidthArmCounts, this) === armSeq
                    );
                } else if (
                    readErrorProp(this, "intervalId") === intervalId &&
                    getApiCounter(bandwidthArmCounts, this) === armBeforeClear
                ) {
                    try {
                        this.intervalId = null;
                    } catch {
                        // Best effort; never mask results or errors.
                    }
                }
            };
            try {
                this.intervalId = intervalId;
            } catch (error) {
                intervalDisarmed = true;
                clearOwnedIntervalId();
                if (
                    intervalId !== null &&
                    intervalId !== undefined &&
                    !armRecord.cancelledIntervals.has(intervalId)
                ) {
                    clearIntervalQuietly(intervalId);
                    armRecord.cancelledIntervals.add(intervalId);
                }
                throw error;
            }
            if (isSuperseded()) {
                intervalDisarmed = true;
                clearOwnedIntervalId();
                if (
                    intervalId !== null &&
                    intervalId !== undefined &&
                    !armRecord.cancelledIntervals.has(intervalId)
                ) {
                    clearIntervalQuietly(intervalId);
                    armRecord.cancelledIntervals.add(intervalId);
                }
            }
        } finally {
            removeActiveRecord(activeBandwidthArms, armRecord);
        }
    }

    /**
     * Stops the periodic bandwidth reporting interval and resets the speed
     * readouts and counters, so an ended connection doesn't leave its last
     * figures on screen or in the next connection's first reading.
     */
    stopUpdateBandwidthUsage() {
        const stopGen = bumpApiCounter(bandwidthStopCounts, this);
        const armBefore = getApiCounter(bandwidthArmCounts, this);
        const setupWsBefore = getApiCounter(setupWsAttemptCounts, this);
        const startBefore = getApiCounter(sessionStartCounts, this);
        const teardownBefore = getApiCounter(sessionTeardownCounts, this);
        const isSuperseded = () =>
            getApiCounter(bandwidthStopCounts, this) !== stopGen ||
            getApiCounter(bandwidthArmCounts, this) !== armBefore ||
            getApiCounter(setupWsAttemptCounts, this) !== setupWsBefore ||
            getApiCounter(sessionStartCounts, this) !== startBefore ||
            getApiCounter(sessionTeardownCounts, this) !== teardownBefore;
        /** @type {unknown} */
        let interval = null;
        const readInterval = readErrorProp(this, "intervalId");
        if (!isSuperseded()) {
            interval = readInterval;
        }
        if (!isSuperseded()) {
            try {
                this.intervalId = null;
            } catch {
                // Best effort; still clear any captured interval and reset DOM below.
            }
        }
        if (interval !== null && interval !== undefined) {
            markCancelledApiInterval(this, interval);
            clearIntervalQuietly(interval);
        }
        if (isSuperseded()) return;
        for (const [key, value] of /** @type {const} */ ([
            ["bytesIn", 0],
            ["bytesOut", 0],
            ["history", []],
        ])) {
            if (isSuperseded()) return;
            try {
                /** @type {any} */ (this)[key] = value;
            } catch {
                // Best effort on frozen/hostile instances.
            }
        }
        for (const id of ["upload-speed", "download-speed"]) {
            if (isSuperseded()) return;
            runGeminiTeardownMethodIf(this, "_setBandwidthText", () => !isSuperseded(), id, "0.00");
        }
    }

    /**
     * Constructs and sends the initial WebSocket session setup message.
     * @param {WebSocket | null} [webSocket]
     */
    async sendInitialSetupMessages(webSocket = undefined) {
        const teardownBefore = getApiCounter(sessionTeardownCounts, this);
        const disconnectBefore = getApiCounter(disconnectCounts, this);
        const setupWsBefore = getApiCounter(setupWsAttemptCounts, this);
        const wsCloseBefore = getApiCounter(wsCloseCounts, this);
        const startBefore = getApiCounter(sessionStartCounts, this);
        const prepareBefore = getApiCounter(prepareAttemptCounts, this);
        const cancelBefore = getApiCounter(cancelPrepareCounts, this);
        const abandonBefore = getApiCounter(abandonSessionCounts, this);
        const isEntryConnectAttemptChanged = createEntryOwnConnectAttemptChangeChecker(this);
        let setupSuperseded = false;
        const isSetupSuperseded = () => {
            if (setupSuperseded) return true;
            if (
                getApiCounter(sessionTeardownCounts, this) !== teardownBefore ||
                getApiCounter(disconnectCounts, this) !== disconnectBefore ||
                getApiCounter(setupWsAttemptCounts, this) !== setupWsBefore ||
                getApiCounter(wsCloseCounts, this) !== wsCloseBefore ||
                getApiCounter(sessionStartCounts, this) !== startBefore ||
                getApiCounter(prepareAttemptCounts, this) !== prepareBefore ||
                getApiCounter(cancelPrepareCounts, this) !== cancelBefore ||
                getApiCounter(abandonSessionCounts, this) !== abandonBefore ||
                isEntryConnectAttemptChanged()
            ) {
                setupSuperseded = true;
                return true;
            }
            return false;
        };
        let webSocketSuperseded = false;
        const isWebSocketSuperseded = () => {
            if (webSocketSuperseded) return true;
            if (isSetupSuperseded()) {
                webSocketSuperseded = true;
                return true;
            }
            try {
                const desc = Object.getOwnPropertyDescriptor(this, "webSocket");
                if (desc && "value" in desc) {
                    if (desc.value !== webSocket || isSetupSuperseded()) {
                        webSocketSuperseded = true;
                        return true;
                    }
                    return false;
                }
                if (desc && typeof desc.get !== "function") {
                    webSocketSuperseded = true;
                    return true;
                }
                if (this.webSocket !== webSocket) {
                    webSocketSuperseded = true;
                    return true;
                }
            } catch {
                webSocketSuperseded = true;
                return true;
            }
            if (isSetupSuperseded()) {
                webSocketSuperseded = true;
                return true;
            }
            return false;
        };
        if (webSocket === undefined) {
            webSocket = this.webSocket;
            if (isSetupSuperseded()) return;
        }
        let isOwned = () => !isWebSocketSuperseded();
        if (!isOwned()) return;
        callApiConsoleQuietlyWithObserver("log", isOwned, "start setting up");
        if (!isOwned()) return;

        let endPoint = normalizeEnvironment(this.endPoint);
        if (!isOwned()) return;
        if (!endPoint) {
            endPoint = normalizeEnvironment(this.environment);
            if (!isOwned()) return;
        }
        const isCommonBag = COMMON_BAG_ENVIRONMENTS.has(endPoint);
        let resolvedModel = normalizeTrimmedString(this.model);
        if (!isOwned()) return;
        if (
            !isCommonBag &&
            (resolvedModel === "live_avatar_rev23_rc4" ||
                resolvedModel === "live_avatar_v2_rev25_rc2" ||
                resolvedModel === "gemini_api_beyond_live_rev23_rc3" ||
                resolvedModel === "gemini_live_rev25")
        ) {
            // On prod mREP, gemini-3.8-live is served by the GRoot "bidi" pool,
            // which supports WebRTC; gemini-3.1 models go to "genai-rapid".
            resolvedModel =
                endPoint === "aiplatform.us.rep.googleapis.com"
                    ? "gemini-3.8-live"
                    : "gemini-3.1-flash-live-preview-04-2026";
        }
        this.resolvedModel = resolvedModel;
        if (!isOwned()) return;
        const projectId = normalizeTrimmedString(this.projectId);
        if (!isOwned()) return;
        const location = normalizeLocation(this.location);
        if (!isOwned()) return;
        const modelUri = isCommonBag
            ? `models/${resolvedModel}`
            : `projects/${projectId}/locations/${location}/publishers/google/models/${resolvedModel}`;

        /**
         * @param {"_responseModalities" | "_buildGenerationConfig" | "_buildAvatarConfig" | "_buildToolsConfig" | "_buildSystemInstructionConfig" | "_buildSessionResumptionConfig" | "_buildRealtimeInputConfig" | "_buildProactivityConfig"} methodName
         * @param {...unknown} args
         * @returns {any}
         */
        const runSetupBuilder = (methodName, ...args) => {
            const builder = /** @type {unknown} */ (this[methodName]);
            if (!isOwned()) return undefined;
            if (typeof builder !== "function") {
                throw new TypeError(`${methodName} is not a function`);
            }
            return builder.call(this, ...args);
        };

        const responseModalities = runSetupBuilder("_responseModalities");
        if (!isOwned()) return;
        const enableS2ST = Boolean(this.enableS2ST);
        if (!isOwned()) return;
        const generationConfig = runSetupBuilder(
            "_buildGenerationConfig",
            responseModalities,
            enableS2ST
        );
        if (!isOwned()) return;
        const sessionSetupMessage = {
            setup: {
                model: modelUri,
                generation_config: generationConfig,
            },
        };
        const avatarConfig = runSetupBuilder("_buildAvatarConfig", responseModalities);
        if (!isOwned()) return;
        if (avatarConfig && Object.keys(avatarConfig).length > 0) {
            sessionSetupMessage.setup.avatar_config = avatarConfig;
        }

        if (this.enableInputTranscript) {
            sessionSetupMessage.setup.input_audio_transcription = {};
        }
        if (!isOwned()) return;
        if (this.enableOutputTranscript) {
            sessionSetupMessage.setup.output_audio_transcription = {};
        }
        if (!isOwned()) return;

        const transportMode = this.transportMode;
        if (!isOwned()) return;
        if (transportMode === "webrtc") {
            /** @type {PropertyDescriptor | null} */
            let webRtcManagerDescBefore = null;
            try {
                webRtcManagerDescBefore =
                    Object.getOwnPropertyDescriptor(this, "webRtcManager") || null;
            } catch {
                webRtcManagerDescBefore = null;
            }
            const webRtcManager = this.webRtcManager;
            if (!isOwned()) return;
            if (webRtcManager) {
                let webRtcManagerSuperseded = false;
                const isWebRtcManagerStillOwned = () => {
                    if (webRtcManagerSuperseded) return false;
                    if (isWebSocketSuperseded()) {
                        webRtcManagerSuperseded = true;
                        return false;
                    }
                    try {
                        const desc = Object.getOwnPropertyDescriptor(this, "webRtcManager");
                        if (desc && "value" in desc) {
                            if (desc.value === webRtcManager && !isWebSocketSuperseded()) {
                                return true;
                            }
                            webRtcManagerSuperseded = true;
                            return false;
                        }
                        if (webRtcManagerDescBefore && "value" in webRtcManagerDescBefore) {
                            webRtcManagerSuperseded = true;
                            return false;
                        }
                        if (
                            desc &&
                            webRtcManagerDescBefore &&
                            typeof desc.get === "function" &&
                            desc.get === webRtcManagerDescBefore.get
                        ) {
                            if (!isWebSocketSuperseded()) {
                                return true;
                            }
                            webRtcManagerSuperseded = true;
                            return false;
                        }
                    } catch {
                        webRtcManagerSuperseded = true;
                        return false;
                    }
                    if (
                        readErrorProp(this, "webRtcManager") === webRtcManager &&
                        !isWebSocketSuperseded()
                    ) {
                        return true;
                    }
                    webRtcManagerSuperseded = true;
                    return false;
                };
                isOwned = isWebRtcManagerStillOwned;
                if (!isOwned()) return;
                let wantsVideoSuperseded = false;
                const isWantsVideoSuperseded = () => {
                    if (wantsVideoSuperseded) return true;
                    if (!isOwned()) {
                        wantsVideoSuperseded = true;
                        return true;
                    }
                    return false;
                };
                const wantsVideo =
                    isSafeArray(responseModalities) &&
                    safeArrayItems(responseModalities, isWantsVideoSuperseded).includes("VIDEO");
                if (isWantsVideoSuperseded()) return;
                callApiConsoleQuietlyWithObserver(
                    "log",
                    isOwned,
                    `[WebRTC] Generating SDP offer (wantsVideo=${wantsVideo})...`
                );
                if (!isOwned()) return;
                let offerSdp;
                try {
                    const initiateSession = webRtcManager.initiateSession;
                    if (!isOwned()) return;
                    if (typeof initiateSession !== "function") {
                        throw new TypeError("initiateSession is not a function");
                    }
                    const offerPromise = initiateSession.call(webRtcManager, {
                        wantsVideo,
                    });
                    const offerResult = await awaitOwnedApiValue(offerPromise, isOwned, {
                        fallbackNativePromise: true,
                    });
                    if (offerResult.superseded) return;
                    offerSdp = offerResult.value;
                } catch (error) {
                    if (!isOwned()) return;
                    throw error;
                }
                // ICE gathering takes up to 3 s; the user may have disconnected.
                if (!isOwned()) return;
                sessionSetupMessage.setup.rtc_setup = {
                    offer_sdp: offerSdp,
                };
            }
        }

        const toolsConfig = runSetupBuilder("_buildToolsConfig");
        if (!isOwned()) return;
        if (toolsConfig) {
            sessionSetupMessage.setup.tools = toolsConfig;
        }

        const sysInstruction = runSetupBuilder("_buildSystemInstructionConfig");
        if (!isOwned()) return;
        if (sysInstruction) {
            sessionSetupMessage.setup.system_instruction = sysInstruction;
        }

        const sessionResumption = runSetupBuilder("_buildSessionResumptionConfig");
        if (!isOwned()) return;
        if (sessionResumption) {
            sessionSetupMessage.setup.session_resumption = sessionResumption;
        }

        const realtimeInputConfig = runSetupBuilder("_buildRealtimeInputConfig");
        if (!isOwned()) return;
        if (realtimeInputConfig) {
            sessionSetupMessage.setup.realtime_input_config = realtimeInputConfig;
        }

        const proactivityConfig = runSetupBuilder("_buildProactivityConfig");
        if (!isOwned()) return;
        if (proactivityConfig) {
            sessionSetupMessage.setup.proactivity = proactivityConfig;
        }

        if (enableS2ST) {
            sessionSetupMessage.setup.enable_speech_to_speech_translation = true;
        }

        // Abbreviate base64 payloads (voice sample, avatar image) in the log.
        /** @type {unknown} */
        let logError = null;
        let logFailed = false;
        try {
            const serialized = JSON.stringify(sessionSetupMessage, (key, value) =>
                typeof value === "string" && value.length > 500
                    ? `<${value.length} chars>`
                    : value
            );
            if (!isOwned()) return;
            const consoleObj = globalThis.console;
            if (
                consoleObj &&
                (typeof consoleObj === "object" || typeof consoleObj === "function")
            ) {
                const logFn = consoleObj.log;
                if (!isOwned()) return;
                if (typeof logFn === "function") {
                    suppressApiNativePromiseRejection(
                        logFn.call(consoleObj, "setup message: ", serialized),
                        isOwned
                    );
                }
            }
        } catch (error) {
            logError = error;
            logFailed = true;
        }
        if (!isOwned()) return;
        if (logFailed) {
            callApiConsoleQuietlyWithObserver("warn", isOwned, "Could not log setup message:", logError);
            if (!isOwned()) return;
        }
        const sendMessage = this.sendMessage;
        if (!isOwned()) return;
        if (typeof sendMessage !== "function") {
            throw new TypeError("sendMessage is not a function");
        }
        if (!sendMessage.call(this, sessionSetupMessage)) {
            if (!isOwned()) return;
            throw new Error("Could not send the initial setup message.");
        }
    }

    /**
     * Copies `this.responseModalities` into a plain array when it is an array,
     * or returns `[]` otherwise.
     * @returns {string[]}
     */
    _responseModalities() {
        const isSuperseded = createSetupConfigSupersededChecker(this);
        const modalities = this.responseModalities;
        if (isSuperseded()) {
            return [];
        }
        const items = isSafeArray(modalities) ? safeArrayItems(modalities, isSuperseded) : [];
        return isSuperseded() ? [] : items;
    }

    /**
     * @param {string[]} [responseModalities]
     * @param {boolean} [enableS2ST]
     */
    _buildGenerationConfig(responseModalities, enableS2ST) {
        const isSuperseded = createSetupConfigSupersededChecker(this);
        const emptyGenerationConfig = () => ({
            response_modalities: [],
            speech_config: {
                voice_config: { prebuilt_voice_config: { voice_name: "" } },
                language_code: "",
            },
        });
        let modalities;
        if (responseModalities === undefined) {
            const readModalities = this._responseModalities;
            if (isSuperseded()) {
                return emptyGenerationConfig();
            }
            if (typeof readModalities !== "function") {
                throw new TypeError("_responseModalities is not a function");
            }
            const resolved = readModalities.call(this);
            if (isSuperseded()) {
                return emptyGenerationConfig();
            }
            modalities = isSafeArray(resolved) ? safeArrayItems(resolved, isSuperseded) : [];
        } else {
            modalities = isSafeArray(responseModalities) ? safeArrayItems(responseModalities, isSuperseded) : [];
        }
        if (isSuperseded()) {
            return emptyGenerationConfig();
        }
        const s2stEnabled = enableS2ST === undefined ? Boolean(this.enableS2ST) : Boolean(enableS2ST);
        if (isSuperseded()) {
            return emptyGenerationConfig();
        }
        const customVoiceSample = normalizeTrimmedString(this.customVoiceSample);
        if (isSuperseded()) {
            return emptyGenerationConfig();
        }
        let voiceConfig;
        if (customVoiceSample) {
            voiceConfig = {
                replicated_voice_config: {
                    voice_sample_audio: customVoiceSample,
                    mime_type: "audio/pcm;rate=24000",
                },
            };
        } else {
            const voiceName = normalizeTrimmedString(this.voiceName);
            if (isSuperseded()) {
                return emptyGenerationConfig();
            }
            voiceConfig = {
                prebuilt_voice_config: {
                    voice_name: voiceName,
                },
            };
        }

        const languageCode = s2stEnabled
            ? normalizeTrimmedString(this.s2stTargetLanguage)
            : normalizeTrimmedString(this.voiceLocale);
        if (isSuperseded()) {
            return emptyGenerationConfig();
        }

        return {
            response_modalities: modalities,
            speech_config: {
                voice_config: voiceConfig,
                language_code: languageCode,
            },
        };
    }

    /**
     * @param {string[]} [responseModalities]
     */
    _buildAvatarConfig(responseModalities) {
        const isSuperseded = createSetupConfigSupersededChecker(this);
        let modalities;
        if (responseModalities === undefined) {
            const readModalities = this._responseModalities;
            if (isSuperseded()) {
                return null;
            }
            if (typeof readModalities !== "function") {
                throw new TypeError("_responseModalities is not a function");
            }
            const resolved = readModalities.call(this);
            if (isSuperseded()) {
                return null;
            }
            modalities = isSafeArray(resolved) ? safeArrayItems(resolved, isSuperseded) : [];
        } else {
            modalities = isSafeArray(responseModalities) ? safeArrayItems(responseModalities, isSuperseded) : [];
        }
        if (isSuperseded() || !modalities.includes("VIDEO")) {
            return null;
        }
        const config = {};
        const customizedAvatarData = normalizeTrimmedString(this.customizedAvatarData);
        if (isSuperseded()) {
            return null;
        }
        if (customizedAvatarData) {
            const imageMimeType = normalizeAvatarMimeType(this.customizedAvatarMimeType);
            if (isSuperseded()) {
                return null;
            }
            config.customized_avatar = {
                image_mime_type: imageMimeType,
                image_data: customizedAvatarData,
            };
        } else {
            config.avatar_name = "Piper";
        }
        const audioBitrate = parseBitrateBps(this.audioBitrate);
        if (isSuperseded()) {
            return null;
        }
        if (audioBitrate > 0) {
            config.audio_bitrate_bps = audioBitrate;
        }
        const videoBitrate = parseBitrateBps(this.videoBitrate);
        if (isSuperseded()) {
            return null;
        }
        if (videoBitrate > 0) {
            config.video_bitrate_bps = videoBitrate;
        }
        return config;
    }

    /**
     * Normalizes `this.functionCallDefinition` into a list of valid
     * declarations (non-array objects with a non-empty string `name`),
     * returning `[]` when unset, empty, or none are valid.
     * @returns {Object[]}
     */
    _functionDeclarations() {
        const isSuperseded = createSetupConfigSupersededChecker(this);
        const definition = this.functionCallDefinition;
        if (isSuperseded() || !definition) {
            return [];
        }
        const entries = isSafeArray(definition)
            ? safeArrayItems(definition, isSuperseded)
            : [definition];
        if (isSuperseded()) {
            return [];
        }
        /** @type {Object[]} */
        const out = [];
        for (let i = 0; i < entries.length; i += 1) {
            const entry = entries[i];
            if (!isNonArrayObject(entry)) {
                continue;
            }
            const name = readErrorProp(entry, "name");
            if (isSuperseded()) {
                return [];
            }
            if (typeof name === "string" && name.trim().length > 0) {
                out.push(entry);
            }
        }
        return out;
    }

    _buildToolsConfig() {
        const isSuperseded = createSetupConfigSupersededChecker(this);
        /** @type {Object[] | null} */
        let fcDef = null;

        if (this.googleSearchEnabled) {
            if (isSuperseded()) return null;
            fcDef = [{ googleSearch: {} }];
        } else if (isSuperseded()) {
            return null;
        }

        const readDeclarations = this._functionDeclarations;
        if (isSuperseded()) return null;
        if (typeof readDeclarations !== "function") {
            throw new TypeError("_functionDeclarations is not a function");
        }
        const rawDeclarations = readDeclarations.call(this);
        if (isSuperseded()) return null;
        const rawItems = isSafeArray(rawDeclarations) ? safeArrayItems(rawDeclarations, isSuperseded) : [];
        if (isSuperseded()) return null;
        const declarations = rawItems.filter(isNonArrayObject);
        if (declarations.length) {
            // `behavior` belongs to each FunctionDeclaration, not the Tool.
            // BLOCKING is the default, so it is only sent for NON_BLOCKING.
            let functionDeclarations = declarations;
            if (this.toolBehavior === "NON_BLOCKING") {
                if (isSuperseded()) return null;
                functionDeclarations = [];
                for (const d of declarations) {
                    try {
                        functionDeclarations.push({ ...d, behavior: "NON_BLOCKING" });
                    } catch {
                        // Skip declarations with throwing enumerable property getters.
                    }
                    if (isSuperseded()) return null;
                }
            } else if (isSuperseded()) {
                return null;
            }
            if (functionDeclarations.length) {
                if (!fcDef) {
                    fcDef = [];
                }
                fcDef.push({ function_declarations: functionDeclarations });
            }
        }
        return fcDef;
    }

    _buildSystemInstructionConfig() {
        const isSuperseded = createSetupConfigSupersededChecker(this);
        const instructions = this.systemInstructions;
        if (isSuperseded() || typeof instructions !== "string" || !instructions.trim()) {
            return null;
        }
        return {
            parts: [{ text: instructions }],
        };
    }

    _buildSessionResumptionConfig() {
        const isSuperseded = createSetupConfigSupersededChecker(this);
        const enabled = Boolean(this.enableSessionResumption);
        if (isSuperseded() || !enabled) {
            return null;
        }
        const config = {};
        // A handle pasted into Advanced Settings can carry a trailing newline
        // or space; send only the handle itself.
        const rawHandle = this.resumptionHandle;
        if (isSuperseded()) {
            return null;
        }
        const handle = typeof rawHandle === "string" ? rawHandle.trim() : "";
        if (handle) {
            config.handle = handle;
        }
        return config;
    }

    _buildRealtimeInputConfig() {
        const isSuperseded = createSetupConfigSupersededChecker(this);
        const startSensitivity = normalizeVadSensitivity(this.startSensitivity);
        if (isSuperseded()) {
            return null;
        }
        const endSensitivity = normalizeVadSensitivity(this.endSensitivity);
        if (isSuperseded()) {
            return null;
        }
        const disableDetection = Boolean(this.disableDetection);
        if (isSuperseded()) {
            return null;
        }
        const hasDetectionConfig =
            disableDetection ||
            Boolean(startSensitivity) ||
            Boolean(endSensitivity);

        const hasInterruptionConfig = Boolean(this.disableInterruption);
        if (isSuperseded()) {
            return null;
        }

        if (!hasDetectionConfig && !hasInterruptionConfig) {
            return null;
        }

        const config = {};

        if (hasDetectionConfig) {
            // Only what the user chose; the rest keeps the server's defaults.
            config.automatic_activity_detection = {};
            if (startSensitivity) {
                config.automatic_activity_detection.start_of_speech_sensitivity =
                    startSensitivity === "low" ? "START_SENSITIVITY_LOW" : "START_SENSITIVITY_HIGH";
            }
            if (endSensitivity) {
                config.automatic_activity_detection.end_of_speech_sensitivity =
                    endSensitivity === "low" ? "END_SENSITIVITY_LOW" : "END_SENSITIVITY_HIGH";
            }
            if (disableDetection) {
                config.automatic_activity_detection.disabled = true;
            }
        }

        if (hasInterruptionConfig) {
            config.activity_handling = "NO_INTERRUPTION";
        }

        return config;
    }

    _buildProactivityConfig() {
        const isSuperseded = createSetupConfigSupersededChecker(this);
        const enabled = Boolean(this.enableProactiveVideo);
        if (isSuperseded() || !enabled) {
            return null;
        }
        return {
            proactive_video: true,
        };
    }

    /**
     * Sends a text interaction message from the user.
     * @param {string} text - User message text.
     * @returns {boolean} Whether it was sent; see sendVoiceActivityMessage().
     */
    sendTextMessage(text) {
        const isSuperseded = createSetupConfigSupersededChecker(this);
        if (!this.isSetupComplete || isSuperseded()) return false;
        if (!normalizeTrimmedString(text)) return false;
        const textMessage = {
            client_content: {
                turns: [
                    {
                        role: "user",
                        parts: [{ text: text }],
                    },
                ],
                turn_complete: true,
            },
        };
        const send = this.sendMessage;
        if (typeof send !== "function" || isSuperseded()) return false;
        const idleClearBefore = getApiCounter(idleTimerClearCounts, this);
        const idleStartBefore = getApiCounter(idleTimerStartCounts, this);
        const activityNoteBefore = getApiCounter(activityNoteCounts, this);
        if (!send.call(this, textMessage)) return false;
        const canNoteActivity = () =>
            !isSuperseded() &&
            getApiCounter(idleTimerClearCounts, this) === idleClearBefore &&
            getApiCounter(idleTimerStartCounts, this) === idleStartBefore &&
            getApiCounter(activityNoteCounts, this) === activityNoteBefore;
        if (canNoteActivity()) {
            /** @type {unknown} */
            let noteActivityQuietly;
            try {
                noteActivityQuietly = this._noteActivityQuietly;
            } catch {
                noteActivityQuietly = null;
            }
            if (typeof noteActivityQuietly === "function" && canNoteActivity()) {
                try {
                    noteActivityQuietly.call(this);
                } catch {
                    // Best-effort idle-timer activity tracking.
                }
            }
        }
        return true;
    }

    /**
     * Sends a VAD activity signal (speech start or end).
     * @param {boolean} start - True for activity start, false for activity end.
     * @returns {boolean} Whether it was sent. Like realtime input, it isn't
     *     until the server confirms setup: before that (WebRTC still
     *     connecting, or a session resuming on a new connection) there may be
     *     no connection to send it on, and the server may not accept input.
     */
    sendVoiceActivityMessage(start) {
        const isSuperseded = createSetupConfigSupersededChecker(this);
        if (!this.isSetupComplete || isSuperseded()) return false;
        const activityMessage = {
            realtime_input: start ? { activity_start: {} } : { activity_end: {} },
        };
        const send = this.sendMessage;
        if (typeof send !== "function" || isSuperseded()) return false;
        const idleClearBefore = getApiCounter(idleTimerClearCounts, this);
        const idleStartBefore = getApiCounter(idleTimerStartCounts, this);
        const activityNoteBefore = getApiCounter(activityNoteCounts, this);
        if (!send.call(this, activityMessage)) return false;
        const canNoteActivity = () =>
            !isSuperseded() &&
            getApiCounter(idleTimerClearCounts, this) === idleClearBefore &&
            getApiCounter(idleTimerStartCounts, this) === idleStartBefore &&
            getApiCounter(activityNoteCounts, this) === activityNoteBefore;
        if (canNoteActivity()) {
            /** @type {unknown} */
            let noteActivityQuietly;
            try {
                noteActivityQuietly = this._noteActivityQuietly;
            } catch {
                noteActivityQuietly = null;
            }
            if (typeof noteActivityQuietly === "function" && canNoteActivity()) {
                try {
                    noteActivityQuietly.call(this);
                } catch {
                    // Best-effort idle-timer activity tracking.
                }
            }
        }
        return true;
    }

    /**
     * Tells the server the microphone stopped (mic off, unplugged, another
     * device picked). With automatic activity detection the server otherwise
     * waits for more audio to decide the user finished speaking, and the last
     * words get no answer. Audio sent later starts a new stream.
     * @returns {boolean} Whether it was sent; see sendVoiceActivityMessage().
     */
    sendAudioStreamEnd() {
        const isSuperseded = createSetupConfigSupersededChecker(this);
        if (!this.isSetupComplete || isSuperseded()) return false;
        const send = this.sendMessage;
        if (typeof send !== "function" || isSuperseded()) return false;
        return Boolean(send.call(this, { realtime_input: { audio_stream_end: true } }));
    }

    /**
     * Helper to send real-time input media chunks (audio or images).
     * @param {string} data - Base64 encoded media payload.
     * @param {string} mimeType - Media MIME type.
     * @param {boolean} [isVideo=false] - Whether the input should be formatted as a video frame or media chunk.
     * @returns {boolean} Whether it was sent; see sendVoiceActivityMessage().
     */
    sendRealtimeInputMessage(data, mimeType, isVideo = false) {
        const isSuperseded = createSetupConfigSupersededChecker(this);
        if (!this.isSetupComplete || isSuperseded()) {
            // The server rejects input before setup completes, e.g. while
            // reconnecting for session resumption. Drop it.
            return false;
        }
        const normalizedData = normalizeTrimmedString(data);
        const normalizedMimeType = normalizeTrimmedString(mimeType);
        if (!normalizedData || !normalizedMimeType || !normalizedMimeType.split(";", 1)[0].trim()) {
            return false;
        }
        const message = {
            realtime_input: isVideo
                ? { video: { mime_type: normalizedMimeType, data: normalizedData } }
                : { media_chunks: [{ mime_type: normalizedMimeType, data: normalizedData }] },
        };
        const send = this.sendMessage;
        if (typeof send !== "function" || isSuperseded()) return false;
        return Boolean(send.call(this, message));
    }

    /**
     * Sends a stream of PCM audio data.
     * @param {string} base64PCM - Base64 encoded 16kHz PCM audio chunk.
     * @returns {boolean} Whether it was sent; see sendRealtimeInputMessage().
     */
    sendAudioMessage(base64PCM) {
        const isSuperseded = createSetupConfigSupersededChecker(this);
        const sendRealtimeInput = this.sendRealtimeInputMessage;
        if (typeof sendRealtimeInput !== "function" || isSuperseded()) return false;
        return Boolean(sendRealtimeInput.call(this, base64PCM, "audio/pcm;rate=16000"));
    }

    /**
     * Sends an image frame or picture message.
     * @param {string} base64Image - Base64 encoded image data.
     * @param {string} [mimeType="image/jpeg"] - Image MIME type.
     * @returns {boolean} Whether it was sent; see sendRealtimeInputMessage().
     */
    sendImageMessage(base64Image, mimeType = "image/jpeg") {
        const isSuperseded = createSetupConfigSupersededChecker(this);
        const sendRealtimeInput = this.sendRealtimeInputMessage;
        if (typeof sendRealtimeInput !== "function" || isSuperseded()) return false;
        return Boolean(sendRealtimeInput.call(this, base64Image, mimeType, true));
    }

    /**
     * Executes an HTTP POST request and parses the JSON response.
     * @param {string} url - Target HTTP URL.
     * @param {Object} data - JSON payload to post.
     * @param {{signal?: AbortSignal, timeoutMs?: number} | null} [options] - `signal`
     *     aborts the request; `timeoutMs` (if a finite number > 0, capped at
     *     MAX_TIMEOUT_MS) fails it with an Error whose `timeout` is true when
     *     the reply hasn't fully arrived by then.
     * @returns {Promise<Object>} Parsed JSON response; rejects on an HTTP error
     *     or a reply that isn't a JSON object.
     */
    sendPostRequest(url, data, options = {}) {
        /** @type {{ callerAborted: boolean, hasAbortReason: boolean, abortReason: unknown, preFetchAborted: boolean, inFlightAborted: boolean, settledWithError: boolean }} */
        const state = {
            callerAborted: false,
            hasAbortReason: false,
            abortReason: undefined,
            preFetchAborted: false,
            inFlightAborted: false,
            settledWithError: false,
        };
        const optionStates =
            options && (typeof options === "object" || typeof options === "function")
                ? sendPostRequestStatesByOptions.get(/** @type {object} */ (options)) || null
                : null;
        if (optionStates) {
            optionStates.push(state);
        }
        const topPostSendCall = activePostSendCalls.length
            ? activePostSendCalls[activePostSendCalls.length - 1]
            : null;
        let attachedToPostSendCall = false;
        /** @param {unknown} sig */
        const attachToPostSendCall = (sig) => {
            if (
                !attachedToPostSendCall &&
                topPostSendCall &&
                topPostSendCall.api === this &&
                Object.is(topPostSendCall.signal, sig)
            ) {
                attachedToPostSendCall = true;
                topPostSendCall.states.push(state);
            }
        };
        activePostSendCalls.push(null);
        /** @type {Promise<Object>} */
        let promise;
        try {
            promise = (async () => {
                const signal = readErrorProp(options, "signal");
                attachToPostSendCall(signal);
                const timeoutMs = readErrorProp(options, "timeoutMs") ?? 0;
                const hasTimeout = typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0;
                if (!hasTimeout && (signal === undefined || signal === null)) {
                    const fetchJson = this.fetchJson;
                    if (typeof fetchJson !== "function") {
                        throw new TypeError("fetchJson is not a function");
                    }
                    const fetchPromise = fetchJson.call(this, url, data, undefined);
                    const ownedResult = await awaitOwnedApiValue(fetchPromise, () => true, {
                        fallbackNativePromise: true,
                    });
                    if (ownedResult.superseded) {
                        throw signalAbortError(signal);
                    }
                    return /** @type {Object} */ (ownedResult.value);
                }
                const effectiveTimeoutMs = hasTimeout ? Math.min(timeoutMs, MAX_TIMEOUT_MS) : 0;
                const callStartSeq = recordSignalRequestStart(signal);
                // AbortSignal.any() and AbortSignal.timeout() would do this, but
                // any() needs Safari 17.4 and Firefox 124. Bridging through a local
                // AbortController also shields fetch() from non-AbortSignal or hostile
                // caller signals even when no timeout is configured.
                /** @type {AbortController | null} */
                let controller = null;
                /** @type {AbortSignal | null} */
                let localSignal = null;
                let settled = false;
                let timedOut = false;
                let callerAborted = false;
                let abortCountForCall = 0;
                let fetchJsonStarted = false;
                let hasAbortError = false;
                /** @type {unknown} */
                let abortError = undefined;
                /** @type {ReturnType<typeof setTimeout> | null} */
                let timer = null;
                let timerDisarmed = false;
                const clearTimer = () => {
                    const activeTimer = timer;
                    timer = null;
                    if (activeTimer !== null && activeTimer !== undefined) {
                        try {
                            clearTimeout(activeTimer);
                        } catch {
                            // Best effort; continue abort forwarding and listener cleanup.
                        }
                    }
                };
                const makeTimeoutError = () =>
                    Object.assign(new Error(`the server didn't answer within ${effectiveTimeoutMs / 1000} s`), {
                        timeout: true,
                    });
                const forwardAbort = () => {
                    if (settled || callerAborted) return;
                    callerAborted = true;
                    state.callerAborted = true;
                    abortCountForCall = recordSignalAbortStart(signal);
                    clearTimer();
                    try {
                        const reason = readErrorProp(signal, "reason");
                        if (controller) {
                            controller.abort(reason);
                        }
                        const forwarded = controller ? readErrorProp(controller.signal, "reason") : undefined;
                        const effectiveReason = forwarded !== undefined ? forwarded : reason;
                        if (effectiveReason !== undefined) {
                            state.hasAbortReason = true;
                            state.abortReason = effectiveReason;
                        }
                    } catch (err) {
                        if (!hasAbortError) {
                            hasAbortError = true;
                            abortError = err;
                        }
                    }
                };
                let removeAbortListener = () => {};
                try {
                    const localController = new AbortController();
                    controller = localController;
                    const abortedAtEntry = isSignalAborted(signal);
                    if (abortedAtEntry) {
                        forwardAbort();
                    } else {
                        removeAbortListener = listenForAbort(signal, forwardAbort);
                        if (!callerAborted && isSignalAborted(signal)) {
                            forwardAbort();
                        }
                        if (callerAborted) {
                            removeAbortListener();
                        }
                    }
                    if (hasTimeout && !callerAborted) {
                        let timerFired = false;
                        /** @type {ReturnType<typeof setTimeout>} */
                        let armedTimer;
                        try {
                            armedTimer = setTimeout(() => {
                                if (timerDisarmed || settled) return;
                                timerFired = true;
                                timer = null;
                                if (!callerAborted && !timedOut) {
                                    timedOut = true;
                                    try {
                                        localController.abort();
                                    } catch {
                                        // Best effort; avoid an uncaught timer callback throw.
                                    }
                                }
                            }, effectiveTimeoutMs);
                        } catch (error) {
                            timerDisarmed = true;
                            throw error;
                        }
                        if (!callerAborted && isSignalAborted(signal)) {
                            forwardAbort();
                        }
                        if (callerAborted) {
                            timerDisarmed = true;
                            if (!timerFired) {
                                timer = armedTimer;
                                clearTimer();
                            }
                            removeAbortListener();
                        } else if (!timerFired) {
                            timer = armedTimer;
                        }
                    }
                    if (timedOut) {
                        throw makeTimeoutError();
                    }
                    if (hasAbortError) {
                        throw abortError;
                    }
                    if (!abortedAtEntry && callerAborted) {
                        const reason = readErrorProp(localController.signal, "reason");
                        throw reason !== undefined ? reason : signalAbortError(signal);
                    }
                    const fetchJson = this.fetchJson;
                    if (timedOut) {
                        throw makeTimeoutError();
                    }
                    if (!callerAborted && isSignalAborted(signal)) {
                        forwardAbort();
                    }
                    if (hasAbortError) {
                        throw abortError;
                    }
                    if (!abortedAtEntry && callerAborted) {
                        const reason = readErrorProp(localController.signal, "reason");
                        throw reason !== undefined ? reason : signalAbortError(signal);
                    }
                    if (typeof fetchJson !== "function") {
                        throw new TypeError("fetchJson is not a function");
                    }
                    localSignal = localController.signal;
                    let fetchAborted = false;
                    fetchJsonStarted = true;
                    const fetchPromise = fetchJson.call(this, url, data, localSignal);
                    const ownedResult = await awaitOwnedApiValue(
                        fetchPromise,
                        () => {
                            if (timedOut || callerAborted) return false;
                            if (isSignalAborted(signal)) {
                                fetchAborted = true;
                                forwardAbort();
                                return false;
                            }
                            return true;
                        },
                        {
                            fallbackNativePromise: true,
                            settleSupersededNativePromise: true,
                        }
                    );
                    if (timedOut) {
                        throw makeTimeoutError();
                    }
                    if (
                        ownedResult.superseded ||
                        callerAborted ||
                        fetchAborted ||
                        isSignalAborted(signal)
                    ) {
                        if (!callerAborted && isSignalAborted(signal)) {
                            forwardAbort();
                        }
                        if (hasAbortError) {
                            throw abortError;
                        }
                        const reason = readErrorProp(localSignal, "reason");
                        throw reason !== undefined ? reason : signalAbortError(signal);
                    }
                    return /** @type {Object} */ (ownedResult.value);
                } catch (error) {
                    timerDisarmed = true;
                    if (timedOut) {
                        throw makeTimeoutError();
                    }
                    state.settledWithError = true;
                    const preFetchAborted =
                        !fetchJsonStarted ||
                        (Boolean(
                            localSignal && (typeof localSignal === "object" || typeof localSignal === "function")
                        ) &&
                            preFetchAbortedSignals.has(/** @type {object} */ (localSignal)));
                    if (preFetchAborted) {
                        state.preFetchAborted = true;
                    }
                    const signalAbortedNow = callerAborted || isSignalAborted(signal);
                    if (!preFetchAborted && signalAbortedNow) {
                        state.inFlightAborted = true;
                    }
                    if (preFetchAborted || signalAbortedNow) {
                        recordSignalAbortOutcome(signal, preFetchAborted, callStartSeq);
                    }
                    if (callerAborted) {
                        const isErrorAbortReason =
                            (state.hasAbortReason && Object.is(error, state.abortReason)) ||
                            (hasAbortError && Object.is(error, abortError));
                        markCallerAbortedPostError(error, signal, {
                            isAbortReason: isErrorAbortReason,
                            preFetchAborted,
                            abortCount: abortCountForCall,
                            startSeq: callStartSeq,
                        });
                    }
                    throw error;
                } finally {
                    settled = true;
                    timerDisarmed = true;
                    clearTimer();
                    removeAbortListener();
                }
            })();
        } finally {
            activePostSendCalls.pop();
        }
        sendPostRequestStates.set(promise, state);
        return promise;
    }

    /**
     * POSTs `data` as JSON and parses the reply (see sendPostRequest()).
     * @param {string} url
     * @param {Object} data
     * @param {AbortSignal} [signal]
     * @returns {Promise<Object>}
     */
    async fetchJson(url, data, signal) {
        const abortedBeforeSerialize = isSignalAborted(signal);
        let body;
        try {
            body = JSON.stringify(data);
        } catch (error) {
            markPreFetchAbortedSignal(signal);
            // Tag pre-fetch serialization failures (circular refs, BigInt,
            // throwing toJSON) so postWithRetry() does not confuse a
            // JSON.stringify TypeError with a transient fetch() network error.
            let tagged = null;
            if (error && typeof error === "object") {
                try {
                    const candidate = Object.assign(error, { serializationError: true });
                    if (readErrorProp(candidate, "serializationError") === true) {
                        tagged = candidate;
                    }
                } catch {
                    // Frozen or non-extensible error thrown by toJSON(); wrap below.
                }
            }
            throw (
                tagged ||
                Object.assign(new Error(formatErrorReason(error), { cause: error }), {
                    serializationError: true,
                })
            );
        }
        if (typeof body !== "string") {
            markPreFetchAbortedSignal(signal);
            throw Object.assign(new TypeError("Request body is not JSON-serializable"), {
                serializationError: true,
            });
        }
        if (!abortedBeforeSerialize && isSignalAborted(signal)) {
            markPreFetchAbortedSignal(signal);
            throw signalAbortError(signal);
        }
        let fetchAborted = false;
        const fetchPromise = fetch(url, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
            },
            body,
            signal,
        });
        const fetchResult = await awaitOwnedApiValue(
            fetchPromise,
            () => {
                if (isSignalAborted(signal)) {
                    fetchAborted = true;
                    return false;
                }
                return true;
            },
            {
                fallbackNativePromise: true,
                settleSupersededNativePromise: true,
            }
        );
        if (fetchResult.superseded || fetchAborted || isSignalAborted(signal)) {
            throw markPostFetchError(signalAbortError(signal));
        }
        const response = /** @type {Response} */ (fetchResult.value);

        const abortSentinel = Symbol("fetchJsonAbort");
        try {
            /** @type {any} */
            let receivedData = null;
            try {
                const readJson = response.json;
                if (isSignalAborted(signal)) {
                    throw abortSentinel;
                }
                let jsonAborted = false;
                const jsonPromise = readJson.call(response);
                const jsonResult = await awaitOwnedApiValue(
                    jsonPromise,
                    () => {
                        if (isSignalAborted(signal)) {
                            jsonAborted = true;
                            return false;
                        }
                        return true;
                    },
                    { fallbackNativePromise: true }
                );
                if (jsonResult.superseded || jsonAborted || isSignalAborted(signal)) {
                    throw abortSentinel;
                }
                receivedData = jsonResult.value;
            } catch (error) {
                if (error === abortSentinel || isSignalAborted(signal)) {
                    throw abortSentinel;
                }
                // Not JSON; fall through to the status check.
            }
            if (!response.ok) {
                if (isSignalAborted(signal)) {
                    throw abortSentinel;
                }
                const status = response.status;
                if (isSignalAborted(signal)) {
                    throw abortSentinel;
                }
                const statusText = response.statusText;
                if (isSignalAborted(signal)) {
                    throw abortSentinel;
                }
                const detail = httpErrorDetail(receivedData, statusText);
                if (isSignalAborted(signal)) {
                    throw abortSentinel;
                }
                throw Object.assign(
                    new Error(`HTTP ${formatHttpStatus(status)}${detail ? `: ${detail}` : ""}`),
                    { status }
                );
            }
            if (isSignalAborted(signal)) {
                throw abortSentinel;
            }
            // The backend answers every POST with a JSON object. Anything else
            // (e.g. a captive portal's HTML page) means the request never reached
            // it, so a "connect" must not be taken as a session the server created.
            if (!isNonArrayObject(receivedData)) {
                let contentType = "";
                try {
                    const headers = response.headers;
                    if (isSignalAborted(signal)) {
                        throw abortSentinel;
                    }
                    const getHeader = headers?.get;
                    if (isSignalAborted(signal)) {
                        throw abortSentinel;
                    }
                    if (typeof getHeader === "function") {
                        const rawType = getHeader.call(headers, "Content-Type");
                        if (isSignalAborted(signal)) {
                            throw abortSentinel;
                        }
                        contentType = typeof rawType === "string" ? rawType.trim() : "";
                    }
                } catch (error) {
                    if (error === abortSentinel || isSignalAborted(signal)) {
                        throw abortSentinel;
                    }
                    // Custom fetch mocks may omit headers or throw on get().
                }
                if (isSignalAborted(signal)) {
                    throw abortSentinel;
                }
                const type = contentType || "no content type";
                const status = response.status;
                if (isSignalAborted(signal)) {
                    throw abortSentinel;
                }
                throw new Error(
                    `the server's reply wasn't JSON (HTTP ${formatHttpStatus(status)}, ${type}); ` +
                        "a proxy or captive portal may be in the way"
                );
            }
            logApiQuietly("Received data:", receivedData);
            if (isSignalAborted(signal)) {
                throw abortSentinel;
            }
            return receivedData;
        } catch (error) {
            if (error === abortSentinel || isSignalAborted(signal)) {
                throw markPostFetchError(signalAbortError(signal));
            }
            throw markPostFetchError(error);
        }
    }

    /**
     * Like sendPostRequest() with CONTROL_TIMEOUT_MS, but retries network
     * failures (not HTTP errors or pre-fetch JSON serialization errors), e.g.
     * while the backend restarts. The request must be safe to repeat.
     * @param {string} url
     * @param {Object} data
     * @param {{attempts?: number, isCurrent?: () => boolean, signal?: AbortSignal} | null} [options] -
     *     `attempts` is the maximum number of tries (positive finite integer,
     *     default 4; invalid or `< 1` values fall back to 1). `isCurrent`
     *     (non-function values default to `() => true`) returning false or
     *     `signal` aborting (e.g. after disconnect()) stops the request and
     *     retries; the error then has `cancelled` set, and `abortedInFlight`
     *     if an active request was aborted or superseded after sending.
     * @returns {Promise<Object>} Rejects with the last error, whose `timeouts`
     *     counts the attempts that timed out (the server may still act on
     *     those).
     */
    async postWithRetry(url, data, options = {}) {
        const rawAttempts = readErrorProp(options, "attempts");
        const attempts = rawAttempts === undefined ? 4 : rawAttempts;
        const isCurrent = readErrorProp(options, "isCurrent");
        const signal = readErrorProp(options, "signal");
        const checkCurrent = typeof isCurrent === "function" ? isCurrent : () => true;
        const isStillCurrent = () => {
            try {
                return Boolean(checkCurrent());
            } catch {
                return false;
            }
        };
        const maxAttempts = parseRetryAttempts(attempts);
        let timeouts = 0;
        const withTimeouts = (error, meta = {}) => {
            if (error && typeof error === "object") {
                try {
                    const candidate = Object.assign(error, { timeouts });
                    if (readErrorProp(candidate, "timeouts") === timeouts) {
                        return candidate;
                    }
                } catch {
                    // Frozen or non-extensible error object; fall through to wrap.
                }
            }
            const cancelled =
                "cancelled" in meta ? Boolean(meta.cancelled) : Boolean(readErrorProp(error, "cancelled"));
            const abortedInFlight =
                "abortedInFlight" in meta
                    ? Boolean(meta.abortedInFlight)
                    : Boolean(readErrorProp(error, "abortedInFlight"));
            const status = "status" in meta ? meta.status : readErrorProp(error, "status");
            const serializationError =
                "serializationError" in meta
                    ? Boolean(meta.serializationError)
                    : Boolean(readErrorProp(error, "serializationError"));
            return Object.assign(new Error(formatErrorReason(error), { cause: error }), {
                timeouts,
                ...(cancelled ? { cancelled: true } : {}),
                ...(abortedInFlight ? { abortedInFlight: true } : {}),
                ...(status !== undefined ? { status } : {}),
                ...(serializationError ? { serializationError: true } : {}),
            });
        };
        for (let attempt = 1; ; attempt++) {
            if (!isStillCurrent() || isSignalAborted(signal)) {
                throw Object.assign(new Error("cancelled"), { cancelled: true, timeouts });
            }
            /** @type {unknown} */
            let sendPostRequest;
            try {
                sendPostRequest = this.sendPostRequest;
            } catch (error) {
                if (!isStillCurrent() || isSignalAborted(signal)) {
                    throw Object.assign(new Error("cancelled"), { cancelled: true, timeouts });
                }
                throw withTimeouts(error, { cancelled: false });
            }
            if (!isStillCurrent() || isSignalAborted(signal)) {
                throw Object.assign(new Error("cancelled"), { cancelled: true, timeouts });
            }
            if (typeof sendPostRequest !== "function") {
                throw withTimeouts(new TypeError("sendPostRequest is not a function"), {
                    cancelled: false,
                });
            }
            let abortedDuringSend = false;
            let supersededDuringSend = false;
            /** @type {ReturnType<typeof getSendPostRequestState>} */
            let sendState = null;
            const trackerBefore = getSignalAbortTracker(signal);
            const signalAbortBefore = trackerBefore?.count || 0;
            const signalStartSeqBefore = trackerBefore?.startSeq || 0;
            const signalInFlightAbortBefore = trackerBefore?.inFlightAbortCount || 0;
            const signalPreFetchAbortBefore = trackerBefore?.preFetchAbortCount || 0;
            const hasSignalAbortedInSend = () => getSignalAbortCount(signal) !== signalAbortBefore;
            const hasInFlightAbortSince = () => {
                const tracker = getSignalAbortTracker(signal);
                return Boolean(
                    tracker &&
                        tracker.inFlightAbortCount !== signalInFlightAbortBefore &&
                        tracker.lastInFlightStartSeq > signalStartSeqBefore
                );
            };
            const hasPreFetchAbortSince = () => {
                const tracker = getSignalAbortTracker(signal);
                return Boolean(
                    tracker &&
                        tracker.preFetchAbortCount !== signalPreFetchAbortBefore &&
                        tracker.lastPreFetchStartSeq > signalStartSeqBefore
                );
            };
            const sendOptions = {
                signal,
                timeoutMs: CONTROL_TIMEOUT_MS,
            };
            /** @type {Array<{ callerAborted: boolean, hasAbortReason: boolean, abortReason: unknown, preFetchAborted: boolean, inFlightAborted: boolean, settledWithError: boolean }>} */
            const optionStates = [];
            const sendCallRecord = {
                api: this,
                signal,
                /** @type {Array<{ callerAborted: boolean, hasAbortReason: boolean, abortReason: unknown, preFetchAborted: boolean, inFlightAborted: boolean, settledWithError: boolean }>} */
                states: [],
            };
            const getOwnStates = () =>
                sendState ? [sendState] : optionStates.length ? optionStates : sendCallRecord.states;
            const hasOwnCallerAbort = () => getOwnStates().some((s) => s.callerAborted);
            /** @type {unknown} */
            let response;
            /** @type {boolean} */
            let sendSuperseded;
            try {
                sendPostRequestStatesByOptions.set(sendOptions, optionStates);
                activePostSendCalls.push(sendCallRecord);
                /** @type {unknown} */
                let sendPromise;
                try {
                    sendPromise = sendPostRequest.call(this, url, data, sendOptions);
                } finally {
                    removeActiveRecord(activePostSendCalls, sendCallRecord);
                }
                sendState = getSendPostRequestState(sendPromise);
                const sendResult = await awaitOwnedApiValue(
                    sendPromise,
                    () => {
                        if (
                            isSignalAborted(signal) ||
                            hasOwnCallerAbort() ||
                            hasSignalAbortedInSend()
                        ) {
                            abortedDuringSend = true;
                            return false;
                        }
                        if (!isStillCurrent()) {
                            supersededDuringSend = true;
                            return false;
                        }
                        if (
                            isSignalAborted(signal) ||
                            hasOwnCallerAbort() ||
                            hasSignalAbortedInSend()
                        ) {
                            abortedDuringSend = true;
                            return false;
                        }
                        return true;
                    },
                    {
                        fallbackNativePromise: true,
                        settleSupersededNativePromise: true,
                    }
                );
                response = sendResult.value;
                sendSuperseded = Boolean(sendResult.superseded);
            } catch (error) {
                const ownStates = getOwnStates();
                const abortEntry = getCallerAbortedPostErrorEntry(error, signal);
                const activeAbortEntry =
                    abortEntry &&
                    (abortEntry.abortCount > signalAbortBefore ||
                        (isSignalAborted(signal) && abortEntry.startSeq > signalStartSeqBefore))
                        ? abortEntry
                        : null;
                const callerAbortedInSend =
                    hasOwnCallerAbort() || Boolean(activeAbortEntry) || hasSignalAbortedInSend();
                const isCallerAborted = abortedDuringSend || callerAbortedInSend || isSignalAborted(signal);
                const isPreFetchAbort = () =>
                    ownStates.length
                        ? ownStates.every(
                              (s) => s.settledWithError && s.preFetchAborted && !s.inFlightAborted
                          )
                        : !hasInFlightAbortSince() &&
                          (activeAbortEntry && activeAbortEntry.startSeq > signalStartSeqBefore
                              ? activeAbortEntry.preFetchAborted
                              : hasPreFetchAbortSince());
                if (isCallerAborted) {
                    const abortReason = readErrorProp(signal, "reason");
                    const isAbortReason =
                        (abortReason !== undefined && Object.is(error, abortReason)) ||
                        ownStates.some((s) => s.hasAbortReason && Object.is(error, s.abortReason)) ||
                        Boolean(activeAbortEntry?.isAbortReason);
                    if (isAbortReason) {
                        // A caller abort reason can carry arbitrary properties
                        // (e.g. a reused error with cancelled, status, timeout,
                        // or serializationError); classify it strictly by
                        // whether fetch() had started, never by properties on
                        // the reason.
                        throw Object.assign(new Error("cancelled"), {
                            cancelled: true,
                            abortedInFlight: !isPreFetchAbort(),
                            timeouts,
                        });
                    }
                }
                if (readErrorProp(error, "cancelled")) {
                    throw withTimeouts(error, { cancelled: true });
                }
                // fetch() rejects with a TypeError when the server is
                // unreachable; a proxy in front of it answers 502-504. A
                // timeout is retried once, since a new connection can get past
                // a dead one, but a server that is up and stuck would only
                // make the user wait longer. Pre-fetch JSON.stringify()
                // TypeErrors (serializationError) and post-fetch response
                // TypeErrors (marked by fetchJson()) are never retried.
                const isTimeout = Boolean(readErrorProp(error, "timeout"));
                const isSerializationError = Boolean(readErrorProp(error, "serializationError"));
                const isPostFetch = isPostFetchError(error);
                const status = readErrorProp(error, "status");
                let isTypeError = false;
                try {
                    isTypeError = error instanceof TypeError;
                } catch {
                    // Proxy with throwing getPrototypeOf trap.
                }
                if (isTimeout) timeouts++;
                const makeAbortedError = () => {
                    // An in-flight POST was aborted before we saw a network or
                    // HTTP failure: the server may still have created a record.
                    // Caller abort reasons (including TypeErrors or structured
                    // errors) are already handled above, so only exclude
                    // pre-response failures here. Pre-fetch aborts (before
                    // fetch() started) never reached the server and stay
                    // abortedInFlight: false.
                    const abortedInFlight =
                        !isPreFetchAbort() &&
                        !isTimeout &&
                        !status &&
                        !isSerializationError &&
                        (isPostFetch || !isTypeError);
                    return Object.assign(new Error("cancelled"), {
                        cancelled: true,
                        abortedInFlight,
                        timeouts,
                    });
                };
                const makeSupersededError = () => {
                    // If the failure happened after fetch() resolved without an
                    // HTTP error status (e.g. response.json() rejected on HTTP
                    // 200), the server may already have created a record.
                    const abortedInFlight = !isTimeout && !status && !isSerializationError && isPostFetch;
                    return Object.assign(new Error("cancelled"), {
                        cancelled: true,
                        ...(abortedInFlight ? { abortedInFlight: true } : {}),
                        timeouts,
                    });
                };
                if (isCallerAborted) {
                    throw makeAbortedError();
                }
                if (supersededDuringSend) {
                    throw makeSupersededError();
                }
                const stillCurrent = isStillCurrent();
                if (isSignalAborted(signal)) {
                    throw makeAbortedError();
                }
                if (!stillCurrent) {
                    throw makeSupersededError();
                }
                const transient =
                    (!isSerializationError && !isPostFetch && isTypeError) ||
                    [502, 503, 504].includes(status) ||
                    (isTimeout && timeouts < 2);
                if (!transient || attempt >= maxAttempts) {
                    throw withTimeouts(error, {
                        cancelled: false,
                        status,
                        serializationError: isSerializationError,
                    });
                }
                const reason = formatErrorReason(error);
                let urlText;
                try {
                    urlText = String(url);
                } catch {
                    urlText = "request";
                }
                if (!isStillCurrent() || isSignalAborted(signal)) {
                    throw Object.assign(new Error("cancelled"), { cancelled: true, timeouts });
                }
                let warnCancelled = false;
                callApiConsoleQuietlyWithObserver(
                    "warn",
                    () => {
                        if (!isStillCurrent() || isSignalAborted(signal)) {
                            warnCancelled = true;
                        }
                    },
                    `POST ${urlText} failed (${reason}); retrying...`
                );
                if (warnCancelled || !isStillCurrent() || isSignalAborted(signal)) {
                    throw Object.assign(new Error("cancelled"), { cancelled: true, timeouts });
                }
                let backoffFailed = false;
                let backoffAborted = false;
                await /** @type {Promise<void>} */ (
                    new Promise((resolve) => {
                        if (isSignalAborted(signal)) {
                            backoffAborted = true;
                            resolve();
                            return;
                        }
                        let settled = false;
                        /** @type {ReturnType<typeof setTimeout> | null} */
                        let timer = null;
                        let removeAbortListener = () => {};
                        /** @param {boolean} clearTimer */
                        const settle = (clearTimer) => {
                            if (settled) return;
                            settled = true;
                            const activeTimer = timer;
                            timer = null;
                            if (clearTimer && activeTimer !== null && activeTimer !== undefined) {
                                try {
                                    clearTimeout(activeTimer);
                                } catch {
                                    // Best effort; continue abort listener cleanup and resolve.
                                }
                            }
                            removeAbortListener();
                            resolve();
                        };
                        const onAbort = () => {
                            if (settled) return;
                            backoffAborted = true;
                            settle(true);
                        };
                        /** @type {ReturnType<typeof setTimeout>} */
                        let armedTimer;
                        try {
                            armedTimer = setTimeout(() => settle(false), retryBackoffMs(attempt));
                        } catch {
                            if (!settled) {
                                backoffFailed = true;
                                settled = true;
                                resolve();
                            }
                            return;
                        }
                        if (settled) {
                            return;
                        }
                        timer = armedTimer;
                        removeAbortListener = listenForAbort(signal, onAbort);
                        if (settled) {
                            removeAbortListener();
                        } else if (isSignalAborted(signal)) {
                            onAbort();
                        }
                    })
                );
                if (backoffAborted) {
                    throw Object.assign(new Error("cancelled"), { cancelled: true, timeouts });
                }
                if (backoffFailed) {
                    if (!isStillCurrent() || isSignalAborted(signal)) {
                        throw Object.assign(new Error("cancelled"), { cancelled: true, timeouts });
                    }
                    throw withTimeouts(error, {
                        cancelled: false,
                        status,
                        serializationError: isSerializationError,
                    });
                }
                continue;
            } finally {
                sendPostRequestStatesByOptions.delete(sendOptions);
            }
            if (
                abortedDuringSend ||
                hasOwnCallerAbort() ||
                hasSignalAbortedInSend() ||
                isSignalAborted(signal)
            ) {
                throw Object.assign(new Error("cancelled"), {
                    cancelled: true,
                    abortedInFlight: true,
                    timeouts,
                });
            }
            if (sendSuperseded || supersededDuringSend) {
                throw Object.assign(new Error("cancelled"), {
                    cancelled: true,
                    abortedInFlight: true,
                    timeouts,
                });
            }
            const stillCurrent = isStillCurrent();
            if (isSignalAborted(signal)) {
                throw Object.assign(new Error("cancelled"), {
                    cancelled: true,
                    abortedInFlight: true,
                    timeouts,
                });
            }
            if (!stillCurrent) {
                throw Object.assign(new Error("cancelled"), {
                    cancelled: true,
                    abortedInFlight: true,
                    timeouts,
                });
            }
            return /** @type {Object} */ (response);
        }
    }

    /**
     * Calculates the approximate byte size of a payload.
     * @param {string|ArrayBuffer|ArrayBufferView|Blob} data - Payload to measure.
     * @returns {number} Payload size in bytes.
     */
    calculateByteSize(data) {
        if (typeof data === "string") {
            return stringByteSize(data);
        }
        if (!data || typeof data !== "object") {
            return 0;
        }
        let tagRead = false;
        let tag = "";
        try {
            let isArrayBuffer = data instanceof ArrayBuffer || ArrayBuffer.isView(data);
            if (!isArrayBuffer) {
                tagRead = true;
                tag = Object.prototype.toString.call(data);
                isArrayBuffer = tag === "[object ArrayBuffer]";
            }
            if (isArrayBuffer) {
                const byteLength = /** @type {ArrayBuffer | ArrayBufferView} */ (
                    /** @type {unknown} */ (data)
                ).byteLength;
                return typeof byteLength === "number" && Number.isFinite(byteLength) && byteLength >= 0
                    ? byteLength
                    : 0;
            }
        } catch {
            // Ignore objects with throwing instanceof, Symbol.toStringTag, or byteLength getters.
        }
        try {
            let isBlob = false;
            try {
                const BlobCtor = Blob;
                if (typeof BlobCtor === "function") {
                    isBlob = data instanceof BlobCtor;
                }
            } catch {
                // Ignore unavailable, throwing, non-constructible, or broken Blob globals.
            }
            if (!isBlob) {
                if (!tagRead) {
                    tagRead = true;
                    tag = Object.prototype.toString.call(data);
                }
                isBlob = tag === "[object Blob]" || tag === "[object File]";
            }
            if (isBlob) {
                const size = /** @type {Blob} */ (/** @type {unknown} */ (data)).size;
                return typeof size === "number" && Number.isFinite(size) && size >= 0 ? size : 0;
            }
        } catch {
            // Ignore objects with throwing Symbol.toStringTag or size getters.
        }
        return 0;
    }
}

logApiQuietly("loaded gemini-live-api.js");
